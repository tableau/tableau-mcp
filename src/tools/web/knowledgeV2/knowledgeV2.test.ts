import { CallToolResult } from '@modelcontextprotocol/server';
import { AxiosError, AxiosHeaders, AxiosResponse } from 'axios';

import { WebMcpServer } from '../../../server.web.js';
import { TableauAuthInfo } from '../../../server/oauth/schemas.js';
import { isScopeGranted } from '../../../server/oauth/scopes.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { WebToolName } from '../toolName.js';
import {
  clearKnowledgeToolCache,
  getKnowledgeV2Tools,
  isAllowedByMcpScopes,
  KnowledgeTool,
  OFFERED_KNOWLEDGE_TOOLS,
  REPLACED_KNOWLEDGE_V1_TOOLS,
} from './knowledgeV2.js';

const mockTelemetrySend = vi.hoisted(() => vi.fn());
vi.mock('../../../telemetry/productTelemetry/telemetryForwarder.js', () => ({
  getProductTelemetry: vi.fn().mockReturnValue({ send: mockTelemetrySend }),
}));

const mocks = vi.hoisted(() => ({
  useRestApi: vi.fn(),
  listTools: vi.fn(),
  callTool: vi.fn(),
  log: vi.fn(),
}));

vi.mock('../../../features/mcpWildcardScope.js', () => ({
  isMcpWildcardScopeEnabled: vi.fn().mockResolvedValue(true),
}));

vi.mock('../../../logging/logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../logging/logger.js')>()),
  log: mocks.log,
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: mocks.useRestApi,
}));

function createTool(name: string, readOnly = true): KnowledgeTool {
  return {
    name,
    title: name,
    description: `the ${name} tool`,
    inputSchema: {
      type: 'object',
      properties: { node_id: { type: 'string' } },
      required: ['node_id'],
    },
    outputSchema: {},
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  };
}

const server = { mcpServer: {} } as unknown as WebMcpServer;
const noLists = { includeTools: [] as WebToolName[], excludeTools: [] as WebToolName[] };

async function getTools(
  lists: { includeTools: WebToolName[]; excludeTools: WebToolName[] } = noLists,
  grantedScopes?: string[],
): Promise<WebTool<any>[]> {
  return (await getKnowledgeV2Tools(server, undefined, grantedScopes, lists)).tools;
}

function createHttpError(status: number, data: unknown = {}): AxiosError {
  return new AxiosError(String(status), String(status), undefined, undefined, {
    status,
    data,
    headers: {},
    config: { headers: new AxiosHeaders() },
  } as AxiosResponse);
}

function createAuthInfo(userId: string | undefined): TableauAuthInfo {
  return {
    type: 'X-Tableau-Auth',
    username: 'user',
    server: 'https://tableau.example.com',
    siteId: 'site-1',
    siteName: 'site',
    userId,
  };
}

beforeEach(() => {
  clearKnowledgeToolCache();
  mocks.log.mockClear();
  mocks.useRestApi.mockImplementation(({ callback }) =>
    callback({ knowledgeMethods: { listTools: mocks.listTools, callTool: mocks.callTool } }),
  );
  mocks.listTools.mockResolvedValue({
    tools: [
      createTool('get_node'),
      createTool('create_semantic_statements', false),
      createTool('not_offered'),
    ],
    instructions: 'Call get_workflow first.',
    version: 'v1',
  });
});

const OFFERED_NAMES = Object.keys(OFFERED_KNOWLEDGE_TOOLS);
const WRITE_NAMES = [
  'create_semantic_statements',
  'update_semantic_statements',
  'delete_semantic_statements',
];
const READ_NAMES = OFFERED_NAMES.filter((name) => !WRITE_NAMES.includes(name));

