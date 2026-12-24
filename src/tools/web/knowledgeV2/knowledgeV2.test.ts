import { CallToolResult } from '@modelcontextprotocol/server';
import { AxiosError, AxiosHeaders, AxiosResponse } from 'axios';

import type { KnowledgeTool } from '../../../sdks/tableau/apis/knowledgeApi.js';
import { WebMcpServer } from '../../../server.web.js';
import { getRequiredApiScopesForTool } from '../../../server/oauth/scopes.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import {
  clearUnsupportedToolWarnings,
  getKnowledgeV2Tools,
  REPLACED_KNOWLEDGE_V1_TOOLS,
} from './knowledgeV2.js';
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

async function getTools(
  allowedGroups: ReadonlySet<string> = REPLACED_KNOWLEDGE_V1_TOOLS,
): Promise<WebTool<any>[]> {
  return (await getKnowledgeV2Tools(server, undefined, allowedGroups)).tools;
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

beforeEach(() => {
  clearUnsupportedToolWarnings();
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
      tools: [createTool('get_node'), createTool('get_node')],
      instructions: '',
    });

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual(['get_node']);
  });

  it('builds only the tools of the allowed v1 groups', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: OFFERED_NAMES.map((name) => createTool(name)),
      instructions: '',
    });

    const tools = await getTools(new Set(['query-knowledge-context', 'inspect-knowledge-context']));

    expect(tools.map((tool) => tool.name)).toEqual(READ_NAMES);
  });

  it('takes readOnlyHint from the v1 group and marks delete destructive, whatever TK says', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: [
        createTool('get_node', false),
        {
          ...createTool('delete_semantic_statements'),
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
      ],
      instructions: '',
    });

    const [read, remove] = await getTools();

    expect(read.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(remove.minRequiredRole).toBe('Creator');
    expect(remove.annotations).toEqual({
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
      REPLACED_KNOWLEDGE_V1_TOOLS,
    );

    expect(tools.map((tool) => tool.name)).toEqual(['get_node', 'create_semantic_statements']);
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

  it('caps the TK instructions and logs the cut', async () => {
    mocks.listTools.mockResolvedValueOnce({ tools: [], instructions: 'x'.repeat(9000) });

    const { instructions } = await getKnowledgeV2Tools(
      server,
      undefined,
      REPLACED_KNOWLEDGE_V1_TOOLS,
    );

    expect(instructions).toHaveLength(8000);
    expect(mocks.log).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('truncated') }),
    );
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

  it('tries the manifest 3 times on timeouts or 5xx, then fails', async () => {
    mocks.listTools.mockRejectedValue(createNetworkError());

    await expect(getTools()).rejects.toThrow('timeout');

    expect(mocks.listTools).toHaveBeenCalledTimes(3);
  });

  it('returns the manifest when a retry succeeds', async () => {
    mocks.listTools.mockRejectedValueOnce(createHttpError(503));

    const tools = await getTools();

    expect(tools.map((tool) => tool.name)).toEqual(['get_node', 'create_semantic_statements']);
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

    expect(mocks.callTool).toHaveBeenCalledWith('get_node', { node_id: 'n1' });
    expect(mocks.useRestApi).toHaveBeenLastCalledWith(
      expect.objectContaining({
        jwtScopes: getRequiredApiScopesForTool('query-knowledge-context'),
      }),
    );
    expect(result.structuredContent).toEqual({ name: 'Revenue' });
  });

  it('forwards a write call to TK with the manage group API scopes', async () => {
    mocks.listTools.mockResolvedValueOnce({
      tools: [createTool('create_semantic_statements', false)],
      instructions: '',
    });
    const [tool] = await getTools();
    mocks.callTool.mockResolvedValue({ created: 1 });

    await callTool(tool, { node_id: 'n1' });

    expect(mocks.callTool).toHaveBeenCalledWith('create_semantic_statements', { node_id: 'n1' });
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
