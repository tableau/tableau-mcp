import { Client } from '@modelcontextprotocol/client';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Mock } from 'vitest';

import { SiteRole } from './sdks/tableau/types/user.js';
import { WebMcpServer } from './server.web.js';
import { ClientCapabilitiesWithUiExtension } from './server/mcpUiCapability.js';
import { stubDefaultEnvVars } from './testShared.js';
import { WebTool } from './tools/web/tool.js';
import { WebToolName } from './tools/web/toolName.js';
import { webToolFactories } from './tools/web/tools.js';

// stdio registers tools before `connect()`, so the client's capabilities are unknown at
// registration. These tests run the real SDK handshake to prove the registration is corrected
// once `initialize` brings them (W-25289119).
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

const UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';
const uiCapabilities: ClientCapabilitiesWithUiExtension = {
  extensions: { [UI_EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } },
};
// What Claude Code CLI sends: capabilities, but no UI extension.
const noUiCapabilities: ClientCapabilitiesWithUiExtension = {
  roots: { listChanged: true },
  elicitation: { form: {}, url: {} },
};

function createTool(opts: {
  name: string;
  app?: { resourceUri: string; hideWhenUnsupported?: boolean };
  appOnly?: boolean;
}): WebTool<any> {
  return {
    name: opts.name as WebToolName,
    server: {} as any,
    title: opts.name,
    description: opts.name,
    paramsSchema: {},
    annotations: {
      title: opts.name,
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    callback: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] }),
    disabled: false,
    requiredApiScopes: [],
    requiredMcpScopes: [],
    requiredConditionApiScopes: [],
    minRequiredRole: SiteRole.VIEWER,
    registrationConditions: [],
    logAndExecute: vi.fn(),
    notifyInvocation: vi.fn(),
    ...(opts.appOnly ? { meta: { ui: { visibility: ['app'] } } } : {}),
    ...(opts.app
      ? {
          app: {
            name: opts.name,
            resourceUri: opts.app.resourceUri,
            htmlPath: 'web/apps/dist/mcp-app.html',
            ...(opts.app.hideWhenUnsupported ? { hideWhenUnsupported: true } : {}),
          },
        }
      : {}),
  } as WebTool<any>;
}

type Fixture = {
  client: Client;
  server: WebMcpServer;
  hitlTool: WebTool<any>;
};

// Mirrors index.ts: register, then connect, then the client runs initialize + initialized.
async function connectOverStdioOrder(
  capabilities: ClientCapabilitiesWithUiExtension,
  beforeConnect?: (client: Client) => void,
): Promise<Fixture> {
  const hitlTool = createTool({ name: 'delete-content', app: { resourceUri: 'ui://test/hitl' } });
  vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
    hitlTool,
    // App-only, plain-registered (like confirm-delete-content).
    createTool({ name: 'confirm-delete-content', appOnly: true }),
    // hideWhenUnsupported app tool (like render-interactive-viz).
    createTool({
      name: 'render-app-only-viz',
      app: { resourceUri: 'ui://test/viz', hideWhenUnsupported: true },
    }),
  ]);

  const server = new WebMcpServer();
  await server.registerTools();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.mcpServer.connect(serverTransport);
  const client = new Client(
    { name: 'stdio-ui-client', version: '0.0.0' },
    { capabilities: capabilities as never },
  );
  beforeConnect?.(client);
  await client.connect(clientTransport);
  return { client, server, hitlTool };
}

async function callAndGetRenderable(fixture: Fixture): Promise<unknown> {
  await fixture.client.callTool({ name: 'delete-content', arguments: {} });
  const extra = (fixture.hitlTool.callback as unknown as Mock).mock.calls[0]?.[1] as
    { mcpAppToolsRenderable?: boolean } | undefined;
  return extra?.mcpAppToolsRenderable;
}

describe('stdio MCP Apps routing after the initialize handshake', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    vi.stubEnv('TRANSPORT', 'stdio');
    mocks.enabledFeatures.clear();
    mocks.enabledFeatures.add('mcp-apps');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('downgrades to plain tools and the text flow for a client without the UI extension', async () => {
    const fixture = await connectOverStdioOrder(noUiCapabilities);
    try {
      const { tools } = await fixture.client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toContain('delete-content');
      expect(names).not.toContain('confirm-delete-content');
      expect(names).not.toContain('render-app-only-viz');
      const hitl = tools.find((tool) => tool.name === 'delete-content');
      expect(hitl?._meta?.ui).toBeUndefined();

      const { resources } = await fixture.client.listResources();
      expect(resources.map((resource) => resource.uri)).toEqual([]);

      expect(await callAndGetRenderable(fixture)).toBe(false);
    } finally {
      await fixture.client.close();
      await fixture.server.mcpServer.close();
    }
  });

  it('keeps the app path and the panel flow for a client with the UI extension', async () => {
    const fixture = await connectOverStdioOrder(uiCapabilities);
    try {
      const { tools } = await fixture.client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining(['delete-content', 'confirm-delete-content', 'render-app-only-viz']),
      );
      const hitl = tools.find((tool) => tool.name === 'delete-content');
      expect(hitl?._meta?.ui).toEqual(expect.objectContaining({ resourceUri: 'ui://test/hitl' }));

      expect(await callAndGetRenderable(fixture)).toBe(true);
    } finally {
      await fixture.client.close();
      await fixture.server.mcpServer.close();
    }
  });

  // An `initialize` always carries capabilities, so the unknown-capability default never applies on
  // stdio: a UI-capable client keeps the panel even when it is false.
  it('ignores UNKNOWN_UI_CAPABILITY_RENDERS_APPS=false for a UI-capable stdio client', async () => {
    vi.stubEnv('UNKNOWN_UI_CAPABILITY_RENDERS_APPS', 'false');
    const fixture = await connectOverStdioOrder(uiCapabilities);
    try {
      const { tools } = await fixture.client.listTools();
      expect(tools.find((tool) => tool.name === 'delete-content')?._meta?.ui).toEqual(
        expect.objectContaining({ resourceUri: 'ui://test/hitl' }),
      );
      expect(await callAndGetRenderable(fixture)).toBe(true);
    } finally {
      await fixture.client.close();
      await fixture.server.mcpServer.close();
    }
  });

  it('notifies the client that the tool list changed when it downgrades', async () => {
    const listChanged = vi.fn();
    const fixture = await connectOverStdioOrder(noUiCapabilities, (client) =>
      client.setNotificationHandler('notifications/tools/list_changed', listChanged),
    );
    try {
      // Any round trip after `initialized` flushes the notifications sent while reconciling.
      await fixture.client.listTools();
      expect(listChanged).toHaveBeenCalled();
    } finally {
      await fixture.client.close();
      await fixture.server.mcpServer.close();
    }
  });
});
