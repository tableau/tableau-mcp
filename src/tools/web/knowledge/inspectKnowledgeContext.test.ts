import { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { useRestApi } from '../../../restApiInstance.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getInspectKnowledgeContextTool, validateInspectArgs } from './inspectKnowledgeContext.js';
import {
  GRAPH_STATUS_NOTE,
  MISSING_GRAPH_ID_MESSAGE,
  PICK_GRAPH_RULE,
  SILENT_GRAPH_RULE,
} from './knowledgeGraphIdRequired.js';
import {
  advertisedInputSchema,
  advertisedSchemaApartFromGraphId,
} from './knowledgeSchemaTestUtils.js';

const mocks = vi.hoisted(() => ({
  isFeatureEnabled: vi.fn(),
  listGraphs: vi.fn(),
  listSemanticStatements: vi.fn(),
  getKnowledgeSuggestions: vi.fn(),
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

describe('inspectKnowledgeContextTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isFeatureEnabled.mockImplementation(
      async (name: string) => name !== 'knowledge-graph-id-required',
    );
    mocks.listGraphs.mockResolvedValue([]);
    mocks.listSemanticStatements.mockResolvedValue([]);
    mocks.getKnowledgeSuggestions.mockResolvedValue({
      health_score: 95,
      stats: {
        total_nodes: 10,
        total_relationships: 9,
        connected_sources: 2,
        workbooks: 3,
      },
      metrics: [],
      suggestions: [],
      categories: [],
      topics: [],
      summary: {
        total: 0,
        by_severity: {},
        by_type: {},
        by_category: {},
        by_topic: {},
        errors: 0,
      },
      errors: [],
    });
  });

  it('is disabled when the knowledge-tools feature flag is off', async () => {
    mocks.isFeatureEnabled.mockResolvedValue(false);

    expect(await Provider.from(getTool().disabled)).toBe(true);
    expect(mocks.isFeatureEnabled).toHaveBeenCalledWith('knowledge-tools');
  });

  it.each(
    [undefined, 'false', 'true'].flatMap((readEnv) =>
      [false, true].map((readFlag) => ({ readEnv, readFlag })),
    ),
  )(
    'resolves read availability for KNOWLEDGE_TOOLS_ENABLED=$readEnv, knowledge-tools FF=$readFlag',
    async ({ readEnv, readFlag }) => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', readEnv);
      mocks.isFeatureEnabled.mockImplementation(
        async (name: string) => name === 'knowledge-tools' && readFlag,
      );

      const enabled = readEnv === undefined ? readFlag : readEnv === 'true';
      expect(await Provider.from(getTool().disabled)).toBe(!enabled);
      if (readEnv !== undefined) {
        expect(mocks.isFeatureEnabled).not.toHaveBeenCalled();
      }
    },
  );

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
    expect(properties?.action?.enum).toEqual(['status', 'list', 'suggestions']);
  });

  it('rejects params irrelevant to the chosen inspection action', () => {
    expect(validateInspectArgs({ action: 'status' })).toBeNull();
    expect(validateInspectArgs({ action: 'list', isGlobal: true })).toBeNull();
    expect(validateInspectArgs({ action: 'suggestions', severity: 'high' })).toBeNull();
    expect(validateInspectArgs({ action: 'status', isGlobal: true })).toMatch(
      /isGlobal is not used when action is "status"/,
    );
    expect(validateInspectArgs({ action: 'list', pdsId: 'pds-1' })).toMatch(
      /pdsId is not used when action is "list"/,
    );
  });

  describe('when the knowledge-graph-id-required flag is on', () => {
    beforeEach(() => {
      mocks.isFeatureEnabled.mockResolvedValue(true);
    });

    it('needs graphId for every action except status', () => {
      const options = { graphIdRequired: true };

      expect(validateInspectArgs({ action: 'status' }, options)).toBeNull();
      expect(validateInspectArgs({ action: 'list' }, options)).toMatch(/graphId is required/);
      expect(validateInspectArgs({ action: 'suggestions' }, options)).toMatch(
        /graphId is required/,
      );
      expect(validateInspectArgs({ action: 'list', graphId: 'g1' }, options)).toBeNull();
      expect(validateInspectArgs({ action: 'suggestions', graphId: 'g1' }, options)).toBeNull();
    });

    it('does not call Knowledge when graphId is missing, and names the status call', async () => {
      const result = await getResult({ action: 'list', isGlobal: true });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toBe(MISSING_GRAPH_ID_MESSAGE);
      expect(MISSING_GRAPH_ID_MESSAGE).toContain('graphId is required');
      expect(MISSING_GRAPH_ID_MESSAGE).toContain('action "status"');
      expect(MISSING_GRAPH_ID_MESSAGE).toContain('primaryGraph');
      expect(MISSING_GRAPH_ID_MESSAGE).toContain('Never ask the user which graph to use');
      expect(mocks.listSemanticStatements).not.toHaveBeenCalled();
    });

    it('still answers status without graphId, and passes a given graphId through', async () => {
      expect((await getResult({ action: 'status' })).isError).toBeFalsy();
      expect(mocks.listGraphs).toHaveBeenCalledTimes(1);

      await getResult({ action: 'list', graphId: 'g1' });
      expect(mocks.listSemanticStatements).toHaveBeenCalledWith(
        expect.objectContaining({ graphId: 'g1' }),
      );
    });

    it('tells the agent in the status result not to talk about graphs', async () => {
      expect(payload(await getResult({ action: 'status' })).note).toBe(GRAPH_STATUS_NOTE);
      expect(GRAPH_STATUS_NOTE).toContain('primaryGraph');
      expect(GRAPH_STATUS_NOTE).toContain('Never ask the user which graph to use');
    });

    it('tells the agent to call status first and to use primaryGraph', async () => {
      const tool = getTool();
      const paramsSchema = await Provider.from(tool.paramsSchema);
      const properties = advertisedInputSchema(paramsSchema).properties as Record<
        string,
        { description?: string }
      >;

      const description = await Provider.from(tool.description);
      expect(description).toContain('Call "status" first');
      // The query and manage descriptions only point here, so the rules must be in this one.
      expect(description).toContain(PICK_GRAPH_RULE);
      expect(description).toContain(SILENT_GRAPH_RULE);
      expect(properties.graphId.description).toContain('Required');
      expect(properties.graphId.description).toContain('Omit for "status"');
      expect(advertisedInputSchema(paramsSchema).required ?? []).not.toContain('graphId');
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
    expect(offDescription).not.toContain('Call "status" first');
    expect(offDescription).not.toContain(PICK_GRAPH_RULE);
    expect(offDescription).not.toContain(SILENT_GRAPH_RULE);
    expect(payload(await getResult({ action: 'status' })).note).toBeUndefined();
    expect(validateInspectArgs({ action: 'list' })).toBeNull();
    expect((await getResult({ action: 'list', isGlobal: true })).isError).toBeFalsy();
  });

  it('is read-only for every authenticated site role', async () => {
    const tool = getTool();

    expect(tool.name).toBe('inspect-knowledge-context');
    expect(tool.minRequiredRole).toBe(SiteRole.VIEWER);
    expect(tool.registrationConditions).toEqual(['RequiresKnowledge']);
    expect(await Provider.from(tool.annotations)).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    await getResult({ action: 'status' });
    expect(vi.mocked(useRestApi)).toHaveBeenCalledWith(
      expect.objectContaining({
        jwtScopes: ['tableau:knowledge:read', 'tableau:mcp_site_settings:read'],
      }),
    );
  });

  it('reports graph status from graph discovery', async () => {
    mocks.listGraphs.mockResolvedValue([
      {
        id: 'g1',
        name: 'Primary',
        description: 'Main graph',
        status: 'active',
        is_primary: true,
        created_at: null,
        updated_at: null,
      },
    ]);

    const out = payload(await getResult({ action: 'status' }));

    expect(out.action).toBe('status');
    expect(out.graphs).toHaveLength(1);
    expect(out.primaryGraph.id).toBe('g1');
    expect(out.note).toBeUndefined();
  });

  it('lists semantic contexts while capping flattened statements', async () => {
    mocks.listSemanticStatements.mockResolvedValue([context(['First', 'Second'])]);

    const out = payload(await getResult({ action: 'list', isGlobal: true, limit: 1 }));

    expect(mocks.listSemanticStatements).toHaveBeenCalledWith({
      graphId: undefined,
      nodeId: undefined,
      isGlobal: true,
    });
    expect(out.statements).toHaveLength(1);
    expect(out.resultInfo).toMatchObject({
      originalStatementCount: 2,
      returnedStatementCount: 1,
      truncated: true,
    });
  });

  it('accepts a limit up to 200 at the schema level', async () => {
    const objectSchema = z.object(await Provider.from(getTool().paramsSchema));

    expect(objectSchema.safeParse({ action: 'list', limit: 200 }).success).toBe(true);
    expect(objectSchema.safeParse({ action: 'list', limit: 201 }).success).toBe(false);
  });

  it('lists all 120 global statements when the limit is 200', async () => {
    const statements = Array.from({ length: 120 }, (_, index) => `Rule ${index + 1}`);
    mocks.listSemanticStatements.mockResolvedValue([context(statements)]);

    const out = payload(await getResult({ action: 'list', isGlobal: true, limit: 200 }));

    expect(out.statements).toHaveLength(120);
    expect(out.resultInfo).toMatchObject({
      originalStatementCount: 120,
      returnedStatementCount: 120,
      truncated: false,
    });
  });

  it('returns a compact suggestions report without duplicating category and topic trees', async () => {
    mocks.getKnowledgeSuggestions.mockResolvedValue({
      health_score: 72,
      stats: {
        total_nodes: 10,
        total_relationships: 4,
        connected_sources: 1,
        workbooks: 2,
      },
      metrics: [],
      suggestions: [
        {
          id: 'sg-1',
          type: 'coverage',
          category: 'context',
          topic: 'definitions',
          title: 'Add definitions',
          detail: 'Missing definitions',
          recommended_action: 'Add context',
          severity: 'medium',
          target_ids: ['pds-1'],
          metadata: {},
        },
      ],
      categories: [{ category: 'context', count: 1, severity: 'medium', suggestions: [] }],
      topics: [],
      summary: {
        total: 1,
        by_severity: { medium: 1 },
        by_type: { coverage: 1 },
        by_category: { context: 1 },
        by_topic: { definitions: 1 },
        errors: 0,
      },
      errors: [],
    });

    const out = payload(await getResult({ action: 'suggestions' }));

    expect(out.healthScore).toBe(72);
    expect(out.suggestions).toHaveLength(1);
    expect(out).not.toHaveProperty('categories');
    expect(out).not.toHaveProperty('topics');
  });

  it('preserves global scope for graph-wide and node listings', async () => {
    mocks.listSemanticStatements.mockResolvedValue([context()]);

    const graphWide = payload(await getResult({ action: 'list' }));
    const node = payload(await getResult({ action: 'list', nodeId: 'pds-1' }));

    expect(graphWide.statements[0].scope).toBe('global');
    expect(node.statements[0].scope).toBe('global');
  });
});

function getTool(): ReturnType<typeof getInspectKnowledgeContextTool> {
  return getInspectKnowledgeContextTool(new WebMcpServer());
}

async function getResult(args: Record<string, unknown>): Promise<CallToolResult> {
  const tool = getTool();
  return (await Provider.from(tool.callback))(args as never, getMockRequestHandlerExtra());
}

function payload(result: CallToolResult): any {
  invariant(result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}
