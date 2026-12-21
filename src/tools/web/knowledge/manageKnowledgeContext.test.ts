import { CallToolResult } from '@modelcontextprotocol/server';

import { useRestApi } from '../../../restApiInstance.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { PICK_GRAPH_RULE, SILENT_GRAPH_RULE } from './knowledgeGraphIdRequired.js';
import {
  advertisedInputSchema,
  advertisedSchemaApartFromGraphId,
} from './knowledgeSchemaTestUtils.js';
import { getManageKnowledgeContextTool, validateArgs } from './manageKnowledgeContext.js';

const mocks = vi.hoisted(() => ({
  isFeatureEnabled: vi.fn(),
  listSemanticStatements: vi.fn(),
  getKnowledgeNode: vi.fn(),
  createSemanticStatements: vi.fn(),
  updateSemanticStatements: vi.fn(),
  deleteSemanticStatements: vi.fn(),
}));

vi.mock('../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({ isFeatureEnabled: mocks.isFeatureEnabled })),
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: vi.fn().mockImplementation(async ({ callback }) =>
    callback({
      knowledgeMethods: mocks,
    }),
  ),
}));

const context = (statements = ['AOV = revenue / orders']): Record<string, unknown> => ({
  id: 'ctx-1',
  type: 'SEMANTIC_CONTEXT',
  name: 'Revenue rules',
  target_node_id: null,
  properties: {
    statements: statements.map((statement, index) => ({ id: `s-${index}`, statement })),
    is_global: true,
    kind: 'statement',
    source: 'mcp',
    updated_at: '2026-01-01T00:00:00Z',
  },
});

