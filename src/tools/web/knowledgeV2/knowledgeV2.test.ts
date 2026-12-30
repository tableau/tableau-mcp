import { CallToolResult } from '@modelcontextprotocol/server';
import { AxiosError, AxiosHeaders, AxiosResponse, CanceledError } from 'axios';

import type { KnowledgeTool } from '../../../sdks/tableau/apis/knowledgeApi.js';
import { WebMcpServer } from '../../../server.web.js';
import type { TableauAuthInfo } from '../../../server/oauth/schemas.js';
import { getRequiredApiScopesForTool } from '../../../server/oauth/scopes.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { KnowledgeToolName, OFFERED_KNOWLEDGE_TOOLS } from './offeredKnowledgeTools.js';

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
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  };
}

const server = { mcpServer: {} } as unknown as WebMcpServer;

// Loaded fresh for each test, so its warned-name set and manifest cache start empty.
let knowledgeV2: typeof import('./knowledgeV2.js');

function getKnowledgeV2Tools(
  authInfo?: TableauAuthInfo,
): ReturnType<typeof knowledgeV2.getKnowledgeV2Tools> {
  return knowledgeV2.getKnowledgeV2Tools(server, authInfo, () => true);
}

async function getTools(allowedGroups?: ReadonlySet<string>): Promise<WebTool<any>[]> {
  return (
    await knowledgeV2.getKnowledgeV2Tools(
      server,
      undefined,
      (name) => !allowedGroups || allowedGroups.has(OFFERED_KNOWLEDGE_TOOLS[name].group),
    )
  ).tools;
}

function createAuthInfo(userId: string): TableauAuthInfo {
  return { server: 'https://tableau.example.com', siteId: 'site-1', userId } as TableauAuthInfo;
}

function createNetworkError(): AxiosError {
  return new AxiosError('timeout', 'ECONNABORTED');
}

function createHttpError(status: number, data: unknown = {}): AxiosError {
  return new AxiosError(String(status), String(status), undefined, undefined, {
    status,
    data,
    headers: {},
    config: { headers: new AxiosHeaders() },
  } as AxiosResponse);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  vi.resetModules();
  knowledgeV2 = await import('./knowledgeV2.js');
  mocks.log.mockClear();
  mocks.useRestApi.mockImplementation(({ callback }) =>
    callback({ knowledgeMethods: { listTools: mocks.listTools, callTool: mocks.callTool } }),
  );
  mocks.listTools.mockResolvedValue({
    tools: [
      createTool('knowledge-get-asset'),
      createTool('knowledge-create-business-preference', false),
      createTool('not_offered'),
    ],
    instructions: 'Call get_workflow first.',
  });
});

const OFFERED_NAMES = Object.keys(OFFERED_KNOWLEDGE_TOOLS);
const WRITE_NAMES = OFFERED_NAMES.filter(
  (name) => OFFERED_KNOWLEDGE_TOOLS[name as KnowledgeToolName].group === 'manage-knowledge-context',
);
const READ_NAMES = OFFERED_NAMES.filter((name) => !WRITE_NAMES.includes(name));

describe('getKnowledgeV2Tools', () => {
  it('builds every TK tool this version offers when all v1 groups are allowed', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: OFFERED_NAMES.map((name) => createTool(name)),
      instructions: '',
    });

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual(OFFERED_NAMES);
  });

  it('builds a tool TK lists twice only once', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: [createTool('knowledge-get-asset'), createTool('knowledge-get-asset')],
      instructions: '',
    });

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual(['knowledge-get-asset']);
  });

  it('builds only the tools of the allowed v1 groups', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: OFFERED_NAMES.map((name) => createTool(name)),
      instructions: '',
    });

    const tools = await getTools(new Set(['query-knowledge-context', 'inspect-knowledge-context']));

    expect(tools.map((tool) => tool.name)).toEqual(READ_NAMES);
  });

  it('takes every hint from TK', async () => {
    const annotations = {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    };
    mocks.listTools.mockResolvedValueOnce({
      tools: [{ ...createTool('knowledge-delete-business-preference'), annotations }],
      instructions: '',
    });

    const [remove] = await getTools();

    expect(remove.minRequiredRole).toBe('Creator');
    expect(remove.annotations).toEqual({
      title: 'knowledge-delete-business-preference',
      ...annotations,
    });
  });

  it('builds only the offered tools TK lists, with TK text, annotations and a Viewer role', async () => {
    const { tools, instructions } = await getKnowledgeV2Tools();

    expect(tools.map((tool) => tool.name)).toEqual([
      'knowledge-get-asset',
      'knowledge-create-business-preference',
    ]);
    expect(instructions).toBe('Call get_workflow first.');
    expect(tools[0].description).toBe('the knowledge-get-asset tool');
    expect(tools[0].minRequiredRole).toBe('Viewer');
    expect(tools[0].annotations).toEqual({
      title: 'knowledge-get-asset',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it('does not build a tool that is not in the MCP list, even if TK marks it read-only', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: [createTool('not_offered'), createTool('search_suggestions')],
      instructions: '',
    });

    expect(await getTools()).toEqual([]);
  });

  it('warns once per manifest tool MCP does not offer', async () => {
    await getTools();
    await getTools();

    const warned = mocks.log.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.level === 'warning')
      .map((entry) => entry.message);
    expect(warned).toEqual([expect.stringContaining('not_offered')]);
  });

  it('retries an attempt that times out', async () => {
    mocks.useRestApi.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new CanceledError())),
        ),
    );

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual([
      'knowledge-get-asset',
      'knowledge-create-business-preference',
    ]);
  });

  it('tries the manifest 3 times on a network error, then fails', async () => {
    mocks.listTools.mockRejectedValue(createNetworkError());

    await expect(getTools()).rejects.toThrow('timeout');

    expect(mocks.listTools).toHaveBeenCalledTimes(3);
  });

  it('returns the manifest when a retry succeeds', async () => {
    mocks.listTools.mockRejectedValueOnce(createHttpError(503));

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual([
      'knowledge-get-asset',
      'knowledge-create-business-preference',
    ]);
    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 4xx manifest answer', async () => {
    mocks.listTools.mockRejectedValue(createHttpError(403));

    await expect(getTools()).rejects.toThrow();

    expect(mocks.listTools).toHaveBeenCalledOnce();
  });

  it('does not retry a manifest that fails schema validation', async () => {
    mocks.listTools.mockRejectedValue(new Error('Zodios: Invalid response'));

    await expect(getTools()).rejects.toThrow();

    expect(mocks.listTools).toHaveBeenCalledOnce();
  });
});

