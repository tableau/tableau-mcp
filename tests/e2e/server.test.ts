import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import features from '../../features.json';
import pkg from '../../package.json';
import { Config } from '../../src/config.js';
import { EXPERTISE_TOOL_NAMES } from '../../src/desktop/instructions.js';
import { DYNAMIC_AUTHORING_TOOL_PROFILE } from '../../src/server.desktop.js';
import { desktopToolNames } from '../../src/tools/desktop/toolName.js';
import { WebToolName, webToolNames } from '../../src/tools/web/toolName.js';
import { getAdminToolsEnv, getDefaultEnv, resetEnv, setEnv } from '../testEnv.js';
import { buildVariant } from './build.js';
import { McpClient } from './mcpClient.js';

const serverVersion = pkg.version;
const datasourceAuthoringEnabled = Boolean(features['datasource-authoring']);
const flowReadToolsEnabled = Boolean(features['flow-read-tools']);
const flowWriteToolsEnabled = Boolean(features['flow-write-tools']);
let flowReadExpected: boolean;
let flowWriteExpected: boolean;
const knowledgeToolsEnabled = Boolean(features['knowledge-tools']);
const knowledgeWriteToolsEnabled = Boolean(features['knowledge-write-tools']);
let knowledgeReadExpected: boolean;
let knowledgeWriteExpected: boolean;
const adminToolsFlagEnabled = Boolean(features['admin-tools']);
const tableauAgentToolsFlagEnabled = Boolean(features['tableau-agent-tools']);
let tableauAgentToolsExpected: boolean;
const flowWriteTools: ReadonlyArray<WebToolName> = ['run-flow', 'run-flow-task', 'cancel-flow-run'];

