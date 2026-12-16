import { describe, expect, it, vi } from 'vitest';

import * as configModule from '../../config.js';
import {
  collapseGroupScopes,
  collapseMcpScopes,
  getAdvertisedScopes,
  getRequiredApiScopesForTool,
  getRequiredMcpScopesForTool,
  getScopeGrantChecker,
  getScopeInfo,
  getSupportedApiScopes,
  getSupportedMcpScopes,
  getSupportedScopes,
  isScopeGranted,
  isValidScope,
  MCP_WILDCARD_SCOPE,
} from './scopes.js';

const mocks = vi.hoisted(() => ({
  mockIsFeatureEnabled: vi.fn(),
  mockGetTableauServerInfo: vi.fn(),
}));

vi.mock('../../config.js', () => ({
  getConfig: vi.fn(),
}));

vi.mock('../../getTableauServerInfo.js', () => ({
  getTableauServerInfo: mocks.mockGetTableauServerInfo,
}));

vi.mock('../../features/init.js', () => ({
  getFeatureGate: () => ({
    isFeatureEnabled: mocks.mockIsFeatureEnabled,
  }),
}));

// No group ships yet, so the group tests run against a stand-in.
vi.mock('./groupScopes.js', () => ({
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

const mockGetConfig = vi.mocked(configModule.getConfig);

// Authoring scopes are advertised for every client except Slack, which requires
// authoring-with-slack. Undefined client_id (stdio) and
// unknown/non-Slack clients are allowed.
const chatGptClientId = 'https://chatgpt.com/connector';
const claudeClientId = 'https://claude.ai/mcp';
const slackClientId = 'https://mcp.slack.com/connector';
const unknownClientId = 'https://example.com/mcp';

describe('scopes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockIsFeatureEnabled.mockResolvedValue(false);
    mocks.mockGetTableauServerInfo.mockResolvedValue({
      productVersion: { value: '2026.3.0', build: '' },
    });
  });

  describe('datasource publishing scopes', () => {
    it.each([
      {
        client: 'stdio',
        clientId: undefined,
        datasourceAuthoring: true,
        slackAuthoring: false,
        enabled: true,
      },
      {
        client: 'ChatGPT',
        clientId: chatGptClientId,
        datasourceAuthoring: true,
        slackAuthoring: false,
        enabled: true,
      },
      {
        client: 'Claude',
        clientId: claudeClientId,
        datasourceAuthoring: true,
        slackAuthoring: false,
        enabled: true,
      },
      {
        client: 'unknown',
        clientId: unknownClientId,
        datasourceAuthoring: true,
        slackAuthoring: false,
        enabled: true,
      },
      {
        client: 'ChatGPT',
        clientId: chatGptClientId,
        datasourceAuthoring: false,
        slackAuthoring: false,
        enabled: false,
      },
      {
        client: 'Slack',
        clientId: slackClientId,
        datasourceAuthoring: true,
        slackAuthoring: false,
        enabled: false,
      },
      {
        client: 'Slack',
        clientId: slackClientId,
        datasourceAuthoring: true,
        slackAuthoring: true,
        enabled: true,
      },
      {
        client: 'Slack',
        clientId: slackClientId,
        datasourceAuthoring: false,
        slackAuthoring: true,
        enabled: false,
      },
    ])(
      'advertises datasource scopes=$enabled for $client with datasource-authoring=$datasourceAuthoring and Slack authoring=$slackAuthoring',
      async ({ clientId, datasourceAuthoring, slackAuthoring, enabled }) => {
        mocks.mockIsFeatureEnabled.mockImplementation(async (featureName: string) => {
          return (
            (featureName === 'datasource-authoring' && datasourceAuthoring) ||
            (featureName === 'authoring-with-slack' && slackAuthoring)
          );
        });
        mockGetConfig.mockReturnValue({ adminToolsEnabled: false } as any);

        const mcpScopes = await getSupportedMcpScopes(clientId);
        const apiScopes = await getSupportedApiScopes(clientId);

        expect(mcpScopes.includes('tableau:mcp:datasource:create')).toBe(enabled);
        expect(apiScopes.includes('tableau:datasources:create')).toBe(enabled);
        await expect(isValidScope('tableau:mcp:datasource:create', clientId)).resolves.toBe(
          enabled,
        );
      },
    );

    it.each([false, true])(
      'advertises workbook publishing scopes whatever datasource-authoring is (%s)',
      async (datasourceAuthoring) => {
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (featureName: string) =>
            featureName === 'datasource-authoring' && datasourceAuthoring,
        );
        mockGetConfig.mockReturnValue({ adminToolsEnabled: false } as any);

        const mcpScopes = await getSupportedMcpScopes(chatGptClientId);

        expect(mcpScopes.includes('tableau:mcp:workbook:create')).toBe(true);
        expect(mcpScopes.includes('tableau:mcp:datasource:create')).toBe(datasourceAuthoring);
      },
    );

    it.each(['request-datasource-upload', 'publish-datasource'] as const)(
      'requires the datasource create MCP permission for %s',
      (toolName) => {
        mockGetConfig.mockReturnValue({ oauth: { enforceScopes: true } } as any);
        expect(getRequiredMcpScopesForTool(toolName)).toEqual(['tableau:mcp:datasource:create']);
      },
    );

    it.each(['request-datasource-upload', 'publish-datasource'] as const)(
      'reports no required MCP scopes for %s when enforcement is disabled',
      (toolName) => {
        // getRequiredMcpScopesForTool gates on enforceScopes: with enforcement off it reports no
        // required MCP scopes, so neither the request-time check nor registration omits the tool.
        mockGetConfig.mockReturnValue({ oauth: { enforceScopes: false } } as any);
        expect(getRequiredMcpScopesForTool(toolName)).toEqual([]);
      },
    );

    it('requires datasource and file upload API permissions when publishing', () => {
      expect(getRequiredApiScopesForTool('publish-datasource')).toEqual([
        'tableau:datasources:create',
        'tableau:file_uploads:create',
        'tableau:mcp_site_settings:read',
      ]);
    });

    it('requires no Tableau API permissions to request an S3 upload URL', () => {
      expect(getRequiredApiScopesForTool('request-datasource-upload')).toEqual([]);
    });

    // Regression: Tableau's Update Cloud Extract Refresh Task JWT scope is `tableau:tasks:update`
    // (REST 3.27). `tableau:tasks:write` does not exist, so requesting it left the update
    // unauthorized under scoped (JWT / OAuth) tokens. The MCP scope stays `tableau:mcp:tasks:write`.
    it.each([
      'update-cloud-extract-refresh-task',
      'confirm-update-cloud-extract-refresh-task',
    ] as const)('%s requests tableau:tasks:update and tableau:tasks:read', (toolName) => {
      mockGetConfig.mockReturnValue({ oauth: { enforceScopes: true } } as any);
      const api: ReadonlyArray<string> = getRequiredApiScopesForTool(toolName);
      // tasks:read: the confirmation token's schedule pre-state (Get Extract Refresh Tasks) is read
      // on both phases; without it the state silently resolves to '' under scoped tokens.
      expect(api).toEqual(['tableau:tasks:update', 'tableau:tasks:read', 'tableau:users:read']);
      expect(getRequiredMcpScopesForTool(toolName)).toEqual(['tableau:mcp:tasks:write']);
    });

    // The signed confirmation tokens of run-flow / run-flow-task bind the flow's newest runs, so the
    // tools read flow runs (and run-flow-task reads the task to find its flow) on preview and confirm.
    it('grants the flow run tools the read scopes their confirmation pre-state needs', () => {
      expect(getRequiredApiScopesForTool('run-flow')).toEqual([
        'tableau:flows:run',
        'tableau:flows:read',
        'tableau:flow_runs:read',
        'tableau:mcp_site_settings:read',
      ]);
      expect(getRequiredApiScopesForTool('run-flow-task')).toEqual([
        'tableau:flow_tasks:run',
        'tableau:flow_tasks:read',
        'tableau:flow_runs:read',
        'tableau:mcp_site_settings:read',
      ]);
    });
  });

  it('uses the existing content-read scopes for list-recent-content', () => {
    mockGetConfig.mockReturnValue({ oauth: { enforceScopes: true } } as ReturnType<
      typeof configModule.getConfig
    >);
    expect(getRequiredScopesForTool('list-recent-content')).toEqual(['tableau:mcp:content:read']);
    expect(getRequiredApiScopesForTool('list-recent-content')).toEqual([
      'tableau:content:read',
      'tableau:mcp_site_settings:read',
    ]);
  });

  describe('getSupportedMcpScopes', () => {
    it('should include tableau:mcp:tasks:read when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:tasks:read');
    });

    it('should exclude tableau:mcp:tasks:read when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).not.toContain('tableau:mcp:tasks:read');
    });

    it('should include tableau:mcp:tasks:write when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:tasks:write');
    });

    it('should exclude tableau:mcp:tasks:write when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).not.toContain('tableau:mcp:tasks:write');
    });

    it('should include tableau:mcp:jobs:read when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:jobs:read');
    });

    it('should exclude tableau:mcp:jobs:read when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).not.toContain('tableau:mcp:jobs:read');
    });

    it('should include tableau:mcp:users:write when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:users:write');
    });

    it('should exclude tableau:mcp:users:write when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).not.toContain('tableau:mcp:users:write');
    });

    it('should exclude tableau:mcp:content:delete when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).not.toContain('tableau:mcp:content:delete');
    });

    it('should include tableau:mcp:content:delete when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:content:delete');
    });

    it('should include admin MCP scopes when the admin-tools flag is on even if adminToolsEnabled is false', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:tasks:read');
      expect(scopes).toContain('tableau:mcp:tasks:write');
      expect(scopes).toContain('tableau:mcp:jobs:read');
      expect(scopes).toContain('tableau:mcp:users:write');
      expect(scopes).toContain('tableau:mcp:content:delete');
    });

    it('should include admin MCP scopes when adminToolsEnabled is true even if the admin-tools flag is off', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:tasks:read');
      expect(scopes).toContain('tableau:mcp:tasks:write');
      expect(scopes).toContain('tableau:mcp:jobs:read');
      expect(scopes).toContain('tableau:mcp:users:write');
      expect(scopes).toContain('tableau:mcp:content:delete');
    });

    it('should include tableau:mcp:flow:read when the flow-read-tools flag is on and FLOW_READ_TOOLS_ENABLED is unset', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'flow-read-tools',
      );
      mockGetConfig.mockReturnValue({} as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:flow:read');
    });

    it('should include tableau:mcp:flow:read when flowReadToolsEnabled is true but the flag is disabled', async () => {
      mockGetConfig.mockReturnValue({
        flowReadToolsEnabled: true,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:flow:read');
    });

    it('should exclude tableau:mcp:flow:read when flowReadToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        flowReadToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).not.toContain('tableau:mcp:flow:read');
    });

    it('should include tableau:mcp:workbook:create for ChatGPT', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes(chatGptClientId);
      expect(scopes).toContain('tableau:mcp:workbook:create');
    });

    it('should include tableau:mcp:workbook:create when there is no OAuth client id (stdio)', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes(undefined);
      expect(scopes).toContain('tableau:mcp:workbook:create');
    });

    it('should include tableau:mcp:workbook:create for a non-Slack client', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes(claudeClientId);
      expect(scopes).toContain('tableau:mcp:workbook:create');
    });

    it('should include tableau:mcp:workbook:create for an unknown client', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes(unknownClientId);
      expect(scopes).toContain('tableau:mcp:workbook:create');
    });

    it('should exclude tableau:mcp:workbook:create for Slack', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes(slackClientId);
      expect(scopes).not.toContain('tableau:mcp:workbook:create');
    });

    it('should include tableau:mcp:workbook:create for Slack when authoring-with-slack is enabled', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(async (featureName: string) => {
        return featureName === 'authoring-with-slack';
      });
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes(slackClientId);
      expect(scopes).toContain('tableau:mcp:workbook:create');
    });

    it('should always include other MCP scopes regardless of adminToolsEnabled', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:datasource:read');
      expect(scopes).toContain('tableau:mcp:workbook:read');
      expect(scopes).toContain('tableau:mcp:view:read');
      expect(scopes).toContain('tableau:mcp:view:download');
      expect(scopes).toContain('tableau:mcp:pulse:read');
      expect(scopes).toContain('tableau:mcp:insight:create');
      expect(scopes).toContain('tableau:mcp:content:read');
    });

    it('should advertise the Knowledge read scope when only read tools are enabled', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'knowledge-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:knowledge:read');
      expect(scopes).not.toContain('tableau:mcp:knowledge:write');
    });

    it('should advertise both Knowledge scopes when write tools are enabled', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) =>
          featureName === 'knowledge-tools' || featureName === 'knowledge-write-tools',
      );

      const scopes = await getSupportedMcpScopes();
      expect(scopes).toContain('tableau:mcp:knowledge:read');
      expect(scopes).toContain('tableau:mcp:knowledge:write');
    });

    it('should not advertise Knowledge scopes when knowledge-tools is disabled', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedMcpScopes();
      expect(scopes).not.toContain('tableau:mcp:knowledge:read');
      expect(scopes).not.toContain('tableau:mcp:knowledge:write');
    });
  });

  describe('getSupportedApiScopes', () => {
    it.each([
      { clientId: claudeClientId, expected: true },
      { clientId: undefined, expected: true },
      { clientId: slackClientId, expected: false },
      {
        clientId: slackClientId,
        authoringWithSlack: true,
        expected: true,
      },
    ])(
      'advertises permissions scope only for enabled publishing: $clientId, $authoringWithSlack',
      async ({ clientId, authoringWithSlack, expected }) => {
        mockGetConfig.mockReturnValue({} as ReturnType<typeof configModule.getConfig>);
        mocks.mockIsFeatureEnabled.mockImplementation(async (flag) => {
          if (flag === 'authoring-with-slack') return authoringWithSlack ?? false;
          return false;
        });

        const scopes = await getSupportedApiScopes(clientId);

        expect(scopes.includes('tableau:permissions:read')).toBe(expected);
      },
    );

    it('omits optional permissions scope when requested', async () => {
      mockGetConfig.mockReturnValue({} as ReturnType<typeof configModule.getConfig>);
      const scopes = await getSupportedApiScopes(claudeClientId, {
        includeOptionalScopes: false,
      });
      expect(scopes).not.toContain('tableau:permissions:read');
    });

    it('should advertise only the Knowledge read API scope when write tools are off', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'knowledge-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:knowledge:read');
      expect(scopes).not.toContain('tableau:knowledge:write');
    });

    it('should advertise both Knowledge API scopes when write tools are enabled', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) =>
          featureName === 'knowledge-tools' || featureName === 'knowledge-write-tools',
      );

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:knowledge:read');
      expect(scopes).toContain('tableau:knowledge:write');
    });

    it('should not advertise Knowledge API scopes when knowledge-tools is disabled', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).not.toContain('tableau:knowledge:read');
      expect(scopes).not.toContain('tableau:knowledge:write');
    });

    it('should include tableau:tasks:read when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:tasks:read');
    });

    it('should include admin API scopes when the admin-tools flag is on even if adminToolsEnabled is false', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:tasks:read');
      expect(scopes).toContain('tableau:tasks:update');
      expect(scopes).toContain('tableau:jobs:read');
      expect(scopes).toContain('tableau:users:read');
      expect(scopes).toContain('tableau:users:update');
    });

    it('should exclude tableau:tasks:read when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).not.toContain('tableau:tasks:read');
    });

    it('should include tableau:tasks:update when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:tasks:update');
    });

    it('should exclude tableau:tasks:update when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).not.toContain('tableau:tasks:update');
    });

    it('should include tableau:jobs:read when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:jobs:read');
    });

    it('should exclude tableau:jobs:read when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).not.toContain('tableau:jobs:read');
    });

    it('should include tableau:users:read when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:users:read');
    });

    it('should exclude tableau:users:read when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).not.toContain('tableau:users:read');
    });

    it('should include tableau:flows:read when the flow-read-tools flag is on and FLOW_READ_TOOLS_ENABLED is unset', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'flow-read-tools',
      );
      mockGetConfig.mockReturnValue({} as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:flows:read');
    });

    it('should include tableau:flows:read when flowReadToolsEnabled is true but the flag is disabled', async () => {
      mockGetConfig.mockReturnValue({
        flowReadToolsEnabled: true,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:flows:read');
    });

    it('should exclude tableau:flows:read when flowReadToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        flowReadToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).not.toContain('tableau:flows:read');
    });

    it('should include tableau:flows:download when the flow-read-tools flag is on and FLOW_READ_TOOLS_ENABLED is unset', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'flow-read-tools',
      );
      mockGetConfig.mockReturnValue({} as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:flows:download');
    });

    it('should exclude tableau:flows:download when flowReadToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        flowReadToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).not.toContain('tableau:flows:download');
    });

    it('should include tableau:workbooks:create for ChatGPT', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes(chatGptClientId);
      expect(scopes).toContain('tableau:workbooks:create');
    });

    it('should include tableau:workbooks:create when there is no OAuth client id (stdio)', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes(undefined);
      expect(scopes).toContain('tableau:workbooks:create');
    });

    it('should include tableau:workbooks:create for a non-Slack client', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes(claudeClientId);
      expect(scopes).toContain('tableau:workbooks:create');
    });

    it('should include tableau:workbooks:create for an unknown client', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes(unknownClientId);
      expect(scopes).toContain('tableau:workbooks:create');
    });

    it('should exclude tableau:workbooks:create for Slack', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes(slackClientId);
      expect(scopes).not.toContain('tableau:workbooks:create');
    });

    it('should include tableau:workbooks:create for Slack when authoring-with-slack is enabled', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(async (featureName: string) => {
        return featureName === 'authoring-with-slack';
      });
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes(slackClientId);
      expect(scopes).toContain('tableau:workbooks:create');
    });

    it.each([
      { mcpApps: true, interactiveViz: false, expected: false },
      { mcpApps: true, interactiveViz: true, expected: true },
      { mcpApps: false, interactiveViz: true, expected: false },
    ])(
      'advertises tableau:views:embed only when mcp-apps=$mcpApps and interactive-viz=$interactiveViz are both on',
      async ({ mcpApps, interactiveViz, expected }) => {
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (featureName: string) =>
            (featureName === 'mcp-apps' && mcpApps) ||
            (featureName === 'interactive-viz' && interactiveViz),
        );
        mockGetConfig.mockReturnValue({ adminToolsEnabled: false } as any);

        const scopes = await getSupportedApiScopes(claudeClientId);
        expect(scopes.includes('tableau:views:embed')).toBe(expected);
      },
    );

    it.each([
      { clientId: claudeClientId, flags: [], version: '2026.3.0', expected: true },
      { clientId: undefined, flags: [], version: '2026.3.0', expected: true },
      { clientId: slackClientId, flags: [], version: '2026.3.0', expected: false },
      {
        clientId: slackClientId,
        flags: ['authoring-with-slack'],
        version: '2026.3.0',
        expected: true,
      },
      { clientId: claudeClientId, flags: [], version: '2026.2.0', expected: false },
      {
        clientId: slackClientId,
        flags: ['authoring-with-slack'],
        version: '2026.2.0',
        expected: false,
      },
    ])(
      'advertises scaffold-data-app scope: $clientId, flags=$flags, version=$version',
      async ({ clientId, flags, version, expected }) => {
        mocks.mockIsFeatureEnabled.mockImplementation(async (flag: string) =>
          (flags as string[]).includes(flag),
        );
        mocks.mockGetTableauServerInfo.mockResolvedValue({
          productVersion: { value: version, build: '' },
        });
        mockGetConfig.mockReturnValue({
          adminToolsEnabled: false,
          server: 'https://my-tableau-server.com',
        } as any);

        const scopes = await getSupportedApiScopes(clientId);
        expect(scopes.includes('tableau:packages:read')).toBe(expected);
      },
    );

    it('should require base publish scopes plus projects read, excluding optional permissions read', () => {
      const scopes = getRequiredApiScopesForTool('publish-workbook');

      expect(scopes).toEqual([
        'tableau:workbooks:create',
        'tableau:file_uploads:create',
        'tableau:projects:read',
        'tableau:mcp_site_settings:read',
      ]);
    });

    it('should require workbooks update, projects read, and resource access scopes for move-workbook', () => {
      expect(getRequiredApiScopesForTool('move-workbook')).toEqual([
        'tableau:workbooks:update',
        'tableau:projects:read',
        'tableau:content:read',
        'tableau:mcp_site_settings:read',
      ]);
    });

    it('should require all view-data API scopes for get-view-data', () => {
      expect(getRequiredApiScopesForTool('get-view-data')).toEqual([
        'tableau:views:download',
        'tableau:content:read',
        'tableau:mcp_site_settings:read',
      ]);
    });

    it('should include tableau:users:update when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:users:update');
    });

    it('should exclude tableau:users:update when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).not.toContain('tableau:users:update');
    });

    it('should always include other API scopes regardless of adminToolsEnabled', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:content:read');
      expect(scopes).toContain('tableau:mcp_site_settings:read');
    });

    it('should always advertise tableau:entitlements:read for premium Pulse availability checks', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedApiScopes();
      expect(scopes).toContain('tableau:entitlements:read');
    });
  });

  it('should separate Knowledge inspection and management API scopes', () => {
    expect(getRequiredApiScopesForTool('inspect-knowledge-context')).toEqual([
      'tableau:knowledge:read',
      'tableau:mcp_site_settings:read',
    ]);
    expect(getRequiredApiScopesForTool('manage-knowledge-context')).toEqual([
      'tableau:knowledge:write',
      'tableau:knowledge:read',
    ]);
  });

  describe('knowledgeToolsEnabled / knowledgeWriteToolsEnabled gating', () => {
    it.each(
      [undefined, false, true].flatMap((readEnv) =>
        [false, true].flatMap((readFlag) =>
          [undefined, false, true].flatMap((writeEnv) =>
            [false, true].map((writeFlag) => ({ readEnv, readFlag, writeEnv, writeFlag })),
          ),
        ),
      ),
    )(
      'advertises matching Knowledge scopes for read env=$readEnv, read FF=$readFlag, write env=$writeEnv, write FF=$writeFlag',
      async ({ readEnv, readFlag, writeEnv, writeFlag }) => {
        mockGetConfig.mockReturnValue({
          adminToolsEnabled: false,
          knowledgeToolsEnabled: readEnv,
          knowledgeWriteToolsEnabled: writeEnv,
        } as ReturnType<typeof configModule.getConfig>);
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (featureName: string) =>
            (featureName === 'knowledge-tools' && readFlag) ||
            (featureName === 'knowledge-write-tools' && writeFlag),
        );

        const mcp = await getSupportedMcpScopes();
        const api = await getSupportedApiScopes();
        const readEnabled = readEnv ?? readFlag;
        const writeEnabled = readEnabled && (writeEnv ?? writeFlag);
        expect(mcp.includes('tableau:mcp:knowledge:read')).toBe(readEnabled);
        expect(mcp.includes('tableau:mcp:knowledge:write')).toBe(writeEnabled);
        expect(api.includes('tableau:knowledge:read')).toBe(readEnabled);
        expect(api.includes('tableau:knowledge:write')).toBe(writeEnabled);
      },
    );

    it('treats the Knowledge write scope as invalid when knowledgeWriteToolsEnabled is false', async () => {
      mocks.mockIsFeatureEnabled.mockResolvedValue(true);
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
        knowledgeWriteToolsEnabled: false,
      } as ReturnType<typeof configModule.getConfig>);

      expect(await isValidScope('tableau:mcp:knowledge:write')).toBe(false);
      expect(await isValidScope('tableau:mcp:knowledge:read')).toBe(true);
    });
  });

  describe('tableauAgentToolsEnabled gating', () => {
    it.each(
      [undefined, false, true].flatMap((env) => [false, true].map((flag) => ({ env, flag }))),
    )('advertises matching CABU scopes for env=$env, FF=$flag', async ({ env, flag }) => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
        tableauAgentToolsEnabled: env,
      } as ReturnType<typeof configModule.getConfig>);
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'tableau-agent-tools' && flag,
      );

      const mcp = await getSupportedMcpScopes();
      const api = await getSupportedApiScopes();
      const enabled = flag && (env ?? true);
      expect(mcp.includes('tableau:mcp:tableau_agent:ask')).toBe(enabled);
      expect(api.includes('tableau:views:embed_authoring')).toBe(enabled);
    });

    it('treats the CABU scopes as invalid when tableauAgentToolsEnabled is false', async () => {
      mocks.mockIsFeatureEnabled.mockResolvedValue(true);
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
        tableauAgentToolsEnabled: false,
      } as ReturnType<typeof configModule.getConfig>);

      expect(await isValidScope('tableau:mcp:tableau_agent:ask')).toBe(false);
    });
  });

  describe('flowReadToolsEnabled gating', () => {
    it.each(
      [undefined, false, true].flatMap((readEnv) =>
        [false, true].map((readFlag) => ({ readEnv, readFlag })),
      ),
    )(
      'advertises matching scopes for read env=$readEnv, read FF=$readFlag',
      async ({ readEnv, readFlag }) => {
        mockGetConfig.mockReturnValue({
          adminToolsEnabled: false,
          flowReadToolsEnabled: readEnv,
        } as ReturnType<typeof configModule.getConfig>);
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (featureName: string) =>
            (featureName === 'flow-read-tools' && readFlag) || featureName === 'flow-write-tools',
        );

        const mcp = await getSupportedMcpScopes();
        const api = await getSupportedApiScopes();
        const readEnabled = readEnv ?? readFlag;
        expect(mcp.includes('tableau:mcp:flow:read')).toBe(readEnabled);
        expect(api.includes('tableau:flows:download')).toBe(readEnabled);
        // Write tools do not depend on the read gate.
        expect(mcp.includes('tableau:mcp:flow:run')).toBe(true);
      },
    );
  });

  describe('flowWriteToolsEnabled gating', () => {
    it.each(
      [undefined, false, true].flatMap((writeEnv) =>
        [false, true].map((writeFlag) => ({ writeEnv, writeFlag })),
      ),
    )(
      'advertises matching scopes for write env=$writeEnv, write FF=$writeFlag',
      async ({ writeEnv, writeFlag }) => {
        mockGetConfig.mockReturnValue({
          adminToolsEnabled: false,
          flowWriteToolsEnabled: writeEnv,
        } as ReturnType<typeof configModule.getConfig>);
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (featureName: string) =>
            featureName === 'flow-read-tools' || (featureName === 'flow-write-tools' && writeFlag),
        );

        const mcp = await getSupportedMcpScopes();
        const api = await getSupportedApiScopes();
        const writeEnabled = writeEnv ?? writeFlag;
        // Read tools do not depend on the write gate.
        expect(mcp.includes('tableau:mcp:flow:read')).toBe(true);
        for (const scope of ['tableau:mcp:flow:run', 'tableau:mcp:flow:cancel'] as const) {
          expect(mcp.includes(scope)).toBe(writeEnabled);
        }
        for (const scope of [
          'tableau:flows:run',
          'tableau:flow_tasks:run',
          'tableau:flow_runs:update',
        ] as const) {
          expect(api.includes(scope)).toBe(writeEnabled);
        }
      },
    );

    it('includes the flow run mcp + api scopes when the flow-write-tools flag is on and FLOW_WRITE_TOOLS_ENABLED is unset', async () => {
      mocks.mockIsFeatureEnabled.mockResolvedValue(true);
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const mcp = await getSupportedMcpScopes();
      expect(mcp).toContain('tableau:mcp:flow:run');
      expect(mcp).toContain('tableau:mcp:flow:cancel');

      const api = await getSupportedApiScopes();
      expect(api).toContain('tableau:flows:run');
      expect(api).toContain('tableau:flow_tasks:run');
      expect(api).toContain('tableau:flow_runs:update');
    });

    it('excludes flow run scopes when flowWriteToolsEnabled is false', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) =>
          featureName === 'flow-read-tools' || featureName === 'flow-write-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
        flowWriteToolsEnabled: false,
      } as any);

      const mcp = await getSupportedMcpScopes();
      expect(mcp).not.toContain('tableau:mcp:flow:run');
      expect(mcp).not.toContain('tableau:mcp:flow:cancel');
      // The read flow scope is unaffected when the read tools remain enabled.
      expect(mcp).toContain('tableau:mcp:flow:read');

      const api = await getSupportedApiScopes();
      expect(api).not.toContain('tableau:flows:run');
      expect(api).not.toContain('tableau:flow_tasks:run');
      expect(api).not.toContain('tableau:flow_runs:update');
    });

    it('includes flow run scopes when flowWriteToolsEnabled is true and the flag is disabled', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
        flowWriteToolsEnabled: true,
      } as any);

      const mcp = await getSupportedMcpScopes();
      expect(mcp).toContain('tableau:mcp:flow:run');
      expect(mcp).toContain('tableau:mcp:flow:cancel');

      const api = await getSupportedApiScopes();
      expect(api).toContain('tableau:flows:run');
      expect(api).toContain('tableau:flow_tasks:run');
      expect(api).toContain('tableau:flow_runs:update');
    });

    it('treats the flow run scope as invalid when flowWriteToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
        flowWriteToolsEnabled: false,
      } as any);

      expect(await isValidScope('tableau:mcp:flow:run')).toBe(false);
      expect(await isValidScope('tableau:mcp:flow:cancel')).toBe(false);
    });
  });

  describe('getSupportedScopes', () => {
    beforeEach(() => {
      mockGetConfig.mockReturnValue({ adminToolsEnabled: false } as any);
    });

    it('should return only MCP scopes when includeApiScopes is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedScopes({ includeApiScopes: false });
      expect(scopes).toContain('tableau:mcp:datasource:read');
      expect(scopes).not.toContain('tableau:content:read');
    });

    it('should return both MCP and API scopes when includeApiScopes is true', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      const scopes = await getSupportedScopes({ includeApiScopes: true });
      expect(scopes).toContain('tableau:mcp:datasource:read');
      expect(scopes).toContain('tableau:content:read');
    });

    it('should accept the MCP wildcard alongside the explicit MCP scopes when the mcp-wildcard-scope flag is on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'mcp-wildcard-scope',
      );

      const scopes = await getSupportedScopes({ includeApiScopes: false });
      expect(scopes).toContain(MCP_WILDCARD_SCOPE);
      expect(scopes).toContain('tableau:mcp:datasource:read');
    });

    it('should not accept the MCP wildcard when the mcp-wildcard-scope flag is off', async () => {
      const scopes = await getSupportedScopes({ includeApiScopes: true });
      expect(scopes).not.toContain(MCP_WILDCARD_SCOPE);
      expect(scopes).toEqual([
        ...(await getSupportedMcpScopes()),
        ...(await getSupportedApiScopes()),
      ]);
    });

    it('should respect adminToolsEnabled flag when includeApiScopes is true', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedScopes({ includeApiScopes: true });
      expect(scopes).not.toContain('tableau:mcp:tasks:read');
      expect(scopes).not.toContain('tableau:mcp:tasks:write');
      expect(scopes).not.toContain('tableau:mcp:jobs:read');
      expect(scopes).not.toContain('tableau:tasks:read');
      expect(scopes).not.toContain('tableau:tasks:update');
      expect(scopes).not.toContain('tableau:jobs:read');
      expect(scopes).not.toContain('tableau:users:read');
      expect(scopes).not.toContain('tableau:mcp:users:write');
      expect(scopes).not.toContain('tableau:users:update');
    });
    // No clientId: the path /.well-known/oauth-protected-resource uses for scopes_supported.
    it('should advertise admin scopes when the admin-tools flag is on even if adminToolsEnabled is false', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      const scopes = await getSupportedScopes({ includeApiScopes: true });
      expect(scopes).toContain('tableau:mcp:tasks:read');
      expect(scopes).toContain('tableau:mcp:tasks:write');
      expect(scopes).toContain('tableau:mcp:jobs:read');
      expect(scopes).toContain('tableau:mcp:users:write');
      expect(scopes).toContain('tableau:mcp:content:delete');
      expect(scopes).toContain('tableau:tasks:read');
      expect(scopes).toContain('tableau:users:update');
    });
  });

  describe('getAdvertisedScopes', () => {
    beforeEach(() => {
      mockGetConfig.mockReturnValue({ adminToolsEnabled: false } as any);
    });

    describe('with the mcp-wildcard-scope flag on', () => {
      beforeEach(() => {
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (featureName: string) => featureName === 'mcp-wildcard-scope',
        );
      });

      it('advertises the MCP wildcard in place of the explicit MCP scopes', async () => {
        await expect(getAdvertisedScopes({ includeApiScopes: false })).resolves.toEqual([
          MCP_WILDCARD_SCOPE,
        ]);
      });

      it('advertises the MCP wildcard and the supported API scopes when includeApiScopes is true', async () => {
        const scopes = await getAdvertisedScopes({ includeApiScopes: true });
        expect(scopes).toEqual([MCP_WILDCARD_SCOPE, ...(await getSupportedApiScopes())]);
        expect(scopes).toContain('tableau:content:read');
      });
    });

    it.each([false, true])(
      'advertises the explicit supported scopes when the flag is off (includeApiScopes=%s)',
      async (includeApiScopes) => {
        await expect(getAdvertisedScopes({ includeApiScopes })).resolves.toEqual(
          await getSupportedScopes({ includeApiScopes }),
        );
      },
    );
  });

  describe('isScopeGranted', () => {
    const G = 'tableau:test_group:all';
    const off = { wildcard: false, groupings: false };
    const wildcardOn = { wildcard: true, groupings: false };
    const groupingsOn = { wildcard: false, groupings: true };

    it('grants a scope the token lists explicitly', () => {
      const granted = ['tableau:mcp:datasource:read', 'tableau:content:read'];

      expect(isScopeGranted('tableau:mcp:datasource:read', granted, off)).toBe(true);
      expect(isScopeGranted('tableau:content:read', granted, off)).toBe(true);
    });

    it('does not grant a scope the token lacks', () => {
      expect(
        isScopeGranted('tableau:mcp:workbook:read', ['tableau:mcp:datasource:read'], off),
      ).toBe(false);
    });

    it('grants every MCP scope to a token with the MCP wildcard', () => {
      expect(isScopeGranted('tableau:mcp:datasource:read', [MCP_WILDCARD_SCOPE], wildcardOn)).toBe(
        true,
      );
      expect(isScopeGranted('tableau:mcp:content:delete', [MCP_WILDCARD_SCOPE], wildcardOn)).toBe(
        true,
      );
    });

    it('does not honor the MCP wildcard when it is off', () => {
      expect(isScopeGranted('tableau:mcp:datasource:read', [MCP_WILDCARD_SCOPE], off)).toBe(false);
    });

    it('does not grant Tableau API scopes to a token with the MCP wildcard', () => {
      expect(isScopeGranted('tableau:content:read', [MCP_WILDCARD_SCOPE], wildcardOn)).toBe(false);
      expect(
        isScopeGranted('tableau:mcp_site_settings:read', [MCP_WILDCARD_SCOPE], wildcardOn),
      ).toBe(false);
    });

    it('grants a member of a granted group when scope groupings are on', () => {
      expect(isScopeGranted('tableau:insight_metrics:read', [G], groupingsOn)).toBe(true);
    });

    it('does not honor group scopes when scope groupings are off', () => {
      expect(isScopeGranted('tableau:insight_metrics:read', [G], off)).toBe(false);
    });

    it('does not grant a scope outside the group', () => {
      expect(isScopeGranted('tableau:viz_data_service:read', [G], groupingsOn)).toBe(false);
      expect(isScopeGranted('tableau:mcp_site_settings:read', [G], groupingsOn)).toBe(false);
    });

    it('does not grant a member when the group is not granted', () => {
      expect(
        isScopeGranted('tableau:insight_metrics:read', ['tableau:content:read'], groupingsOn),
      ).toBe(false);
    });

    it('does not let a group grant MCP scopes', () => {
      expect(
        isScopeGranted('tableau:mcp:pulse:read', [G], { wildcard: true, groupings: true }),
      ).toBe(false);
    });
  });

  describe('collapseMcpScopes', () => {
    const supported = ['tableau:mcp:datasource:read', 'tableau:mcp:workbook:read'];
    // Not an MCP scope, so it is never collapsed into the wildcard.
    const apiScope = 'tableau:content:read';

    it('lists the wildcard in place of the MCP scopes when every supported one is listed', () => {
      expect(collapseMcpScopes([...supported, apiScope], supported)).toEqual([
        MCP_WILDCARD_SCOPE,
        apiScope,
      ]);
    });

    it('drops explicit MCP scopes that the wildcard already covers', () => {
      expect(
        collapseMcpScopes(['tableau:mcp:datasource:read', MCP_WILDCARD_SCOPE, apiScope], supported),
      ).toEqual([MCP_WILDCARD_SCOPE, apiScope]);
    });

    it('keeps the scopes as listed when some supported MCP scope is not covered', () => {
      expect(collapseMcpScopes(['tableau:mcp:datasource:read', apiScope], supported)).toEqual([
        'tableau:mcp:datasource:read',
        apiScope,
      ]);
    });

    it('adds no wildcard when the server supports no MCP scopes', () => {
      expect(collapseMcpScopes([apiScope], [])).toEqual([apiScope]);
    });
  });

  describe('scope groupings', () => {
    const G = 'tableau:test_group:all';
    const groupingsOn = async (featureName: string): Promise<boolean> =>
      featureName === 'scope-groupings';

    beforeEach(() => {
      mockGetConfig.mockReturnValue({ adminToolsEnabled: false } as any);
    });

    describe('collapseGroupScopes', () => {
      it('replaces two or more members with the group', () => {
        expect(
          collapseGroupScopes([
            'tableau:viz_data_service:read',
            'tableau:content:read',
            'tableau:mcp_site_settings:read',
            'tableau:insights:read',
          ]),
        ).toEqual(['tableau:viz_data_service:read', 'tableau:mcp_site_settings:read', G]);
      });

      it('keeps a lone member as an individual scope', () => {
        expect(
          collapseGroupScopes(['tableau:content:read', 'tableau:viz_data_service:read']),
        ).toEqual(['tableau:content:read', 'tableau:viz_data_service:read']);
      });

      it('drops members a listed group already covers', () => {
        expect(
          collapseGroupScopes(['tableau:content:read', G, 'tableau:viz_data_service:read']),
        ).toEqual([G, 'tableau:viz_data_service:read']);
      });

      it('leaves a list with no members alone', () => {
        expect(collapseGroupScopes([MCP_WILDCARD_SCOPE, 'tableau:viz_data_service:read'])).toEqual([
          MCP_WILDCARD_SCOPE,
          'tableau:viz_data_service:read',
        ]);
      });
    });

    describe('getSupportedScopes', () => {
      it('accepts group scopes alongside individual API scopes when scope-groupings is on', async () => {
        mocks.mockIsFeatureEnabled.mockImplementation(groupingsOn);

        const scopes = await getSupportedScopes({ includeApiScopes: true });
        expect(scopes).toContain(G);
        expect(scopes).toContain('tableau:insight_metrics:read');
      });

      it('accepts group scopes when ENABLE_SCOPE_GROUPINGS is on', async () => {
        mockGetConfig.mockReturnValue({
          adminToolsEnabled: false,
          enableScopeGroupings: true,
        } as any);

        await expect(getSupportedScopes({ includeApiScopes: true })).resolves.toContain(G);
      });

      it('does not accept group scopes without API scopes', async () => {
        mocks.mockIsFeatureEnabled.mockImplementation(groupingsOn);

        await expect(getSupportedScopes({ includeApiScopes: false })).resolves.not.toContain(G);
      });

      it('does not accept group scopes when scope-groupings is off', async () => {
        await expect(getSupportedScopes({ includeApiScopes: true })).resolves.not.toContain(G);
      });
    });

    describe('getAdvertisedScopes', () => {
      it('advertises group scopes in place of their members when scope-groupings is on', async () => {
        mocks.mockIsFeatureEnabled.mockImplementation(groupingsOn);

        const scopes = await getAdvertisedScopes({ includeApiScopes: true });
        expect(scopes).toEqual([
          ...(await getSupportedMcpScopes()),
          ...collapseGroupScopes(await getSupportedApiScopes()),
        ]);
        expect(scopes).toContain(G);
        expect(scopes).not.toContain('tableau:insight_metrics:read');
      });

      it('collapses both the MCP wildcard and group scopes when both are on', async () => {
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (featureName: string) =>
            featureName === 'scope-groupings' || featureName === 'mcp-wildcard-scope',
        );

        await expect(getAdvertisedScopes({ includeApiScopes: true })).resolves.toEqual([
          MCP_WILDCARD_SCOPE,
          ...collapseGroupScopes(await getSupportedApiScopes()),
        ]);
      });

      it('advertises no group scope without API scopes', async () => {
        mocks.mockIsFeatureEnabled.mockImplementation(groupingsOn);

        await expect(getAdvertisedScopes({ includeApiScopes: false })).resolves.not.toContain(G);
      });
    });

    describe('getScopeGrantChecker', () => {
      it('grants only listed scopes when both are off', async () => {
        const isGranted = await getScopeGrantChecker([
          MCP_WILDCARD_SCOPE,
          G,
          'tableau:viz_data_service:read',
        ]);

        expect(isGranted('tableau:viz_data_service:read')).toBe(true);
        expect(isGranted('tableau:mcp:datasource:read')).toBe(false);
        expect(isGranted('tableau:insight_metrics:read')).toBe(false);
      });

      it('honors group scopes when scope-groupings is on', async () => {
        mocks.mockIsFeatureEnabled.mockImplementation(groupingsOn);

        const isGranted = await getScopeGrantChecker([G]);
        expect(isGranted('tableau:insight_metrics:read')).toBe(true);
        expect(isGranted('tableau:viz_data_service:read')).toBe(false);
      });

      it('honors group scopes when ENABLE_SCOPE_GROUPINGS is on', async () => {
        mockGetConfig.mockReturnValue({
          adminToolsEnabled: false,
          enableScopeGroupings: true,
        } as any);

        const isGranted = await getScopeGrantChecker([G]);
        expect(isGranted('tableau:insight_metrics:read')).toBe(true);
      });

      it('honors the MCP wildcard only when its flag is on', async () => {
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (featureName: string) => featureName === 'mcp-wildcard-scope',
        );

        const isGranted = await getScopeGrantChecker([MCP_WILDCARD_SCOPE, G]);
        expect(isGranted('tableau:mcp:datasource:read')).toBe(true);
        expect(isGranted('tableau:insight_metrics:read')).toBe(false);
      });
    });
  });

  describe('isValidScope', () => {
    it('should return true for valid MCP scopes when adminToolsEnabled and admin-tools are both on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      await expect(isValidScope('tableau:mcp:tasks:read')).resolves.toBe(true);
      await expect(isValidScope('tableau:mcp:tasks:write')).resolves.toBe(true);
      await expect(isValidScope('tableau:mcp:jobs:read')).resolves.toBe(true);
      await expect(isValidScope('tableau:mcp:datasource:read')).resolves.toBe(true);
    });

    it('should return true for admin MCP scopes when the admin-tools flag is on even if adminToolsEnabled is false', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'admin-tools',
      );
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:tasks:read')).resolves.toBe(true);
      await expect(isValidScope('tableau:mcp:content:delete')).resolves.toBe(true);
    });

    it('should return false for tableau:mcp:tasks:read when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:tasks:read')).resolves.toBe(false);
    });

    it('should return false for tableau:mcp:tasks:write when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:tasks:write')).resolves.toBe(false);
    });

    it('should return false for tableau:mcp:jobs:read when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:jobs:read')).resolves.toBe(false);
    });

    it('should return true for other valid MCP scopes when adminToolsEnabled is false', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:datasource:read')).resolves.toBe(true);
      await expect(isValidScope('tableau:mcp:workbook:read')).resolves.toBe(true);
    });

    it('should return true for tableau:mcp:workbook:create for ChatGPT', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:workbook:create', chatGptClientId)).resolves.toBe(
        true,
      );
    });

    it('should return true for tableau:mcp:workbook:create for a non-Slack client', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:workbook:create', claudeClientId)).resolves.toBe(true);
    });

    it('should return false for tableau:mcp:workbook:create for Slack', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:workbook:create', slackClientId)).resolves.toBe(false);
    });

    it('should return true for tableau:mcp:workbook:create for Slack when authoring-with-slack is enabled', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(async (featureName: string) => {
        return featureName === 'authoring-with-slack';
      });
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: false,
      } as any);

      await expect(isValidScope('tableau:mcp:workbook:create', slackClientId)).resolves.toBe(true);
    });

    it('should return false for invalid scopes', async () => {
      mockGetConfig.mockReturnValue({
        adminToolsEnabled: true,
      } as any);

      await expect(isValidScope('invalid:scope')).resolves.toBe(false);
      await expect(isValidScope('tableau:invalid:scope')).resolves.toBe(false);
    });
  });

  describe('getScopeInfo', () => {
    beforeEach(() => {
      mockGetConfig.mockReturnValue({ adminToolsEnabled: false } as any);
    });

    it('lists the explicit MCP scopes even with the mcp-wildcard-scope flag on', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => featureName === 'mcp-wildcard-scope',
      );

      const { mcpScopes } = await getScopeInfo();

      expect(mcpScopes).toEqual(await getSupportedMcpScopes());
      expect(mcpScopes).toContain('tableau:mcp:datasource:read');
      expect(mcpScopes).not.toContain(MCP_WILDCARD_SCOPE);
    });

    it('lists an optional API scope only as optional', async () => {
      const { requiredApiScopes, optionalApiScopes } = await getScopeInfo(claudeClientId);

      expect(optionalApiScopes).toEqual(['tableau:permissions:read']);
      expect(requiredApiScopes).not.toContain('tableau:permissions:read');
      expect(requiredApiScopes).toEqual(
        await getSupportedApiScopes(claudeClientId, { includeOptionalScopes: false }),
      );
    });

    it('lists no optional API scopes for a client without publish-workbook (Slack)', async () => {
      const { optionalApiScopes } = await getScopeInfo(slackClientId);

      expect(optionalApiScopes).toEqual([]);
    });
  });
});
