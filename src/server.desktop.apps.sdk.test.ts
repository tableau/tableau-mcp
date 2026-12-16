import { Client } from '@modelcontextprotocol/client';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { ExternalApiToolExecutor } from './desktop/externalApi/externalApiToolExecutor.js';
import { startMockExternalApiServer } from './desktop/externalApi/mockExternalApiServer.js';
import { SessionManager } from './desktop/session/sessionManager.js';
import * as sessionResolution from './desktop/session/sessionResolution.js';
import { DesktopMcpServer } from './server.desktop.js';

vi.unmock('@modelcontextprotocol/server');
vi.mock('./features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: () => false }),
}));
vi.mock('./desktop/externalApi/discovery.js', async (original) => ({
  ...(await original<typeof import('./desktop/externalApi/discovery.js')>()),
  discoverInstances: () => [],
}));
vi.mock('fs/promises', async (original) => {
  const fs = await original<typeof import('fs/promises')>();
  return {
    ...fs,
    readFile: (...args: Parameters<typeof fs.readFile>) =>
      String(args[0]).replaceAll('\\', '/').endsWith('/desktop/apps/worksheet.html')
        ? Promise.resolve('<html>Worksheet</html>')
        : fs.readFile(...args),
  };
});

const uri = 'ui://tableau/worksheet.html';
const name = 'show-worksheet-data';

async function withClient(
  shared: boolean,
  check: (client: Client) => Promise<void>,
): Promise<void> {
  const mcpServer = shared ? new DesktopMcpServer().mcpServer : undefined;
  mcpServer?.registerTool('web-marker', { description: 'Web tool' }, () => ({ content: [] }));
  const server = new DesktopMcpServer({ mcpServer });
  const client = new Client({ name: 'worksheet-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.registerTools();
    await server.mcpServer.connect(b);
    await client.connect(a);
    await check(client);
  } finally {
    await client.close();
    await server.mcpServer.close();
  }
}

describe.each([false, true])('Desktop MCP Apps (shared server = %s)', (shared) => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('adds only the opt-in tool and its HTML resource', async () => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', undefined);
    vi.stubEnv('TOOL_PROFILE', shared ? 'combined-lean' : '');
    const off = new Map<string, unknown>();
    await withClient(shared, async (client) => {
      for (const tool of (await client.listTools()).tools) off.set(tool.name, tool);
      expect(off.has(name)).toBe(false);
      expect(off.has('web-marker')).toBe(shared);
      expect(off.has('get-summary-data')).toBe(true);
      if (client.getServerCapabilities()?.resources) {
        expect((await client.listResources()).resources.map((r) => r.uri)).not.toContain(uri);
      }
    });

    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    await withClient(shared, async (client) => {
      const on = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
      expect(on.get(name)?._meta).toEqual({
        ui: { resourceUri: uri },
        'ui/resourceUri': uri,
      });
      on.delete(name);
      expect(on).toEqual(off);
      expect((await client.listResources()).resources).toContainEqual(
        expect.objectContaining({ uri, mimeType: RESOURCE_MIME_TYPE }),
      );
      const { contents } = await client.readResource({ uri });
      expect(contents).toEqual([
        { uri, mimeType: RESOURCE_MIME_TYPE, text: '<html>Worksheet</html>' },
      ]);
    });
  });

  it('keeps rows out of the launch result and resolves the same worksheet for the view', async () => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    vi.stubEnv('TOOL_PROFILE', 'full');
    const mock = await startMockExternalApiServer();
    const executor = new ExternalApiToolExecutor({
      discover: () => [
        {
          baseUrl: mock.baseUrl,
          token: 'valid-token',
          pid: 999,
          instanceId: 'mock',
          apiVersion: '1.0',
        },
      ],
    });
    try {
      await executor.start();
      vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('999'));
      const getExecutor = vi
        .spyOn(SessionManager.prototype, 'getExecutor')
        .mockResolvedValue(executor);
      await withClient(shared, async (client) => {
        const launch = await client.callTool({
          name,
          arguments: { worksheet: 'Sales by Region', maxRows: 10 },
        });
        expect(launch.structuredContent).toEqual({
          worksheet: { id: 'sheet-sales', name: 'Sales by Region' },
          session: '999',
          maxRows: 10,
          rowCount: 2,
          truncated: false,
          note: 'Rows are in the view. Call get-summary-data for values.',
          shape: '2 rows x 3 columns',
          columns: ['Region', 'Sales', 'Profit'],
        });
        expect(JSON.stringify(launch)).not.toMatch(/West|East|1200/);
        const result = await client.callTool({
          name: 'get-summary-data',
          arguments: { session: '999', worksheetName: 'sheet-sales', maxRows: 10 },
        });
        expect(JSON.stringify(result.content)).toContain('West');
        expect(getExecutor).toHaveBeenCalledWith('999');
      });
    } finally {
      executor.stop();
      await mock.close();
    }
  });
});