describe('server', () => {
  beforeAll(() => {
    setEnv();
    const config = new Config();
    flowReadExpected = config.flowReadToolsEnabled ?? flowReadToolsEnabled;
    flowWriteExpected = config.flowWriteToolsEnabled ?? flowWriteToolsEnabled;
    knowledgeReadExpected = config.knowledgeToolsEnabled ?? knowledgeToolsEnabled;
    knowledgeWriteExpected =
      knowledgeReadExpected && (config.knowledgeWriteToolsEnabled ?? knowledgeWriteToolsEnabled);
    tableauAgentToolsExpected =
      tableauAgentToolsFlagEnabled && (config.tableauAgentToolsEnabled ?? true);
  });
  afterAll(resetEnv);

  describe('default variant', () => {
    let client: McpClient;

    beforeAll(async () => {
      await buildVariant('default');
      client = new McpClient({ variant: 'default' });
      await client.connect();
    });

    afterAll(async () => {
      await client?.close();
    });

    it('should get server version', async () => {
      expect(await client.getServerVersion()).toMatchObject({
        name: 'tableau-mcp',
        version: serverVersion,
      });
    });

    it('should list tools', async () => {
      const names = await client.listTools();
      const oauthOnlyTools: ReadonlyArray<WebToolName> = ['revoke-access-token', 'reset-consent'];
      const adminOnlyTools: ReadonlyArray<WebToolName> = [
        'list-extract-refresh-tasks',
        'update-cloud-extract-refresh-task',
        'list-jobs',
        'list-users',
        'update-user',
        'query-admin-insights',
        'delete-content',
      ];
      // These tools are gated by the mcp-apps feature (disabled by default in features.json):
      // get-embed-token and render-interactive-viz, plus the app-only record-event and confirm-* tools.
      const mcpAppsTools: ReadonlyArray<WebToolName> = [
        'get-embed-token',
        'render-interactive-viz',
        'record-event',
        'confirm-delete-content',
        'confirm-update-cloud-extract-refresh-task',
      ];
      const flowReadTools: ReadonlyArray<WebToolName> = [
        'list-flows',
        'get-flow',
        'list-flow-runs',
        'list-flow-tasks',
        'describe-flow',
        'get-flow-task',
      ];
      // insights tools are gated off by default (INSIGHTS_TOOLS_ENABLED)
      const insightsTools: ReadonlyArray<WebToolName> = ['generate-insight-cards'];
      // datasource publishing tools are gated off by default (datasource-authoring feature flag)
      const datasourceAuthoringTools: ReadonlyArray<WebToolName> = [
        'request-datasource-upload',
        'publish-datasource',
      ];
      // Knowledge tools follow KNOWLEDGE_TOOLS_ENABLED / KNOWLEDGE_WRITE_TOOLS_ENABLED when set, otherwise their flags.
      const knowledgeTools: ReadonlyArray<WebToolName> = [
        'query-knowledge-context',
        'inspect-knowledge-context',
        'manage-knowledge-context',
      ];
      // Tableau Agent tools need the tableau-agent-tools flag; TABLEAU_AGENT_TOOLS_ENABLED=false turns them off.
      const tableauAgentTools: ReadonlyArray<WebToolName> = [
        'tableau-agent-start-conversation',
        'tableau-agent-ask',
      ];

      let expectedToolNames = [...webToolNames];

      // Filter out oauth-only tools if not using oauth
      if (process.env.AUTH !== 'oauth') {
        expectedToolNames = expectedToolNames.filter((name) => !oauthOnlyTools.includes(name));
      }

      // Admin tools require both ADMIN_TOOLS_ENABLED and the admin-tools feature flag.
      if (process.env.ADMIN_TOOLS_ENABLED !== 'true' || !adminToolsFlagEnabled) {
        expectedToolNames = expectedToolNames.filter((name) => !adminOnlyTools.includes(name));
      }

      // Read tools follow FLOW_READ_TOOLS_ENABLED when set, otherwise their flag.
      if (!flowReadExpected) {
        expectedToolNames = expectedToolNames.filter((name) => !flowReadTools.includes(name));
      }

      // Filter out insights tools if they are not enabled
      if (process.env.INSIGHTS_TOOLS_ENABLED !== 'true') {
        expectedToolNames = expectedToolNames.filter((name) => !insightsTools.includes(name));
      }

      if (!datasourceAuthoringEnabled) {
        expectedToolNames = expectedToolNames.filter(
          (name) => !datasourceAuthoringTools.includes(name),
        );
      }

      if (!knowledgeReadExpected) {
        expectedToolNames = expectedToolNames.filter((name) => !knowledgeTools.includes(name));
      }
      if (!knowledgeWriteExpected) {
        expectedToolNames = expectedToolNames.filter((name) => name !== 'manage-knowledge-context');
      }

      // Write tools follow FLOW_WRITE_TOOLS_ENABLED when set, otherwise their flag.
      if (!flowWriteExpected) {
        expectedToolNames = expectedToolNames.filter((name) => !flowWriteTools.includes(name));
      }

      // Filter out mcp-apps tools (mcp-apps is disabled by default in features.json)
      expectedToolNames = expectedToolNames.filter((name) => !mcpAppsTools.includes(name));

      if (!tableauAgentToolsExpected) {
        expectedToolNames = expectedToolNames.filter((name) => !tableauAgentTools.includes(name));
      }

      // list-servers needs external JWT auth and a server list, which e2e never configures.
      expectedToolNames = expectedToolNames.filter((name) => name !== 'list-servers');

      expect(names).toEqual(expect.arrayContaining(expectedToolNames));
      expect(names).toHaveLength(expectedToolNames.length);
    });

    // The default client spawns with getDefaultEnv(), which intentionally omits ADMIN_TOOLS_ENABLED,
    // so the server advertises only the base instructions and no admin guidance. The substrings here
    // are kept in lockstep with the unit test in src/server.web.test.ts.
    it('should carry base instructions without admin guidance when admin tools are disabled', async () => {
      const instructions = await client.getInstructions();
      expect(instructions).toBeTruthy();
      expect(instructions).toContain('Tableau MCP exposes tools');
      expect(instructions).not.toContain('site-administration capabilities');
      expect(instructions).not.toContain('general admin/site-health');
      expect(instructions).not.toContain('user-license-reclamation-inform');
      expect(instructions).not.toContain('query-admin-insights');
    });
  });

  // Admin instructions require ADMIN_TOOLS_ENABLED and the admin-tools feature flag, both fixed at
  // process spawn, so the admin-on case needs its own client env (see getAdminToolsEnv).
  describe('default variant with admin tools enabled', () => {
    let client: McpClient;

    beforeAll(async () => {
      await buildVariant('default');
      client = new McpClient({
        variant: 'default',
        env: getAdminToolsEnv(),
      });
      await client.connect();
    });

    afterAll(async () => {
      await client?.close();
    });

    // The substrings here are kept in lockstep with the unit test in src/server.web.test.ts.
    it('should append admin site-health guidance to instructions when admin tools are enabled', async () => {
      const instructions = await client.getInstructions();
      expect(instructions).toBeTruthy();
      // Base guidance is still present...
      expect(instructions).toContain('Tableau MCP exposes tools');
      // ...and the admin capability menu + generic-intent tie-in is appended.
      expect(instructions).toContain('site-administration capabilities');
      expect(instructions).toContain('general admin/site-health');
      expect(instructions).toContain('query-admin-insights');
      // Each packaged admin prompt is named by its exact invokable identifier (W-23757369).
      expect(instructions).toContain('stale-content-cleanup-inform');
      expect(instructions).toContain('stale-content-cleanup-apply');
      expect(instructions).toContain('job-optimization-inform');
      expect(instructions).toContain('extract-optimization-apply');
      expect(instructions).toContain('user-license-reclamation-inform');
      expect(instructions).toContain('user-license-reclamation-apply');
    });
  });

  describe('desktop variant', () => {
    let client: McpClient;

    beforeAll(async () => {
      await buildVariant('desktop');
      client = new McpClient({ variant: 'desktop' });
      await client.connect();
    });

    afterAll(async () => {
      await client?.close();
    });

    it('should get server version', async () => {
      expect(await client.getServerVersion()).toMatchObject({
        name: 'tableau-desktop-mcp',
        version: serverVersion,
      });
    });

    it('should list tools', async () => {
      const names = await client.listTools();
      const expectedToolNames = desktopToolNames.filter(
        (name) => DYNAMIC_AUTHORING_TOOL_PROFILE.has(name) && !EXPERTISE_TOOL_NAMES.has(name),
      );
      expect(expectedToolNames).toContain('bind-template');
      expect(names).toEqual(expect.arrayContaining(expectedToolNames));
      expect(names).toHaveLength(expectedToolNames.length);
    });

    it('should not mention expertise in instructions', async () => {
      expect(await client.getInstructions()).not.toContain('search-expertise');
    });
  });

  describe('desktop variant with an expertise folder', () => {
    let client: McpClient;
    let expertiseDir: string;

    beforeAll(async () => {
      await buildVariant('desktop');
      expertiseDir = await mkdtemp(join(tmpdir(), 'tableau-mcp-expertise-'));
      await writeFile(join(expertiseDir, 'chart-selection.md'), '# Chart selection\nPick a chart.');
      client = new McpClient({
        variant: 'desktop',
        env: { ...getDefaultEnv(), TABLEAU_EXPERTISE_DIR: expertiseDir },
      });
      await client.connect();
    });

    afterAll(async () => {
      await client?.close();
      await rm(expertiseDir, { recursive: true, force: true });
    });

    it('should list the expertise tools', async () => {
      const names = await client.listTools();
      const expectedToolNames = desktopToolNames.filter((name) =>
        DYNAMIC_AUTHORING_TOOL_PROFILE.has(name),
      );
      expect(expectedToolNames).toEqual(expect.arrayContaining([...EXPERTISE_TOOL_NAMES]));
      expect(names).toEqual(expect.arrayContaining(expectedToolNames));
      expect(names).toHaveLength(expectedToolNames.length);
    });

    it('should mention expertise in instructions', async () => {
      expect(await client.getInstructions()).toContain('search-expertise');
    });
  });

  describe('combined variant', () => {
    let client: McpClient;

    beforeAll(async () => {
      await buildVariant('combined');
      client = new McpClient({ variant: 'combined' });
      await client.connect();
    });

    afterAll(async () => {
      await client?.close();
    });

    it('should get server version', async () => {
      expect(await client.getServerVersion()).toMatchObject({
        name: 'tableau-combined-mcp',
        version: serverVersion,
      });
    });

    it('should list tools', async () => {
      const names = await client.listTools();
      const oauthOnlyTools: ReadonlyArray<WebToolName> = ['revoke-access-token', 'reset-consent'];
      const adminOnlyTools: ReadonlyArray<WebToolName> = [
        'list-extract-refresh-tasks',
        'update-cloud-extract-refresh-task',
        'list-jobs',
        'list-users',
        'update-user',
        'query-admin-insights',
        'delete-content',
      ];
      // These tools are gated by the mcp-apps feature (disabled by default in features.json):
      // get-embed-token and render-interactive-viz, plus the app-only record-event and confirm-* tools.
      const mcpAppsTools: ReadonlyArray<WebToolName> = [
        'get-embed-token',
        'render-interactive-viz',
        'record-event',
        'confirm-delete-content',
        'confirm-update-cloud-extract-refresh-task',
      ];
      const flowReadTools: ReadonlyArray<WebToolName> = [
        'list-flows',
        'get-flow',
        'list-flow-runs',
        'list-flow-tasks',
        'describe-flow',
        'get-flow-task',
      ];
      // insights tools are gated off by default (INSIGHTS_TOOLS_ENABLED)
      const insightsTools: ReadonlyArray<WebToolName> = ['generate-insight-cards'];
      // datasource publishing tools are gated off by default (datasource-authoring feature flag)
      const datasourceAuthoringTools: ReadonlyArray<WebToolName> = [
        'request-datasource-upload',
        'publish-datasource',
      ];
      // Knowledge tools follow KNOWLEDGE_TOOLS_ENABLED / KNOWLEDGE_WRITE_TOOLS_ENABLED when set, otherwise their flags.
      const knowledgeTools: ReadonlyArray<WebToolName> = [
        'query-knowledge-context',
        'inspect-knowledge-context',
        'manage-knowledge-context',
      ];
      // Tableau Agent tools need the tableau-agent-tools flag; TABLEAU_AGENT_TOOLS_ENABLED=false turns them off.
      const tableauAgentTools: ReadonlyArray<WebToolName> = [
        'tableau-agent-start-conversation',
        'tableau-agent-ask',
      ];

      let expectedWebToolNames = [...webToolNames];

      // Filter out oauth-only tools if not using oauth
      if (process.env.AUTH !== 'oauth') {
        expectedWebToolNames = expectedWebToolNames.filter(
          (name) => !oauthOnlyTools.includes(name),
        );
      }

      // Admin tools require both ADMIN_TOOLS_ENABLED and the admin-tools feature flag.
      if (process.env.ADMIN_TOOLS_ENABLED !== 'true' || !adminToolsFlagEnabled) {
        expectedWebToolNames = expectedWebToolNames.filter(
          (name) => !adminOnlyTools.includes(name),
        );
      }

      // Read tools follow FLOW_READ_TOOLS_ENABLED when set, otherwise their flag.
      if (!flowReadExpected) {
        expectedWebToolNames = expectedWebToolNames.filter((name) => !flowReadTools.includes(name));
      }

      // Filter out insights tools if they are not enabled
      if (process.env.INSIGHTS_TOOLS_ENABLED !== 'true') {
        expectedWebToolNames = expectedWebToolNames.filter((name) => !insightsTools.includes(name));
      }

      if (!datasourceAuthoringEnabled) {
        expectedWebToolNames = expectedWebToolNames.filter(
          (name) => !datasourceAuthoringTools.includes(name),
        );
      }

      if (!knowledgeReadExpected) {
        expectedWebToolNames = expectedWebToolNames.filter(
          (name) => !knowledgeTools.includes(name),
        );
      }
      if (!knowledgeWriteExpected) {
        expectedWebToolNames = expectedWebToolNames.filter(
          (name) => name !== 'manage-knowledge-context',
        );
      }

      // Write tools follow FLOW_WRITE_TOOLS_ENABLED when set, otherwise their flag.
      if (!flowWriteExpected) {
        expectedWebToolNames = expectedWebToolNames.filter(
          (name) => !flowWriteTools.includes(name),
        );
      }

      // Filter out mcp-apps tools (mcp-apps is disabled by default in features.json)
      expectedWebToolNames = expectedWebToolNames.filter((name) => !mcpAppsTools.includes(name));

      if (!tableauAgentToolsExpected) {
        expectedWebToolNames = expectedWebToolNames.filter(
          (name) => !tableauAgentTools.includes(name),
        );
      }

      // list-servers needs external JWT auth and a server list, which e2e never configures.
      expectedWebToolNames = expectedWebToolNames.filter((name) => name !== 'list-servers');

      const expectedDesktopToolNames = desktopToolNames.filter(
        (name) => DYNAMIC_AUTHORING_TOOL_PROFILE.has(name) && !EXPERTISE_TOOL_NAMES.has(name),
      );
      expect(expectedDesktopToolNames).toContain('bind-template');
      // Both variants define scaffold-data-app; the combined server exposes Desktop's tool once.
      const expectedToolNames = [
        ...new Set([...expectedDesktopToolNames, ...expectedWebToolNames]),
      ];
      expect(names).toEqual(expect.arrayContaining(expectedToolNames));
      expect(names).toHaveLength(expectedToolNames.length);
    });

    // The combined bundle supplies its own McpServer to WebMcpServer, so instructions can only reach
    // the handshake if index.combined.ts constructs that McpServer with buildWebInstructions(). This
    // asserts the web guidance actually survives that provided-mcpServer path (it FAILS against
    // pre-fix combined code, where the composed instructions were silently dropped). The default
    // client spawns with getDefaultEnv(), which omits ADMIN_TOOLS_ENABLED, so only base guidance is
    // advertised and no admin guidance. Substrings kept in lockstep with the unit test in
    // src/server.web.test.ts.
    it('should carry base web instructions without admin guidance when admin tools are disabled', async () => {
      const instructions = await client.getInstructions();
      expect(instructions).toBeTruthy();
      expect(instructions).toContain('Tableau MCP exposes tools');
      expect(instructions).not.toContain('site-administration capabilities');
      expect(instructions).not.toContain('general admin/site-health');
      expect(instructions).not.toContain('user-license-reclamation-inform');
      expect(instructions).not.toContain('query-admin-insights');
    });
  });
});