describe('getKnowledgeV2Tools', () => {
  it('builds every TK tool this version offers when write tools are on', async () => {
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
    mocks.listTools.mockResolvedValueOnce({
      tools: OFFERED_NAMES.map((name) => createTool(name)),
      instructions: '',
      version: 'v1',
    });

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual(OFFERED_NAMES);
  });

  it('builds only the read tools when write tools are off', async () => {
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'false');
    mocks.listTools.mockResolvedValueOnce({
      tools: OFFERED_NAMES.map((name) => createTool(name)),
      instructions: '',
      version: 'v1',
    });

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual(READ_NAMES);
  });

  it('builds a write tool with a Creator role and the TK annotations', async () => {
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
    mocks.listTools.mockResolvedValueOnce({
      tools: [
        {
          ...createTool('delete_semantic_statements', false),
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
      ],
      instructions: '',
      version: 'v1',
    });

    const [tool] = await getTools();

    expect(tool.minRequiredRole).toBe('Creator');
    expect(tool.annotations).toEqual({
      title: 'delete_semantic_statements',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('builds only the offered tools TK lists, with TK text, annotations and a Viewer role', async () => {
    const { tools, instructions } = await getKnowledgeV2Tools(
      server,
      undefined,
      undefined,
      noLists,
    );

    expect(tools.map((tool) => tool.name)).toEqual(['get_node']);
    expect(instructions).toBe('Call get_workflow first.');
    expect(tools[0].description).toBe('the get_node tool');
    expect(tools[0].minRequiredRole).toBe('Viewer');
    expect(tools[0].annotations).toEqual({
      title: 'get_node',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it('replaces all 3 v1 tools', () => {
    expect([...REPLACED_KNOWLEDGE_V1_TOOLS].sort()).toEqual([
      'inspect-knowledge-context',
      'manage-knowledge-context',
      'query-knowledge-context',
    ]);
  });

  it('hides every v2 tool when the knowledge group is excluded', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: OFFERED_NAMES.map((name) => createTool(name)),
      instructions: '',
      version: 'v1',
    });

    const tools = await getTools({
      includeTools: [],
      excludeTools: [
        'query-knowledge-context',
        'inspect-knowledge-context',
        'manage-knowledge-context',
      ],
    });

    expect(tools).toEqual([]);
  });

  it('keeps only the read tools when manage-knowledge-context is excluded', async () => {
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
    mocks.listTools.mockResolvedValueOnce({
      tools: OFFERED_NAMES.map((name) => createTool(name)),
      instructions: '',
      version: 'v1',
    });

    const tools = await getTools({ includeTools: [], excludeTools: ['manage-knowledge-context'] });

    expect(tools.map((tool) => tool.name)).toEqual(READ_NAMES);
  });

  it('shows only the tools of an included group', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: OFFERED_NAMES.map((name) => createTool(name)),
      instructions: '',
      version: 'v1',
    });

    const tools = await getTools({
      includeTools: ['inspect-knowledge-context'],
      excludeTools: [],
    });

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'list_graphs',
      'search_semantic_statements',
    ]);
  });

  it('takes the scope from the MCP list, not from the manifest readOnlyHint', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: [createTool('get_node', false)],
      instructions: '',
      version: 'v1',
    });

    const tools = await getTools(noLists, ['tableau:mcp:knowledge:read']);

    expect(tools.map((tool) => tool.name)).toEqual(['get_node']);
  });

  it('does not build a tool that is not in the MCP list, even if TK marks it read-only', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: [createTool('not_offered'), createTool('search_suggestions')],
      instructions: '',
      version: 'v1',
    });

    expect(await getTools()).toEqual([]);
  });

  it('warns once per manifest tool MCP does not offer', async () => {
    await getTools();
    await getTools(noLists, ['tableau:mcp:*']);

    const warned = mocks.log.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.level === 'warning')
      .map((entry) => entry.message);
    expect(warned).toEqual([expect.stringContaining('not_offered')]);
  });

  it('builds nothing when the scopes allow none of the offered tools', async () => {
    expect(await getTools(noLists, ['tableau:mcp:knowledge:write'])).toEqual([]);
  });

  it('reuses the cached manifest for the same user', async () => {
    const lists = noLists;
    await getKnowledgeV2Tools(server, createAuthInfo('user-1'), undefined, lists);
    await getKnowledgeV2Tools(server, createAuthInfo('user-1'), undefined, lists);

    expect(mocks.listTools).toHaveBeenCalledTimes(1);
  });

  it('gets the manifest per user', async () => {
    await getKnowledgeV2Tools(server, createAuthInfo('user-1'), undefined, noLists);
    await getKnowledgeV2Tools(server, createAuthInfo('user-2'), undefined, noLists);

    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('does not cache the manifest when the user id is unknown', async () => {
    await getKnowledgeV2Tools(server, createAuthInfo(undefined), undefined, noLists);
    await getKnowledgeV2Tools(server, createAuthInfo(undefined), undefined, noLists);

    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('tries the manifest 3 times on timeouts or 5xx, then fails', async () => {
    mocks.listTools.mockRejectedValue(new Error('timeout'));

    await expect(getTools()).rejects.toThrow('timeout');

    expect(mocks.listTools).toHaveBeenCalledTimes(3);
  });

  it('returns the manifest when a retry succeeds', async () => {
    mocks.listTools.mockRejectedValueOnce(createHttpError(503));

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual(['get_node']);
    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 4xx manifest answer', async () => {
    mocks.listTools.mockRejectedValue(createHttpError(403));

    await expect(getTools()).rejects.toThrow();

    expect(mocks.listTools).toHaveBeenCalledOnce();
  });

  it('ignores the scope grant when scopes are not enforced', async () => {
    vi.stubEnv('OAUTH_DISABLE_SCOPES', 'true');

    const tools = await getTools(noLists, ['tableau:mcp:knowledge:write']);

    expect(tools.map((tool) => tool.name)).toEqual(['get_node']);
  });
});

describe('a built knowledge tool', () => {
  const extra = getMockRequestHandlerExtra();

  async function callTool(
    tool: WebTool<any>,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const callback = await Provider.from(tool.callback);
    return callback(args, extra);
  }

  async function getGetNodeTool(): Promise<WebTool<any>> {
    const [tool] = await getTools();
    return tool;
  }

  it('forwards a call to TK by name with the read JWT scope and returns its result', async () => {
    const tool = await getGetNodeTool();
    mocks.callTool.mockResolvedValue({ name: 'Revenue' });

    const result = await callTool(tool, { node_id: 'n1' });

    expect(mocks.callTool).toHaveBeenCalledWith('get_node', { node_id: 'n1' });
    expect(mocks.useRestApi).toHaveBeenLastCalledWith(
      expect.objectContaining({ jwtScopes: ['tableau:knowledge:read'] }),
    );
    expect(result.structuredContent).toEqual({ name: 'Revenue' });
  });

  it('forwards a write call to TK with the write JWT scope', async () => {
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
    mocks.listTools.mockResolvedValueOnce({
      tools: [createTool('create_semantic_statements', false)],
      instructions: '',
      version: 'v1',
    });
    const [tool] = await getTools();
    mocks.callTool.mockResolvedValue({ created: 1 });

    await callTool(tool, { node_id: 'n1' });

    expect(mocks.callTool).toHaveBeenCalledWith('create_semantic_statements', { node_id: 'n1' });
    expect(mocks.useRestApi).toHaveBeenLastCalledWith(
      expect.objectContaining({ jwtScopes: ['tableau:knowledge:write'] }),
    );
  });

  it('runs the call through logAndExecute and sends product telemetry', async () => {
    const tool = await getGetNodeTool();
    const logAndExecute = vi.spyOn(tool, 'logAndExecute');
    mocks.callTool.mockResolvedValue({ name: 'Revenue' });

    await callTool(tool, { node_id: 'n1' });

    expect(logAndExecute).toHaveBeenCalledOnce();
    expect(mockTelemetrySend).toHaveBeenCalledWith(
      'tool_call',
      expect.objectContaining({ tool_name: 'get_node', success: true }),
    );
  });

  it('turns a TK 422 into a tool error the model can read', async () => {
    const tool = await getGetNodeTool();
    const body = {
      code: 'invalid_arguments',
      errors: [{ path: 'node_id', message: 'Field required' }],
    };
    mocks.callTool.mockRejectedValue(createHttpError(422, body));

    const result = await callTool(tool, {});

    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(body) }],
    });
  });
});

describe('isAllowedByMcpScopes', () => {
  const optIns = { wildcard: true, groupings: false };
  const grant =
    (scopes: string[], grantOptIns = optIns) =>
    (scope: string): boolean =>
      isScopeGranted(scope, scopes, grantOptIns);

  it('allows every tool when there is no grant to check', () => {
    expect(isAllowedByMcpScopes('tableau:mcp:knowledge:write', undefined)).toBe(true);
  });

  it('allows only the scope the tool needs', () => {
    const isGranted = grant(['tableau:mcp:knowledge:read']);
    expect(isAllowedByMcpScopes('tableau:mcp:knowledge:read', isGranted)).toBe(true);
    expect(isAllowedByMcpScopes('tableau:mcp:knowledge:write', isGranted)).toBe(false);
  });

  it('allows every tool for the MCP wildcard scope only when the wildcard is on', () => {
    expect(isAllowedByMcpScopes('tableau:mcp:knowledge:write', grant(['tableau:mcp:*']))).toBe(
      true,
    );
    expect(
      isAllowedByMcpScopes(
        'tableau:mcp:knowledge:read',
        grant(['tableau:mcp:*'], { ...optIns, wildcard: false }),
      ),
    ).toBe(false);
  });
});
