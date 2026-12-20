import { AxiosError, AxiosHeaders, AxiosResponse } from 'axios';

import { WebMcpServer } from '../../../server.web.js';
import { TableauAuthInfo } from '../../../server/oauth/schemas.js';
import { isScopeGranted } from '../../../server/oauth/scopes.js';
import {
  clearKnowledgeToolCache,
  isAllowedByMcpScopes,
  KnowledgeTool,
  OFFERED_KNOWLEDGE_TOOLS,
  registerKnowledgeV2Tools,
} from './knowledgeV2.js';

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

function createServer(): { server: WebMcpServer; registerTool: ReturnType<typeof vi.fn> } {
  const registerTool = vi.fn();
  return { server: { mcpServer: { registerTool } } as unknown as WebMcpServer, registerTool };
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

const ctx = { mcpReq: { id: 1, signal: new AbortController().signal } } as never;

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

describe('registerKnowledgeV2Tools', () => {
  it('registers every TK read tool this version offers', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: [...OFFERED_KNOWLEDGE_TOOLS].map((name) => createTool(name)),
      instructions: '',
      version: 'v1',
    });
    const { server } = createServer();

    const { toolNames } = await registerKnowledgeV2Tools(server, undefined, undefined);

    expect(toolNames).toEqual([...OFFERED_KNOWLEDGE_TOOLS]);
  });

  it('registers only the offered tools TK lists', async () => {
    const { server, registerTool } = createServer();

    const { toolNames, instructions } = await registerKnowledgeV2Tools(
      server,
      undefined,
      undefined,
    );

    expect(toolNames).toEqual(['get_node']);
    expect(instructions).toBe('Call get_workflow first.');
    expect(registerTool.mock.calls[0][1].description).toBe('the get_node tool');
  });

  it('passes every TK annotation to the MCP tool', async () => {
    const { server, registerTool } = createServer();

    await registerKnowledgeV2Tools(server, undefined, undefined);

    expect(registerTool.mock.calls[0][1].annotations).toEqual({
      title: 'get_node',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it('warns once per manifest tool MCP does not offer', async () => {
    await registerKnowledgeV2Tools(createServer().server, undefined, undefined);
    await registerKnowledgeV2Tools(createServer().server, undefined, ['tableau:mcp:*']);

    const warned = mocks.log.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.level === 'warning')
      .map((entry) => entry.message);
    expect(warned).toEqual([
      expect.stringContaining('create_semantic_statements'),
      expect.stringContaining('not_offered'),
    ]);
  });

  it('registers nothing when the scopes allow none of the offered tools', async () => {
    const { server, registerTool } = createServer();

    const { toolNames } = await registerKnowledgeV2Tools(server, undefined, [
      'tableau:mcp:knowledge:write',
    ]);

    expect(toolNames).toEqual([]);
    expect(registerTool).not.toHaveBeenCalled();
  });

  it('reuses the cached manifest for the same user', async () => {
    await registerKnowledgeV2Tools(createServer().server, createAuthInfo('user-1'), undefined);
    await registerKnowledgeV2Tools(createServer().server, createAuthInfo('user-1'), undefined);

    expect(mocks.listTools).toHaveBeenCalledTimes(1);
  });

  it('gets the manifest per user', async () => {
    await registerKnowledgeV2Tools(createServer().server, createAuthInfo('user-1'), undefined);
    await registerKnowledgeV2Tools(createServer().server, createAuthInfo('user-2'), undefined);

    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('does not cache the manifest when the user id is unknown', async () => {
    await registerKnowledgeV2Tools(createServer().server, createAuthInfo(undefined), undefined);
    await registerKnowledgeV2Tools(createServer().server, createAuthInfo(undefined), undefined);

    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('ignores the scope grant when scopes are not enforced', async () => {
    vi.stubEnv('OAUTH_DISABLE_SCOPES', 'true');

    const { toolNames } = await registerKnowledgeV2Tools(createServer().server, undefined, [
      'tableau:mcp:knowledge:write',
    ]);

    expect(toolNames).toEqual(['get_node']);
  });

  it('forwards a call to TK by name and returns its result', async () => {
    const { server, registerTool } = createServer();
    await registerKnowledgeV2Tools(server, undefined, undefined);
    mocks.callTool.mockResolvedValue({ name: 'Revenue' });

    const handler = registerTool.mock.calls[0][2];
    const result = await handler({ node_id: 'n1' }, ctx);

    expect(mocks.callTool).toHaveBeenCalledWith('get_node', { node_id: 'n1' });
    expect(result.structuredContent).toEqual({ name: 'Revenue' });
  });

  it('turns a TK 422 into a tool error the model can read', async () => {
    const { server, registerTool } = createServer();
    await registerKnowledgeV2Tools(server, undefined, undefined);
    const body = {
      code: 'invalid_arguments',
      errors: [{ path: 'node_id', message: 'Field required' }],
    };
    mocks.callTool.mockRejectedValue(
      new AxiosError('422', '422', undefined, undefined, {
        status: 422,
        data: body,
        headers: {},
        config: { headers: new AxiosHeaders() },
      } as AxiosResponse),
    );

    const result = await registerTool.mock.calls[0][2]({}, ctx);

    expect(result).toEqual({
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(body) }],
    });
  });
});

describe('isAllowedByMcpScopes', () => {
  const readTool = createTool('read');
  const writeTool = createTool('write', false);

  const optIns = { wildcard: true, groupings: false };
  const grant =
    (scopes: string[], grantOptIns = optIns) =>
    (scope: string): boolean =>
      isScopeGranted(scope, scopes, grantOptIns);

  it('allows every tool when there is no grant to check', () => {
    expect(isAllowedByMcpScopes(writeTool, undefined)).toBe(true);
  });

  it('allows only read tools for the read scope', () => {
    const isGranted = grant(['tableau:mcp:knowledge:read']);
    expect(isAllowedByMcpScopes(readTool, isGranted)).toBe(true);
    expect(isAllowedByMcpScopes(writeTool, isGranted)).toBe(false);
  });

  it('allows every tool for the MCP wildcard scope only when the wildcard is on', () => {
    expect(isAllowedByMcpScopes(writeTool, grant(['tableau:mcp:*']))).toBe(true);
    expect(
      isAllowedByMcpScopes(readTool, grant(['tableau:mcp:*'], { ...optIns, wildcard: false })),
    ).toBe(false);
  });
});
