import { Client, type ClientCapabilities } from '@modelcontextprotocol/client';
import { isToolVisibilityModelOnly } from '@modelcontextprotocol/ext-apps/app-bridge';
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { InMemoryTransport, McpServer, type Tool } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { getDesktopConfig } from './config.desktop.js';
import { TOOL_PROFILE_NAMES } from './desktop/episode-events.js';
import { getExpertiseCorpusEntryCount } from './desktop/expertise/index.js';
import { ExternalApiToolExecutor } from './desktop/externalApi/externalApiToolExecutor.js';
import { startMockExternalApiServer } from './desktop/externalApi/mockExternalApiServer.js';
import { SessionManager } from './desktop/session/sessionManager.js';
import * as sessionResolution from './desktop/session/sessionResolution.js';
import { buildCombinedInstructions } from './instructions.combined.js';
import * as loggerModule from './logging/logger.js';
import {
  DesktopMcpServer,
  getDesktopToolListEntry,
  getModelFacingToolEntry,
} from './server.desktop.js';
import { getRenameSheetTool } from './tools/desktop/api/renameSheet.js';
import { DesktopTool } from './tools/desktop/tool.js';
import { WORKSHEET_VIEW_TOOLS } from './utils/worksheetViewTools.js';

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
const profiles = [...TOOL_PROFILE_NAMES, '', 'bogus'];
const appCapabilities = { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } };

function watchAppLogs(prefix = 'MCP Apps ') {
  const spy = vi.spyOn(loggerModule, 'log');
  return () =>
    spy.mock.calls.map(([entry]) => entry).filter(({ message }) => message.startsWith(prefix));
}

