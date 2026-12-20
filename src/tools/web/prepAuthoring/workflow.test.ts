import { resolve } from 'node:path';

import { z } from 'zod';

import { Config } from '../../../config.js';
import { WebMcpServer } from '../../../server.web.js';
import {
  getRequiredApiScopesForTool,
  getRequiredScopesForTool,
  getSupportedMcpScopes,
} from '../../../server/oauth/scopes.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getEditPrepFlowTool } from './editPrepFlow.js';
import { getInspectPrepFlowTool } from './inspectPrepFlow.js';
import { getPreparePrepFlowEditTool } from './preparePrepFlowEdit.js';
import { getValidatePrepCalculationTool } from './validatePrepCalculation.js';

const mocks = vi.hoisted(() => ({
  engine: vi.fn(),
  allowed: vi.fn(),
  download: vi.fn(),
  useRest: vi.fn(),
  config: {} as Config,
  flowReads: true,
}));
vi.mock('../../../config.js', async (original) => ({
  ...(await original<typeof import('../../../config.js')>()),
  getConfig: () => mocks.config,
}));
vi.mock('./engineClient.js', async (original) => ({
  ...(await original<typeof import('./engineClient.js')>()),
  runPrepEngine: mocks.engine,
}));
vi.mock('../resourceAccessChecker.js', () => ({
  resourceAccessChecker: { isFlowAllowed: mocks.allowed },
}));
vi.mock('../../../features/flowTools.js', () => ({
  isFlowReadToolsEnabled: async () => mocks.flowReads,
  isFlowWriteToolsEnabled: async () => false,
}));
vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: (args: unknown) => mocks.useRest(args),
}));
vi.mock('../../../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: async () => false }),
}));

