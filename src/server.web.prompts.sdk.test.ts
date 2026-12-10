import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';

import { WebMcpServer } from './server.web.js';
import { stubDefaultEnvVars } from './testShared.js';

vi.unmock('@modelcontextprotocol/server');
const mocks = vi.hoisted(() => ({
  enabledFeatures: new Set<string>(),
}));

vi.mock('./tools/web/registrationConditions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tools/web/registrationConditions.js')>()),
  checkRegistrationConditions: vi.fn().mockResolvedValue({ registrationConditionsMet: true }),
}));

vi.mock('./features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({
    isFeatureEnabled: vi.fn((name: string) => mocks.enabledFeatures.has(name)),
  })),
}));

async function connectToNewServer(): Promise<{ client: Client; server: WebMcpServer }> {
  const server = new WebMcpServer();
  await server.registerTools();
  const client = new Client({ name: 'prompts-capability-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.mcpServer.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

describe('prompts capability against the real MCP SDK server', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    mocks.enabledFeatures.clear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not advertise prompts when no prompt is registered', async () => {
    const { client, server } = await connectToNewServer();
    try {
      expect(client.getServerCapabilities()?.prompts).toBeUndefined();
      expect(client.getServerCapabilities()?.tools).toBeDefined();
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    } finally {
      await client.close();
      await server.mcpServer.close();
    }
  });

  it('advertises prompts and lists them when admin prompts are registered', async () => {
    vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
    mocks.enabledFeatures.add('admin-tools');

    const { client, server } = await connectToNewServer();
    try {
      expect(client.getServerCapabilities()?.prompts).toBeDefined();
      const names = (await client.listPrompts()).prompts.map((prompt) => prompt.name);
      expect(names).toContain('stale-content-cleanup-inform');
    } finally {
      await client.close();
      await server.mcpServer.close();
    }
  });
});
