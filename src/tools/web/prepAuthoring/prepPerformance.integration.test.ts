import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { Config } from '../../../config.js';
import { buildPrepAuthoringWorker } from '../../../scripts/prepAuthoringAssets.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { buildFlowPackage, compileFlowJson, newFlowJson } from './authoringCompiler.js';
import { ProjectIo } from './projectIo.js';
import * as workflow from './workflow.js';

const mocks = vi.hoisted(() => ({
  config: null as unknown as Config,
  isFlowAllowed: vi.fn(),
  worker: '',
}));

vi.mock('../../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config.js')>()),
  getConfig: () => mocks.config,
}));

vi.mock('../resourceAccessChecker.js', () => ({
  resourceAccessChecker: { isFlowAllowed: mocks.isFlowAllowed },
}));

vi.mock('./engineClient.js', async (importOriginal) => {
  // Redirect only the worker location; execution still uses the real engine client and bundle.
  const actual = await importOriginal<typeof import('./engineClient.js')>();
  const runPrepEngine: typeof actual.runPrepEngine = (config, request, signal, runner) =>
    actual.runPrepEngine(config, request, signal, runner ?? mocks.worker);
  return { ...actual, runPrepEngine };
});

const repeatedTrim = 'TRIM(TRIM([Region]))';
const simplifiedTrim = 'TRIM([Region])';
const fixtureName = 'nested-trim.tflx';

type AuthoringDocument = {
  flow?: {
    nodes?: Record<string, Record<string, unknown>>;
  };
};

type Receipt = {
  documentSha256?: unknown;
  previewSha256?: unknown;
};

