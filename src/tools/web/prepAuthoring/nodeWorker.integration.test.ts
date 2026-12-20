import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';

import { buildPrepAuthoringWorker } from '../../../scripts/prepAuthoringAssets.js';
import { buildFlowPackage, compileFlowJson, newFlowJson } from './authoringCompiler.js';
import { type EngineResult, runPrepEngine } from './engineClient.js';
import { object, parseJson } from './jsonRuntime.js';
import { readNativeArchive } from './nativeArchive.js';
import type { PrepRequirement } from './prepRequirementSchema.js';
import { digest, ProjectIo } from './projectIo.js';

describe('real bundled Node worker authoring integration', () => {
  let root: string, worker: string, workspace: string;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'prep-worker-'));
    worker = join(root, 'prep-authoring-worker.cjs');
    await buildPrepAuthoringWorker(worker);
  });
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'prep-worker-'));
  });
  function cleanup(path: string): void {
    const rel = relative(resolve(tmpdir()), resolve(path));
    if (!rel.startsWith('prep-worker-') || rel.includes(sep)) throw new Error('Unowned test root.');
    rmSync(path, { recursive: true, force: true });
  }
  afterEach(() => {
    cleanup(workspace);
    vi.unstubAllEnvs();
  });
  afterAll(() => cleanup(root));
  const signal = (): AbortSignal => new AbortController().signal;
  it('returns LSP diagnostics across the worker boundary and blocks invalid calculation previews', async () => {
    const config = { enabled: true, workspace },
      jobId = randomUUID();
    const base = { jobId, format: 'tflx' };
    const prepared = await runPrepEngine(
      config,
      { ...base, operation: 'prepare', source: { type: 'new' } },
      signal(),
      worker,
    );
    const invalid = await runPrepEngine(
      config,
      {
        ...base,
        operation: 'preview',
        projectSha256: prepared.projectSha256,
        previewId: randomUUID(),
        document: prepared.document!.replace('[Sales] * 1.1', 'ROUNDD([Sales])'),
      },
      signal(),
      worker,
    );
    expect(invalid).toMatchObject({
      valid: false,
      errorCount: 1,
      calculationDiagnostics: [
        {
          path: expect.stringMatching(/^\/flow\/nodes\/[a-f0-9-]+\/expression$/),
          code: 'PREP_CALC_FUNCTION',
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
        },
      ],
    });
    expect(invalid.previewId).toBeUndefined();
    expect(invalid.previewSha256).toBeUndefined();

    const compact = await runPrepEngine(
      config,
      {
        ...base,
        operation: 'preview',
        projectSha256: prepared.projectSha256,
        previewId: randomUUID(),
        document: prepared.document!.replace('[Sales] * 1.1', 'ROUNDD([Sales])'),
        responseFormat: 'compact',
        requirementsJson: JSON.stringify({
          expression: {
            assert: 'calculation',
            step: { id: 'calculate' },
            column: 'SalesWithTax',
            expression: '[Sales] * 1.1',
          },
          output: {
            assert: 'node',
            step: { id: 'output' },
            checks: [{ path: '/hyperOutputFile', op: 'equals', value: 'different.hyper' }],
          },
        }),
      },
      signal(),
      worker,
    );
    expect(compact).toMatchObject({
      valid: false,
      errorCount: 2,
      requirementSummary: { total: 2, passed: 0, failed: 2, pending: 0 },
      diagnostics: [
        { source: 'expression', code: 'PREP_CALC_FUNCTION' },
        { source: 'requirement', requirementId: 'output' },
      ],
    });
    expect(compact.previewId).toBeUndefined();
  });
  it('returns opt-in static performance findings across the real worker boundary', async () => {
    const config = { enabled: true, workspace };
    const base = { jobId: randomUUID(), format: 'tflx' };
    const prepared = await runPrepEngine(
      config,
      { ...base, operation: 'prepare', source: { type: 'new' } },
      signal(),
      worker,
    );
    const document = prepared.document!.replace('[Sales] * 1.1', 'TRIM(TRIM([Region]))');
    const request = {
      ...base,
      operation: 'preview',
      projectSha256: prepared.projectSha256,
      document,
    };
    const baseline = await runPrepEngine(
      config,
      { ...request, previewId: randomUUID() },
      signal(),
      worker,
    );
    expect(baseline.valid).toBe(true);
    expect(baseline.performance).toBeUndefined();

    const analyzed = await runPrepEngine(
      config,
      { ...request, previewId: randomUUID(), includePerformance: true },
      signal(),
      worker,
    );
    expect(analyzed).toMatchObject({
      valid: true,
      performance: {
        status: 'completed',
        findings: [
          {
            source: 'performance',
            code: 'PREP_PERF_REPEATED_TRIM',
            path: '/flow/nodes/calculate/expression',
          },
        ],
      },
    });
  });
  it.each(['tfl', 'tflx'] as const)(
    'requires valid formulas and Prep Alloy requirements before generating the checked %s candidate',
    async (format) => {
      const config = { enabled: true, workspace };
      const common = { jobId: randomUUID(), format };
      const prepared = await runPrepEngine(
        config,
        { ...common, operation: 'prepare', source: { type: 'new' } },
        signal(),
        worker,
      );
      const base = { ...common, projectSha256: prepared.projectSha256 };
      const invalidFormula = await runPrepEngine(
        config,
        {
          ...base,
          operation: 'preview',
          responseFormat: 'compact',
          previewId: randomUUID(),
          document: prepared.document!.replace('[Sales] * 1.1', 'SUM([Sales])'),
        },
        signal(),
        worker,
      );
      expect(invalidFormula).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [
          {
            source: 'expression',
            code: 'PREP_CALC_AGGREGATE',
            path: '/flow/nodes/calculate/expression',
            message: 'Use SUM inside FIXED.',
          },
        ],
      });
      expect(invalidFormula.previewId).toBeUndefined();
      expect(invalidFormula.previewSha256).toBeUndefined();
      const approvedExpression = '{FIXED [Region]: SUM([Sales])}';
      const requirementsJson = JSON.stringify({
        route: { assert: 'through', from: 'Sales', to: 'Result', via: { id: 'calculate' } },
        expression: {
          assert: 'calculation',
          step: { id: 'calculate' },
          column: 'SalesWithTax',
          expression: approvedExpression,
        },
        output: {
          assert: 'node',
          step: { id: 'output' },
          checks: [{ path: '/hyperOutputFile', op: 'equals', value: 'sales-output.hyper' }],
        },
      });
      const request = { ...base, operation: 'preview', requirementsJson };
      const invalid = await runPrepEngine(
        config,
        { ...request, previewId: randomUUID(), document: prepared.document },
        signal(),
        worker,
      );
      expect(invalid).toMatchObject({
        valid: false,
        requirementSummary: { total: 3, passed: 2, failed: 1, pending: 0 },
        requirementDiagnostics: [
          { id: 'expression', status: 'fail', path: expect.stringMatching(/\/expression$/) },
        ],
      });
      expect(invalid.previewSha256).toBeUndefined();
      const yaml = prepared.document!.replace('[Sales] * 1.1', approvedExpression);
      const accepted = await runPrepEngine(
        config,
        { ...request, previewId: randomUUID(), document: yaml },
        signal(),
        worker,
      );
      expect(accepted).toMatchObject({
        valid: true,
        requirementSummary: { total: 3, passed: 3, failed: 0, pending: 0 },
        requirementDiagnostics: [],
      });
      const generated = await runPrepEngine(
        config,
        {
          ...base,
          operation: 'generate',
          previewId: accepted.previewId,
          previewSha256: accepted.previewSha256,
          documentSha256: digest(yaml),
        },
        signal(),
        worker,
      );
      expect(digest(readFileSync(join(workspace, generated.path!)))).toBe(accepted.previewSha256);
    },
  );
  it('previews more than 200 rules and reports a failure after the first 200', async () => {
    const config = { enabled: true, workspace };
    const common = { jobId: randomUUID(), format: 'tflx' };
    const prepared = await runPrepEngine(
      config,
      { ...common, operation: 'prepare', source: { type: 'new' } },
      signal(),
      worker,
    );
    const request = {
      ...common,
      operation: 'preview',
      projectSha256: prepared.projectSha256,
      document: prepared.document,
      responseFormat: 'compact',
    };
    const output = (filename: string): PrepRequirement => ({
      assert: 'node',
      step: { id: 'output' },
      checks: [{ path: '/hyperOutputFile', op: 'equals', value: filename }],
    });
    const rule = output('sales-output.hyper');
    const rules = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`rule-${index + 1}`, rule]),
    );
    const preview = (filename: string): Promise<EngineResult> =>
      runPrepEngine(
        config,
        {
          ...request,
          previewId: randomUUID(),
          requirementsJson: JSON.stringify({ ...rules, final: output(filename) }),
        },
        signal(),
        worker,
      );
    expect(await preview('sales-output.hyper')).toMatchObject({
      valid: true,
      requirementSummary: { total: 201, passed: 201, failed: 0, pending: 0 },
    });
    const invalid = await preview('wrong.hyper');
    expect(invalid).toMatchObject({
      valid: false,
      errorCount: 1,
      requirementSummary: { total: 201, passed: 200, failed: 1, pending: 0 },
      diagnostics: [{ source: 'requirement', requirementId: 'final' }],
    });
    expect(invalid.previewId).toBeUndefined();
  });
  it.each(['new', 'local', 'download'] as const)(
    'runs complete %s/edit/preview/release without Python',
    async (origin) => {
      vi.stubEnv('PREP_AUTHORING_PYTHON', 'NONEXISTENT');
      vi.stubEnv('PYTHONPATH', 'NONEXISTENT');
      const config = { enabled: true, workspace },
        jobId = randomUUID();
      let source: Record<string, unknown> = { type: 'new' },
        original: Buffer | undefined;
      if (origin !== 'new') {
        const io = new ProjectIo(workspace),
          project = join(workspace, 'fixture');
        io.mkdir(project, true);
        newFlowJson(io, project, 'tflx');
        original = buildFlowPackage(
          compileFlowJson(
            io,
            project,
            io.read(join(project, 'project.json')).toString('utf8'),
            'tflx',
          ),
        );
        writeFileSync(join(workspace, 'original.tflx'), original);
        source =
          origin === 'local'
            ? { type: 'local', path: './original.tflx' }
            : { type: 'download', base64: original.toString('base64') };
      }
      const prepared = await runPrepEngine(
        config,
        { operation: 'prepare', jobId, format: 'tflx', source },
        signal(),
        worker,
      );
      const yaml = prepared.document!.replace('[Sales] * 1.1', '[Sales] * 1.25');
      expect(yaml).not.toBe(prepared.document);
      const base = { jobId, projectSha256: prepared.projectSha256, format: 'tflx' };
      const preview = await runPrepEngine(
        config,
        { ...base, operation: 'preview', previewId: randomUUID(), document: yaml },
        signal(),
        worker,
      );
      expect(preview.valid).toBe(true);
      const generated = await runPrepEngine(
        config,
        {
          ...base,
          operation: 'generate',
          previewId: preview.previewId,
          previewSha256: preview.previewSha256,
          documentSha256: digest(yaml),
        },
        signal(),
        worker,
      );
      const bytes = readFileSync(join(workspace, generated.path!));
      expect(digest(bytes)).toBe(preview.previewSha256);
      expect(generated.sha256).toBe(preview.previewSha256);
      expect(generated.nativeExecutionVerified).toBe(false);
      const flow = object(parseJson(readNativeArchive(bytes).get('flow')!));
      expect(
        Object.values(object(flow.nodes)).some((n) => object(n).expression === '[Sales] * 1.25'),
      ).toBe(true);
      if (original) expect(readFileSync(join(workspace, 'original.tflx'))).toEqual(original);
      expect(existsSync(join(root, 'runner.py'))).toBe(false);
    },
  );
  it('preserves a40MiB opaque attachment within the64MiB expanded-project limit', async () => {
    const io = new ProjectIo(workspace),
      project = join(workspace, 'large-fixture');
    io.mkdir(project, true);
    newFlowJson(io, project, 'tflx');
    const compiled = compileFlowJson(
      io,
      project,
      io.read(join(project, 'project.json')).toString('utf8'),
      'tflx',
    );
    const opaque = Buffer.alloc(40 * 1024 * 1024);
    compiled.files.set('opaque.bin', opaque);
    const source = buildFlowPackage(compiled),
      config = { enabled: true, workspace },
      jobId = randomUUID();
    const prepared = await runPrepEngine(
      config,
      {
        operation: 'prepare',
        jobId,
        format: 'tflx',
        source: { type: 'download', base64: source.toString('base64') },
      },
      signal(),
      worker,
    );
    const base = { jobId, projectSha256: prepared.projectSha256, format: 'tflx' };
    const preview = await runPrepEngine(
      config,
      { ...base, operation: 'preview', previewId: randomUUID(), document: prepared.document },
      signal(),
      worker,
    );
    expect(preview.valid).toBe(true);
    const generated = await runPrepEngine(
      config,
      {
        ...base,
        operation: 'generate',
        previewId: preview.previewId,
        previewSha256: preview.previewSha256,
        documentSha256: digest(prepared.document!),
      },
      signal(),
      worker,
    );
    expect(
      digest(readNativeArchive(readFileSync(join(workspace, generated.path!))).get('opaque.bin')!),
    ).toBe(digest(opaque));
  });
  it('terminates a real Node worker on cancellation', async () => {
    const stalled = join(workspace, 'stalled.cjs');
    writeFileSync(stalled, 'setInterval(() => {}, 1000);');
    const controller = new AbortController();
    const pending = runPrepEngine({ enabled: true, workspace }, {}, controller.signal, stalled);
    const assertion = expect(pending).rejects.toThrow();
    controller.abort();
    await assertion;
  });
  it('does not expose diagnostics from a failing actual worker', async () => {
    const failing = join(workspace, 'failing.cjs');
    writeFileSync(failing, 'throw new Error("DUMMY_PRIVATE_DIAGNOSTIC");');
    await expect(
      runPrepEngine({ enabled: true, workspace }, {}, signal(), failing),
    ).rejects.not.toThrow('DUMMY_PRIVATE_DIAGNOSTIC');
  });
});
