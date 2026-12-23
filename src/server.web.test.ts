vi.mock('./skills/repository.js', () => ({
  fetchSkillFiles: vi.fn(async () => [
    {
      directoryName: 'fixture',
      files: new Map([
        ['SKILL.md', Buffer.from('---\nname: fixture\ndescription: Test skill\n---\n')],
      ]),
    },
  ]),
}));

import { McpServer, type ServerContext } from '@modelcontextprotocol/server';
import type { Mock, MockedFunction } from 'vitest';

import features from '../features.json';
import { ServiceUnavailableError } from './errors/mcpToolError.js';
import * as logger from './logging/logger.js';
import { SiteRole } from './sdks/tableau/types/user.js';
import {
  buildWebInstructions,
  serverName,
  WebMcpServer,
  type WebToolRegistrationCallback,
} from './server.web.js';
import { ClientCapabilitiesWithUiExtension } from './server/mcpUiCapability.js';
import { TableauAuthInfo } from './server/oauth/schemas.js';
import {
  getConditionApiScopesForTool,
  getRequiredApiScopesForTool,
  getRequiredMcpScopesForTool,
  MCP_WILDCARD_SCOPE,
} from './server/oauth/scopes.js';
import { getMcpAppsRenderableOverride } from './server/requestUtils.js';
import { resetSkillRegistry } from './skills/registry.js';
import { fetchSkillFiles } from './skills/repository.js';
import { stubDefaultEnvVars, testProductVersion } from './testShared.js';
import { toStandardSchema } from './tools/toolContext.js';
import { getInspectKnowledgeContextTool } from './tools/web/knowledge/inspectKnowledgeContext.js';
import { getManageKnowledgeContextTool } from './tools/web/knowledge/manageKnowledgeContext.js';
import { getQueryKnowledgeContextTool } from './tools/web/knowledge/queryKnowledgeContext.js';
import { getQueryDatasourceTool } from './tools/web/queryDatasource/queryDatasource.js';
import { REGISTRATION_CONDITION_API_SCOPES } from './tools/web/registrationConditions.js';
import { WebTool } from './tools/web/tool.js';
import { webToolGroups, WebToolName, webToolNames } from './tools/web/toolName.js';
import { webToolFactories } from './tools/web/tools.js';
import invariant from './utils/invariant.js';
import { Provider } from './utils/provider.js';

const mocks = vi.hoisted(() => ({
  mockRegisterAppTool: vi.fn(),
  mockRegisterAppResource: vi.fn(),
  mockFeatureGate: {
    isFeatureEnabled: vi.fn((_featureName: string) => false),
  },
  mockReadFile: vi.fn(),
  mockRunningAsSea: vi.fn(() => false),
  mockReadSeaAssetText: vi.fn(),
  mockGetCurrentUserSiteRole: vi.fn(),
  mockAssertAdmin: vi.fn(),
  mockCheckRegistrationConditions: vi.fn(),
  mockIsKnownNoUiClient: vi.fn<(clientId: string | undefined) => boolean>(() => false),
}));

vi.mock('./server/mcpUiCapability.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./server/mcpUiCapability.js')>()),
  isKnownNoUiClient: (clientId: string | undefined) => mocks.mockIsKnownNoUiClient(clientId),
}));

const UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';

vi.mock('@modelcontextprotocol/ext-apps/server', () => ({
  registerAppTool: mocks.mockRegisterAppTool,
  registerAppResource: mocks.mockRegisterAppResource,
  RESOURCE_MIME_TYPE: 'text/html',
  // Mirror ext-apps' real getUiCapability: return the SEP-1724 UI extension object, if present.
  getUiCapability: (capabilities: { extensions?: Record<string, unknown> } | undefined) =>
    capabilities?.extensions?.[UI_EXTENSION_ID],
}));

// Client capabilities advertising MCP-Apps rendering support (uses the mocked RESOURCE_MIME_TYPE).
const uiCapableClientCapabilities: ClientCapabilitiesWithUiExtension = {
  extensions: { [UI_EXTENSION_ID]: { mimeTypes: ['text/html'] } },
};

vi.mock('./features/init.js', () => ({
  getFeatureGate: vi.fn(() => mocks.mockFeatureGate),
}));

// No group ships yet, so the group tests run against a stand-in.
vi.mock('./server/oauth/groupScopes.js', () => ({
  GROUP_SCOPES: {
    'tableau:test_group:all': [
      'tableau:content:read',
      'tableau:insight_definitions_metrics:read',
      'tableau:insight_metrics:read',
      'tableau:insights:read',
      'tableau:permissions:read',
    ],
  },
}));

vi.mock('fs/promises', () => ({
  readFile: (...args: any[]) => mocks.mockReadFile(...args),
}));

vi.mock('./utils/sea.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/sea.js')>()),
  runningAsSea: mocks.mockRunningAsSea,
  readSeaAssetText: mocks.mockReadSeaAssetText,
}));

vi.mock('./tools/web/adminGate.js', () => ({
  getCurrentUserSiteRole: mocks.mockGetCurrentUserSiteRole,
  assertAdmin: mocks.mockAssertAdmin,
}));

// Only the capability probe is stubbed — the real `getUnmetConditionInstructions` is kept so the
// instructions assertions below verify the copy users actually receive.
vi.mock('./tools/web/registrationConditions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tools/web/registrationConditions.js')>();
  return {
    ...actual,
    checkRegistrationConditions: mocks.mockCheckRegistrationConditions,
  };
});

// Auto-mock the telemetry logger so the registration-time warning is captured as a spy call.
vi.mock('./logging/logger.js');

// The v2 context a registered tool callback receives.
function getMockServerContext(): ServerContext {
  return {
    sessionId: 'test-session',
    mcpReq: {
      id: 2,
      signal: new AbortController().signal,
      _meta: undefined,
      notify: vi.fn(),
      send: vi.fn(),
    },
  } as unknown as ServerContext;
}