describe('manageKnowledgeContextTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isFeatureEnabled.mockImplementation(
      async (name: string) => name !== 'knowledge-graph-id-required',
    );
    mocks.listSemanticStatements.mockResolvedValue([]);
    mocks.getKnowledgeNode.mockResolvedValue({ id: 'ctx-1', type: 'SEMANTIC_CONTEXT' });
    mocks.createSemanticStatements.mockResolvedValue(context());
    mocks.updateSemanticStatements.mockResolvedValue(context(['Updated definition']));
    mocks.deleteSemanticStatements.mockResolvedValue(undefined);
  });

  it.each([
    [false, false, true],
    [false, true, true],
    [true, false, true],
    [true, true, false],
  ])('requires both Knowledge flags (read=%s, write=%s)', async (read, write, disabled) => {
    mocks.isFeatureEnabled.mockImplementation(async (name: string) =>
      name === 'knowledge-tools' ? read : name === 'knowledge-write-tools' && write,
    );

    expect(await Provider.from(getTool().disabled)).toBe(disabled);
  });

  it.each(
    [undefined, 'false', 'true'].flatMap((readEnv) =>
      [false, true].flatMap((readFlag) =>
        [undefined, 'false', 'true'].flatMap((writeEnv) =>
          [false, true].map((writeFlag) => ({ readEnv, readFlag, writeEnv, writeFlag })),
        ),
      ),
    ),
  )(
    'requires both resolved Knowledge settings (read env=$readEnv, read FF=$readFlag, write env=$writeEnv, write FF=$writeFlag)',
    async ({ readEnv, readFlag, writeEnv, writeFlag }) => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', readEnv);
      vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', writeEnv);
      mocks.isFeatureEnabled.mockImplementation(
        async (name: string) =>
          (name === 'knowledge-tools' && readFlag) ||
          (name === 'knowledge-write-tools' && writeFlag),
      );

      const readEnabled = readEnv === undefined ? readFlag : readEnv === 'true';
      const writeEnabled = writeEnv === undefined ? writeFlag : writeEnv === 'true';
      expect(await Provider.from(getTool().disabled)).toBe(!(readEnabled && writeEnabled));
    },
  );

  it('blocks writes at call time when KNOWLEDGE_WRITE_TOOLS_ENABLED is false even if the flag is on', async () => {
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'false');

    const result = await (
      await Provider.from(getTool().callback)
    )({ action: 'delete', contextId: 'ctx-1' } as never, getMockRequestHandlerExtra());

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Knowledge write tools are disabled.');
    expect(useRestApi).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'create', statements: [{ statement: 'AOV = revenue / orders' }], isGlobal: true },
    { action: 'update', contextId: 'ctx-1', statements: [{ statement: 'Updated definition' }] },
    { action: 'delete', contextId: 'ctx-1' },
  ])('blocks $action after the write flag is turned off', async (args) => {
    const tool = getTool();
    expect(await Provider.from(tool.disabled)).toBe(false);
    mocks.isFeatureEnabled.mockImplementation(async (name: string) => name === 'knowledge-tools');

    const result = await (
      await Provider.from(tool.callback)
    )(args as never, getMockRequestHandlerExtra());

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Knowledge write tools are disabled.');
    expect(useRestApi).not.toHaveBeenCalled();
  });

  it('advertises a non-empty inputSchema carrying the action enum', async () => {
    // Reproduces the MCP SDK's own schema-advertisement conversion (see
    // knowledgeSchemaTestUtils.ts). A z.discriminatedUnion (this tool's schema before the fix)
    // converts to `{"type":"object","properties":{}}` because it has no top-level `.shape`; the
    // flat raw shape this tool now uses does not have that problem.
    const paramsSchema = await Provider.from(getTool().paramsSchema);
    const jsonSchema = advertisedInputSchema(paramsSchema);
    const properties = jsonSchema.properties as Record<string, { enum?: unknown }> | undefined;

    expect(properties).toBeTruthy();
    expect(Object.keys(properties ?? {}).length).toBeGreaterThan(0);
    expect(properties?.action?.enum).toEqual(['create', 'update', 'delete']);
  });

  it('enforces the one-to-100 statement array bound at the schema level', async () => {
    const objectSchema = await Provider.from(getTool().paramsSchema);

    expect(
      objectSchema.safeParse({ action: 'create', statements: [], isGlobal: true }).success,
    ).toBe(false);
    expect(
      objectSchema.safeParse({
        action: 'create',
        statements: [{ statement: 'AOV = revenue / orders' }],
        isGlobal: true,
      }).success,
    ).toBe(true);
  });

  it('rejects params irrelevant to, or missing for, the chosen mutation action', () => {
    expect(validateArgs({ action: 'delete', contextId: 'ctx-1' })).toBeNull();
    expect(validateArgs({ action: 'delete' })).toMatch(
      /contextId is required when action is "delete"/,
    );
    expect(
      validateArgs({ action: 'delete', contextId: 'ctx-1', statements: [{ statement: 'x' }] }),
    ).toMatch(/statements is not used when action is "delete"/);
    expect(
      validateArgs({
        action: 'create',
        statements: [{ statement: 'AOV = revenue / orders' }],
        isGlobal: true,
      }),
    ).toBeNull();
  });

  it('uses mutation annotations and requires the Knowledge write and read scopes', async () => {
    const tool = getTool();

    expect(tool.name).toBe('manage-knowledge-context');
    expect(tool.minRequiredRole).toBe(SiteRole.CREATOR);
    expect(tool.registrationConditions).toEqual(['RequiresKnowledge']);
    expect(await Provider.from(tool.annotations)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });

    await getResult({
      action: 'create',
      statements: [{ statement: 'AOV = revenue / orders' }],
      isGlobal: true,
    });
    expect(vi.mocked(useRestApi)).toHaveBeenCalledWith(
      expect.objectContaining({
        jwtScopes: ['tableau:knowledge:write', 'tableau:knowledge:read'],
      }),
    );
  });

  it('creates a global customer-governed context', async () => {
    const statements = [{ statement: 'AOV = revenue / orders' }];

    const out = payload(
      await getResult({ action: 'create', statements, isGlobal: true, name: 'AOV' }),
    );

    expect(mocks.createSemanticStatements).toHaveBeenCalledWith({
      graphId: undefined,
      statements,
      targetNodeId: undefined,
      isGlobal: true,
      name: 'AOV',
    });
    expect(out.context.id).toBe('ctx-1');
  });

  it('updates a context by exact contextId', async () => {
    const statements = [{ id: 's-0', statement: 'Updated definition' }];

    await getResult({ action: 'update', contextId: 'ctx-1', statements });

    expect(mocks.updateSemanticStatements).toHaveBeenCalledWith({
      graphId: undefined,
      contextId: 'ctx-1',
      statements,
      targetNodeId: undefined,
      isGlobal: undefined,
      name: undefined,
    });
  });

  it('rejects create without statements', async () => {
    const result = await getResult({ action: 'create', isGlobal: true });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('statements is required when action is "create"');
    expect(mocks.createSemanticStatements).not.toHaveBeenCalled();
  });

  it('does not create a statement that already exists in the same scope', async () => {
    mocks.listSemanticStatements.mockResolvedValue([context()]);

    const out = payload(
      await getResult({
        action: 'create',
        isGlobal: true,
        statements: [{ statement: '  aov = revenue / orders ' }],
      }),
    );

    expect(mocks.createSemanticStatements).not.toHaveBeenCalled();
    expect(out).toMatchObject({ created: false, reason: 'DUPLICATE', existingContextId: 'ctx-1' });
  });

  it('creates the rule when only a read-only external context has the same statement', async () => {
    mocks.listSemanticStatements.mockResolvedValue([
      { ...context(), id: 'ext-1', type: 'SEMANTIC_CONTEXT_EXTERNAL' },
    ]);

    const out = payload(
      await getResult({
        action: 'create',
        isGlobal: true,
        statements: [{ statement: 'AOV = revenue / orders' }],
      }),
    );

    expect(mocks.createSemanticStatements).toHaveBeenCalled();
    expect(out.context.id).toBe('ctx-1');
  });

  it('reports NOT_FOUND instead of deleting an unknown contextId', async () => {
    mocks.getKnowledgeNode.mockRejectedValue({ isAxiosError: true, response: { status: 404 } });
    const out = payload(
      await getResult({ action: 'delete', graphId: 'graph-1', contextId: 'missing' }),
    );

    expect(mocks.deleteSemanticStatements).not.toHaveBeenCalled();
    expect(out).toMatchObject({ deleted: false, reason: 'NOT_FOUND', contextId: 'missing' });
  });

  it('reports NOT_FOUND instead of deleting an id that is not a semantic context', async () => {
    mocks.getKnowledgeNode.mockResolvedValue({ id: 'field-1', type: 'FIELD' });

    const out = payload(
      await getResult({ action: 'delete', graphId: 'graph-1', contextId: 'field-1' }),
    );

    expect(mocks.deleteSemanticStatements).not.toHaveBeenCalled();
    expect(out).toMatchObject({ deleted: false, reason: 'NOT_FOUND', contextId: 'field-1' });
  });

  it('does not report NOT_FOUND when the lookup fails for another reason', async () => {
    mocks.getKnowledgeNode.mockRejectedValue({ isAxiosError: true, response: { status: 500 } });

    const result = await getResult({ action: 'delete', graphId: 'graph-1', contextId: 'ctx-1' });

    expect(result.isError).toBe(true);
    expect(mocks.deleteSemanticStatements).not.toHaveBeenCalled();
  });

  it('deletes a context by exact contextId without overstating the result', async () => {
    const out = payload(
      await getResult({ action: 'delete', graphId: 'graph-1', contextId: 'ctx-1' }),
    );

    expect(mocks.deleteSemanticStatements).toHaveBeenCalledWith({
      graphId: 'graph-1',
      contextId: 'ctx-1',
    });
    expect(out).toEqual({
      action: 'delete',
      contextId: 'ctx-1',
      deleted: true,
    });
  });

  describe('when the knowledge-graph-id-required flag is on', () => {
    beforeEach(() => {
      mocks.isFeatureEnabled.mockResolvedValue(true);
    });

    it('deletes in the named graph', async () => {
      await getResult({ action: 'delete', graphId: 'graph-1', contextId: 'ctx-1' });

      expect(mocks.deleteSemanticStatements).toHaveBeenCalledWith({
        graphId: 'graph-1',
        contextId: 'ctx-1',
      });
    });

    it('tells the agent to call status first and to use primaryGraph', async () => {
      const tool = getTool();
      const paramsSchema = await Provider.from(tool.paramsSchema);
      const properties = advertisedInputSchema(paramsSchema).properties as Record<
        string,
        { description?: string }
      >;

      expect(await Provider.from(tool.description)).toContain(
        'Needs graphId: call inspect-knowledge-context with action "status" first',
      );
      expect(properties.graphId.description).toContain('Required');
      expect(advertisedInputSchema(paramsSchema).required).toContain('graphId');
    });
  });

  it('keeps graphId optional and the tool text unchanged when the knowledge-graph-id-required flag is off', async () => {
    const tool = getTool();
    const offSchema = advertisedInputSchema(await Provider.from(tool.paramsSchema));
    const offDescription = await Provider.from(tool.description);
    mocks.isFeatureEnabled.mockResolvedValue(true);
    const onSchema = advertisedInputSchema(await Provider.from(tool.paramsSchema));
    const onDescription = await Provider.from(tool.description);
    mocks.isFeatureEnabled.mockImplementation(
      async (name: string) => name !== 'knowledge-graph-id-required',
    );

    const offProperties = offSchema.properties as Record<string, { description?: string }>;
    expect(offProperties.graphId.description).toBe(
      "Knowledge graph ID. Omit to use the site's primary graph.",
    );
    expect(offSchema.required ?? []).not.toContain('graphId');
    expect(advertisedSchemaApartFromGraphId(offSchema)).toEqual(
      advertisedSchemaApartFromGraphId(onSchema),
    );
    expect(onDescription).toContain(offDescription);
    expect(offDescription).not.toContain('Needs graphId');
    expect(offDescription).not.toContain(PICK_GRAPH_RULE);
    expect(offDescription).not.toContain(SILENT_GRAPH_RULE);
    expect(validateArgs({ action: 'delete', contextId: 'ctx-1' })).toBeNull();
  });

  it('rejects delete without contextId', async () => {
    const result = await getResult({ action: 'delete' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('contextId is required when action is "delete"');
    expect(mocks.deleteSemanticStatements).not.toHaveBeenCalled();
  });
});

function getTool(): ReturnType<typeof getManageKnowledgeContextTool> {
  return getManageKnowledgeContextTool(new WebMcpServer());
}

async function getResult(args: Record<string, unknown>): Promise<CallToolResult> {
  const tool = getTool();
  return (await Provider.from(tool.callback))(args as never, getMockRequestHandlerExtra());
}

function payload(result: CallToolResult): any {
  invariant(result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}