describe('the manifest cache', () => {
  beforeEach(() => {
    mocks.listTools.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses the manifest for the same user within the TTL', async () => {
    await getKnowledgeV2Tools(createAuthInfo('user-1'));
    vi.advanceTimersByTime(59_000);
    await getKnowledgeV2Tools(createAuthInfo('user-1'));

    expect(mocks.listTools).toHaveBeenCalledOnce();
  });

  it('keeps one entry per user', async () => {
    await getKnowledgeV2Tools(createAuthInfo('user-1'));
    await getKnowledgeV2Tools(createAuthInfo('user-2'));

    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('does not cache without a user id', async () => {
    await getKnowledgeV2Tools();
    await getKnowledgeV2Tools();

    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('does not cache with a TTL of 0', async () => {
    vi.stubEnv('KNOWLEDGE_TOOLS_V2_MANIFEST_CACHE_TTL_SECONDS', '0');
    await getKnowledgeV2Tools(createAuthInfo('user-1'));
    await getKnowledgeV2Tools(createAuthInfo('user-1'));

    expect(mocks.listTools).toHaveBeenCalledTimes(2);
  });

  it('gets the manifest again after the TTL, and fails when that fetch fails', async () => {
    await getKnowledgeV2Tools(createAuthInfo('user-1'));
    vi.advanceTimersByTime(60_000);
    mocks.listTools.mockRejectedValue(createHttpError(403));

    await expect(getKnowledgeV2Tools(createAuthInfo('user-1'))).rejects.toThrow();
    expect(mocks.listTools).toHaveBeenCalledTimes(2);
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

  it('forwards a call to TK by name with its v1 group API scopes and returns its result', async () => {
    const tool = await getGetNodeTool();
    mocks.callTool.mockResolvedValue({ name: 'Revenue' });

    const result = await callTool(tool, { node_id: 'n1' });

    expect(mocks.callTool).toHaveBeenCalledWith('knowledge-get-asset', { node_id: 'n1' });
    expect(mocks.useRestApi).toHaveBeenLastCalledWith(
      expect.objectContaining({
        jwtScopes: getRequiredApiScopesForTool('query-knowledge-context'),
      }),
    );
    expect(result.structuredContent).toEqual({ name: 'Revenue' });
  });

  it('refuses a write call when the Knowledge write tools were turned off after registration', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: [createTool('knowledge-create-business-preference', false)],
      instructions: '',
    });
    const [tool] = await getTools();
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'false');

    const result = await callTool(tool, { node_id: 'n1' });

    expect(result.isError).toBe(true);
    expect(mocks.callTool).not.toHaveBeenCalled();
  });

  it('forwards a write call to TK with the manage group API scopes', async () => {
    vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', 'true');
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
    mocks.listTools.mockResolvedValueOnce({
      tools: [createTool('knowledge-create-business-preference', false)],
      instructions: '',
    });
    const [tool] = await getTools();
    mocks.callTool.mockResolvedValue({ created: 1 });

    await callTool(tool, { node_id: 'n1' });

    expect(mocks.callTool).toHaveBeenCalledWith('knowledge-create-business-preference', {
      node_id: 'n1',
    });
    expect(mocks.useRestApi).toHaveBeenLastCalledWith(
      expect.objectContaining({
        jwtScopes: getRequiredApiScopesForTool('manage-knowledge-context'),
      }),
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
      expect.objectContaining({ tool_name: 'knowledge-get-asset', success: true }),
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

  it('uses the HTTP error message when a TK 4xx has no body', async () => {
    const tool = await getGetNodeTool();
    mocks.callTool.mockRejectedValue(createHttpError(404, ''));

    const result = await callTool(tool, {});

    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: '404' }] });
  });

  it('leaves a TK 403 to the shared auth error message', async () => {
    const tool = await getGetNodeTool();
    mocks.callTool.mockRejectedValue(createHttpError(403, { detail: 'forbidden' }));

    const result = await callTool(tool, {});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('Permission denied (403)') },
    ]);
  });
});