async function withClient(
  shared: boolean,
  check: (client: Client) => Promise<void>,
  capabilities?: ClientCapabilities,
): Promise<void> {
  const config = getDesktopConfig();
  const mcpServer = shared
    ? new McpServer(
        { name: 'combined-test', version: '1' },
        {
          instructions: buildCombinedInstructions({
            sessionPinned: config.desktopSessionId !== undefined,
            profile: config.toolProfile,
            expertiseAvailable: getExpertiseCorpusEntryCount() > 0,
          }),
        },
      )
    : undefined;
  mcpServer?.registerTool('web-marker', { description: 'Web tool' }, () => ({ content: [] }));
  const server = new DesktopMcpServer({ mcpServer });
  const client = new Client({ name: 'worksheet-test', version: '1' }, { capabilities });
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

describe('Desktop MCP Apps', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each<{ capabilities?: ClientCapabilities; support: string }>([
    { capabilities: appCapabilities, support: `declared (${RESOURCE_MIME_TYPE})` },
    { capabilities: undefined, support: 'not declared' },
    { capabilities: { extensions: { [EXTENSION_ID]: {} } }, support: 'declared (no MIME types)' },
    {
      capabilities: {
        extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE, 'text/html', {}] } },
      },
      support: `declared (${RESOURCE_MIME_TYPE}, text/html)`,
    },
  ])(
    'logs client support once after initialization: $support',
    async ({ capabilities, support }) => {
      vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
      const logs = watchAppLogs();
      await withClient(
        false,
        async (client) => {
          expect(logs()).toEqual([
            {
              level: 'info',
              logger: 'DesktopMcpServer',
              message: `MCP Apps client support: ${support} [worksheet-test 1]`,
            },
          ]);
          await client.notification({ method: 'notifications/initialized' });
          await client.listTools();
          expect(logs()).toHaveLength(1);
        },
        capabilities,
      );
    },
  );

  it.each([
    { shared: false, enabled: 'false' },
    { shared: true, enabled: 'false' },
    { shared: true, enabled: 'true' },
  ])('skips app logs (shared=$shared, enabled=$enabled)', async ({ shared, enabled }) => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', enabled);
    const logs = watchAppLogs();
    await withClient(
      shared,
      async (client) => {
        await expect(client.readResource({ uri })).rejects.toThrow();
        await client.callTool({ name: 'list-instances' });
        expect(logs()).toEqual([]);
      },
      appCapabilities,
    );
  });

  it('skips tool call logs when the profile has no worksheet view', async () => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    vi.stubEnv('TOOL_PROFILE', 'demo');
    const logs = watchAppLogs();
    await withClient(false, async (client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).not.toContain(name);
      expect(tools.some((tool) => tool.name === 'list-instances')).toBe(true);
      await client.callTool({ name: 'list-instances' });
      expect(logs().map(({ message }) => message)).toEqual([
        expect.stringMatching(/^MCP Apps client support:/),
      ]);
    });
  });

  it.each(['1 rows=999 ms=0 ok\n2', '1'.repeat(11)])(
    'replaces the session %j in the tool call log',
    async (session) => {
      vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
      vi.stubEnv('TOOL_PROFILE', 'full');
      const calls = watchAppLogs('MCP Apps tool call');
      await withClient(false, async (client) => {
        await client.callTool({ name: 'get-summary-data', arguments: { session } });
        expect(calls().map(({ message }) => message)).toEqual([
          expect.stringMatching(
            /^MCP Apps tool call \(model or view\): get-summary-data session=invalid ms=\d+ error$/,
          ),
        ]);
      });
    },
  );

  it('logs an error when the tool callback rejects', async () => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    vi.stubEnv('TOOL_PROFILE', 'full');
    const calls = watchAppLogs('MCP Apps tool call');
    await withClient(false, async (client) => {
      vi.spyOn(DesktopTool.prototype, 'logAndExecute').mockRejectedValueOnce(
        new Error('callback failed'),
      );
      const result = await client.callTool({ name: 'list-instances' });
      expect(result.isError).toBe(true);
      expect(result.content).toContainEqual({ type: 'text', text: 'callback failed' });
      expect(calls().map(({ message }) => message)).toEqual([expect.stringMatching(/ error$/)]);
    });
  });

  it('logs a view-callable tool without rows and skips model-only calls', async () => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    vi.stubEnv('TOOL_PROFILE', 'full');
    const calls = watchAppLogs('MCP Apps tool call');
    await withClient(false, async (client) => {
      await client.callTool({ name: 'list-instances' });
      expect(calls()).toEqual([
        {
          level: 'info',
          logger: 'DesktopMcpServer',
          message: expect.stringMatching(
            /^MCP Apps tool call \(model or view\): list-instances ms=\d+ error$/,
          ),
        },
      ]);
      const rename = await client.callTool({
        name: 'rename-sheet',
        arguments: { sheet: 'sheet-sales', name: 'Renamed' },
      });
      expect(rename.isError).toBe(true);
      expect(calls()).toHaveLength(1);
    });
  });

  it('logs the resource URI once for each successful HTML read', async () => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    vi.stubEnv('TOOL_PROFILE', 'full');
    const reads = watchAppLogs('MCP Apps resource read:');
    const entry = {
      level: 'info',
      logger: 'DesktopMcpServer',
      message: `MCP Apps resource read: ${uri}`,
    };
    await withClient(false, async (client) => {
      await client.listResources();
      expect(reads()).toEqual([]);
      await client.readResource({ uri });
      expect(reads()).toEqual([entry]);
      await client.readResource({ uri });
      expect(reads()).toEqual([entry, entry]);
    });
  });

  it.each([
    { shared: false, profile: '' },
    ...profiles.map((profile) => ({ shared: true, profile })),
  ])(
    'limits worksheet previews to standalone Desktop (shared=$shared, profile=$profile)',
    async ({ shared, profile }) => {
      vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', undefined);
      vi.stubEnv('TOOL_PROFILE', profile);
      const off = new Map<string, Tool>();
      let instructions: string | undefined;
      await withClient(shared, async (client) => {
        for (const tool of (await client.listTools()).tools) {
          expect(tool._meta?.ui, tool.name).toBeUndefined();
          off.set(tool.name, tool);
        }
        instructions = client.getInstructions();
        expect(instructions).toBeDefined();
        expect(instructions).not.toContain(name);
        expect(off.has(name)).toBe(false);
        expect(off.has('web-marker')).toBe(shared);
        expect(off.has('get-summary-data')).toBe(profile !== 'demo');
        if (client.getServerCapabilities()?.resources) {
          expect((await client.listResources()).resources.map((r) => r.uri)).not.toContain(uri);
        }
      });

      vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
      await withClient(shared, async (client) => {
        const on = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
        if (shared) {
          expect(on.has(name)).toBe(false);
          expect(on).toEqual(off);
          expect(client.getInstructions()).toBe(instructions);
          if (client.getServerCapabilities()?.resources) {
            const { resources } = await client.listResources();
            expect(resources.filter((r) => r.uri.startsWith('ui://'))).toEqual([]);
          }
          return;
        }
        expect(client.getInstructions()?.match(/show-worksheet-data/g)).toEqual([name]);
        expect(on.get(name)?._meta).toEqual({
          ui: { resourceUri: uri },
          'ui/resourceUri': uri,
        });
        expect(on.get('rename-sheet')?._meta).toEqual({
          'anthropic/alwaysLoad': true,
          ui: { visibility: ['model'] },
        });
        on.delete(name);
        expect(JSON.stringify([...on.values()].map(getModelFacingToolEntry))).toBe(
          JSON.stringify([...off.values()].map(getModelFacingToolEntry)),
        );
        for (const [key, tool] of off) {
          const expected =
            tool.annotations?.readOnlyHint === true
              ? tool
              : { ...tool, _meta: { ...tool._meta, ui: { visibility: ['model'] } } };
          expect(on.get(key), key).toEqual(expected);
        }
        expect((await client.listResources()).resources).toContainEqual(
          expect.objectContaining({ uri, mimeType: RESOURCE_MIME_TYPE }),
        );
        const { contents } = await client.readResource({ uri });
        expect(contents).toEqual([
          { uri, mimeType: RESOURCE_MIME_TYPE, text: '<html>Worksheet</html>' },
        ]);
      });
    },
  );

  it.each(profiles)(
    'lists read-only tools the worksheet view can call (profile=%j)',
    async (profile) => {
      vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
      vi.stubEnv('TOOL_PROFILE', profile);
      await withClient(
        false,
        async (client) => {
          const { tools } = await client.listTools();
          const listed = tools.some((tool) => tool.name === name);
          if (profile === '') expect(listed).toBe(true);
          if (!listed) return;

          for (const toolName of WORKSHEET_VIEW_TOOLS) {
            const tool = tools.find((entry) => entry.name === toolName);
            assert.isDefined(tool, toolName);
            expect(isToolVisibilityModelOnly(tool), toolName).toBe(false);
            expect(tool.annotations?.readOnlyHint, toolName).toBe(true);
          }
        },
        appCapabilities,
      );
    },
  );

  it.each(profiles)('allows views to call only read-only tools (profile=%j)', async (profile) => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    vi.stubEnv('TOOL_PROFILE', profile);
    const register = vi.spyOn(McpServer.prototype, 'registerTool');
    await withClient(false, async (client) => {
      const registered = new Map(register.mock.calls.map(([key, config]) => [key, config._meta]));
      const { tools } = await client.listTools();
      const listed = tools.some((tool) => tool.name === name);
      if (listed) {
        expect(
          tools.find((tool) => tool.name === 'get-summary-data')?.annotations?.readOnlyHint,
        ).toBe(true);
      }
      for (const tool of tools) {
        expect(registered.has(tool.name), tool.name).toBe(true);
        expect(registered.get(tool.name), tool.name).toEqual(tool._meta);
        const ui = tool._meta?.ui as { visibility?: string[] } | undefined;
        if (tool.annotations?.readOnlyHint === true) {
          expect(ui?.visibility, tool.name).toBeUndefined();
        } else {
          expect(ui?.visibility, tool.name).toEqual(['model']);
        }
      }
      expect(client.getInstructions()?.includes(name)).toBe(listed);
      expect(listed).toBe(profile !== 'demo');
    });
  });

  it('limits a tool with no readOnlyHint to the model', async () => {
    const tool = getRenameSheetTool(new DesktopMcpServer());
    Reflect.deleteProperty(tool.annotations, 'readOnlyHint');
    const entry = await getDesktopToolListEntry(tool, true);
    expect(entry.annotations?.readOnlyHint).toBeUndefined();
    expect(entry._meta?.ui).toEqual({ visibility: ['model'] });
  });

  it('keeps rows out of the launch result and resolves the same worksheet for the view', async () => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    vi.stubEnv('TOOL_PROFILE', 'full');
    const calls = watchAppLogs('MCP Apps tool call');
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
      await withClient(false, async (client) => {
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
          note: 'Call get-summary-data for values.',
          refine: {
            id: expect.stringMatching(/^[0-9a-f]{8}$/),
            sortBy: [],
            topN: {
              ok: false,
              reason: 'could not identify a single categorical dimension to rank.',
            },
          },
          shape: '2 rows x 3 columns',
          columns: ['Region', 'Sales', 'Profit'],
        });
        const { refine } = launch.structuredContent as { refine: { id: string } };
        expect(JSON.stringify(launch).replaceAll(refine.id, '')).not.toMatch(/West|East|1200/);
        const result = await client.callTool({
          name: 'get-summary-data',
          arguments: { session: '999', worksheetName: 'sheet-sales', maxRows: 11 },
        });
        expect(JSON.stringify(result.content)).toContain('West');
        expect(getExecutor).toHaveBeenCalledWith('999');
        const missing = await client.callTool({
          name: 'get-summary-data',
          arguments: { session: '999', worksheetName: 'missing' },
        });
        expect(missing.isError).toBe(true);
        const messages = calls().map(({ message }) => message);
        expect(messages.join(' ')).not.toMatch(
          /West|East|1200|Sales by Region|sheet-sales|missing/,
        );
        expect(messages).toEqual([
          expect.stringMatching(
            /^MCP Apps tool call \(model or view\): show-worksheet-data maxRows=10 rows=2 ms=\d+ ok$/,
          ),
          expect.stringMatching(
            /^MCP Apps tool call \(model or view\): get-summary-data session=999 maxRows=11 rows=2 ms=\d+ ok$/,
          ),
          expect.stringMatching(
            /^MCP Apps tool call \(model or view\): get-summary-data session=999 ms=\d+ error$/,
          ),
        ]);
      });
    } finally {
      executor.stop();
      await mock.close();
    }
  });
});
