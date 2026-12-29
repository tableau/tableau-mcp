import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { buildWebInstructions, WebMcpServer } from '../../../server.web.js';
import { resetServerListCacheForTests } from '../../../serverList.js';
import { stubDefaultEnvVars } from '../../../testShared.js';

// Real MCP SDK client and server over an in-memory transport. E2E can't cover list-servers: it needs
// external JWT auth (an IdP with discovery and JWKS) and a custom feature-gate provider.
vi.unmock('@modelcontextprotocol/server');
const mocks = vi.hoisted(() => ({ enabledFeatures: new Set<string>() }));

vi.mock('../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({
    isFeatureEnabled: vi.fn(async (name: string) => mocks.enabledFeatures.has(name)),
  })),
}));

vi.mock('../registrationConditions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../registrationConditions.js')>()),
  checkRegistrationConditions: vi.fn().mockResolvedValue({ registrationConditionsMet: true }),
}));

const SERVER = 'https://my-tableau-server.com';

describe('list-servers against the real MCP SDK server', () => {
  let dir: string;

  beforeEach(() => {
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    vi.stubEnv('AUTH', 'oauth');
    vi.stubEnv('OAUTH_ISSUER', 'https://idp.example.com');
    vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
    vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'true');

    resetServerListCacheForTests();
    dir = mkdtempSync(join(tmpdir(), 'list-servers-sdk-'));
    const path = join(dir, 'servers.json');
    writeFileSync(
      path,
      JSON.stringify({
        servers: [
          { id: 'prod', url: SERVER, description: 'Production' },
          { id: 'finance', url: 'https://finance.example.com/' },
        ],
      }),
    );
    vi.stubEnv('SERVER_LIST_PATH', path);
    mocks.enabledFeatures.clear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  async function withClient(fn: (client: Client) => Promise<void>): Promise<void> {
    const mcpServer = new McpServer(
      { name: 'list-servers-sdk', version: '0.0.0' },
      { instructions: buildWebInstructions() },
    );
    const server = new WebMcpServer({ mcpServer });
    await server.registerTools();

    const client = new Client({ name: 'list-servers-sdk-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await mcpServer.connect(serverTransport);
      await client.connect(clientTransport);
      await fn(client);
    } finally {
      await client.close();
      await mcpServer.close();
    }
  }

  it('is listed and returns the configured servers when the flag is on', async () => {
    mocks.enabledFeatures.add('multi-target-querying');

    await withClient(async (client) => {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain('list-servers');

      const result = await client.callTool({ name: 'list-servers', arguments: {} });
      expect(result.isError).toBe(false);
      const content = result.content as Array<{ type: string; text: string }>;
      expect(JSON.parse(content[0].text)).toEqual({
        servers: [
          { id: 'prod', url: SERVER, description: 'Production', isDefault: true },
          { id: 'finance', url: 'https://finance.example.com', isDefault: false },
        ],
      });
    });
  });

  it('is not listed when the flag is off', async () => {
    await withClient(async (client) => {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).not.toContain('list-servers');
    });
  });
});
