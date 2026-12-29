import http from 'http';
import { AddressInfo } from 'net';

import { Config } from '../config.js';
import { stubDefaultEnvVars } from '../testShared.js';
import { startExpressServer } from './express.js';

// End to end over HTTP with the real SDK, the real 2026-07-28 handler and the real WebMcpServer:
// tools/list must follow the MCP Apps support declared by each request's own `_meta`.
vi.unmock('@modelcontextprotocol/server');

const mocks = vi.hoisted(() => ({
  enabledFeatures: new Set<string>(),
}));

vi.mock('../features/init.js', () => ({
  getFeatureGate: () => ({
    isFeatureEnabled: async (name: string) => mocks.enabledFeatures.has(name),
  }),
}));

vi.mock('../tools/web/adminGate.js', () => ({
  getCurrentUserSiteRole: vi.fn().mockResolvedValue('SiteAdministratorCreator'),
  assertAdmin: vi.fn(),
}));

vi.mock('../tools/web/registrationConditions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/web/registrationConditions.js')>()),
  checkRegistrationConditions: vi.fn().mockResolvedValue({ registrationConditionsMet: true }),
}));

vi.mock('../logging/logger.js');

const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const UI_CAPABILITIES = {
  extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME_TYPE] } },
};
const APP_ONLY_TOOLS = ['confirm-delete-content', 'confirm-update-cloud-extract-refresh-task'];
const HITL_TOOLS = ['delete-content', 'update-cloud-extract-refresh-task'];

type ListedTool = { name: string; _meta?: { ui?: { resourceUri?: string } } };

function makeConfig(): Config {
  return {
    httpPort: 0,
    sslKey: '',
    sslCert: '',
    corsOriginConfig: true,
    enablePassthroughAuth: false,
    disableSessionManagement: true,
    oauth: { enabled: false },
  } as Config;
}

/** Reads a JSON-RPC result from a JSON or single-event SSE response body. */
async function readResult(response: Response): Promise<{ tools: Array<ListedTool> }> {
  const text = await response.text();
  const json = text.trimStart().startsWith('{')
    ? text
    : text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length))
        .join('');
  const message = JSON.parse(json) as { result?: { tools: Array<ListedTool> }; error?: unknown };
  if (!message.result) throw new Error(`No result in response: ${text}`);
  return message.result;
}

describe('MCP Apps detection from 2026-07-28 per-request client capabilities', () => {
  const servers: Array<http.Server> = [];

  beforeEach(() => {
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
    mocks.enabledFeatures.clear();
    for (const name of ['admin-tools', 'mcp-apps', 'mcp-protocol-2026']) {
      mocks.enabledFeatures.add(name);
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  async function startServer(): Promise<string> {
    const { server } = await startExpressServer({
      basePath: 'tableau-mcp',
      config: makeConfig(),
      logLevel: 'debug',
      host: '127.0.0.1',
    });
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/tableau-mcp`;
  }

  async function list2026Tools(url: string, clientCapabilities: unknown): Promise<ListedTool[]> {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Method': 'tools/list',
        'MCP-Protocol-Version': '2026-07-28',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'per-request-client', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': clientCapabilities,
          },
        },
      }),
    });
    expect(response.status).toBe(200);
    return (await readResult(response)).tools;
  }

  async function list2025StatelessTools(url: string): Promise<ListedTool[]> {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(200);
    return (await readResult(response)).tools;
  }

  const byName = (tools: ListedTool[]): Map<string, ListedTool> =>
    new Map(tools.map((tool) => [tool.name, tool]));

  it('lists the MCP Apps tools when the request declares the UI extension and MIME type', async () => {
    const tools = byName(await list2026Tools(await startServer(), UI_CAPABILITIES));

    for (const name of HITL_TOOLS) {
      expect(tools.get(name)?._meta?.ui?.resourceUri).toMatch(/^ui:\/\//);
    }
    for (const name of APP_ONLY_TOOLS) {
      expect(tools.has(name)).toBe(true);
    }
  });

  it.each([
    ['no capabilities', {}],
    [
      'the UI extension without the MCP App MIME type',
      {
        extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html'] } },
      },
    ],
    ['the UI extension with no mimeTypes', { extensions: { 'io.modelcontextprotocol/ui': {} } }],
  ])(
    'lists plain HITL tools and no app-only tools when the request declares %s',
    async (_label, clientCapabilities) => {
      const tools = byName(await list2026Tools(await startServer(), clientCapabilities));

      for (const name of HITL_TOOLS) {
        expect(tools.has(name)).toBe(true);
        expect(tools.get(name)?._meta?.ui?.resourceUri).toBeUndefined();
      }
      for (const name of APP_ONLY_TOOLS) {
        expect(tools.has(name)).toBe(false);
      }
    },
  );

  it('decides each request on its own capabilities, never on an earlier request', async () => {
    const url = await startServer();

    const withUi = byName(await list2026Tools(url, UI_CAPABILITIES));
    const withoutUi = byName(await list2026Tools(url, {}));
    const withUiAgain = byName(await list2026Tools(url, UI_CAPABILITIES));

    expect(withUi.has('confirm-delete-content')).toBe(true);
    expect(withoutUi.has('confirm-delete-content')).toBe(false);
    expect(withoutUi.get('delete-content')?._meta?.ui?.resourceUri).toBeUndefined();
    expect(withUiAgain.get('delete-content')?._meta?.ui?.resourceUri).toMatch(/^ui:\/\//);
  });

  it.each([
    ['mcp-protocol-2026 on', true],
    ['mcp-protocol-2026 off', false],
  ])('keeps a 2025 stateless request on the unchanged path (%s)', async (_label, flagOn) => {
    if (!flagOn) mocks.enabledFeatures.delete('mcp-protocol-2026');

    // As on main: a 2025 request without the handshake still gets the app tools when mcp-apps is on.
    const tools = byName(await list2025StatelessTools(await startServer()));

    for (const name of HITL_TOOLS) {
      expect(tools.get(name)?._meta?.ui?.resourceUri).toMatch(/^ui:\/\//);
    }
    for (const name of APP_ONLY_TOOLS) {
      expect(tools.has(name)).toBe(true);
    }
  });

  it('lists plain HITL tools on 2026 when mcp-apps is off, whatever the request declares', async () => {
    mocks.enabledFeatures.delete('mcp-apps');

    const tools = byName(await list2026Tools(await startServer(), UI_CAPABILITIES));

    for (const name of HITL_TOOLS) {
      expect(tools.get(name)?._meta?.ui?.resourceUri).toBeUndefined();
    }
    for (const name of APP_ONLY_TOOLS) {
      expect(tools.has(name)).toBe(false);
    }
  });
});