describe('source-bound compact JSON workflow', () => {
  let api: typeof import('./workflow.js');
  const flowId = '11111111-1111-4111-8111-111111111111';
  const sha = 'b'.repeat(64);
  const emptyPerformance = {
    status: 'completed' as const,
    findingCount: 0,
    truncated: false,
    findings: [],
  };
  const unavailablePerformanceReport = {
    status: 'unavailable' as const,
    findingCount: 0,
    truncated: false,
    findings: [],
    unavailableReason: 'Static analysis unavailable.',
  };
  const trimFinding = {
    source: 'performance' as const,
    code: 'PREP_PERF_REPEATED_TRIM' as const,
    path: '/flow/nodes/input/expression',
    message: 'Nested TRIM calls are redundant in this expression.',
    action: 'Simplify only in a revalidated candidate.',
  };
  const performanceWithTrim = {
    ...emptyPerformance,
    findingCount: 1,
    findings: [trimFinding],
  };
  const matchingPreview =
    (response: Record<string, unknown>) =>
    async (_config: unknown, request: Record<string, unknown>) => ({
      ok: true,
      valid: true,
      ...response,
      previewId: request.previewId,
    });
  const mismatchedPreview =
    (response: Record<string, unknown>) =>
    async (_config: unknown, request: Record<string, unknown>) => {
      const requested = String(request.previewId);
      return {
        ok: true,
        valid: true,
        ...response,
        previewId: `${requested.slice(0, -1)}${requested.endsWith('0') ? '1' : '0'}`,
      };
    };
  const documentText =
    JSON.stringify({
      format: 'tableau-prep-flow/v1',
      namespace: '44444444-4444-4444-8444-444444444444',
      defaults: false,
      flow: {
        nodes: {
          input: {
            nodeType: '.v1.LoadCsv',
            name: 'Input',
            nextNodes: [{ nextNodeId: { $id: 'output' } }],
          },
          output: { nodeType: '.v1.WriteToHyper', name: 'Output' },
        },
        connections: {},
      },
      files: [],
    }) + '\n';
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.engine.mockReset();
    mocks.config = Object.assign(new Config(), {
      transport: 'stdio',
      prepAuthoring: { enabled: true, workspace: resolve('tmp') },
    });
    mocks.flowReads = true;
    mocks.allowed.mockResolvedValue({ allowed: true });
    mocks.download.mockResolvedValue(Buffer.from('native'));
    mocks.useRest.mockImplementation(async ({ callback }) =>
      callback({ siteId: flowId, flowsMethods: { downloadFlowContent: mocks.download } }),
    );
    mocks.engine.mockResolvedValue({
      ok: true,
      valid: true,
      document: documentText,
      projectSha256: 'a'.repeat(64),
      sourceSha256: 'c'.repeat(64),
    });
    api = await import('./workflow.js');
  });
  const extra = (): ReturnType<typeof getMockRequestHandlerExtra> => getMockRequestHandlerExtra();
  const prepare = async (source: Record<string, unknown> = { type: 'new' }): Promise<string> =>
    (await api.preparePrepEdit(z.object(api.prepareParams).parse({ source }), extra()))
      .sourceHandle;
  const args = (
    handle: string,
    overrides: Record<string, unknown> = {},
  ): z.infer<z.ZodObject<typeof api.generateParams>> =>
    z.object(api.generateParams).parse({
      sourceHandle: handle,
      document: documentText,
      format: 'tflx',
      target: 'cloud',
      performance: undefined,
      ...overrides,
    });
  const addRepeatedTrim = async (handle: string): Promise<void> => {
    await api.editPrepFlow(
      z.object(api.editParams).parse({
        sourceHandle: handle,
        node: 'input',
        expectedRevision: 0,
        operationsJson: JSON.stringify([
          { op: 'add', path: '/expression', value: 'TRIM(TRIM([Region]))' },
        ]),
      }),
      extra(),
    );
  };

  it('uses no Tableau request for new/local preparation and carries selected resources', async () => {
    await api.preparePrepEdit(
      z.object(api.prepareParams).parse({
        source: { type: 'local', path: 'flows/input.tflx' },
        resources: ['data/choices.json'],
      }),
      extra(),
    );
    expect(mocks.useRest).not.toHaveBeenCalled();
    expect(mocks.allowed).not.toHaveBeenCalled();
    expect(mocks.engine.mock.calls[0][1]).toMatchObject({
      operation: 'prepare',
      source: { type: 'local', path: 'flows/input.tflx' },
      resources: ['data/choices.json'],
    });
  });
  it('authorizes a published origin before the fixed native download', async () => {
    await prepare({ type: 'published', flowId });
    expect(mocks.allowed.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.download.mock.invocationCallOrder[0],
    );
    expect(mocks.download.mock.calls[0][0]).toMatchObject({ siteId: flowId, flowId });
    expect(mocks.engine.mock.calls[0][1].source).toEqual({
      type: 'download',
      base64: Buffer.from('native').toString('base64'),
    });
  });
  it('downloads nothing for a forbidden flow or disabled Prep reads', async () => {
    mocks.allowed.mockResolvedValue({ allowed: false, message: 'outside boundary' });
    await expect(prepare({ type: 'published', flowId })).rejects.toThrow();
    mocks.flowReads = false;
    await expect(prepare({ type: 'published', flowId })).rejects.toThrow('disabled');
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.engine).not.toHaveBeenCalled();
  });
  it('requires the exact successful preview for generation and returns official notices', async () => {
    const handle = await prepare();
    await expect(
      api.generatePrepFlow(args(handle, { mode: 'generate', expectedPreviewSha256: sha }), extra()),
    ).rejects.toThrow('successful preview');
    mocks.engine.mockImplementationOnce(
      matchingPreview({
        previewSha256: sha,
        summary: { hasScriptSteps: true, hasInputUnion: false, hasFileInputs: false },
      }),
    );
    const preview = await api.generatePrepFlow(args(handle), extra());
    const registeredPreviewId = String(mocks.engine.mock.lastCall?.[1].previewId);
    expect(preview.previewId).toBe(registeredPreviewId);
    expect(preview.compatibility?.publicationReadiness).toBe('unsupported');
    expect(mocks.engine.mock.lastCall?.[1]).toMatchObject({
      operation: 'preview',
      target: 'cloud',
    });
    const inspected = await api.inspectPrepFlow(
      z.object(api.inspectParams).parse({ sourceHandle: handle, view: 'summary' }),
      extra(),
    );
    expect(inspected.summary).toMatchObject({ hasScriptSteps: true });
    await expect(
      api.generatePrepFlow(
        args(handle, { mode: 'generate', expectedPreviewSha256: sha, target: 'builder' }),
        extra(),
      ),
    ).rejects.toThrow('current document, format and target');
    const rename = (value: string, expectedRevision: number): ReturnType<typeof api.editPrepFlow> =>
      api.editPrepFlow(
        z.object(api.editParams).parse({
          sourceHandle: handle,
          node: 'input',
          expectedRevision,
          operationsJson: JSON.stringify([{ op: 'replace', path: '/name', value }]),
        }),
        extra(),
      );
    await rename('Changed', 0);
    await expect(
      api.generatePrepFlow(args(handle, { mode: 'generate', expectedPreviewSha256: sha }), extra()),
    ).rejects.toThrow('current document');
    await rename('Input', 1);
    mocks.engine.mockResolvedValue({
      ok: true,
      valid: true,
      path: `.tableau-prep-mcp/${handle}/${registeredPreviewId}/generated.tflx`,
      sha256: sha,
      summary: { hasScriptSteps: false, hasInputUnion: true, hasFileInputs: true },
    });
    const generated = await api.generatePrepFlow(
      args(handle, { mode: 'generate', expectedPreviewSha256: sha }),
      extra(),
    );
    expect(mocks.engine.mock.calls.at(-1)?.[1]).toMatchObject({
      operation: 'generate',
      previewId: registeredPreviewId,
      previewSha256: sha,
    });
    expect(generated.compatibility?.notices.some((n) => n.code === 'CLOUD_FILE_REFRESH')).toBe(
      true,
    );
  });
  it('binds the supplied requirements to every preview and refuses an unconfirmed requirement report', async () => {
    const requirementsJson = JSON.stringify({
      'REQ-01': { assert: 'calculation', step: 'Tax included', expression: 'ROUND([Sales], 2)' },
    });
    const prepared = await api.preparePrepEdit(
      z.object(api.prepareParams).parse({ source: { type: 'new' }, requirementsJson }),
      extra(),
    );
    expect(prepared.requirementCount).toBe(1);
    expect(mocks.engine.mock.lastCall?.[1]).not.toHaveProperty('requirementsJson');

    const failedPreview = {
      ok: true,
      valid: false,
      requirementSummary: { total: 1, passed: 0, failed: 1, pending: 0 },
    };
    mocks.engine.mockResolvedValueOnce(failedPreview);
    await expect(api.generatePrepFlow(args(prepared.sourceHandle), extra())).resolves.toMatchObject(
      failedPreview,
    );
    expect(mocks.engine.mock.lastCall?.[1]).toMatchObject({
      operation: 'preview',
      requirementsJson,
    });
    await expect(
      api.generatePrepFlow(
        args(prepared.sourceHandle, { mode: 'generate', expectedPreviewSha256: sha }),
        extra(),
      ),
    ).rejects.toThrow('successful preview');

    mocks.engine.mockImplementationOnce(matchingPreview({ previewSha256: sha }));
    await expect(api.generatePrepFlow(args(prepared.sourceHandle), extra())).rejects.toThrow(
      'did not confirm the prepared Prep requirements',
    );
    mocks.engine.mockImplementationOnce(
      matchingPreview({
        previewSha256: sha,
        requirementSummary: { total: 1, passed: 1, failed: 0, pending: 0 },
      }),
    );
    await expect(api.generatePrepFlow(args(prepared.sourceHandle), extra())).resolves.toMatchObject(
      {
        valid: true,
        previewSha256: sha,
      },
    );
  });
  it('rejects malformed requirements before Tableau or the authoring worker is called', async () => {
    await expect(
      api.preparePrepEdit(
        z.object(api.prepareParams).parse({
          source: { type: 'published', flowId },
          requirementsJson: '{"x":{"assert":"join"}}',
        }),
        extra(),
      ),
    ).rejects.toThrow('Invalid Prep requirement');
    expect(mocks.useRest).not.toHaveBeenCalled();
    expect(mocks.engine).not.toHaveBeenCalled();
  });
  it('redacts the requirements content from prepare invocation arguments', async () => {
    const tool = getPreparePrepFlowEditTool(new WebMcpServer());
    const spy = vi.spyOn(tool, 'logAndExecute').mockResolvedValue({ content: [] });
    const callback = await Provider.from(tool.callback);
    await callback(
      {
        source: { type: 'new' },
        format: 'tflx',
        resources: [],
        requirementsJson: 'LOCAL_REQUIREMENTS',
      },
      extra(),
    );
    expect(spy.mock.calls[0][0].args.requirementsJson).toBe('[omitted from invocation logs]');
  });
  it('previews the server-side document without accepting a client document argument', async () => {
    const handle = await prepare();
    mocks.engine.mockImplementationOnce(matchingPreview({ previewSha256: sha }));
    await expect(api.generatePrepFlow(args(handle), extra())).resolves.toMatchObject({
      valid: true,
      previewSha256: sha,
    });
    expect(mocks.engine.mock.lastCall?.[1]).toMatchObject({
      operation: 'preview',
      document: documentText,
    });
    expect(mocks.engine.mock.lastCall?.[1]).not.toHaveProperty('includePerformance');
    expect(
      z.object(api.generateParams).safeParse({ ...args(handle), document: 'injected' }).success,
    ).toBe(true);
    expect(mocks.engine.mock.lastCall?.[1].document).toBe(documentText);
  });
  it('revalidates a narrow TRIM simplification on a copy without mutating or registering it', async () => {
    const handle = await prepare();
    await api.editPrepFlow(
      z.object(api.editParams).parse({
        sourceHandle: handle,
        node: 'input',
        expectedRevision: 0,
        operationsJson: JSON.stringify([
          { op: 'add', path: '/expression', value: 'TRIM(TRIM([Region]))' },
        ]),
      }),
      extra(),
    );
    const candidateSha = 'd'.repeat(64);
    mocks.engine
      .mockImplementationOnce(
        matchingPreview({
          previewSha256: sha,
          performance: performanceWithTrim,
        }),
      )
      .mockImplementationOnce(
        matchingPreview({
          previewSha256: candidateSha,
          performance: emptyPerformance,
        }),
      );
    const preview = await api.generatePrepFlow(args(handle, { performance: true }), extra());

    expect(mocks.engine).toHaveBeenCalledTimes(3);
    const baseRequest = mocks.engine.mock.calls[1][1];
    const candidateRequest = mocks.engine.mock.calls[2][1];
    expect(baseRequest).toMatchObject({
      operation: 'preview',
      includePerformance: true,
      target: 'cloud',
      format: 'tflx',
    });
    expect(candidateRequest).toMatchObject({
      operation: 'preview',
      includePerformance: true,
      target: 'cloud',
      format: 'tflx',
    });
    expect(String(baseRequest.document)).toContain('TRIM(TRIM([Region]))');
    expect(String(candidateRequest.document)).toContain('TRIM([Region])');
    expect(String(candidateRequest.document)).not.toContain('TRIM(TRIM([Region]))');
    expect(preview.performance).toMatchObject({
      before: { findingCount: 1 },
      candidate: {
        origin: 'automatic',
        valid: true,
        generationRegistered: false,
        after: { findingCount: 0 },
      },
      suggestion: {
        kind: 'simplify-repeated-trim',
        path: '/flow/nodes/input/expression',
      },
    });

    const inspected = await api.inspectPrepFlow(
      z.object(api.inspectParams).parse({ sourceHandle: handle, view: 'node', node: 'input' }),
      extra(),
    );
    expect(inspected.revision).toBe(1);
    expect(String(inspected.nodeJson)).toContain('TRIM(TRIM([Region]))');
    await expect(
      api.generatePrepFlow(
        args(handle, { mode: 'generate', expectedPreviewSha256: candidateSha }),
        extra(),
      ),
    ).rejects.toThrow('current document, format and target');
    expect(mocks.engine).toHaveBeenCalledTimes(3);

    const registeredPreviewId = String(baseRequest.previewId);
    mocks.engine.mockResolvedValueOnce({
      ok: true,
      valid: true,
      path: `.tableau-prep-mcp/${handle}/${registeredPreviewId}/generated.tflx`,
      sha256: sha,
    });
    await expect(
      api.generatePrepFlow(args(handle, { mode: 'generate', expectedPreviewSha256: sha }), extra()),
    ).resolves.toMatchObject({ valid: true, sha256: sha });
  });

  it('withholds an automatic TRIM suggestion when revalidation is blocked', async () => {
    const handle = await prepare();
    await api.editPrepFlow(
      z.object(api.editParams).parse({
        sourceHandle: handle,
        node: 'input',
        expectedRevision: 0,
        operationsJson: JSON.stringify([
          { op: 'add', path: '/expression', value: 'TRIM(TRIM([Region]))' },
        ]),
      }),
      extra(),
    );
    const blocked = {
      source: 'schema' as const,
      code: 'SCHEMA_TYPE' as const,
      path: '/flow/nodes/input/expression',
      message: 'Expected a supported expression.',
    };
    mocks.engine
      .mockImplementationOnce(
        matchingPreview({
          previewSha256: sha,
          performance: performanceWithTrim,
        }),
      )
      .mockResolvedValueOnce({
        ok: true,
        valid: false,
        errorCount: 1,
        diagnostics: [blocked],
        performance: performanceWithTrim,
      });
    const preview = await api.generatePrepFlow(args(handle, { performance: true }), extra());

    expect(mocks.engine).toHaveBeenCalledTimes(3);
    expect(preview.performance?.candidate).toMatchObject({
      origin: 'automatic',
      valid: false,
      errorCount: 1,
      blockedDiagnostics: [blocked],
    });
    expect(preview.performance?.suggestion).toBeUndefined();
  });

  it('skips automatic rewrite validation when suggestFixes is false', async () => {
    const handle = await prepare();
    await api.editPrepFlow(
      z.object(api.editParams).parse({
        sourceHandle: handle,
        node: 'input',
        expectedRevision: 0,
        operationsJson: JSON.stringify([
          { op: 'add', path: '/expression', value: 'TRIM(TRIM([Region]))' },
        ]),
      }),
      extra(),
    );
    mocks.engine.mockImplementationOnce(
      matchingPreview({
        previewSha256: sha,
        performance: performanceWithTrim,
      }),
    );
    const preview = await api.generatePrepFlow(
      args(handle, { performance: { suggestFixes: false } }),
      extra(),
    );

    expect(mocks.engine).toHaveBeenCalledTimes(2);
    expect(preview.performance?.before.findingCount).toBe(1);
    expect(preview.performance?.candidate).toBeUndefined();
    expect(preview.performance?.suggestion).toBeUndefined();
  });

  it.each([
    ['truncated', { ...performanceWithTrim, findingCount: 9, truncated: true }],
    ['unavailable', unavailablePerformanceReport],
  ])(
    'does not validate an automatic rewrite when original analysis is %s',
    async (_label, report) => {
      const handle = await prepare();
      await addRepeatedTrim(handle);
      mocks.engine.mockImplementationOnce(
        matchingPreview({ previewSha256: sha, performance: report }),
      );
      const preview = await api.generatePrepFlow(args(handle, { performance: true }), extra());

      expect(mocks.engine).toHaveBeenCalledTimes(2);
      expect(preview.performance?.candidate).toBeUndefined();
      expect(preview.performance?.suggestion).toBeUndefined();
    },
  );

  it.each([
    ['truncated', { ...emptyPerformance, findingCount: 9, truncated: true }],
    ['unavailable', unavailablePerformanceReport],
    ['still reporting the same path', performanceWithTrim],
    ['internally inconsistent', { ...emptyPerformance, findingCount: 1 }],
  ])(
    'withholds an automatic suggestion when revalidation analysis is %s',
    async (_label, report) => {
      const handle = await prepare();
      await addRepeatedTrim(handle);
      mocks.engine
        .mockImplementationOnce(
          matchingPreview({ previewSha256: sha, performance: performanceWithTrim }),
        )
        .mockImplementationOnce(
          matchingPreview({ previewSha256: 'd'.repeat(64), performance: report }),
        );
      const preview = await api.generatePrepFlow(args(handle, { performance: true }), extra());

      expect(mocks.engine).toHaveBeenCalledTimes(3);
      expect(preview.performance?.candidate).toMatchObject({ origin: 'automatic', valid: true });
      expect(preview.performance?.suggestion).toBeUndefined();
      expect(preview.performance?.suggestionUnavailableReason).toBe(
        'Automatic rewrite validation did not confirm complete post-change performance analysis, so no patch is suggested.',
      );
    },
  );

  it('allows an automatic suggestion when only another path still has repeated TRIM', async () => {
    const handle = await prepare();
    await api.editPrepFlow(
      z.object(api.editParams).parse({
        sourceHandle: handle,
        node: 'input',
        expectedRevision: 0,
        operationsJson: JSON.stringify([
          { op: 'add', path: '/expression', value: 'TRIM(TRIM([Region]))' },
          { op: 'add', path: '/otherExpression', value: 'TRIM(TRIM([Other]))' },
        ]),
      }),
      extra(),
    );
    const otherTrimFinding = {
      ...trimFinding,
      path: '/flow/nodes/input/otherExpression',
    };
    mocks.engine
      .mockImplementationOnce(
        matchingPreview({
          previewSha256: sha,
          performance: {
            ...emptyPerformance,
            findingCount: 2,
            findings: [trimFinding, otherTrimFinding],
          },
        }),
      )
      .mockImplementationOnce(
        matchingPreview({
          previewSha256: 'd'.repeat(64),
          performance: {
            ...emptyPerformance,
            findingCount: 1,
            findings: [otherTrimFinding],
          },
        }),
      );
    const preview = await api.generatePrepFlow(args(handle, { performance: true }), extra());

    expect(preview.performance?.suggestion).toMatchObject({
      kind: 'simplify-repeated-trim',
      path: '/flow/nodes/input/expression',
    });
  });

  it('does not patch a potentially truncated performance path', async () => {
    const handle = await prepare();
    const node = 'a'.repeat(1007);
    await api.editPrepFlow(
      z.object(api.editParams).parse({
        sourceHandle: handle,
        expectedRevision: 0,
        operationsJson: JSON.stringify([
          {
            op: 'add',
            path: `/flow/nodes/${node}`,
            value: {
              nodeType: '.v1.LoadCsv',
              name: 'Long',
              expr: 'TRIM(TRIM([Region]))',
            },
          },
        ]),
      }),
      extra(),
    );
    const truncatedPath = `/flow/nodes/${node}/expr`;
    expect(truncatedPath).toHaveLength(1024);
    mocks.engine.mockImplementationOnce(
      matchingPreview({
        previewSha256: sha,
        performance: {
          ...emptyPerformance,
          findingCount: 1,
          findings: [{ ...trimFinding, path: truncatedPath }],
        },
      }),
    );
    const preview = await api.generatePrepFlow(args(handle, { performance: true }), extra());

    expect(mocks.engine).toHaveBeenCalledTimes(2);
    expect(preview.performance?.candidate).toBeUndefined();
    expect(preview.performance?.suggestion).toBeUndefined();
  });

  it('does not register a valid preview with a mismatched preview ID', async () => {
    const handle = await prepare();
    mocks.engine.mockImplementationOnce(mismatchedPreview({ previewSha256: sha }));
    await expect(api.generatePrepFlow(args(handle), extra())).rejects.toThrow('requested preview');
    await expect(
      api.generatePrepFlow(args(handle, { mode: 'generate', expectedPreviewSha256: sha }), extra()),
    ).rejects.toThrow('successful preview');
    expect(mocks.engine).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['returns a mismatched preview ID', 'mismatch'],
    ['fails', 'failure'],
    ['reports a contradictory success', 'contradictory'],
  ] as const)(
    'keeps the original preview usable when automatic validation %s',
    async (_label, outcome) => {
      const handle = await prepare();
      await addRepeatedTrim(handle);
      const candidateSha = 'd'.repeat(64);
      const candidateValidation =
        outcome === 'failure'
          ? async () => {
              throw new Error('private worker detail');
            }
          : outcome === 'contradictory'
            ? matchingPreview({
                previewSha256: candidateSha,
                performance: emptyPerformance,
                errorCount: 1,
              })
            : mismatchedPreview({ previewSha256: candidateSha, performance: emptyPerformance });
      mocks.engine
        .mockImplementationOnce(
          matchingPreview({ previewSha256: sha, performance: performanceWithTrim }),
        )
        .mockImplementationOnce(candidateValidation);
      const preview = await api.generatePrepFlow(args(handle, { performance: true }), extra());

      expect(mocks.engine).toHaveBeenCalledTimes(3);
      expect(preview).toMatchObject({ valid: true, previewSha256: sha });
      expect(preview.performance?.candidate).toBeUndefined();
      expect(preview.performance?.suggestion).toBeUndefined();
      expect(preview.performance?.suggestionUnavailableReason).toBe(
        'Automatic rewrite validation could not be completed; the original preview remains usable.',
      );
      expect(preview.performance?.suggestionUnavailableReason).not.toContain(
        'private worker detail',
      );
      await expect(
        api.generatePrepFlow(
          args(handle, { mode: 'generate', expectedPreviewSha256: candidateSha }),
          extra(),
        ),
      ).rejects.toThrow('current document, format and target');
      expect(mocks.engine).toHaveBeenCalledTimes(3);

      const registeredPreviewId = String(preview.previewId);
      mocks.engine.mockResolvedValueOnce({
        ok: true,
        valid: true,
        path: `.tableau-prep-mcp/${handle}/${registeredPreviewId}/generated.tflx`,
        sha256: sha,
      });
      await expect(
        api.generatePrepFlow(
          args(handle, { mode: 'generate', expectedPreviewSha256: sha }),
          extra(),
        ),
      ).resolves.toMatchObject({ valid: true, sha256: sha });
    },
  );

  it('propagates abort during automatic rewrite validation', async () => {
    const handle = await prepare();
    await addRepeatedTrim(handle);
    const controller = new AbortController();
    const abortError = new Error('operation aborted');
    mocks.engine
      .mockImplementationOnce(
        matchingPreview({ previewSha256: sha, performance: performanceWithTrim }),
      )
      .mockImplementationOnce(async () => {
        controller.abort(abortError);
        throw new Error('private worker detail');
      });

    await expect(
      api.generatePrepFlow(
        args(handle, { performance: true }),
        getMockRequestHandlerExtra({ signal: controller.signal }),
      ),
    ).rejects.toBe(abortError);
  });

  it('validates a revision-checked candidate patch under identical settings and reports blocked diagnostics', async () => {
    const requirementsJson = JSON.stringify({
      output: { assert: 'node', step: 'Output', checks: [{ path: '/name', op: 'exists' }] },
    });
    const { sourceHandle: handle } = await api.preparePrepEdit(
      z.object(api.prepareParams).parse({ source: { type: 'new' }, requirementsJson }),
      extra(),
    );
    const blocked = {
      source: 'requirement' as const,
      code: 'REQUIREMENT_FAILED' as const,
      path: '/flow/nodes/output/name',
      message: 'Match the required value.',
      requirementId: 'output',
    };
    const candidateAfter = { ...emptyPerformance, findingCount: 0 };
    mocks.engine
      .mockImplementationOnce(
        matchingPreview({
          previewSha256: sha,
          requirementSummary: { total: 1, passed: 1, failed: 0, pending: 0 },
          performance: emptyPerformance,
        }),
      )
      .mockResolvedValueOnce({
        ok: true,
        valid: false,
        errorCount: 1,
        diagnostics: [blocked],
        requirementSummary: { total: 1, passed: 0, failed: 1, pending: 0 },
        performance: candidateAfter,
      });
    const result = await api.generatePrepFlow(
      args(handle, {
        performance: {
          candidatePatchJson: JSON.stringify([
            { op: 'replace', path: '/flow/nodes/input/name', value: 'Candidate input' },
          ]),
          candidateExpectedRevision: 0,
          suggestFixes: true,
        },
      }),
      extra(),
    );

    expect(result.performance?.before).toEqual(emptyPerformance);
    expect(result.performance?.candidate).toMatchObject({
      origin: 'provided',
      valid: false,
      errorCount: 1,
      generationRegistered: false,
      after: candidateAfter,
      blockedDiagnostics: [blocked],
      requirementSummary: { total: 1, passed: 0, failed: 1, pending: 0 },
    });
    const candidateRequest = mocks.engine.mock.calls[2][1];
    expect(candidateRequest).toMatchObject({
      operation: 'preview',
      includePerformance: true,
      target: 'cloud',
      format: 'tflx',
      requirementsJson,
    });
    expect(String(candidateRequest.document)).toContain('Candidate input');
    const current = await api.inspectPrepFlow(
      z.object(api.inspectParams).parse({ sourceHandle: handle, view: 'node', node: 'input' }),
      extra(),
    );
    expect(current.revision).toBe(0);
    expect(String(current.nodeJson)).toContain('"name":"Input"');
  });

  it('rejects static performance analysis outside preview mode before another worker call', async () => {
    const handle = await prepare();
    await expect(
      api.generatePrepFlow(
        args(handle, { mode: 'generate', performance: true, expectedPreviewSha256: sha }),
        extra(),
      ),
    ).rejects.toThrow('only in preview mode');
    expect(mocks.engine).toHaveBeenCalledOnce();
  });

  it('rejects a candidate patch against a stale revision before another preview', async () => {
    const handle = await prepare();
    await expect(
      api.generatePrepFlow(
        args(handle, {
          performance: {
            candidatePatchJson: JSON.stringify([
              { op: 'replace', path: '/flow/nodes/input/name', value: 'Candidate input' },
            ]),
            candidateExpectedRevision: 99,
            suggestFixes: true,
          },
        }),
        extra(),
      ),
    ).rejects.toThrow('revision 0, not 99');
    expect(mocks.engine).toHaveBeenCalledOnce();
  });

  it('checks the published boundary again before processing a saved handle', async () => {
    const handle = await prepare({ type: 'published', flowId });
    mocks.allowed.mockResolvedValue({ allowed: false, message: 'boundary changed' });
    await expect(api.generatePrepFlow(args(handle), extra())).rejects.toThrow();
    expect(mocks.engine).toHaveBeenCalledOnce();
  });
  it('rejects HTTP and opt-out callbacks before engine or Tableau calls', async () => {
    mocks.config.transport = 'http';
    await expect(prepare()).rejects.toThrow('opt-in stdio');
    mocks.config.transport = 'stdio';
    mocks.config.prepAuthoring.enabled = false;
    await expect(prepare()).rejects.toThrow('opt-in stdio');
    expect(mocks.useRest).not.toHaveBeenCalled();
    expect(mocks.engine).not.toHaveBeenCalled();
  });
  it('rejects unknown handles and invalid previews rather than inventing a candidate', async () => {
    await expect(api.generatePrepFlow(args(flowId), extra())).rejects.toThrow('unavailable');
    const handle = await prepare();
    mocks.engine.mockResolvedValue({ ok: true, valid: false, errorCount: 1 });
    const result = await api.generatePrepFlow(args(handle), extra());
    expect(result.compatibility).toBeUndefined();
    await expect(
      api.generatePrepFlow(args(handle, { mode: 'generate', expectedPreviewSha256: sha }), extra()),
    ).rejects.toThrow('successful preview');
  });
  it('expires handles and bounds even identical preview attempts', async () => {
    const handle = await prepare();
    mocks.engine.mockImplementation(matchingPreview({ previewSha256: sha }));
    for (let i = 0; i < 10; i++) await api.generatePrepFlow(args(handle), extra());
    await expect(api.generatePrepFlow(args(handle), extra())).rejects.toThrow('preview limit');
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000);
    try {
      await expect(api.generatePrepFlow(args(handle), extra())).rejects.toThrow('expired');
    } finally {
      now.mockRestore();
    }
  });
  it('admits only one operation at a time and releases its guard after completion', async () => {
    let release: (value: unknown) => void = () => {};
    mocks.engine.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const pending = prepare();
    await expect(prepare()).rejects.toThrow('operation is active');
    release({ ok: true, valid: true, document: documentText, projectSha256: 'a'.repeat(64) });
    await pending;
    mocks.engine.mockResolvedValue({
      ok: true,
      valid: true,
      document: documentText,
      projectSha256: 'a'.repeat(64),
    });
    await expect(prepare()).resolves.toBeDefined();
  });
  it('redacts patch content from edit invocation arguments', async () => {
    const tool = getEditPrepFlowTool(new WebMcpServer());
    const spy = vi.spyOn(tool, 'logAndExecute').mockResolvedValue({ content: [] });
    const callback = await Provider.from(tool.callback);
    await callback(
      {
        sourceHandle: flowId,
        node: 'input',
        operationsJson: 'PRIVATE_PATCH',
        expectedRevision: 0,
      },
      extra(),
    );
    expect(spy.mock.calls[0][0].args.operationsJson).toBe('[omitted from invocation logs]');
  });
  it('inspects summary, nodes, one node, impact and requirements without returning the document by default', async () => {
    const requirementsJson = JSON.stringify({
      output: { assert: 'node', step: 'Output', checks: [{ path: '/name', op: 'exists' }] },
    });
    const { sourceHandle } = await api.preparePrepEdit(
      z.object(api.prepareParams).parse({ source: { type: 'new' }, requirementsJson }),
      extra(),
    );
    const inspectArgs = (
      overrides: Record<string, unknown>,
    ): z.infer<z.ZodObject<typeof api.inspectParams>> =>
      z.object(api.inspectParams).parse({ sourceHandle, ...overrides });
    const summary = await api.inspectPrepFlow(inspectArgs({ view: 'summary' }), extra());
    expect(summary).toMatchObject({
      revision: 0,
      overview: { nodeCount: 2, edgeCount: 1, displaySettingsExternalized: false },
    });
    expect(summary).not.toHaveProperty('document');
    const nodes = await api.inspectPrepFlow(inspectArgs({ view: 'nodes' }), extra());
    expect(nodes).toMatchObject({
      nodes: [
        { key: 'input', nextNodes: ['output'] },
        { key: 'output', incomingNodes: ['input'] },
      ],
    });
    const node = await api.inspectPrepFlow(inspectArgs({ view: 'node', node: 'input' }), extra());
    expect(String(node.nodeJson)).toContain('"name":"Input"');
    const impact = await api.inspectPrepFlow(
      inspectArgs({ view: 'impact', node: 'input', direction: 'downstream' }),
      extra(),
    );
    expect(impact).toMatchObject({ nodes: [{ key: 'input' }, { key: 'output' }] });
    const requirements = await api.inspectPrepFlow(inspectArgs({ view: 'requirements' }), extra());
    expect(requirements).toMatchObject({ requirementCount: 1, requirements: [{ id: 'output' }] });
    const full = await api.inspectPrepFlow(inspectArgs({ view: 'document' }), extra());
    expect(full.document).toBe(documentText);
  });
  it('applies node-relative JSON patches with optimistic revision checks', async () => {
    const handle = await prepare();
    const editArgs = (
      overrides: Record<string, unknown>,
    ): z.infer<z.ZodObject<typeof api.editParams>> =>
      z.object(api.editParams).parse({ sourceHandle: handle, ...overrides });
    await expect(
      api.editPrepFlow(
        editArgs({
          node: 'input',
          expectedRevision: 99,
          operationsJson: JSON.stringify([{ op: 'replace', path: '/name', value: 'Changed' }]),
        }),
        extra(),
      ),
    ).rejects.toThrow('revision 0');
    const edited = await api.editPrepFlow(
      editArgs({
        node: 'input',
        expectedRevision: 0,
        operationsJson: JSON.stringify([
          { op: 'test', path: '/name', value: 'Input' },
          { op: 'replace', path: '/name', value: 'Changed' },
          { op: 'add', path: '/description', value: 'partial edit' },
        ]),
      }),
      extra(),
    );
    expect(edited).toMatchObject({
      applied: 3,
      revision: 1,
      affectedNodes: ['input'],
      affectedPaths: [
        '/flow/nodes/input/name',
        '/flow/nodes/input/name',
        '/flow/nodes/input/description',
      ],
    });
    const inspected = await api.inspectPrepFlow(
      z.object(api.inspectParams).parse({ sourceHandle: handle, view: 'node', node: 'input' }),
      extra(),
    );
    expect(String(inspected.nodeJson)).toContain('"name":"Changed"');
    expect(String(inspected.nodeJson)).toContain('"description":"partial edit"');
    await expect(
      api.editPrepFlow(
        editArgs({
          operationsJson: JSON.stringify([{ op: 'remove', path: '/flow/nodes/missing' }]),
        }),
        extra(),
      ),
    ).rejects.toThrow('does not exist');
  });
  it('includes opt-in performance findings in compact success output', async () => {
    const handle = await prepare();
    const { getGeneratePrepFlowTool: getGenerate } = await import('./generatePrepFlow.js');
    const callback = await Provider.from(getGenerate(new WebMcpServer()).callback);
    mocks.engine.mockImplementationOnce(
      matchingPreview({
        previewSha256: sha,
        performance: performanceWithTrim,
      }),
    );
    const preview = await callback(
      {
        ...args(handle, { performance: true }),
        performance: true,
        expectedPreviewSha256: undefined,
      },
      extra(),
    );
    expect(preview.content).toEqual([
      { type: 'text', text: 'Prep preview passed. Static performance findings: 1.' },
    ]);
    expect(preview.structuredContent).toMatchObject({
      valid: true,
      performance: { before: { findingCount: 1, findings: [trimFinding] } },
    });
  });

  it('redacts candidate patch content from generate invocation arguments', async () => {
    const { getGeneratePrepFlowTool: getGenerate } = await import('./generatePrepFlow.js');
    const tool = getGenerate(new WebMcpServer());
    const spy = vi.spyOn(tool, 'logAndExecute').mockResolvedValue({ content: [] });
    const callback = await Provider.from(tool.callback);
    await callback(
      {
        ...args(flowId, {
          performance: {
            candidatePatchJson: 'PRIVATE_CANDIDATE_PATCH',
            candidateExpectedRevision: 0,
            suggestFixes: false,
          },
        }),
        performance: {
          candidatePatchJson: 'PRIVATE_CANDIDATE_PATCH',
          candidateExpectedRevision: 0,
          suggestFixes: false,
        },
        expectedPreviewSha256: undefined,
      },
      extra(),
    );
    expect(spy.mock.calls[0][0].args.performance).toMatchObject({
      candidatePatchJson: '[omitted from invocation logs]',
      candidateExpectedRevision: 0,
    });
  });

  it('displays one success line and passes the compact preview hash through to generation', async () => {
    const handle = await prepare();
    const { getGeneratePrepFlowTool: getGenerate } = await import('./generatePrepFlow.js');
    const callback = await Provider.from(getGenerate(new WebMcpServer()).callback);
    mocks.engine.mockImplementationOnce(
      matchingPreview({
        previewSha256: sha,
        summary: { hasScriptSteps: false, hasFileInputs: false, hasInputUnion: false },
      }),
    );
    const preview = await callback(
      { ...args(handle), performance: undefined, expectedPreviewSha256: undefined },
      extra(),
    );
    expect(preview.content).toEqual([{ type: 'text', text: 'Prep preview passed.' }]);
    expect(preview.structuredContent).toMatchObject({ valid: true, previewSha256: sha });
    const registeredPreviewId = String(mocks.engine.mock.lastCall?.[1].previewId);
    mocks.engine.mockResolvedValueOnce({
      ok: true,
      valid: true,
      path: `.tableau-prep-mcp/${handle}/${registeredPreviewId}/generated.tflx`,
      sha256: sha,
    });
    const result = await callback(
      {
        ...args(handle, { mode: 'generate' }),
        performance: undefined,
        expectedPreviewSha256: String(preview.structuredContent?.previewSha256),
      },
      extra(),
    );
    expect(result.isError).toBe(false);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('generated.tflx'),
    });
  });
  it('shows one line per compact issue and provides the detailed and legacy formats on request', async () => {
    const handle = await prepare();
    const { getGeneratePrepFlowTool: getGenerate } = await import('./generatePrepFlow.js');
    const callback = await Provider.from(getGenerate(new WebMcpServer()).callback);
    const diagnostics = [
      { source: 'schema', code: 'SCHEMA_TYPE', path: '/defaults', message: 'Expected boolean.' },
    ];
    const compact = { valid: false, errorCount: 1, diagnostics };
    mocks.engine.mockResolvedValueOnce({ ok: true, ...compact });
    const error = await callback(
      { ...args(handle), performance: undefined, expectedPreviewSha256: undefined },
      extra(),
    );
    expect(error.content).toEqual([
      { type: 'text', text: 'Prep preview failed (1).\n/defaults — Expected boolean.' },
    ]);
    expect(error.structuredContent).toMatchObject({
      valid: false,
      errorCount: 1,
      revision: 0,
      documentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(mocks.engine.mock.lastCall?.[1]).toMatchObject({ responseFormat: 'compact' });

    mocks.engine.mockResolvedValueOnce({ ok: true, ...compact });
    const detailed = await callback(
      {
        ...args(handle, { responseFormat: 'detailed' }),
        performance: undefined,
        expectedPreviewSha256: undefined,
      },
      extra(),
    );
    const detailedText = detailed.content[0];
    expect(detailedText.type).toBe('text');
    expect(JSON.parse(String(detailedText.type === 'text' ? detailedText.text : ''))).toMatchObject(
      {
        ...compact,
        revision: 0,
        documentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    );
    expect(detailed.structuredContent).toBeUndefined();
    expect(mocks.engine.mock.lastCall?.[1]).toMatchObject({ responseFormat: 'compact' });

    const legacy = { ok: true, valid: false, errorCount: 1, errors: ['$.defaults'] };
    mocks.engine.mockResolvedValueOnce(legacy);
    const legacyResult = await callback(
      {
        ...args(handle, { responseFormat: 'legacy' }),
        performance: undefined,
        expectedPreviewSha256: undefined,
      },
      extra(),
    );
    const legacyText = legacyResult.content[0];
    expect(legacyText.type).toBe('text');
    expect(JSON.parse(String(legacyText.type === 'text' ? legacyText.text : ''))).toMatchObject({
      ...legacy,
      revision: 0,
      documentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(mocks.engine.mock.lastCall?.[1]).toMatchObject({ responseFormat: 'legacy' });
  });
  it('reports the total and shows only three distinct issue lines, including a syntax location', async () => {
    const handle = await prepare();
    const { getGeneratePrepFlowTool: getGenerate } = await import('./generatePrepFlow.js');
    const callback = await Provider.from(getGenerate(new WebMcpServer()).callback);
    const schema = {
      source: 'schema',
      code: 'SCHEMA_TYPE',
      path: '/flow/nodes/a\nb/serialize',
      message: 'Expected boolean.',
    };
    const point = { line: 1, character: 4 };
    mocks.engine.mockResolvedValueOnce({
      ok: true,
      valid: false,
      errorCount: 8,
      diagnostics: [
        schema,
        schema,
        {
          source: 'schema',
          code: 'JSON_STRUCTURE',
          path: '',
          message: 'Check JSON.',
          range: { start: point, end: point },
        },
        {
          source: 'requirement',
          code: 'REQUIREMENT_FAILED',
          path: '/flow/nodes/output/hyperOutputFile',
          message: 'Match the required value.',
          requirementId: 'output_name',
        },
        {
          source: 'expression',
          code: 'PREP_CALC_SYNTAX',
          path: '/flow/nodes/calc/expression',
          message: 'Expected a formula.',
        },
      ],
    });
    const error = await callback(
      { ...args(handle), performance: undefined, expectedPreviewSha256: undefined },
      extra(),
    );
    expect(error.content).toEqual([
      {
        type: 'text',
        text: [
          'Prep preview failed (3 of 8 shown).',
          '/flow/nodes/a\\u000ab/serialize — Expected boolean.',
          'JSON 2:5 — Check JSON.',
          '/flow/nodes/output/hyperOutputFile — Match the required value. (output_name)',
        ].join('\n'),
      },
    ]);
    expect(error.structuredContent).toMatchObject({
      valid: false,
      errorCount: 8,
      revision: 0,
      documentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });
  it('returns JSON errors before the bound requirements can be checked', async () => {
    const requirementsJson = JSON.stringify({
      output: {
        assert: 'node',
        step: 'Result',
        checks: [{ path: '/hyperOutputFile', op: 'exists' }],
      },
    });
    const { sourceHandle } = await api.preparePrepEdit(
      z.object(api.prepareParams).parse({ source: { type: 'new' }, requirementsJson }),
      extra(),
    );
    const invalid = {
      ok: true,
      valid: false,
      errorCount: 1,
      diagnostics: [
        {
          source: 'schema',
          code: 'JSON_STRUCTURE',
          path: '',
          message: 'Check the JSON structure.',
        },
      ],
    };
    mocks.engine.mockResolvedValueOnce(invalid);
    await expect(api.generatePrepFlow(args(sourceHandle), extra())).resolves.toMatchObject(invalid);
    await expect(
      api.generatePrepFlow(
        args(sourceHandle, { mode: 'generate', expectedPreviewSha256: sha }),
        extra(),
      ),
    ).rejects.toThrow('successful preview');
  });
  it('aligns optional registration and MCP/API scope exposure', async () => {
    expect(getRequiredScopesForTool('prepare-prep-flow-edit')).toEqual(['tableau:mcp:prep:author']);
    expect(getRequiredApiScopesForTool('prepare-prep-flow-edit')).toContain(
      'tableau:flows:download',
    );
    expect(await getSupportedMcpScopes()).toContain('tableau:mcp:prep:author');
    expect(getRequiredScopesForTool('inspect-prep-flow')).toEqual(['tableau:mcp:prep:author']);
    expect(getRequiredScopesForTool('edit-prep-flow')).toEqual(['tableau:mcp:prep:author']);
    const prepareTool = getPreparePrepFlowEditTool(new WebMcpServer());
    const inspectTool = getInspectPrepFlowTool(new WebMcpServer());
    const editTool = getEditPrepFlowTool(new WebMcpServer());
    const calculationTool = getValidatePrepCalculationTool(new WebMcpServer());
    expect(await Provider.from(prepareTool.disabled)).toBe(false);
    expect(await Provider.from(inspectTool.disabled)).toBe(false);
    expect(await Provider.from(editTool.disabled)).toBe(false);
    expect(await Provider.from(calculationTool.disabled)).toBe(false);
    expect(getRequiredScopesForTool('validate-prep-calculation')).toEqual([
      'tableau:mcp:prep:author',
    ]);
    expect([...getRequiredApiScopesForTool('validate-prep-calculation')]).toEqual([]);
    mocks.config.transport = 'http';
    expect(await Provider.from(prepareTool.disabled)).toBe(true);
    expect(await Provider.from(calculationTool.disabled)).toBe(true);
    expect(await getSupportedMcpScopes()).not.toContain('tableau:mcp:prep:author');
  });
  it('returns structured LSP results for calculations and completion without making Tableau requests', async () => {
    const tool = getValidatePrepCalculationTool(new WebMcpServer());
    const callback = await Provider.from(tool.callback);
    const diagnostic = await callback(
      { expression: "DATEPARTT('year', [Day])", prefix: undefined },
      extra(),
    );
    expect(diagnostic.structuredContent).toMatchObject({
      valid: false,
      diagnostics: [{ code: 'PREP_CALC_FUNCTION' }],
    });
    const completion = await callback({ expression: undefined, prefix: 'datep' }, extra());
    expect(completion.structuredContent).toMatchObject({
      completion: {
        items: [
          { label: 'DATEPARSE', kind: 3 },
          { label: 'DATEPART', kind: 3, data: { minArgs: 2, maxArgs: 3 } },
        ],
      },
    });
    expect(mocks.useRest).not.toHaveBeenCalled();
    expect(mocks.engine).not.toHaveBeenCalled();
  });
  it('rejects Passthrough authentication in the standalone calculation callback', async () => {
    const tool = getValidatePrepCalculationTool(new WebMcpServer());
    const callback = await Provider.from(tool.callback);
    const result = await callback(
      { expression: '1 + 1', prefix: undefined },
      getMockRequestHandlerExtra({
        tableauAuthInfo: {
          type: 'Passthrough',
          username: 'test-user',
          userId: 'test-user-id',
          server: 'https://example.test',
          siteId: 'test-site-id',
          siteName: 'test-site',
          raw: 'mock-token',
        },
      }),
    );
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('Passthrough authentication') }],
    });
  });
  it('redacts calculation text from invocation arguments', async () => {
    const tool = getValidatePrepCalculationTool(new WebMcpServer());
    const spy = vi.spyOn(tool, 'logAndExecute').mockResolvedValue({ content: [] });
    await (
      await Provider.from(tool.callback)
    )({ expression: 'PRIVATE_EXPRESSION', prefix: undefined }, extra());
    expect(spy.mock.calls[0][0].args.expression).toBe('[omitted from invocation logs]');
  });
});