describe('workflow performance integration with the real bundled worker', () => {
  let root: string;
  let workspace: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'prep-performance-workflow-'));
    mocks.worker = join(root, 'prep-authoring-worker.cjs');
    await buildPrepAuthoringWorker(mocks.worker);
  });

  beforeEach(() => {
    workspace = mkdtempSync(join(root, 'workspace-'));
    mocks.config = Object.assign(new Config(), {
      transport: 'stdio',
      flowReadToolsEnabled: true,
      prepAuthoring: { enabled: true, workspace },
    });
    mocks.isFlowAllowed.mockReset();
    mocks.isFlowAllowed.mockResolvedValue({ allowed: true });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const extra = (): ReturnType<typeof getMockRequestHandlerExtra> => getMockRequestHandlerExtra();

  function writeFixture(duplicateStepName = false): void {
    const io = new ProjectIo(workspace);
    const project = join(workspace, 'fixture-project');
    io.mkdir(project, true);
    newFlowJson(io, project, 'tflx');
    const authored = JSON.parse(io.read(join(project, 'project.json')).toString('utf8')) as {
      namespace: string;
      flow: {
        nodes: {
          input: { name: string };
          calculate: { name: string; expression: string };
        };
      };
    };
    authored.namespace = '44444444-4444-4444-8444-444444444444';
    authored.flow.nodes.calculate.expression = repeatedTrim;
    if (duplicateStepName) authored.flow.nodes.input.name = authored.flow.nodes.calculate.name;
    const compiled = compileFlowJson(io, project, JSON.stringify(authored), 'tflx');
    expect(compiled.errors).toEqual([]);
    writeFileSync(join(workspace, fixtureName), buildFlowPackage(compiled));
  }

  async function prepareFixture(requirementsJson?: string): Promise<{
    sourceHandle: string;
    revision: number;
    documentSha256: string;
  }> {
    return await workflow.preparePrepEdit(
      z.object(workflow.prepareParams).parse({
        source: { type: 'local', path: `./${fixtureName}` },
        format: 'tflx',
        ...(requirementsJson === undefined ? {} : { requirementsJson }),
      }),
      extra(),
    );
  }

  function generateArgs(
    sourceHandle: string,
    overrides: Record<string, unknown> = {},
  ): z.infer<z.ZodObject<typeof workflow.generateParams>> {
    return z.object(workflow.generateParams).parse({
      sourceHandle,
      format: 'tflx',
      target: 'cloud',
      mode: 'preview',
      responseFormat: 'compact',
      ...overrides,
    });
  }

  async function preview(
    sourceHandle: string,
    overrides: Record<string, unknown> = {},
  ): ReturnType<typeof workflow.generatePrepFlow> {
    return await workflow.generatePrepFlow(generateArgs(sourceHandle, overrides), extra());
  }

  async function inspectDocument(sourceHandle: string): Promise<{
    document: AuthoringDocument;
    documentSha256: string;
    revision: number;
    text: string;
  }> {
    const inspected = await workflow.inspectPrepFlow(
      z.object(workflow.inspectParams).parse({ sourceHandle, view: 'document' }),
      extra(),
    );
    if (
      typeof inspected.document !== 'string' ||
      typeof inspected.documentSha256 !== 'string' ||
      typeof inspected.revision !== 'number'
    )
      throw new Error('The document inspection response is incomplete.');
    return {
      document: JSON.parse(inspected.document) as AuthoringDocument,
      documentSha256: inspected.documentSha256,
      revision: inspected.revision,
      text: inspected.document,
    };
  }

  function calculationExpressionPath(document: AuthoringDocument): string {
    const nodes = document.flow?.nodes;
    if (!nodes) throw new Error('The authoring document has no nodes.');
    for (const [key, node] of Object.entries(nodes)) {
      if (node.columnName === 'SalesWithTax' && typeof node.expression === 'string') {
        const escaped = key.replaceAll('~', '~0').replaceAll('/', '~1');
        return `/flow/nodes/${escaped}/expression`;
      }
    }
    throw new Error('The fixture calculation is missing.');
  }

  function previewAttemptCount(sourceHandle: string): number {
    const job = join(workspace, '.tableau-prep-mcp', sourceHandle);
    if (!existsSync(job)) return 0;
    return readdirSync(job, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory() && entry.name !== 'base',
    ).length;
  }

  function previewReceipts(sourceHandle: string): Receipt[] {
    const job = join(workspace, '.tableau-prep-mcp', sourceHandle);
    if (!existsSync(job)) return [];
    return readdirSync(job, { withFileTypes: true }).flatMap((entry) => {
      const receiptPath = join(job, entry.name, 'receipt.json');
      if (!entry.isDirectory() || !existsSync(receiptPath)) return [];
      return [JSON.parse(readFileSync(receiptPath, 'utf8')) as Receipt];
    });
  }

  it('suggests a revalidated repeated-TRIM rewrite without changing original generation', async () => {
    writeFixture();
    const prepared = await prepareFixture();
    const original = await inspectDocument(prepared.sourceHandle);
    const expressionPath = calculationExpressionPath(original.document);
    expect(original.text).toContain(repeatedTrim);

    const result = await preview(prepared.sourceHandle, { performance: true });

    expect(result.valid).toBe(true);
    expect(result.performance?.before.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'PREP_PERF_REPEATED_TRIM', path: expressionPath }),
      ]),
    );
    const candidate = result.performance?.candidate;
    expect(candidate).toMatchObject({
      origin: 'automatic',
      revision: 0,
      appliedOperations: 2,
      valid: true,
      errorCount: 0,
      generationRegistered: false,
    });
    expect(
      candidate?.after.findings.some(
        (finding) => finding.code === 'PREP_PERF_REPEATED_TRIM' && finding.path === expressionPath,
      ),
    ).toBe(false);
    expect(result.performance?.suggestion).toMatchObject({
      kind: 'simplify-repeated-trim',
      path: expressionPath,
      candidateDocumentSha256: candidate?.documentSha256,
    });
    expect(JSON.parse(result.performance?.suggestion?.operationsJson ?? '')).toEqual([
      { op: 'test', path: expressionPath, value: repeatedTrim },
      { op: 'replace', path: expressionPath, value: simplifiedTrim },
    ]);

    // The candidate fingerprint is internal; use its receipt only to prove public generation rejects it.
    const candidateReceipt = previewReceipts(prepared.sourceHandle).find(
      (receipt) => receipt.documentSha256 === candidate?.documentSha256,
    );
    if (!candidateReceipt || typeof candidateReceipt.previewSha256 !== 'string')
      throw new Error('The real worker did not retain its validated candidate receipt.');
    await expect(
      workflow.generatePrepFlow(
        generateArgs(prepared.sourceHandle, {
          mode: 'generate',
          expectedPreviewSha256: candidateReceipt.previewSha256,
        }),
        extra(),
      ),
    ).rejects.toThrow('current document, format and target');

    if (typeof result.previewSha256 !== 'string')
      throw new Error('The baseline preview is incomplete.');
    expect(candidateReceipt.previewSha256).not.toBe(result.previewSha256);
    const generated = await workflow.generatePrepFlow(
      generateArgs(prepared.sourceHandle, {
        mode: 'generate',
        expectedPreviewSha256: result.previewSha256,
      }),
      extra(),
    );
    expect(generated).toMatchObject({
      valid: true,
      sha256: result.previewSha256,
      nativeExecutionVerified: false,
    });
    if (typeof generated.path !== 'string')
      throw new Error('The generated artifact path is missing.');
    expect(existsSync(join(workspace, generated.path))).toBe(true);

    const afterGeneration = await inspectDocument(prepared.sourceHandle);
    expect(afterGeneration).toMatchObject({
      revision: 0,
      documentSha256: original.documentSha256,
      text: original.text,
    });
    expect(afterGeneration.text).toContain(repeatedTrim);
    expect(mocks.isFlowAllowed).not.toHaveBeenCalled();
  });

  it('blocks only the automatic rewrite when a requirement binds the original calculation', async () => {
    writeFixture();
    const requirementsJson = JSON.stringify({
      'original-expression': {
        assert: 'calculation',
        step: 'Tax included',
        column: 'SalesWithTax',
        expression: repeatedTrim,
      },
    });
    const prepared = await prepareFixture(requirementsJson);

    const result = await preview(prepared.sourceHandle, { performance: true });

    expect(result.valid).toBe(true);
    expect(result.requirementSummary).toEqual({ total: 1, passed: 1, failed: 0, pending: 0 });
    const candidate = result.performance?.candidate;
    expect(candidate).toMatchObject({
      origin: 'automatic',
      valid: false,
      errorCount: 1,
      generationRegistered: false,
      requirementSummary: { total: 1, passed: 0, failed: 1, pending: 0 },
    });
    expect(candidate?.blockedDiagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'requirement',
          code: 'REQUIREMENT_FAILED',
          requirementId: 'original-expression',
        }),
      ]),
    );
    expect(result.performance?.suggestion).toBeUndefined();
    expect(
      previewReceipts(prepared.sourceHandle).some(
        (receipt) => receipt.documentSha256 === candidate?.documentSha256,
      ),
    ).toBe(false);
    const original = await inspectDocument(prepared.sourceHandle);
    expect(original.revision).toBe(0);
    expect(original.text).toContain(repeatedTrim);
  });

  it('validates a provided candidate only at its pinned revision', async () => {
    writeFixture();
    const prepared = await prepareFixture();
    const original = await inspectDocument(prepared.sourceHandle);
    const expressionPath = calculationExpressionPath(original.document);
    const candidatePatchJson = JSON.stringify([
      { op: 'test', path: expressionPath, value: repeatedTrim },
      { op: 'replace', path: expressionPath, value: simplifiedTrim },
    ]);

    const result = await preview(prepared.sourceHandle, {
      performance: {
        candidatePatchJson,
        candidateExpectedRevision: prepared.revision,
        suggestFixes: true,
      },
    });

    expect(result.valid).toBe(true);
    expect(result.performance?.candidate).toMatchObject({
      origin: 'provided',
      revision: prepared.revision,
      appliedOperations: 2,
      valid: true,
      generationRegistered: false,
    });
    expect(previewAttemptCount(prepared.sourceHandle)).toBe(2);
    await expect(
      preview(prepared.sourceHandle, {
        performance: {
          candidatePatchJson,
          candidateExpectedRevision: prepared.revision + 1,
          suggestFixes: true,
        },
      }),
    ).rejects.toThrow(`revision ${prepared.revision}, not ${prepared.revision + 1}`);
    expect(previewAttemptCount(prepared.sourceHandle)).toBe(2);
    const unchanged = await inspectDocument(prepared.sourceHandle);
    expect(unchanged).toMatchObject({ revision: prepared.revision, text: original.text });
  });

  it('rejects an invalid requirement before any worker project is prepared', async () => {
    writeFixture();
    await expect(
      prepareFixture(
        JSON.stringify({
          broken: { assert: 'calculation', step: 'Tax included' },
        }),
      ),
    ).rejects.toThrow('Invalid Prep requirement');
    expect(existsSync(join(workspace, '.tableau-prep-mcp'))).toBe(false);
  });

  it('does not validate or suggest a rewrite while a requirement is pending', async () => {
    writeFixture(true);
    const requirementsJson = JSON.stringify({
      ambiguous: {
        assert: 'calculation',
        step: 'Tax included',
        column: 'SalesWithTax',
        expression: repeatedTrim,
      },
    });
    const prepared = await prepareFixture(requirementsJson);

    const result = await preview(prepared.sourceHandle, { performance: true });

    expect(result.valid).toBe(false);
    expect(result.requirementSummary).toEqual({ total: 1, passed: 0, failed: 0, pending: 1 });
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'requirement',
          code: 'REQUIREMENT_PENDING',
          requirementId: 'ambiguous',
        }),
      ]),
    );
    expect(result.performance?.before.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'PREP_PERF_REPEATED_TRIM' })]),
    );
    expect(result.performance?.candidate).toBeUndefined();
    expect(result.performance?.suggestion).toBeUndefined();
    expect(previewAttemptCount(prepared.sourceHandle)).toBe(1);
  });
});