describe('server', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    mocks.mockRegisterAppTool.mockClear();
    mocks.mockRegisterAppResource.mockClear();
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(false);
    mocks.mockReadFile.mockClear();
    mocks.mockRunningAsSea.mockReset().mockReturnValue(false);
    mocks.mockReadSeaAssetText.mockReset();
    mocks.mockGetCurrentUserSiteRole.mockReset().mockResolvedValue('SiteAdministratorCreator');
    mocks.mockAssertAdmin.mockReset();
    mocks.mockCheckRegistrationConditions
      .mockReset()
      .mockResolvedValue({ registrationConditionsMet: true });
    (logger.log as MockedFunction<typeof logger.log>).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Helper functions
  function getServer(opts?: {
    capabilities?: ClientCapabilitiesWithUiExtension;
    clientId?: string;
    shared?: boolean;
    mcpAppsRenderable?: false;
  }): WebMcpServer {
    const mcpServer = opts?.shared
      ? new McpServer(
          { name: 'combined-test', version: '0.0.0' },
          { capabilities: { tools: {} }, instructions: buildWebInstructions() },
        )
      : undefined;
    if (mcpServer) {
      (mcpServer.server as unknown as { _instructions?: string })._instructions =
        buildWebInstructions();
    }
    const server = new WebMcpServer({
      mcpServer,
      capabilities: opts?.capabilities,
      clientId: opts?.clientId,
      mcpAppsRenderable: opts?.mcpAppsRenderable,
    });
    server.mcpServer.registerTool = vi.fn();
    server.mcpServer.registerPrompt = vi.fn();
    return server;
  }

  function createMockAppTool(opts?: {
    hideWhenUnsupported?: boolean;
    htmlPath?: string;
    name?: WebToolName;
  }): WebTool<any> {
    return {
      name: opts?.name ?? ('mock-app-tool' as WebToolName),
      server: {} as any,
      title: 'Test App Tool',
      description: 'Test App Tool',
      paramsSchema: {},
      annotations: {
        title: 'Test App Tool',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      callback: vi.fn().mockResolvedValue({ content: [] }),
      disabled: false,
      requiredApiScopes: [],
      requiredMcpScopes: [],
      requiredConditionApiScopes: [],
      minRequiredRole: SiteRole.VIEWER,
      registrationConditions: [],
      logAndExecute: vi.fn(),
      notifyInvocation: vi.fn(),
      app: {
        name: 'test-app',
        resourceUri: 'tableau://app/test',
        htmlPath: opts?.htmlPath ?? 'web/apps/dist/mcp-app.html',
        ...(opts?.hideWhenUnsupported ? { hideWhenUnsupported: true } : {}),
      },
    };
  }

  it('should register tools', async () => {
    const server = getServer();
    await server.registerTools();

    const allTools = await Promise.all(
      webToolFactories.map((toolFactory) => toolFactory(server, testProductVersion)),
    );
    const disabledFlags = await Promise.all(allTools.map((tool) => Provider.from(tool.disabled)));
    const tools = allTools.filter((_, i) => !disabledFlags[i]);
    for (const tool of tools) {
      expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
        tool.name,
        {
          title: await Provider.from(tool.title),
          description: await Provider.from(tool.description),
          inputSchema: toStandardSchema(await Provider.from(tool.paramsSchema)),
          annotations: await Provider.from(tool.annotations),
        },
        expect.any(Function),
      );
    }
  });

  // The scope layer advertises each tool's registration-condition probe scopes from a
  // `conditionApiScopes` field in scopes.ts's toolScopeMap. Those scopes must match what the tool
  // instance's declared `registrationConditions` map to via REGISTRATION_CONDITION_API_SCOPES. If the
  // two drift, a conditional tool's probe scope silently stops being advertised. This asserts they
  // stay identical for every tool.
  it('should keep toolScopeMap conditionApiScopes in sync with each tool instance registrationConditions', async () => {
    const server = getServer();
    const allTools = await Promise.all(
      webToolFactories.map((toolFactory) => toolFactory(server, testProductVersion)),
    );

    for (const tool of allTools) {
      const expectedScopes = [
        ...new Set(
          tool.registrationConditions.flatMap((condition) => [
            ...REGISTRATION_CONDITION_API_SCOPES[condition],
          ]),
        ),
      ].sort();
      const mapScopes = [...getConditionApiScopesForTool(tool.name)].sort();
      expect(mapScopes, `condition scope mismatch for ${tool.name}`).toEqual(expectedScopes);
      // The instance field (used by scope-based tool omission) must carry the same probe scopes.
      expect(
        [...tool.requiredConditionApiScopes].sort(),
        `requiredConditionApiScopes mismatch for ${tool.name}`,
      ).toEqual(expectedScopes);
    }
  });

  it('should use the web variant server name', () => {
    expect(new WebMcpServer().name).toBe(serverName);
  });

  it('advertises the skills extension capability when skills-over-mcp is enabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (name: string) => name === 'skills-over-mcp',
    );
    const server = getServer();
    await server.registerTools();

    expect(server.mcpServer.server.registerCapabilities).toHaveBeenCalledWith({
      extensions: { 'io.modelcontextprotocol/skills': { directoryRead: false } },
    });
  });

  it('does not advertise the skills extension capability when skills-over-mcp is disabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(() => false);
    const server = getServer();
    await server.registerTools();

    expect(server.mcpServer.server.registerCapabilities).not.toHaveBeenCalled();
  });

  it('registers tools without starting a skills download', async () => {
    resetSkillRegistry();
    vi.mocked(fetchSkillFiles).mockClear();
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (name: string) => name === 'skills-over-mcp',
    );
    const server = getServer();
    await server.registerTools();
    expect(server.mcpServer.registerTool).toHaveBeenCalled();
    expect(fetchSkillFiles).not.toHaveBeenCalled();
  });

  it('keeps Tableau tools available when the public skills repository cannot be loaded', async () => {
    resetSkillRegistry();
    vi.mocked(fetchSkillFiles).mockRejectedValueOnce(new Error('Repository unavailable'));
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (name: string) => name === 'skills-over-mcp',
    );
    const server = getServer();
    try {
      await expect(server.registerTools()).resolves.toBeUndefined();
      expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
        'list-workbooks',
        expect.anything(),
        expect.any(Function),
      );
      const call = vi
        .mocked(server.mcpServer.server.setRequestHandler)
        .mock.calls.find(([method]) => method === 'skills/list');
      expect(call).toBeDefined();
      const handler = call![2] as (params: unknown) => Promise<unknown>;
      await expect(handler({})).rejects.toThrow('Skills repository unavailable.');
    } finally {
      resetSkillRegistry();
    }
  });

  const adminPromptNamesInInstructions = [
    'stale-content-cleanup-inform',
    'stale-content-cleanup-apply',
    'job-optimization-inform',
    'extract-optimization-apply',
    'user-license-reclamation-inform',
    'user-license-reclamation-apply',
  ];

  // McpServer is globally mocked (see testSetup.ts) and does not copy the constructor's
  // `instructions` into `server._instructions` like the real SDK, so seed it to mirror the handshake.
  async function getRegisteredInstructions(): Promise<string> {
    vi.mocked(McpServer).mockClear();
    const server = getServer();
    const constructorOptions = vi.mocked(McpServer).mock.calls[0]?.[1] as
      { instructions?: string } | undefined;
    const sdkServer = server.mcpServer.server as unknown as { _instructions?: string };
    sdkServer._instructions = constructorOptions?.instructions;
    await server.registerTools();
    return sdkServer._instructions ?? '';
  }

  // Admin tools are enabled when EITHER ADMIN_TOOLS_ENABLED is set OR the admin-tools flag is on, so
  // each of these scenarios (both on, env-only, flag-only) surfaces the full admin guidance block.
  it.each([
    {
      scenario: 'ADMIN_TOOLS_ENABLED is "true" and the admin-tools flag is ON',
      env: 'true',
      flag: true,
    },
    {
      scenario: 'ADMIN_TOOLS_ENABLED is "true" but the admin-tools flag is OFF',
      env: 'true',
      flag: false,
    },
    {
      scenario: 'the admin-tools flag is ON but ADMIN_TOOLS_ENABLED is unset',
      env: undefined,
      flag: true,
    },
  ])(
    'should include admin site-health guidance in instructions when $scenario',
    async ({ env, flag }) => {
      vi.stubEnv('ADMIN_TOOLS_ENABLED', env);
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
        (featureName: string) => flag && featureName === 'admin-tools',
      );
      const instructions = await getRegisteredInstructions();

      // Admin capability menu + generic-intent tie-in.
      expect(instructions).toContain('site-administration capabilities');
      expect(instructions).toContain('general admin/site-health');
      expect(instructions).toContain('query-admin-insights');
      // Every query-admin-insights kind must be named with its routing gloss so the model can map
      // intent to a kind (W-23757366). Assert kind+gloss, not the bare kind: bare kinds collide
      // with other substrings (e.g. 'stale-content' is inside 'stale-content-cleanup-inform').
      for (const kindRouting of [
        'ts-events audit events',
        'ts-users logins/last access',
        'site-content metadata/size',
        'job-performance refresh history',
        'stale-content stale report',
      ]) {
        expect(instructions).toContain(kindRouting);
      }
      // Every packaged admin prompt must be named by its exact invokable identifier so a fresh
      // session can discover and correctly invoke it without any external doc-feeding (W-23757369).
      // These names are kept in lockstep with the registered prompts in src/prompts/index.ts.
      for (const promptName of adminPromptNamesInInstructions) {
        expect(instructions).toContain(promptName);
      }
      // The model cannot call prompts/get (prompts are user-invoked slash commands), so the
      // instructions point it at the model-readable workflow resources instead (W-23757369).
      expect(instructions).not.toContain('prompts/get');
      expect(instructions).toContain('tableau-mcp://admin-workflows/<prompt-name>');
      expect(instructions).toContain('slash-command prompt');
      expect(instructions).toContain('If you cannot read MCP resources');
      // The inform (read-only) vs apply (destructive) distinction is stated explicitly.
      expect(instructions).toContain('read-only report');
      expect(instructions).toContain('dry-run by default');
      // Output-formatting nudge so chat/Slack surfaces render admin/list results as tables.
      // Assert on a distinctive slice of the actual clause, not the bare words "Markdown tables",
      // so a future edit that drops the rendering guidance can't silently pass.
      expect(instructions).toContain('present them as Markdown tables');
      expect(instructions).toContain('to a chat or Slack surface');
      // Admin-invocation nudge: the model must not gate admin-tool use on the user restating admin
      // status — the per-call assertAdmin gate authorizes each call and cleanly rejects non-admins.
      expect(instructions).toContain('Do not require the user to state or re-confirm admin status');

      // The admin block is appended after the base guidance, never spliced into the base sentence.
      expect(instructions.startsWith('Tableau MCP exposes tools')).toBe(true);
      const adminStart = instructions.indexOf('site-administration capabilities');
      const clauseStart = instructions.indexOf('present them as Markdown tables');
      expect(adminStart).toBeGreaterThan(-1);
      expect(clauseStart).toBeGreaterThan(adminStart);
    },
  );

  it('should omit admin guidance from instructions when both ADMIN_TOOLS_ENABLED and the admin-tools flag are off', async () => {
    vi.stubEnv('ADMIN_TOOLS_ENABLED', undefined);
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(() => false);
    const instructions = await getRegisteredInstructions();

    // Base guidance is still present...
    expect(instructions).toContain('Tableau MCP exposes tools');
    // ...but nothing from the admin-only block.
    expect(instructions).not.toContain('site-administration capabilities');
    expect(instructions).not.toContain('general admin/site-health');
    expect(instructions).not.toContain('query-admin-insights');
    for (const promptName of adminPromptNamesInInstructions) {
      expect(instructions).not.toContain(promptName);
    }
    expect(instructions).not.toContain('Markdown tables');
    expect(instructions).not.toContain('tableau-mcp://admin-workflows/');
    expect(instructions).not.toContain(
      'Do not require the user to state or re-confirm admin status',
    );
  });

  it('should not register disabled tools', async () => {
    const server = getServer();
    await server.registerTools();

    const allDisabledTools = await Promise.all(
      webToolFactories.map((toolFactory) => toolFactory(server, testProductVersion)),
    );
    const disabledToolFlags = await Promise.all(
      allDisabledTools.map((tool) => Provider.from(tool.disabled)),
    );
    const disabledTools = allDisabledTools.filter((_, i) => disabledToolFlags[i]);
    for (const tool of disabledTools) {
      expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
        tool.name,
        expect.anything(),
        expect.anything(),
      );
    }
  });

  describe('publishing tool discovery', () => {
    const publishingNames = [
      'request-workbook-upload',
      'request-datasource-upload',
      'publish-workbook',
      'publish-datasource',
    ];
    const caller = {
      username: 'publisher@example.com',
      userId: 'test-user-id',
      server: 'https://tableau.example.com',
      siteId: 'test-site-id',
      siteName: 'test-site',
    };
    const authModes: Array<{ label: string; auth: TableauAuthInfo | undefined }> = [
      { label: 'server credentials', auth: undefined },
      { label: 'embedded OAuth', auth: { type: 'X-Tableau-Auth', ...caller } },
      { label: 'Tableau OAuth', auth: { type: 'Bearer', ...caller, raw: 'test-token' } },
      { label: 'Passthrough', auth: { type: 'Passthrough', ...caller, raw: 'test-token' } },
    ];

    it.each(
      authModes.flatMap((mode) => [
        { ...mode, s3: false },
        { ...mode, s3: true },
      ]),
    )(
      'registers datasource and workbook publishing tools alike for $label with S3=$s3',
      async ({ auth, s3 }) => {
        vi.stubEnv('MCP_S3_BUCKET', s3 ? 'publish-uploads' : '');
        vi.stubEnv('INCLUDE_TOOLS', publishingNames.join(','));
        mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
          (featureName: string) => featureName === 'datasource-authoring',
        );
        const server = getServer();
        await server.registerTools(auth);
        const registered = vi
          .mocked(server.mcpServer.registerTool)
          .mock.calls.map((call) => call[0]);
        expect(registered.sort()).toEqual([...publishingNames].sort());
      },
    );
  });

  describe('scope omission', () => {
    const bearerAuth: TableauAuthInfo = {
      type: 'Bearer',
      username: 'user@example.com',
      userId: 'test-user-id',
      server: 'https://tableau.example.com',
      siteId: 'test-site-id',
      siteName: 'test-site',
      raw: 'test-token',
    };
    // list-datasources and query-datasource share MCP scope tableau:mcp:datasource:read; their API
    // scopes differ (query-datasource additionally needs viz_data_service:read), so a grant scoped to
    // list-datasources' API scopes covers list-datasources but not query-datasource.
    const mcpScopes = (tool: WebToolName): string[] => [...getRequiredMcpScopesForTool(tool)];
    const apiScopes = (tool: WebToolName): string[] => [...getRequiredApiScopesForTool(tool)];
    const allScopes = (tool: WebToolName): string[] => [...mcpScopes(tool), ...apiScopes(tool)];
    const registeredNames = (server: WebMcpServer): string[] =>
      vi.mocked(server.mcpServer.registerTool).mock.calls.map((call) => call[0]);

    beforeEach(() => {
      vi.stubEnv('INCLUDE_TOOLS', 'list-datasources,query-datasource');
    });

    it('omits a tool whose required API scope is not granted', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      // Covers list-datasources (MCP + API) and query-datasource's shared MCP scope, but not its
      // viz_data_service:read API scope.
      await server.registerTools(bearerAuth, allScopes('list-datasources'));
      const registered = registeredNames(server);
      expect(registered).toContain('list-datasources');
      expect(registered).not.toContain('query-datasource');
    });

    it('omits a tool whose required MCP scope is not granted, even when its API scopes are', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      // All API scopes for both tools, but NOT the shared tableau:mcp:datasource:read MCP scope.
      await server.registerTools(bearerAuth, [
        ...apiScopes('list-datasources'),
        ...apiScopes('query-datasource'),
      ]);
      const registered = registeredNames(server);
      expect(registered).not.toContain('list-datasources');
      expect(registered).not.toContain('query-datasource');
    });

    it('registers a tool when the grant covers all of its required MCP and API scopes', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      await server.registerTools(bearerAuth, [
        ...allScopes('list-datasources'),
        ...allScopes('query-datasource'),
      ]);
      const registered = registeredNames(server);
      expect(registered).toContain('list-datasources');
      expect(registered).toContain('query-datasource');
    });

    it('registers a tool whose optional API scope is not granted (optional scopes never gate registration)', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      vi.stubEnv('INCLUDE_TOOLS', 'publish-workbook');
      const server = getServer();
      // publish-workbook declares tableau:permissions:read as an OPTIONAL api scope (read by a
      // separate REST session after publishing). The grant of everything it REQUIRES does not carry
      // that scope...
      const grant = allScopes('publish-workbook');
      expect(grant).not.toContain('tableau:permissions:read');
      // ...and the tool must still register: optional scopes are advertised, never required, so a
      // token missing one never causes omission.
      await server.registerTools(bearerAuth, grant);
      expect(registeredNames(server)).toContain('publish-workbook');
    });

    it('treats the MCP wildcard as granting every MCP scope, but not API scopes', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
        (featureName: string) => featureName === 'mcp-wildcard-scope',
      );
      const server = getServer();
      // The wildcard covers both tools' shared MCP scope; only list-datasources' API scopes are granted.
      await server.registerTools(bearerAuth, [
        MCP_WILDCARD_SCOPE,
        ...apiScopes('list-datasources'),
      ]);
      const registered = registeredNames(server);
      expect(registered).toContain('list-datasources');
      expect(registered).not.toContain('query-datasource');
    });

    it('does not treat the MCP wildcard as granting MCP scopes when the mcp-wildcard-scope flag is off', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      await server.registerTools(bearerAuth, [
        MCP_WILDCARD_SCOPE,
        ...apiScopes('list-datasources'),
      ]);
      const registered = registeredNames(server);
      expect(registered).not.toContain('list-datasources');
      expect(registered).not.toContain('query-datasource');
    });

    describe('with a group scope granted', () => {
      // list-pulse-metrics-from-metric-ids needs only API scopes inside the group; query-datasource
      // also needs viz_data_service:read, which is outside it.
      const grant = [
        'tableau:mcp:pulse:read',
        'tableau:mcp:datasource:read',
        'tableau:test_group:all',
        'tableau:mcp_site_settings:read',
      ];

      beforeEach(() => {
        vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
        vi.stubEnv('INCLUDE_TOOLS', 'list-pulse-metrics-from-metric-ids,query-datasource');
      });

      it('treats a group scope as granting its member API scopes', async () => {
        mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
          (featureName: string) => featureName === 'scope-groupings',
        );
        const server = getServer();
        await server.registerTools(bearerAuth, grant);
        const registered = registeredNames(server);
        expect(registered).toContain('list-pulse-metrics-from-metric-ids');
        expect(registered).not.toContain('query-datasource');
      });

      it('does not treat a group scope as granting its members when scope groupings are off', async () => {
        const server = getServer();
        await server.registerTools(bearerAuth, grant);
        expect(registeredNames(server)).not.toContain('list-pulse-metrics-from-metric-ids');
      });
    });

    it('omits nothing when no explicit scope grant is present (e.g. PAT, stdio, passthrough)', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      // No grantedScopes argument: the grant is unknown, so assume full access.
      await server.registerTools(bearerAuth);
      const registered = registeredNames(server);
      expect(registered).toContain('list-datasources');
      expect(registered).toContain('query-datasource');
    });

    it('omits nothing when enforceScopes is off, even for a non-empty grant with no MCP scopes', async () => {
      // enforceScopes off: the operator opted out of scope-based access control, so the grant is not
      // an authoritative authorization signal. A caller can still present a non-empty grant that carries
      // only API scopes and no MCP scopes (here, just tableau:mcp_site_settings:read) — which must NOT
      // omit every tool. The MCP check passes because requiredMcpScopes is [] when enforcement is off
      // (getRequiredMcpScopesForTool); the API check is gated off explicitly. Mirrors request-time
      // enforcement (authMiddleware).
      vi.stubEnv('OAUTH_DISABLE_SCOPES', 'true');
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      await server.registerTools(bearerAuth, ['tableau:mcp_site_settings:read']);
      const registered = registeredNames(server);
      expect(registered).toContain('list-datasources');
      expect(registered).toContain('query-datasource');
    });

    it('omits nothing and adds no missing-scopes note with a full grant', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      await server.registerTools(bearerAuth, [
        ...allScopes('list-datasources'),
        ...allScopes('query-datasource'),
      ]);
      const registered = registeredNames(server);
      expect(registered).toContain('list-datasources');
      expect(registered).toContain('query-datasource');
      expect(getInstructions(server)).not.toContain("doesn't include access to these tools");
    });

    it('omits unusable tools and adds the missing-scopes note with a subset grant', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      // Covers list-datasources fully but not query-datasource's extra viz_data_service:read scope.
      await server.registerTools(bearerAuth, allScopes('list-datasources'));
      const registered = registeredNames(server);
      expect(registered).toContain('list-datasources');
      expect(registered).not.toContain('query-datasource');
      expect(getInstructions(server)).toContain("doesn't include access to these tools");
    });

    it('still enforces MCP scopes but not API scopes when API scopes are not advertised', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'false');
      const server = getServer();
      // Only the shared MCP scope, no API scopes at all: both tools register because the API scope
      // check is skipped when API scopes are not advertised.
      await server.registerTools(bearerAuth, mcpScopes('list-datasources'));
      const registered = registeredNames(server);
      expect(registered).toContain('list-datasources');
      expect(registered).toContain('query-datasource');
    });

    it('adds an initialization note when tools are omitted for missing scopes', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      vi.mocked(McpServer).mockClear();
      const server = getServer();
      const constructorOptions = vi.mocked(McpServer).mock.calls[0]?.[1] as
        { instructions?: string } | undefined;
      const sdkServer = server.mcpServer.server as unknown as { _instructions?: string };
      sdkServer._instructions = constructorOptions?.instructions;
      await server.registerTools(bearerAuth, allScopes('list-datasources'));
      expect(sdkServer._instructions).toContain("doesn't include access to these tools");
      expect(sdkServer._instructions).toContain('reconnect Tableau');
    });

    it('names omitted tools neutrally in the initialize instructions', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      vi.stubEnv('INCLUDE_TOOLS', 'list-datasources,query-datasource');
      const server = getServer();
      // Subset grant covers list-datasources but not query-datasource (its extra viz_data_service:read
      // scope), so only query-datasource is named.
      await server.registerTools(bearerAuth, allScopes('list-datasources'));
      const instructions = getInstructions(server);
      expect(instructions).toContain("doesn't include access to these tools: query-datasource.");
      // Neutral: no imperative that misfires for a deliberately-limited connection.
      expect(instructions).not.toContain('you must');
      // Internal plumbing must never leak into user copy.
      expect(instructions).not.toMatch(/tableau:mcp:/);
    });

    it('adds no scope-omission note when nothing is omitted for scopes', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      const server = getServer();
      await server.registerTools(bearerAuth, [
        ...allScopes('list-datasources'),
        ...allScopes('query-datasource'),
      ]);
      expect(getInstructions(server)).not.toContain("doesn't include access to these tools");
    });

    it('read-only grant registers the read tool and omits the write tool (G6, ADVERTISE_API_SCOPES=true)', async () => {
      // Regression guard: a read-only token lists read tools but not write tools. download-workbook is
      // read; publish-workbook is write. Grant covers the reader (incl. its API scopes) + mandatory,
      // but not the writer's scopes — so the writer is omitted at registration.
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      vi.stubEnv('INCLUDE_TOOLS', 'download-workbook,publish-workbook');
      const server = getServer();
      await server.registerTools(bearerAuth, [
        ...allScopes('download-workbook'),
        'tableau:mcp_site_settings:read',
      ]);
      const registered = registeredNames(server);
      expect(registered).toContain('download-workbook');
      expect(registered).not.toContain('publish-workbook');
      expect(getInstructions(server)).toContain("doesn't include access to these tools");
    });

    it('omits run-flow with the reconnect note for a main-era grant lacking tableau:flow_runs:read (W-25002517)', async () => {
      // run-flow's signed confirmation token hashes the flow's newest runs into its pre-state, so the
      // tool now requires tableau:flow_runs:read. A token consented before that change holds run-flow's
      // old scope set; under subset mode the tool must be omitted (not registered and then 403 on
      // every call) and the session told to reconnect.
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      vi.stubEnv('DISABLE_STRICT_SCOPE_MATCH', 'true');
      vi.stubEnv('FLOW_WRITE_TOOLS_ENABLED', 'true');
      vi.stubEnv('INCLUDE_TOOLS', 'run-flow,cancel-flow-run');
      expect(apiScopes('run-flow')).toContain('tableau:flow_runs:read');
      const mainEraRunFlowGrant = allScopes('run-flow').filter(
        (scope) => scope !== 'tableau:flow_runs:read',
      );
      const server = getServer();

      await server.registerTools(bearerAuth, [
        ...mainEraRunFlowGrant,
        ...allScopes('cancel-flow-run'),
      ]);

      const registered = registeredNames(server);
      expect(registered).not.toContain('run-flow');
      expect(registered).toContain('cancel-flow-run');
      const instructions = getInstructions(server);
      expect(instructions).toContain("doesn't include access to these tools: run-flow.");
      expect(instructions).toContain('reconnect Tableau');
    });

    it('registers run-flow once the grant includes tableau:flow_runs:read', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      vi.stubEnv('DISABLE_STRICT_SCOPE_MATCH', 'true');
      vi.stubEnv('FLOW_WRITE_TOOLS_ENABLED', 'true');
      vi.stubEnv('INCLUDE_TOOLS', 'run-flow');
      const server = getServer();

      await server.registerTools(bearerAuth, allScopes('run-flow'));

      expect(registeredNames(server)).toContain('run-flow');
      expect(getInstructions(server)).not.toContain("doesn't include access to these tools");
    });

    // createMockConditionalTool declares RequiresPulse, whose probe scope is
    // tableau:insight_definitions_metrics:read (its requiredConditionApiScopes). Its MCP/API scopes
    // are empty, so only the condition-scope clause can omit it.
    const probeScope = 'tableau:insight_definitions_metrics:read';

    it('omits a conditional tool when its probe scope is not granted, without running the condition check', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      vi.stubEnv('INCLUDE_TOOLS', 'mock-conditional-tool');
      const server = getServer();
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockConditionalTool()]);

      // A non-empty grant that omits the probe scope: the tool is hidden up front, so the probe
      // (which would 4xx and be mislabeled as the feature being absent) never runs.
      await server.registerTools(bearerAuth, ['tableau:mcp:datasource:read']);

      expect(registeredNames(server)).not.toContain('mock-conditional-tool');
      expect(mocks.mockCheckRegistrationConditions).not.toHaveBeenCalled();
      expect(getInstructions(server)).toContain("doesn't include access to these tools");
    });

    it('does not enforce probe scopes when API scopes are not advertised', async () => {
      vi.stubEnv('INCLUDE_TOOLS', 'mock-conditional-tool');
      vi.stubEnv('ADVERTISE_API_SCOPES', 'false');
      const server = getServer();
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockConditionalTool()]);

      await server.registerTools(bearerAuth, ['tableau:mcp:datasource:read']);

      expect(registeredNames(server)).toContain('mock-conditional-tool');
      expect(mocks.mockCheckRegistrationConditions).toHaveBeenCalled();
    });

    it('runs the condition check when the probe scope is granted', async () => {
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');
      vi.stubEnv('INCLUDE_TOOLS', 'mock-conditional-tool');
      mocks.mockCheckRegistrationConditions.mockResolvedValue({ registrationConditionsMet: true });
      const server = getServer();
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockConditionalTool()]);

      // Probe scope granted: the tool is not pre-omitted, so its availability is decided by the probe.
      await server.registerTools(bearerAuth, [probeScope]);

      expect(registeredNames(server)).toContain('mock-conditional-tool');
      expect(mocks.mockCheckRegistrationConditions).toHaveBeenCalled();
    });
  });

  const readFlowToolNames = [
    'list-flows',
    'get-flow',
    'list-flow-runs',
    'list-flow-tasks',
    'describe-flow',
    'get-flow-task',
  ];
  const writeFlowToolNames = ['run-flow', 'run-flow-task', 'cancel-flow-run'];

  const flowFlag = (readFlag: boolean, writeFlag: boolean) => (featureName: string) =>
    (featureName === 'flow-read-tools' && readFlag) ||
    (featureName === 'flow-write-tools' && writeFlag);

  it('registers all nine flow tools with shipped feature defaults and unset environment controls', async () => {
    vi.stubEnv('FLOW_READ_TOOLS_ENABLED', undefined);
    vi.stubEnv('FLOW_WRITE_TOOLS_ENABLED', undefined);
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (featureName: string) => features[featureName as keyof typeof features] ?? false,
    );
    const server = getServer();
    await server.registerTools();

    const registeredToolNames = vi
      .mocked(server.mcpServer.registerTool)
      .mock.calls.map((call) => call[0 /* tool name */]);

    for (const toolName of [...readFlowToolNames, ...writeFlowToolNames]) {
      expect(registeredToolNames).toContain(toolName);
    }
    expect(registeredToolNames).toContain('list-datasources');
  });

  it.each(
    [false, true].flatMap((readFlag) =>
      [false, true].map((writeFlag) => ({ readFlag, writeFlag })),
    ),
  )(
    'uses hosted feature flags with unset environment overrides: read FF=$readFlag, write FF=$writeFlag',
    async ({ readFlag, writeFlag }) => {
      vi.stubEnv('FLOW_READ_TOOLS_ENABLED', undefined);
      vi.stubEnv('FLOW_WRITE_TOOLS_ENABLED', undefined);
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(flowFlag(readFlag, writeFlag));
      const server = getServer();
      await server.registerTools();
      const registeredToolNames: string[] = vi
        .mocked(server.mcpServer.registerTool)
        .mock.calls.map((call) => call[0]);

      for (const toolName of readFlowToolNames) {
        expect(registeredToolNames.includes(toolName)).toBe(readFlag);
      }
      for (const toolName of writeFlowToolNames) {
        expect(registeredToolNames.includes(toolName)).toBe(writeFlag);
      }
    },
  );

  it.each([
    { exclude: 'flow', envEnabled: false, readsEnabled: false },
    { exclude: 'run-flow,run-flow-task,cancel-flow-run', envEnabled: false, readsEnabled: true },
    { exclude: 'flow', envEnabled: true, readsEnabled: false },
    { exclude: 'run-flow,run-flow-task,cancel-flow-run', envEnabled: true, readsEnabled: true },
  ])(
    'honors self-hosted exclusions ($exclude) with environment overrides=$envEnabled and shipped flags',
    async ({ exclude, envEnabled, readsEnabled }) => {
      vi.stubEnv('EXCLUDE_TOOLS', exclude);
      vi.stubEnv('FLOW_READ_TOOLS_ENABLED', envEnabled ? 'true' : undefined);
      vi.stubEnv('FLOW_WRITE_TOOLS_ENABLED', envEnabled ? 'true' : undefined);
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
        (featureName: string) => features[featureName as keyof typeof features] ?? false,
      );
      const server = getServer();
      await server.registerTools();
      const registeredToolNames: string[] = vi
        .mocked(server.mcpServer.registerTool)
        .mock.calls.map((call) => call[0]);

      for (const toolName of readFlowToolNames) {
        expect(registeredToolNames.includes(toolName)).toBe(readsEnabled);
      }
      for (const toolName of writeFlowToolNames) {
        expect(registeredToolNames).not.toContain(toolName);
      }
      expect(registeredToolNames).toContain('list-datasources');
    },
  );

  it.each(
    [undefined, false, true].flatMap((readEnv) =>
      [false, true].flatMap((readFlag) =>
        [undefined, false, true].flatMap((writeEnv) =>
          [false, true].map((writeFlag) => ({ readEnv, readFlag, writeEnv, writeFlag })),
        ),
      ),
    ),
  )(
    'registers flow tools for read env=$readEnv, read FF=$readFlag, write env=$writeEnv, write FF=$writeFlag',
    async ({ readEnv, readFlag, writeEnv, writeFlag }) => {
      vi.stubEnv('FLOW_READ_TOOLS_ENABLED', readEnv?.toString());
      vi.stubEnv('FLOW_WRITE_TOOLS_ENABLED', writeEnv?.toString());
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(flowFlag(readFlag, writeFlag));
      const server = getServer();
      await server.registerTools();
      const registeredToolNames: string[] = vi
        .mocked(server.mcpServer.registerTool)
        .mock.calls.map((call) => call[0]);

      for (const toolName of readFlowToolNames) {
        expect(registeredToolNames.includes(toolName)).toBe(readEnv ?? readFlag);
      }
      for (const toolName of writeFlowToolNames) {
        expect(registeredToolNames.includes(toolName)).toBe(writeEnv ?? writeFlag);
      }
    },
  );

  describe('admin tools', () => {
    const adminToolNames = [
      'list-extract-refresh-tasks',
      'update-cloud-extract-refresh-task',
      'list-jobs',
      'list-users',
      'update-user',
      'query-admin-insights',
      'delete-content',
    ];
    const adminPromptNames = [
      'stale-content-cleanup-inform',
      'stale-content-cleanup-apply',
      'job-optimization-inform',
      'extract-optimization-apply',
      'user-license-reclamation-inform',
      'user-license-reclamation-apply',
    ];

    const adminWorkflowResourceUris = adminPromptNames.map(
      (name) => `tableau-mcp://admin-workflows/${name}`,
    );

    async function getRegisteredNames(): Promise<{
      tools: string[];
      prompts: string[];
      resourceUris: string[];
    }> {
      const server = getServer();
      await server.registerTools();
      return {
        tools: vi.mocked(server.mcpServer.registerTool).mock.calls.map((call) => call[0]),
        prompts: vi.mocked(server.mcpServer.registerPrompt).mock.calls.map((call) => call[0]),
        resourceUris: vi
          .mocked(server.mcpServer.registerResource)
          .mock.calls.map((call) => String(call[1])),
      };
    }

    // Admin tools/prompts register when EITHER ADMIN_TOOLS_ENABLED is set OR the admin-tools flag is
    // on — every enabling scenario registers the same admin surface.
    it.each([
      {
        scenario: 'ADMIN_TOOLS_ENABLED is "true" and the admin-tools flag is ON',
        env: 'true',
        flag: true,
      },
      {
        scenario: 'ADMIN_TOOLS_ENABLED is "true" but the admin-tools flag is OFF',
        env: 'true',
        flag: false,
      },
      {
        scenario: 'the admin-tools flag is ON but ADMIN_TOOLS_ENABLED is unset',
        env: undefined,
        flag: true,
      },
    ])('should register admin tools and prompts when $scenario', async ({ env, flag }) => {
      vi.stubEnv('ADMIN_TOOLS_ENABLED', env);
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
        (featureName: string) => flag && featureName === 'admin-tools',
      );
      const { tools, prompts } = await getRegisteredNames();

      expect(tools).toEqual(expect.arrayContaining(adminToolNames));
      expect(prompts).toEqual(expect.arrayContaining(adminPromptNames));
    });

    it('should register a workflow resource per admin prompt without adding any tool', async () => {
      const { tools: toolsWithoutAdmin } = await getRegisteredNames();
      vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
        (featureName: string) => featureName === 'admin-tools',
      );
      const { tools, prompts, resourceUris } = await getRegisteredNames();

      expect(resourceUris).toEqual(adminWorkflowResourceUris);
      expect(resourceUris).toHaveLength(prompts.length);
      // The only tools added by enabling admin are the pre-existing admin tools — no workflow tool.
      expect(tools.filter((name) => !toolsWithoutAdmin.includes(name)).sort()).toEqual(
        [...adminToolNames].sort(),
      );
      expect(tools.every((name) => webToolNames.includes(name as WebToolName))).toBe(true);
    });

    it('should not register workflow resources when admin tools are disabled', async () => {
      // Admin tools are disabled only when BOTH the env var and the flag are off.
      vi.stubEnv('ADMIN_TOOLS_ENABLED', undefined);
      const { resourceUris } = await getRegisteredNames();
      expect(resourceUris).toEqual([]);
    });

    it('should not register admin tools or prompts when ADMIN_TOOLS_ENABLED and the admin-tools flag are both off', async () => {
      vi.stubEnv('ADMIN_TOOLS_ENABLED', undefined);
      const { tools, prompts } = await getRegisteredNames();

      for (const name of adminToolNames) {
        expect(tools).not.toContain(name);
      }
      expect(prompts).toEqual([]);
      expect(tools).toContain('list-datasources');
    });
  });

  it('should not register insight tools by default (INSIGHTS_TOOLS_ENABLED unset)', async () => {
    const server = getServer();
    await server.registerTools();

    const registeredToolNames = vi
      .mocked(server.mcpServer.registerTool)
      .mock.calls.map((call) => call[0 /* tool name */]);

    // Insight tools are gated off by default so hosts (e.g. Slackbot) stay stable...
    expect(registeredToolNames).not.toContain('generate-insight-cards');
    // ...while unrelated tools stay registered.
    expect(registeredToolNames).toContain('list-datasources');
  });

  it('should register insight tools when INSIGHTS_TOOLS_ENABLED is "true"', async () => {
    vi.stubEnv('INSIGHTS_TOOLS_ENABLED', 'true');
    const server = getServer();
    await server.registerTools();

    const registeredToolNames = vi
      .mocked(server.mcpServer.registerTool)
      .mock.calls.map((call) => call[0 /* tool name */]);

    expect(registeredToolNames).toContain('generate-insight-cards');
    expect(registeredToolNames).toContain('list-datasources');
  });

  it('should register tools filtered by includeTools', async () => {
    vi.stubEnv('INCLUDE_TOOLS', 'query-datasource');
    const server = getServer();
    await server.registerTools();

    const tool = getQueryDatasourceTool(server, testProductVersion);
    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      tool.name,
      {
        title: await Provider.from(tool.title),
        description: await Provider.from(tool.description),
        inputSchema: toStandardSchema(await Provider.from(tool.paramsSchema)),
        annotations: await Provider.from(tool.annotations),
      },
      expect.any(Function),
    );
  });

  it('should register tools filtered by excludeTools', async () => {
    vi.stubEnv('EXCLUDE_TOOLS', 'query-datasource');
    const server = getServer();
    await server.registerTools();

    const tools = await Promise.all(
      webToolFactories.map((toolFactory) => toolFactory(server, testProductVersion)),
    );
    const excludeDisabledFlags = await Promise.all(
      tools.map((tool) => Provider.from(tool.disabled)),
    );
    for (const [i, tool] of tools.entries()) {
      if (tool.name === 'query-datasource' || excludeDisabledFlags[i]) {
        expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
          tool.name,
          expect.anything(),
          expect.anything(),
        );
      } else {
        expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
          tool.name,
          {
            title: await Provider.from(tool.title),
            description: await Provider.from(tool.description),
            inputSchema: toStandardSchema(await Provider.from(tool.paramsSchema)),
            annotations: await Provider.from(tool.annotations),
          },
          expect.any(Function),
        );
      }
    }
  });

  it('should not throw and not register any tools when all are excluded', async () => {
    const sortedToolNames = [...webToolNames].sort((a, b) => a.localeCompare(b)).join(', ');
    vi.stubEnv('EXCLUDE_TOOLS', sortedToolNames);
    const server = getServer();

    await expect(server.registerTools()).resolves.toBeUndefined();
    expect(server.mcpServer.registerTool).not.toHaveBeenCalled();
  });

  it('should reject tool calls with service unavailable error when BREAK_GLASS_DISABLE_GLOBALLY is true', async () => {
    vi.stubEnv('BREAK_GLASS_DISABLE_GLOBALLY', 'true');

    const server = getServer();
    await server.registerTools();

    const listDatasourcesRegistration = vi
      .mocked(server.mcpServer.registerTool)
      .mock.calls.find((call) => call[0 /* tool name */] === 'list-datasources');

    invariant(listDatasourcesRegistration);
    const listDatasourcesCallback =
      listDatasourcesRegistration[2 /* callback */] as WebToolRegistrationCallback;

    await expect(listDatasourcesCallback({}, getMockServerContext())).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ServiceUnavailableError &&
        error.type === 'service-unavailable' &&
        error.statusCode === 503 &&
        error.message ===
          'The Tableau MCP server is temporarily unavailable. Please try again later.',
    );
  });

  it('should register app tools when tool has app property', async () => {
    // Set custom CSP domains via environment
    vi.stubEnv('CSP_ALLOWED_DOMAINS', 'https://*.custom.com,https://other.com');

    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);

    // Flag on + a non-Claude clientId → app tool registers. Client capability is no longer
    // consulted, so no UI capability needs to be advertised for the app tool to register.
    const server = getServer();
    const mockAppTool = createMockAppTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

    await server.registerTools();

    expect(mocks.mockRegisterAppTool).toHaveBeenCalledWith(
      server.mcpServer,
      'mock-app-tool',
      {
        title: 'Test App Tool',
        description: 'Test App Tool',
        inputSchema: toStandardSchema({}),
        annotations: {
          title: 'Test App Tool',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: {
          ui: {
            resourceUri: 'tableau://app/test',
          },
        },
      },
      expect.any(Function),
    );

    // Assert registerAppResource was called with correct options (no _meta in options)
    expect(mocks.mockRegisterAppResource).toHaveBeenCalledWith(
      server.mcpServer,
      'mock-app-tool',
      'tableau://app/test',
      {
        mimeType: expect.any(String),
      },
      expect.any(Function),
    );

    // Invoke the read callback and assert _meta is on the returned content
    const registerAppResourceCall = mocks.mockRegisterAppResource.mock.calls[0];
    const readCallback = registerAppResourceCall[4]; // 5th arg (0-indexed)

    // Mock readFile to return test HTML content
    mocks.mockReadFile.mockResolvedValueOnce('<html><body>Test App UI</body></html>');

    const result = await readCallback();

    expect(mocks.mockReadFile).toHaveBeenCalledWith(
      expect.stringMatching(/web[\\/]apps[\\/]dist[\\/]mcp-app\.html$/),
      'utf-8',
    );
    expect(mocks.mockReadSeaAssetText).not.toHaveBeenCalled();
    expect(result.contents[0].text).toBe('<html><body>Test App UI</body></html>');

    expect(result.contents[0]._meta).toEqual({
      ui: {
        csp: {
          connectDomains: expect.arrayContaining([
            'https://*.online.tableau.com',
            'https://*.tableau.com',
            'https://my-tableau-server.com',
            'https://*.custom.com',
            'https://other.com',
          ]),
          resourceDomains: expect.arrayContaining([
            'https://*.online.tableau.com',
            'https://*.tableau.com',
            'https://my-tableau-server.com',
            'https://*.custom.com',
            'https://other.com',
          ]),
          frameDomains: expect.arrayContaining([
            'https://*.online.tableau.com',
            'https://*.tableau.com',
            'https://my-tableau-server.com',
            'https://*.custom.com',
            'https://other.com',
          ]),
        },
      },
    });
  });

  it('reads app resources from the embedded asset when running as a SEA', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);
    mocks.mockRunningAsSea.mockReturnValue(true);
    mocks.mockReadSeaAssetText.mockReturnValue('<html>embedded app</html>');

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockAppTool()]);
    await server.registerTools();

    const readCallback = mocks.mockRegisterAppResource.mock.calls[0]?.[4];
    invariant(readCallback);
    const result = await readCallback();

    expect(mocks.mockReadSeaAssetText).toHaveBeenCalledWith('web/apps/dist/mcp-app.html');
    expect(mocks.mockReadFile).not.toHaveBeenCalled();
    expect(result.contents[0].text).toBe('<html>embedded app</html>');
  });

  it('fails closed when a SEA app resource is missing instead of falling back to disk', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);
    mocks.mockRunningAsSea.mockReturnValue(true);
    mocks.mockReadSeaAssetText.mockReturnValue(null);

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockAppTool()]);
    await server.registerTools();

    const readCallback = mocks.mockRegisterAppResource.mock.calls[0]?.[4];
    invariant(readCallback);
    await expect(readCallback()).rejects.toThrow(
      "SEA app resource 'web/apps/dist/mcp-app.html' is missing or unreadable",
    );
    expect(mocks.mockReadFile).not.toHaveBeenCalled();
  });

  it.each([
    {
      clientId: 'https://cursor.com/some/cimd',
      claudeFlag: false,
      expectedRenderable: true,
      registration: 'app',
    },
    {
      clientId: 'https://claude.ai/some/cimd',
      claudeFlag: false,
      expectedRenderable: false,
      registration: 'plain',
    },
    {
      clientId: 'https://claude.ai/some/cimd',
      claudeFlag: true,
      expectedRenderable: true,
      registration: 'app',
    },
  ])(
    'passes mcpAppToolsRenderable=$expectedRenderable through a lazily registered $registration tool (clientId=$clientId, mcp-apps-for-claude=$claudeFlag)',
    async ({ clientId, claudeFlag, expectedRenderable, registration }) => {
      vi.stubEnv('TOOL_PROFILE', 'combined-lean');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
        (featureName: string) =>
          featureName === 'mcp-apps' || (claudeFlag && featureName === 'mcp-apps-for-claude'),
      );

      const server = getServer({ clientId, shared: true });
      const mockAppTool = createMockAppTool({ name: 'delete-content' });
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

      await server.registerTools();
      await server.loadWebTools('content');

      const registeredCallback =
        registration === 'app'
          ? mocks.mockRegisterAppTool.mock.calls[0]?.[3]
          : vi
              .mocked(server.mcpServer.registerTool)
              .mock.calls.find((call) => call[0] === 'delete-content')?.[2];
      invariant(registeredCallback);
      await registeredCallback({}, getMockServerContext());

      expect(mockAppTool.callback).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ mcpAppToolsRenderable: expectedRenderable }),
      );
    },
  );

  describe('mcp-apps flag read', () => {
    const mcpAppsReads = (): number =>
      mocks.mockFeatureGate.isFeatureEnabled.mock.calls.filter(
        ([featureName]) => featureName === 'mcp-apps',
      ).length;

    it('happens once per eager registration pass regardless of tool count', async () => {
      const server = getServer();
      mocks.mockFeatureGate.isFeatureEnabled.mockClear();
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
        createMockAppTool({ name: 'delete-content' }),
        createMockAppTool({ name: 'get-view-data' }),
        createMockAppTool({ name: 'query-datasource' }),
      ]);
      await server.registerTools();
      expect(mcpAppsReads()).toBe(1);
    });

    it('happens once per lazy load pass regardless of tool count', async () => {
      vi.stubEnv('TOOL_PROFILE', 'combined-lean');
      const server = getServer({ shared: true });
      await server.registerTools();
      mocks.mockFeatureGate.isFeatureEnabled.mockClear();
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
        createMockAppTool({ name: 'delete-content' }),
        createMockAppTool({ name: 'confirm-delete-content' }),
      ]);
      const result = await server.loadWebTools('content');
      expect(result.toolNames).toEqual(['delete-content', 'confirm-delete-content']);
      expect(mcpAppsReads()).toBe(1);
    });
  });

  it('registers admin instructions, prompts and skills on the combined-lean shared stateful path', async () => {
    vi.stubEnv('TOOL_PROFILE', 'combined-lean');
    vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (featureName: string) => featureName === 'admin-tools' || featureName === 'skills-over-mcp',
    );

    const server = getServer({ shared: true });
    await server.registerTools();

    const instructions =
      (server.mcpServer.server as unknown as { _instructions?: string })._instructions ?? '';
    expect(instructions).toContain('site-administration capabilities');
    expect(vi.mocked(server.mcpServer.registerPrompt).mock.calls.map((call) => call[0])).toEqual(
      expect.arrayContaining(['stale-content-cleanup-inform', 'user-license-reclamation-apply']),
    );
    expect(server.mcpServer.server.registerCapabilities).toHaveBeenCalledWith({
      extensions: { 'io.modelcontextprotocol/skills': { directoryRead: false } },
    });
    expect(
      vi
        .mocked(server.mcpServer.registerResource)
        .mock.calls.some(([name]) => name === 'public-skills'),
    ).toBe(true);
    expect(vi.mocked(server.mcpServer.registerTool).mock.calls.map((call) => call[0])).toEqual([
      'load-web-tools',
    ]);
  });

  describe('combined-lean group loading', () => {
    const contentTool = (): WebTool<any> =>
      ({ ...createMockAdminTool(), name: 'delete-content' }) as WebTool<any>;

    async function setup(): Promise<WebMcpServer> {
      vi.stubEnv('TOOL_PROFILE', 'combined-lean');
      const server = getServer({ shared: true });
      await server.registerTools();
      return server;
    }

    const registered = (server: WebMcpServer): string[] =>
      vi.mocked(server.mcpServer.registerTool).mock.calls.map((call) => call[0]);

    it('returns the role-fetch warning in the tool result, keeps the group retryable, and leaves instructions alone', async () => {
      const server = await setup();
      const before = getInstructions(server);
      mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);
      vi.spyOn(webToolFactories, 'map')
        .mockReturnValueOnce([contentTool()])
        .mockReturnValueOnce([contentTool()]);

      const first = await server.loadWebTools('content');
      expect(first.status).toBe('partial');
      expect(first.toolNames).toEqual([]);
      expect(first.warnings).toEqual([
        expect.stringContaining('site role could not be determined'),
      ]);
      expect(first.warnings?.[0]).toContain('Call load-web-tools again');
      expect(first.warnings?.[0]).not.toContain('reconnect');
      expect(getInstructions(server)).toBe(before);

      mocks.mockGetCurrentUserSiteRole.mockResolvedValue('SiteAdministratorCreator');
      const second = await server.loadWebTools('content');
      expect(second.status).toBe('loaded');
      expect(second.toolNames).toEqual(['delete-content']);
      expect(second.warnings).toBeUndefined();
      expect(registered(server)).toContain('delete-content');

      const third = await server.loadWebTools('content');
      expect(third.status).toBe('already-loaded');
    });

    it('treats a tool omitted for a low role as loaded so the role is not refetched', async () => {
      const server = await setup();
      mocks.mockGetCurrentUserSiteRole.mockClear().mockResolvedValue('Viewer');
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([contentTool()]);

      const first = await server.loadWebTools('content');
      expect(first).toEqual({ status: 'loaded', toolNames: [] });
      const second = await server.loadWebTools('content');
      expect(second.status).toBe('already-loaded');
      expect(mocks.mockGetCurrentUserSiteRole).toHaveBeenCalledTimes(1);
    });

    it('reports a registration error as a warning and retries the group', async () => {
      const server = await setup();
      mocks.mockGetCurrentUserSiteRole.mockResolvedValue('SiteAdministratorCreator');
      vi.spyOn(webToolFactories, 'map')
        .mockReturnValueOnce([contentTool()])
        .mockReturnValueOnce([contentTool()]);
      vi.mocked(server.mcpServer.registerTool).mockImplementationOnce(() => {
        throw new Error('boom');
      });

      const first = await server.loadWebTools('content');
      expect(first.status).toBe('partial');
      expect(first.toolNames).toEqual([]);
      expect(first.warnings).toEqual([
        expect.stringContaining('Failed to register delete-content: boom'),
      ]);

      const second = await server.loadWebTools('content');
      expect(second.status).toBe('loaded');
      expect(second.toolNames).toEqual(['delete-content']);
    });

    const pulseTool = (): WebTool<any> =>
      ({
        ...createMockConditionalTool(),
        name: 'list-all-pulse-metric-definitions',
        minRequiredRole: SiteRole.VIEWER,
      }) as WebTool<any>;

    it('retries a Pulse group after an indeterminate condition probe and registers it once the probe succeeds', async () => {
      const server = await setup();
      mocks.mockCheckRegistrationConditions
        .mockResolvedValueOnce({
          registrationConditionsMet: false,
          failingCondition: 'RequiresPulse',
          indeterminate: true,
        })
        .mockResolvedValueOnce({ registrationConditionsMet: true });
      vi.spyOn(webToolFactories, 'map')
        .mockReturnValueOnce([pulseTool()])
        .mockReturnValueOnce([pulseTool()]);

      const first = await server.loadWebTools('pulse');
      expect(first.status).toBe('partial');
      expect(first.toolNames).toEqual([]);
      expect(first.warnings).toEqual([expect.stringContaining('could not be confirmed')]);
      expect(first.notes).toBeUndefined();

      const second = await server.loadWebTools('pulse');
      expect(second.status).toBe('loaded');
      expect(second.toolNames).toEqual(['list-all-pulse-metric-definitions']);
    });

    it('reports a definitive unmet condition as a note and closes the group', async () => {
      const server = await setup();
      mocks.mockCheckRegistrationConditions.mockResolvedValue({
        registrationConditionsMet: false,
        failingCondition: 'RequiresPulse',
      });
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([pulseTool()]);

      const first = await server.loadWebTools('pulse');
      expect(first.status).toBe('loaded');
      expect(first.warnings).toBeUndefined();
      expect(first.notes).toEqual([expect.stringContaining('Pulse is not available')]);
      expect((await server.loadWebTools('pulse')).status).toBe('already-loaded');
    });

    it('only reports problems for tools in the requested group', async () => {
      const server = await setup();
      mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([contentTool()]);

      const result = await server.loadWebTools('datasource');

      expect(result.status).toBe('loaded');
      expect(result.warnings).toBeUndefined();
      expect(result.notes).toBeUndefined();
    });

    it('describes every group and tool in the load-web-tools description', async () => {
      const server = await setup();
      const config = vi.mocked(server.mcpServer.registerTool).mock.calls[0][1] as {
        description: string;
      };
      expect(config.description).toContain('"partial"');
      for (const [group, tools] of Object.entries(webToolGroups)) {
        expect(config.description).toContain(group);
        for (const tool of tools) {
          expect(config.description).toContain(tool);
        }
      }
    });
  });

  function createMockAdminTool(): WebTool<any> {
    return {
      name: 'mock-admin-tool' as WebToolName,
      server: {} as any,
      title: 'Mock Admin Tool',
      description: 'Mock Admin Tool',
      paramsSchema: {},
      annotations: {
        title: 'Mock Admin Tool',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      callback: vi.fn(),
      disabled: false,
      minRequiredRole: SiteRole.SITE_ADMINISTRATOR_EXPLORER,
      registrationConditions: [],
      requiredApiScopes: [],
      requiredMcpScopes: [],
      requiredConditionApiScopes: [],
      logAndExecute: vi.fn(),
      notifyInvocation: vi.fn(),
    } as unknown as WebTool<any>;
  }

  function createMockConditionalTool(): WebTool<any> {
    return {
      name: 'mock-conditional-tool' as WebToolName,
      server: {} as any,
      title: 'Mock Conditional Tool',
      description: 'Mock Conditional Tool',
      paramsSchema: {},
      annotations: {
        title: 'Mock Conditional Tool',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      callback: vi.fn(),
      disabled: false,
      minRequiredRole: SiteRole.VIEWER,
      registrationConditions: ['RequiresPulse'],
      requiredApiScopes: [],
      requiredMcpScopes: [],
      // The probe scope RequiresPulse needs, so condition-scope omission has something to check.
      requiredConditionApiScopes: ['tableau:insight_definitions_metrics:read'],
      logAndExecute: vi.fn(),
      notifyInvocation: vi.fn(),
    } as unknown as WebTool<any>;
  }

  it.each([
    ['omits Knowledge tools for an unlicensed user', 'Unlicensed', false, []],
    ['omits Knowledge tools for a Guest', 'Guest', false, []],
    ['omits Knowledge tools for a Support User', SiteRole.SUPPORT_USER, false, []],
    ['omits Knowledge tools for an unrecognized role', 'Unknown', false, []],
    ['omits Knowledge tools on Tableau Server', SiteRole.SERVER_ADMINISTRATOR, false, []],
    [
      'registers read only when the role lookup fails but the Knowledge read probe succeeds',
      undefined,
      true,
      ['query-knowledge-context', 'inspect-knowledge-context'],
    ],
    [
      'registers read only for a Viewer',
      SiteRole.VIEWER,
      true,
      ['query-knowledge-context', 'inspect-knowledge-context'],
    ],
    [
      'registers read only for an Explorer',
      SiteRole.EXPLORER,
      true,
      ['query-knowledge-context', 'inspect-knowledge-context'],
    ],
    [
      'registers read only for an Explorer who can publish',
      SiteRole.EXPLORER_CAN_PUBLISH,
      true,
      ['query-knowledge-context', 'inspect-knowledge-context'],
    ],
    [
      'registers read and manage for a Creator',
      SiteRole.CREATOR,
      true,
      ['query-knowledge-context', 'inspect-knowledge-context', 'manage-knowledge-context'],
    ],
    [
      'registers read and manage for a Site Administrator Explorer',
      SiteRole.SITE_ADMINISTRATOR_EXPLORER,
      true,
      ['query-knowledge-context', 'inspect-knowledge-context', 'manage-knowledge-context'],
    ],
    [
      'registers read and manage for a Site Administrator Creator',
      SiteRole.SITE_ADMINISTRATOR_CREATOR,
      true,
      ['query-knowledge-context', 'inspect-knowledge-context', 'manage-knowledge-context'],
    ],
    [
      'omits Knowledge tools when Knowledge is unavailable on the site',
      SiteRole.CREATOR,
      false,
      [],
    ],
  ] as const)('%s', async (_, siteRole, knowledgeAvailable, expectedTools) => {
    vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', undefined);
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', undefined);
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (name: string) => name === 'knowledge-tools' || name === 'knowledge-write-tools',
    );
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(siteRole);
    mocks.mockCheckRegistrationConditions.mockResolvedValue(
      knowledgeAvailable
        ? { registrationConditionsMet: true }
        : { registrationConditionsMet: false, failingCondition: 'RequiresKnowledge' },
    );

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
      getQueryKnowledgeContextTool(server),
      getInspectKnowledgeContextTool(server),
      getManageKnowledgeContextTool(server),
    ]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).toHaveBeenCalledTimes(expectedTools.length);
    for (const toolName of expectedTools) {
      expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
        toolName,
        expect.anything(),
        expect.any(Function),
      );
    }
  });

  it('omits Knowledge tools when the knowledge-tools feature flag is off', async () => {
    vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', undefined);
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', undefined);
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(SiteRole.CREATOR);
    mocks.mockCheckRegistrationConditions.mockResolvedValue({ registrationConditionsMet: true });

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
      getQueryKnowledgeContextTool(server),
      getInspectKnowledgeContextTool(server),
      getManageKnowledgeContextTool(server),
    ]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).not.toHaveBeenCalled();
  });

  it('registers only Knowledge read tools when the write flag is off', async () => {
    vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', undefined);
    vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', undefined);
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (name: string) => name === 'knowledge-tools',
    );
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(SiteRole.CREATOR);
    mocks.mockCheckRegistrationConditions.mockResolvedValue({ registrationConditionsMet: true });

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
      getQueryKnowledgeContextTool(server),
      getInspectKnowledgeContextTool(server),
      getManageKnowledgeContextTool(server),
    ]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).toHaveBeenCalledTimes(2);
    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'query-knowledge-context',
      expect.anything(),
      expect.any(Function),
    );
    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'inspect-knowledge-context',
      expect.anything(),
      expect.any(Function),
    );
  });

  it('does not register a tool when the caller ranks below minRequiredRole', async () => {
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('Viewer');

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
      'mock-admin-tool',
      expect.anything(),
      expect.anything(),
    );
  });

  it('registers a tool when the caller ranks at or above minRequiredRole', async () => {
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('SiteAdministratorCreator');

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'mock-admin-tool',
      expect.anything(),
      expect.any(Function),
    );
  });

  it('does not register a tool when the caller has no site role (fetch failed)', async () => {
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
      'mock-admin-tool',
      expect.anything(),
      expect.anything(),
    );
  });

  it('enforces role requirements when all feature flags are disabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(false);
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('Viewer');

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
      'mock-admin-tool',
      expect.anything(),
      expect.any(Function),
    );
    expect(mocks.mockGetCurrentUserSiteRole).toHaveBeenCalledTimes(1);
  });

  // The SDK emits server-level instructions from `mcpServer.server._instructions` at initialize
  // time; registration mutates that field, so read it directly to assert the handshake guidance.
  function getInstructions(server: WebMcpServer): string {
    return (server.mcpServer.server as unknown as { _instructions?: string })._instructions ?? '';
  }

  it('warns in the connect instructions when a role-gated tool is omitted because the role fetch failed', async () => {
    // undefined uniquely signals a failed fetch (a successful low-role fetch returns the role string).
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
      'mock-admin-tool',
      expect.anything(),
      expect.anything(),
    );
    expect(getInstructions(server)).toContain('site role could not be determined');
  });

  it('names the omitted tools in the role warning and does not claim retries happened', async () => {
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockAdminTool()]);

    await server.registerTools();

    const instructions = getInstructions(server);
    expect(instructions).toContain('these tools were omitted from this session: mock-admin-tool');
    expect(instructions).toContain('likely a transient error');
    expect(instructions).not.toContain('after multiple attempts');
  });

  // The admin block must not recommend tools that are not in the session (W-24892243).
  it('omits the admin guidance when no admin-role tool was registered (role fetch failed)', async () => {
    vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockAdminTool()]);

    await server.registerTools();

    const instructions = getInstructions(server);
    expect(instructions).not.toContain('site-administration capabilities');
    expect(instructions).not.toContain('Use the query-admin-insights tool');
    expect(instructions).toContain('site role could not be determined');
  });

  it('omits the admin guidance for a Viewer (admin tools legitimately omitted)', async () => {
    vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('Viewer');

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockAdminTool()]);

    await server.registerTools();

    expect(getInstructions(server)).not.toContain('site-administration capabilities');
  });

  it('keeps the admin guidance without the query-admin-insights sentence when only another admin tool registered', async () => {
    vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('SiteAdministratorCreator');

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockAdminTool()]);

    await server.registerTools();

    const instructions = getInstructions(server);
    expect(instructions).toContain('site-administration capabilities');
    expect(instructions).toContain('Do not require the user to state or re-confirm admin status');
    expect(instructions).not.toContain('Use the query-admin-insights tool');
  });

  it('includes the query-admin-insights sentence when that tool registered', async () => {
    vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('SiteAdministratorCreator');

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
      { ...createMockAdminTool(), name: 'query-admin-insights' } as WebTool<any>,
    ]);

    await server.registerTools();

    const instructions = getInstructions(server);
    expect(instructions).toContain('site-administration capabilities');
    expect(instructions).toContain('Use the query-admin-insights tool');
    // Admin guidance precedes the usage guidance, in that order.
    expect(instructions.indexOf('Use the query-admin-insights tool')).toBeLessThan(
      instructions.indexOf('Do not require the user'),
    );
  });

  it('does not add admin guidance when admin tools are disabled, even if an admin-role tool registered', async () => {
    vi.stubEnv('ADMIN_TOOLS_ENABLED', undefined);
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(() => false);
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('SiteAdministratorCreator');

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockAdminTool()]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'mock-admin-tool',
      expect.anything(),
      expect.anything(),
    );
    expect(getInstructions(server)).not.toContain('site-administration capabilities');
  });

  it('does not warn when the role was fetched but ranks too low (legitimate omission)', async () => {
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('Viewer');

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    expect(getInstructions(server)).not.toContain('site role could not be determined');
  });

  it('warns about role fetch failures when all feature flags are disabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(false);
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    expect(getInstructions(server)).toContain('site role could not be determined');
  });

  it('registers a Viewer-minimum tool even when the role fetch failed (Viewer is never enforced)', async () => {
    // Fetch failed (undefined): an above-Viewer tool would be omitted, but a Viewer minimum is
    // satisfied by every authenticated caller, so enforcement is skipped for it entirely.
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);

    const server = getServer();
    const mockViewerTool = {
      ...createMockAdminTool(),
      name: 'mock-viewer-tool' as WebToolName,
      minRequiredRole: SiteRole.VIEWER,
    } as unknown as WebTool<any>;
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockViewerTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'mock-viewer-tool',
      expect.anything(),
      expect.any(Function),
    );
    // The tool was registered, not omitted, so no "role could not be determined" warning is emitted.
    expect(getInstructions(server)).not.toContain('site role could not be determined');
  });

  // Telemetry-side (server log) counterpart to the client-facing instructions warning above.
  function getWarningLogs(): Array<Parameters<typeof logger.log>[0]> {
    const log = logger.log as MockedFunction<typeof logger.log>;
    return log.mock.calls.map((c) => c[0]).filter((e) => e.level === 'warning');
  }

  it('logs a telemetry warning when a role-gated tool is omitted because the role fetch failed', async () => {
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue(undefined);

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    const warnings = getWarningLogs();
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toContain('site role');
    // Names the omitted tool so operators can see what was hidden.
    expect(warnings[0].message).toContain('mock-admin-tool');
  });

  it('does not log a telemetry warning when the role was fetched but ranks too low', async () => {
    mocks.mockGetCurrentUserSiteRole.mockResolvedValue('Viewer');

    const server = getServer();
    const mockAdminTool = createMockAdminTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAdminTool]);

    await server.registerTools();

    expect(getWarningLogs()).toHaveLength(0);
  });

  it('logs a telemetry warning naming the tools omitted for unmet conditions and the failing condition', async () => {
    mocks.mockCheckRegistrationConditions.mockResolvedValue({
      registrationConditionsMet: false,
      failingCondition: 'RequiresPulse',
    });

    const server = getServer();
    const mockConditionalTool = createMockConditionalTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockConditionalTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
      'mock-conditional-tool',
      expect.anything(),
      expect.anything(),
    );
    const warnings = getWarningLogs();
    expect(warnings).toHaveLength(1);
    // Names the omitted tool and the condition it failed, so operators can see what was hidden and why.
    expect(warnings[0].message).toContain('mock-conditional-tool');
    expect(warnings[0].message).toContain('RequiresPulse');
  });

  it('registers a conditional tool when its conditions are met', async () => {
    mocks.mockCheckRegistrationConditions.mockResolvedValue({ registrationConditionsMet: true });

    const server = getServer();
    const mockConditionalTool = createMockConditionalTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockConditionalTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'mock-conditional-tool',
      expect.anything(),
      expect.any(Function),
    );
    expect(getWarningLogs()).toHaveLength(0);
  });

  describe('Knowledge environment overrides', () => {
    const knowledgeToolNames = [
      'query-knowledge-context',
      'inspect-knowledge-context',
      'manage-knowledge-context',
    ];

    const knowledgeFlag = (readFlag: boolean, writeFlag: boolean) => (name: string) =>
      (name === 'knowledge-tools' && readFlag) || (name === 'knowledge-write-tools' && writeFlag);

    async function registerKnowledgeTools(): Promise<{
      server: WebMcpServer;
      registered: string[];
    }> {
      const server = getServer();
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
        getQueryKnowledgeContextTool(server),
        getInspectKnowledgeContextTool(server),
        getManageKnowledgeContextTool(server),
      ]);
      await server.registerTools();
      const registered: string[] = vi
        .mocked(server.mcpServer.registerTool)
        .mock.calls.map((call) => call[0]);
      return { server, registered };
    }

    it.each(
      [undefined, false, true].flatMap((readEnv) =>
        [false, true].flatMap((readFlag) =>
          [undefined, false, true].flatMap((writeEnv) =>
            [false, true].map((writeFlag) => ({ readEnv, readFlag, writeEnv, writeFlag })),
          ),
        ),
      ),
    )(
      'registers Knowledge tools for read env=$readEnv, read FF=$readFlag, write env=$writeEnv, write FF=$writeFlag',
      async ({ readEnv, readFlag, writeEnv, writeFlag }) => {
        vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', readEnv?.toString());
        vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', writeEnv?.toString());
        mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
          knowledgeFlag(readFlag, writeFlag),
        );

        const { registered } = await registerKnowledgeTools();

        const readEnabled = readEnv ?? readFlag;
        const writeEnabled = readEnabled && (writeEnv ?? writeFlag);
        expect(registered.includes('query-knowledge-context')).toBe(readEnabled);
        expect(registered.includes('inspect-knowledge-context')).toBe(readEnabled);
        expect(registered.includes('manage-knowledge-context')).toBe(writeEnabled);
      },
    );

    it('registers read tools when KNOWLEDGE_TOOLS_ENABLED=true and the flag is off', async () => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', 'true');
      vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', undefined);
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(knowledgeFlag(false, false));

      const { registered } = await registerKnowledgeTools();

      expect(registered).toEqual(['query-knowledge-context', 'inspect-knowledge-context']);
    });

    it('registers no Knowledge tools when KNOWLEDGE_TOOLS_ENABLED=false even with both flags on', async () => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', 'false');
      vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(knowledgeFlag(true, true));

      const { registered } = await registerKnowledgeTools();

      expect(registered).toEqual([]);
    });

    it('checks Knowledge availability when enabled by the environment with all feature flags disabled', async () => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', 'true');
      vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(knowledgeFlag(false, false));
      mocks.mockCheckRegistrationConditions.mockResolvedValue({ registrationConditionsMet: true });

      const { registered } = await registerKnowledgeTools();

      expect(mocks.mockCheckRegistrationConditions).toHaveBeenCalledTimes(3);
      for (const call of mocks.mockCheckRegistrationConditions.mock.calls) {
        expect(call[0]).toEqual(['RequiresKnowledge']);
      }
      expect(registered).toEqual(knowledgeToolNames);
      expect(getWarningLogs()).toHaveLength(0);
    });

    it('omits Knowledge tools with the Knowledge note when KNOWLEDGE_TOOLS_ENABLED=true and the site lacks Knowledge', async () => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', 'true');
      vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(knowledgeFlag(false, false));
      mocks.mockCheckRegistrationConditions.mockResolvedValue({
        registrationConditionsMet: false,
        failingCondition: 'RequiresKnowledge',
      });

      const { server, registered } = await registerKnowledgeTools();

      expect(registered).toEqual([]);
      expect(getInstructions(server)).toContain(
        'Tableau Knowledge tools were omitted because they could not be confirmed as available',
      );
      expect(getInstructions(server)).toContain(
        'could not be confirmed as available. The site may not have Tableau Knowledge',
      );
      const warnings = getWarningLogs();
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain('RequiresKnowledge');
      for (const toolName of knowledgeToolNames) {
        expect(warnings[0].message).toContain(toolName);
      }
    });

    it('omits Knowledge tools with the indeterminate warning when KNOWLEDGE_TOOLS_ENABLED=true and the probe fails transiently', async () => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', 'true');
      vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', 'true');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(knowledgeFlag(false, false));
      mocks.mockCheckRegistrationConditions.mockResolvedValue({
        registrationConditionsMet: false,
        failingCondition: 'RequiresKnowledge',
        indeterminate: true,
      });

      const { server, registered } = await registerKnowledgeTools();

      expect(registered).toEqual([]);
      expect(getInstructions(server)).toContain(
        'Tableau Knowledge tools were omitted from this session because their availability could not be confirmed',
      );
      expect(getInstructions(server)).not.toContain(
        'could not be confirmed as available. The site may not have Tableau Knowledge',
      );
    });

    it('checks Knowledge availability when enabled by feature flags', async () => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', undefined);
      vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', undefined);
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(knowledgeFlag(true, true));

      const { registered } = await registerKnowledgeTools();

      expect(mocks.mockCheckRegistrationConditions).toHaveBeenCalledTimes(3);
      expect(registered).toEqual(knowledgeToolNames);
    });

    it('does not check Knowledge availability when KNOWLEDGE_TOOLS_ENABLED=false', async () => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', 'false');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(knowledgeFlag(true, true));

      await registerKnowledgeTools();

      expect(mocks.mockCheckRegistrationConditions).not.toHaveBeenCalled();
    });
  });

  it('omits tools with unmet conditions when all feature flags are disabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(false);
    mocks.mockCheckRegistrationConditions.mockResolvedValue({
      registrationConditionsMet: false,
      failingCondition: 'RequiresPulse',
    });

    const server = getServer();
    const mockConditionalTool = createMockConditionalTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockConditionalTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
      'mock-conditional-tool',
      expect.anything(),
      expect.any(Function),
    );
    expect(mocks.mockCheckRegistrationConditions).toHaveBeenCalledTimes(1);
    expect(getWarningLogs()).toHaveLength(1);
  });

  it('explains in the connect instructions why Pulse tools were omitted', async () => {
    mocks.mockCheckRegistrationConditions.mockResolvedValue({
      registrationConditionsMet: false,
      failingCondition: 'RequiresPulse',
    });

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockConditionalTool()]);

    await server.registerTools();

    // Without this the caller just sees a short tool list and no reason for it.
    const instructions = getInstructions(server);
    expect(instructions).toContain('Pulse is not available');
    expect(instructions).toContain(
      'https://help.tableau.com/current/online/en-us/pulse_set_up.htm',
    );
  });

  it('does not mention Pulse in the connect instructions when conditions are met', async () => {
    mocks.mockCheckRegistrationConditions.mockResolvedValue({ registrationConditionsMet: true });

    const server = getServer();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockConditionalTool()]);

    await server.registerTools();

    expect(getInstructions(server)).not.toContain('Pulse is not available');
  });

  it('should register as standard tool when mcp-apps feature flag is disabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(false);

    const server = getServer();
    const mockAppTool = createMockAppTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

    await server.registerTools();

    // Should register as standard tool, not app tool
    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'mock-app-tool',
      {
        title: 'Test App Tool',
        description: 'Test App Tool',
        inputSchema: toStandardSchema({}),
        annotations: {
          title: 'Test App Tool',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      expect.any(Function),
    );

    // Should NOT register as app tool
    expect(mocks.mockRegisterAppTool).not.toHaveBeenCalled();
    expect(mocks.mockRegisterAppResource).not.toHaveBeenCalled();
  });

  it('should register as standard tool when flag is off even if client is UI-capable', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(false);

    const server = getServer({ capabilities: uiCapableClientCapabilities });
    const mockAppTool = createMockAppTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'mock-app-tool',
      expect.any(Object),
      expect.any(Function),
    );
    expect(mocks.mockRegisterAppTool).not.toHaveBeenCalled();
    expect(mocks.mockRegisterAppResource).not.toHaveBeenCalled();
  });

  it('should register as standard tool for a known-incompatible client (claude.ai) despite UI support', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (name: string) => name === 'mcp-apps',
    );

    // Flag on + UI-capable, but clientId resolves to 'Claude' via getClientDisplayName → plain tool.
    const server = getServer({
      capabilities: uiCapableClientCapabilities,
      clientId: 'https://claude.ai/some/cimd',
    });
    const mockAppTool = createMockAppTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).toHaveBeenCalledWith(
      'mock-app-tool',
      expect.any(Object),
      expect.any(Function),
    );
    expect(mocks.mockRegisterAppTool).not.toHaveBeenCalled();
    expect(mocks.mockRegisterAppResource).not.toHaveBeenCalled();
  });

  it('should register app tool for a non-Claude known client (Cursor) that is UI-capable', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);

    const server = getServer({
      capabilities: uiCapableClientCapabilities,
      clientId: 'https://cursor.com/some/cimd',
    });
    const mockAppTool = createMockAppTool();
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

    await server.registerTools();

    expect(mocks.mockRegisterAppTool).toHaveBeenCalledWith(
      server.mcpServer,
      'mock-app-tool',
      expect.any(Object),
      expect.any(Function),
    );
    expect(mocks.mockRegisterAppResource).toHaveBeenCalled();
  });

  it('should register as app tool for claude.ai when mcp-apps-for-claude is on', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);

    const server = getServer({
      capabilities: uiCapableClientCapabilities,
      clientId: 'https://claude.ai/some/cimd',
    });
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([createMockAppTool()]);

    await server.registerTools();

    expect(mocks.mockRegisterAppTool).toHaveBeenCalledWith(
      server.mcpServer,
      'mock-app-tool',
      expect.anything(),
      expect.any(Function),
    );
  });

  it('should not register a hideWhenUnsupported app tool for the known-incompatible client (claude.ai)', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
      (name: string) => name === 'mcp-apps',
    );

    // UI-capable but claude.ai → app path is blocked; hideWhenUnsupported means no plain fallback either.
    const server = getServer({
      capabilities: uiCapableClientCapabilities,
      clientId: 'https://claude.ai/some/cimd',
    });
    const mockAppTool = createMockAppTool({ hideWhenUnsupported: true });
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

    await server.registerTools();

    expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
      'mock-app-tool',
      expect.anything(),
      expect.anything(),
    );
    expect(mocks.mockRegisterAppTool).not.toHaveBeenCalled();
    expect(mocks.mockRegisterAppResource).not.toHaveBeenCalled();
  });

  it('should still register a hideWhenUnsupported app tool as an app tool when the client supports MCP Apps', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);

    // hideWhenUnsupported only changes the fallback; the happy path still registers it as an app tool.
    const server = getServer({ capabilities: uiCapableClientCapabilities });
    const mockAppTool = createMockAppTool({ hideWhenUnsupported: true });
    vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

    await server.registerTools();

    expect(mocks.mockRegisterAppTool).toHaveBeenCalledWith(
      server.mcpServer,
      'mock-app-tool',
      expect.any(Object),
      expect.any(Function),
    );
    expect(mocks.mockRegisterAppResource).toHaveBeenCalled();
    expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
      'mock-app-tool',
      expect.anything(),
      expect.anything(),
    );
  });

  // A client that sent its capabilities WITHOUT the MCP-Apps UI extension cannot render an app card
  // (captured from Claude Code CLI's initialize). With the flag on, app tools must fall back to
  // plain registration and the callback must see mcpAppToolsRenderable=false, so HITL tools use
  // the text/token flow instead of an approval panel that never renders.
  describe('client UI capability', () => {
    const claudeCodeCapabilities: ClientCapabilitiesWithUiExtension = {
      roots: { listChanged: true },
      elicitation: { form: {}, url: {} },
    };

    async function registerAndInvoke(
      capabilities: ClientCapabilitiesWithUiExtension | undefined,
    ): Promise<{ registration: 'app' | 'plain' | 'none'; renderable: unknown }> {
      mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);
      const server = getServer({ capabilities, clientId: 'https://cursor.com/some/cimd' });
      const mockAppTool = createMockAppTool({ name: 'delete-content' });
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([mockAppTool]);

      await server.registerTools();

      const appCallback = mocks.mockRegisterAppTool.mock.calls[0]?.[3];
      const plainCallback = vi
        .mocked(server.mcpServer.registerTool)
        .mock.calls.find((call) => call[0] === 'delete-content')?.[2];
      const callback = appCallback ?? plainCallback;
      if (!callback) {
        return { registration: 'none', renderable: undefined };
      }
      await callback({}, getMockServerContext());
      const extra = (mockAppTool.callback as unknown as Mock).mock.calls[0]?.[1] as
        { mcpAppToolsRenderable?: boolean } | undefined;
      return {
        registration: appCallback ? 'app' : 'plain',
        renderable: extra?.mcpAppToolsRenderable,
      };
    }

    it.each<{
      label: string;
      capabilities: ClientCapabilitiesWithUiExtension | undefined;
      registration: 'app' | 'plain';
      renderable: boolean;
    }>([
      {
        label: 'no UI extension (Claude Code CLI)',
        capabilities: claudeCodeCapabilities,
        registration: 'plain',
        renderable: false,
      },
      {
        label: 'empty capabilities object',
        capabilities: {},
        registration: 'plain',
        renderable: false,
      },
      {
        label: 'UI extension without the MCP Apps MIME type',
        capabilities: { extensions: { [UI_EXTENSION_ID]: { mimeTypes: ['text/plain'] } } },
        registration: 'plain',
        renderable: false,
      },
      {
        label: 'UI extension with the MCP Apps MIME type',
        capabilities: uiCapableClientCapabilities,
        registration: 'app',
        renderable: true,
      },
      {
        label: 'UI extension without a mimeTypes list',
        capabilities: { extensions: { [UI_EXTENSION_ID]: {} } },
        registration: 'app',
        renderable: true,
      },
      {
        // Stateless HTTP: only `initialize` carries capabilities, so later requests can't tell.
        // Keep the app path so stateless deployments still offer app tools (W-24332896, #946).
        label: 'capabilities unknown (stateless request)',
        capabilities: undefined,
        registration: 'app',
        renderable: true,
      },
    ])(
      '$label → $registration registration, mcpAppToolsRenderable=$renderable',
      async ({ capabilities, registration, renderable }) => {
        const result = await registerAndInvoke(capabilities);
        expect(result).toEqual({ registration, renderable });
      },
    );

    // Stateless HTTP: capabilities are unknown on tool calls, so the client_id (from the bearer
    // token) is the only per-request signal. A client on the known-no-UI list gets plain tools.
    it('registers plain for a known-no-UI client_id even when capabilities are unknown', async () => {
      mocks.mockIsKnownNoUiClient.mockImplementation(
        (clientId) => clientId === 'https://cursor.com/some/cimd',
      );
      try {
        expect(await registerAndInvoke(undefined)).toEqual({
          registration: 'plain',
          renderable: false,
        });
        expect(mocks.mockIsKnownNoUiClient).toHaveBeenCalledWith('https://cursor.com/some/cimd');
      } finally {
        mocks.mockIsKnownNoUiClient.mockImplementation(() => false);
      }
    });

    it('omits a hideWhenUnsupported app tool for a client without the UI extension', async () => {
      mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);
      const server = getServer({ capabilities: claudeCodeCapabilities });
      vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
        createMockAppTool({ hideWhenUnsupported: true }),
      ]);

      await server.registerTools();

      expect(server.mcpServer.registerTool).not.toHaveBeenCalledWith(
        'mock-app-tool',
        expect.anything(),
        expect.anything(),
      );
      expect(mocks.mockRegisterAppTool).not.toHaveBeenCalled();
      expect(mocks.mockRegisterAppResource).not.toHaveBeenCalled();
    });

    // Full routing matrix (W-25289119). For each combination: the HITL tool registers as an app
    // only when renderable, its callback sees the same mcpAppToolsRenderable, and the app-only
    // confirm tool is listed only when renderable (otherwise nothing legitimate can call it, and
    // listing it would offer the model a confirm path).
    describe('routing matrix', () => {
      const KNOWN_NO_UI_CLIENT_ID = 'https://cli.example.com/oauth/client-metadata.json';
      const DCR_CLIENT_ID = '3f0c9a2e-7b1d-4c8e-9a51-2d6f0e8b7c43';
      // getClientDisplayName maps the claude.ai host to 'Claude', the known-incompatible renderer.
      const CLAUDE_CLIENT_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

      // The header and client_id signals only exist on HTTP. stdio is covered against the real SDK
      // handshake in server.web.stdio-ui.sdk.test.ts.
      beforeEach(() => {
        vi.stubEnv('TRANSPORT', 'http');
        vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', 'true');
      });

      function createMockAppOnlyTool(): WebTool<any> {
        const { app: _app, ...base } = createMockAppTool({
          name: 'confirm-delete-content',
        });
        return { ...base, meta: { ui: { visibility: ['app'] } } } as WebTool<any>;
      }

      type Caps = 'ui' | 'no-ui' | 'unknown';
      type Header = 'absent' | 'false' | 'junk';
      const capsFor: Record<Caps, ClientCapabilitiesWithUiExtension | undefined> = {
        ui: uiCapableClientCapabilities,
        'no-ui': { roots: { listChanged: true }, elicitation: { form: {}, url: {} } },
        unknown: undefined,
      };
      const headerFor: Record<Header, string> = {
        absent: '',
        false: 'MCP_APPS_RENDERABLE=false',
        // Downgrade-only: anything but the literal `false` is ignored, including `true`.
        junk: 'MCP_APPS_RENDERABLE=true&MCP_APPS_RENDERABLE=yes',
      };

      // `claude` is Claude with mcp-apps-for-claude off (the known-incompatible renderer);
      // `claude-allowed` is Claude with it on. Every other client sees mcp-apps-for-claude off.
      type Client = 'known-no-ui' | 'dcr' | 'claude' | 'claude-allowed';
      const clientIdFor: Record<Client, string> = {
        'known-no-ui': KNOWN_NO_UI_CLIENT_ID,
        dcr: DCR_CLIENT_ID,
        claude: CLAUDE_CLIENT_ID,
        'claude-allowed': CLAUDE_CLIENT_ID,
      };

      const cases = [true, false].flatMap((flag) =>
        (['ui', 'no-ui', 'unknown'] as const).flatMap((caps) =>
          (['known-no-ui', 'dcr', 'claude', 'claude-allowed'] as const).flatMap((client) =>
            (['absent', 'false', 'junk'] as const).map((header) => ({
              flag,
              caps,
              client,
              header,
              // Precedence: mcp-apps off or known-incompatible Claude → header false → caps false
              // → known-no-UI → caps true → default (true).
              renderable:
                flag &&
                client !== 'claude' &&
                header !== 'false' &&
                caps !== 'no-ui' &&
                client !== 'known-no-ui',
            })),
          ),
        ),
      );

      it.each(cases)(
        'flag=$flag caps=$caps client=$client header=$header → renderable=$renderable',
        async ({ flag, caps, client, header, renderable }) => {
          mocks.mockFeatureGate.isFeatureEnabled.mockImplementation((name: string) =>
            name === 'mcp-apps-for-claude' ? client === 'claude-allowed' : flag,
          );
          mocks.mockIsKnownNoUiClient.mockImplementation((id) => id === KNOWN_NO_UI_CLIENT_ID);
          try {
            const server = getServer({
              capabilities: capsFor[caps],
              clientId: clientIdFor[client],
              mcpAppsRenderable: getMcpAppsRenderableOverride(headerFor[header]),
            });
            const hitlTool = createMockAppTool({ name: 'delete-content' });
            vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
              hitlTool,
              createMockAppOnlyTool(),
            ]);

            await server.registerTools();

            const plainNames = vi
              .mocked(server.mcpServer.registerTool)
              .mock.calls.map((call) => call[0]);
            const appNames = mocks.mockRegisterAppTool.mock.calls.map((call) => call[1]);

            expect(appNames.includes('delete-content')).toBe(renderable);
            expect(plainNames.includes('delete-content')).toBe(!renderable);
            expect([...plainNames, ...appNames].includes('confirm-delete-content')).toBe(
              renderable,
            );

            const callback =
              mocks.mockRegisterAppTool.mock.calls.find(
                (call) => call[1] === 'delete-content',
              )?.[3] ??
              vi
                .mocked(server.mcpServer.registerTool)
                .mock.calls.find((call) => call[0] === 'delete-content')?.[2];
            invariant(callback, 'delete-content was not registered');
            await callback({}, getMockServerContext());
            const extra = (hitlTool.callback as unknown as Mock).mock.calls[0]?.[1] as
              { mcpAppToolsRenderable?: boolean } | undefined;
            expect(extra?.mcpAppToolsRenderable).toBe(renderable);
          } finally {
            mocks.mockIsKnownNoUiClient.mockImplementation(() => false);
          }
        },
      );

      // New in W-25289119: on main the known-incompatible Claude path still listed app-only tools
      // (confirm-*, record-event, get-embed-token) as plain visibility:['app'] tools.
      it('hides app-only tools for Claude when mcp-apps-for-claude is off', async () => {
        mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
          (name: string) => name !== 'mcp-apps-for-claude',
        );
        const server = getServer({
          capabilities: uiCapableClientCapabilities,
          clientId: CLAUDE_CLIENT_ID,
        });
        const appOnly = (name: WebToolName): WebTool<any> => {
          const { app: _app, ...base } = createMockAppTool({ name });
          return { ...base, meta: { ui: { visibility: ['app'] } } } as WebTool<any>;
        };
        vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
          createMockAppTool({ name: 'delete-content' }),
          appOnly('confirm-delete-content'),
          appOnly('record-event'),
          appOnly('get-embed-token'),
        ]);

        await server.registerTools();

        expect(mocks.mockRegisterAppTool).not.toHaveBeenCalled();
        expect(vi.mocked(server.mcpServer.registerTool).mock.calls.map((call) => call[0])).toEqual([
          'delete-content',
        ]);
      });

      it('uses UNKNOWN_UI_CAPABILITY_RENDERS_APPS=false for a client with unknown capabilities', async () => {
        vi.stubEnv('UNKNOWN_UI_CAPABILITY_RENDERS_APPS', 'false');
        mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);
        const server = getServer({ capabilities: undefined, clientId: DCR_CLIENT_ID });
        vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
          createMockAppTool({ name: 'delete-content' }),
          createMockAppOnlyTool(),
        ]);

        await server.registerTools();

        expect(mocks.mockRegisterAppTool).not.toHaveBeenCalled();
        const plainNames = vi
          .mocked(server.mcpServer.registerTool)
          .mock.calls.map((call) => call[0]);
        expect(plainNames).toContain('delete-content');
        expect(plainNames).not.toContain('confirm-delete-content');
      });

      it('still uses the app path for a UI-capable client when UNKNOWN_UI_CAPABILITY_RENDERS_APPS=false', async () => {
        vi.stubEnv('UNKNOWN_UI_CAPABILITY_RENDERS_APPS', 'false');
        mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);
        const server = getServer({ capabilities: uiCapableClientCapabilities });
        vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
          createMockAppTool({ name: 'delete-content' }),
        ]);

        await server.registerTools();

        expect(mocks.mockRegisterAppTool.mock.calls.map((call) => call[1])).toEqual([
          'delete-content',
        ]);
      });

      it('ignores a non-false mcpAppsRenderable passed to the constructor', async () => {
        mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);
        const server = getServer({
          capabilities: uiCapableClientCapabilities,
          mcpAppsRenderable: true as unknown as false,
        });
        vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
          createMockAppTool({ name: 'delete-content' }),
        ]);

        await server.registerTools();

        expect(mocks.mockRegisterAppTool.mock.calls.map((call) => call[1])).toEqual([
          'delete-content',
        ]);
      });

      it('keeps a tool visible to both the model and the app when not renderable', async () => {
        mocks.mockFeatureGate.isFeatureEnabled.mockReturnValue(true);
        const server = getServer({ mcpAppsRenderable: false });
        const { app: _app, ...base } = createMockAppTool({ name: 'list-workbooks' });
        vi.spyOn(webToolFactories, 'map').mockReturnValueOnce([
          { ...base, meta: { ui: { visibility: ['model', 'app'] } } } as WebTool<any>,
        ]);

        await server.registerTools();

        expect(vi.mocked(server.mcpServer.registerTool).mock.calls.map((call) => call[0])).toEqual([
          'list-workbooks',
        ]);
      });
    });
  });

  it.each([
    { mcpApps: true, interactiveViz: false, vizToolsPresent: false, recordEventPresent: true },
    { mcpApps: true, interactiveViz: true, vizToolsPresent: true, recordEventPresent: true },
    { mcpApps: false, interactiveViz: true, vizToolsPresent: false, recordEventPresent: false },
  ])(
    'gates the interactive-viz tools and app resource (mcp-apps=$mcpApps, interactive-viz=$interactiveViz)',
    async ({ mcpApps, interactiveViz, vizToolsPresent, recordEventPresent }) => {
      // render-interactive-viz is otherwise disabled under the default PAT auth.
      vi.stubEnv('AUTH', 'uat');
      vi.stubEnv('UAT_TENANT_ID', 'test-tenant-id');
      vi.stubEnv('UAT_ISSUER', 'https://tableau-mcp.local/uat');
      vi.stubEnv('UAT_USERNAME_CLAIM', 'test@example.com');
      vi.stubEnv('UAT_PRIVATE_KEY', 'test-private-key');
      mocks.mockFeatureGate.isFeatureEnabled.mockImplementation(
        (name: string) =>
          (name === 'mcp-apps' && mcpApps) || (name === 'interactive-viz' && interactiveViz),
      );

      const server = getServer({ capabilities: uiCapableClientCapabilities });
      await server.registerTools();

      const registeredNames = [
        ...vi.mocked(server.mcpServer.registerTool).mock.calls.map((call) => call[0]),
        ...mocks.mockRegisterAppTool.mock.calls.map((call) => call[1]),
      ];
      const resourceNames = mocks.mockRegisterAppResource.mock.calls.map((call) => call[1]);
      expect(registeredNames.includes('render-interactive-viz')).toBe(vizToolsPresent);
      expect(registeredNames.includes('get-embed-token')).toBe(vizToolsPresent);
      expect(resourceNames.includes('render-interactive-viz')).toBe(vizToolsPresent);
      expect(registeredNames.includes('record-event')).toBe(recordEventPresent);
    },
  );
});
