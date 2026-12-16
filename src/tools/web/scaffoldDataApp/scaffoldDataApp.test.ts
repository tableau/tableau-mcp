import { CallToolResult } from '@modelcontextprotocol/server';
import { existsSync } from 'fs';
import { z } from 'zod';

import { DataAppTemplate } from '../../../dataApps/dataAppTemplates.js';
import * as loggerModule from '../../../logging/logger.js';
import { buildTemplateZip } from '../../../scripts/buildTemplateZip.js';
import { ProductVersion } from '../../../sdks/tableau/types/serverInfo.js';
import { WebMcpServer } from '../../../server.web.js';
import { stubDefaultEnvVars } from '../../../testShared.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import * as workspaceStore from './dataAppWorkspaceStore.js';
import { getScaffoldDataAppTool, ScaffoldDataAppResult } from './scaffoldDataApp.js';

const mocks = vi.hoisted(() => ({
  mockIsFeatureEnabled: vi.fn(),
  mockGetAllowedOrigins: vi.fn(),
}));

vi.mock('../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled })),
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: vi.fn().mockImplementation(async ({ callback }) =>
    callback({
      packagesMethods: {
        getAllowedOrigins: mocks.mockGetAllowedOrigins,
      },
      siteId: 'test-site-id',
    }),
  ),
}));

// Floor is 2026.3.0 (see dataAppVersion.ts).
const VERSION_AT_FLOOR: ProductVersion = { value: '2026.3.0', build: '' };
const VERSION_BELOW: ProductVersion = { value: '2026.2.0', build: '' };
const VERSION_ABOVE: ProductVersion = { value: '2027.1.0', build: '' };
const VERSION_UNKNOWN: ProductVersion = { value: 'garbage', build: '' };

function makeTool(
  productVersion: ProductVersion = VERSION_AT_FLOOR,
): ReturnType<typeof getScaffoldDataAppTool> {
  return getScaffoldDataAppTool(new WebMcpServer(), productVersion);
}

async function parseArgs(
  args: unknown,
  tool = makeTool(),
): Promise<ReturnType<z.ZodObject['safeParse']>> {
  return z.object(await Provider.from(tool.paramsSchema)).safeParse(args);
}

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
});

describe('getScaffoldDataAppTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    mocks.mockIsFeatureEnabled.mockResolvedValue(true);
    mocks.mockGetAllowedOrigins.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates a tool instance with the expected properties', async () => {
    const tool = makeTool();
    expect(tool.name).toBe('scaffold-data-app');
    expect(tool.description).toContain('data app');
    expect((await parseArgs({ datappName: 'Sales Demo' }, tool)).success).toBe(true);

    const annotations = await Provider.from(tool.annotations);
    expect(annotations.title).toBe('Scaffold Data App');
    expect(annotations.readOnlyHint).toBe(false);
    expect(annotations.openWorldHint).toBe(false);
  });

  describe('datappName schema', () => {
    async function acceptsName(datappName: string): Promise<boolean> {
      return (await parseArgs({ datappName })).success;
    }

    it('accepts ordinary names including internal spaces', async () => {
      expect(await acceptsName('Sales Demo')).toBe(true);
      expect(await acceptsName('report_2024-Q1')).toBe(true);
    });

    it('rejects path separators, traversal, empty, and overlong names', async () => {
      expect(await acceptsName('a/b')).toBe(false);
      expect(await acceptsName('../evil')).toBe(false);
      expect(await acceptsName('..')).toBe(false);
      expect(await acceptsName('')).toBe(false);
      expect(await acceptsName(' leading')).toBe(false);
      expect(await acceptsName('a'.repeat(101))).toBe(false);
    });
  });

  describe('template schema', () => {
    it('offers template when data app templates are on', async () => {
      expect(
        (await parseArgs({ datappName: 'Sales Review', template: 'storytelling' })).data,
      ).toEqual({
        datappName: 'Sales Review',
        template: 'storytelling',
      });
      // A format such as a deck is not a template.
      expect((await parseArgs({ datappName: 'Sales Review', template: 'deck' })).success).toBe(
        false,
      );
    });

    it('drops template when data app templates are off', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(async (flag) => flag !== 'data-app-templates');
      expect(
        (await parseArgs({ datappName: 'Sales Review', template: 'storytelling' })).data,
      ).toEqual({
        datappName: 'Sales Review',
      });
    });
  });

  describe('authoring access by client', () => {
    it('is enabled without an OAuth client id', async () => {
      mocks.mockIsFeatureEnabled.mockResolvedValue(false);
      expect(await Provider.from(makeTool().disabled)).toBe(false);
    });

    it('is disabled for Slack when authoring-with-slack is off', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (flag) => flag !== 'authoring-with-slack',
      );
      const tool = getScaffoldDataAppTool(
        new WebMcpServer({ clientId: 'https://mcp.slack.com/connector' }),
        VERSION_AT_FLOOR,
      );
      expect(await Provider.from(tool.disabled)).toBe(true);
    });

    it('is enabled for Slack when authoring-with-slack is on', async () => {
      const tool = getScaffoldDataAppTool(
        new WebMcpServer({ clientId: 'https://mcp.slack.com/connector' }),
        VERSION_AT_FLOOR,
      );
      expect(await Provider.from(tool.disabled)).toBe(false);
      expect(mocks.mockIsFeatureEnabled).toHaveBeenCalledWith('authoring-with-slack');
    });

    it('is enabled for a non-Slack client when authoring-with-slack is off', async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (flag) => flag !== 'authoring-with-slack',
      );
      const tool = getScaffoldDataAppTool(
        new WebMcpServer({ clientId: 'https://claude.ai/mcp' }),
        VERSION_AT_FLOOR,
      );
      expect(await Provider.from(tool.disabled)).toBe(false);
    });
  });

  describe('Tableau version compatibility', () => {
    it('is enabled at or above the version floor', async () => {
      expect(await Provider.from(makeTool(VERSION_AT_FLOOR).disabled)).toBe(false);
      expect(await Provider.from(makeTool(VERSION_ABOVE).disabled)).toBe(false);
    });

    it('is disabled below the version floor', async () => {
      expect(await Provider.from(makeTool(VERSION_BELOW).disabled)).toBe(true);
    });

    it('is enabled for an unparseable version following the shared helper convention', async () => {
      expect(await Provider.from(makeTool(VERSION_UNKNOWN).disabled)).toBe(false);
    });

    it('is enabled for the test environment development build', async () => {
      const tool = makeTool({ value: '0.0.0', build: 'main.26.1005.0759' });
      expect(await Provider.from(tool.disabled)).toBe(false);
    });

    it('is enabled for the explicit main product-version sentinel', async () => {
      const tool = makeTool({ value: 'main', build: '' });
      expect(await Provider.from(tool.disabled)).toBe(false);
    });
  });

  describe('callback', () => {
    beforeAll(async () => {
      await buildTemplateZip();
    });

    it('scaffolds a workspace and returns a success result with allowed origins', async () => {
      mocks.mockGetAllowedOrigins.mockResolvedValue(['https://example.com']);
      const result = await invokeCallback('Sales Demo');
      expect(result.isError).toBeFalsy();
      invariant(result.content[0].type === 'text');
      const payload = JSON.parse(result.content[0].text);

      // Local mode returns the un-substituted template zip already on disk, plus a postUnzip plan.
      expect(existsSync(payload.filePath)).toBe(true);
      expect(payload.postUnzip.renames).toContainEqual({
        from: 'Data App Name',
        to: 'Sales Demo',
      });
      expect(payload.allowedOrigins).toEqual(['https://example.com']);
      expect(payload.requestedOrigins.file).toBe(
        'Sales Demo/Packages/com.tableau.mcp.sales-demo/manifest.json',
      );
    });

    it('includes the server version and build in the workbook replacement plan', async () => {
      const callback = await Provider.from(
        makeTool({
          value: '2026.3.2',
          build: '20263.26.1027.1340',
        }).callback,
      );
      const result = await callback({ datappName: 'Sales Demo' }, getMockRequestHandlerExtra());
      expect(result.isError).toBeFalsy();
      invariant(result.content[0].type === 'text');
      const payload = JSON.parse(result.content[0].text);
      const edit = payload.postUnzip.edits.find(
        ({ file }: { file: string }) => file === 'Data App Name/Data App Name.twb',
      );
      expect(edit.replacements).toContainEqual({
        find: 'TODO-SOURCE-BUILD',
        replace: '2026.3.2 (20263.26.1027.1340)',
      });
    });

    it('includes allowedOrigins when the site policy is empty', async () => {
      const result = await invokeCallback('Sales Demo');
      expect(result.isError).toBeFalsy();
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text).allowedOrigins).toEqual([]);
    });

    it('fails without preparing a workspace when the allowed-origins read fails', async () => {
      const createWorkspace = vi.spyOn(workspaceStore, 'createDataAppWorkspace');
      mocks.mockGetAllowedOrigins.mockRejectedValue(new Error('Packages feature not enabled'));
      try {
        const result = await invokeCallback('Sales Demo');
        expect(result.isError).toBe(true);
        invariant(result.content[0].type === 'text');
        expect(result.content[0].text).toContain('Packages feature not enabled');
        expect(createWorkspace).not.toHaveBeenCalled();
      } finally {
        createWorkspace.mockRestore();
      }
    });

    describe('data app templates', () => {
      it('echoes the template', async () => {
        const payload = await invokeForPayload('Sales Review', 'storytelling');
        expect(payload.template).toBe('storytelling');
        expect(payload).not.toHaveProperty('availableTemplates');
        expect(existsSync(payload.filePath)).toBe(true);
      });

      it('lists the available templates when none was given', async () => {
        const payload = await invokeForPayload('Sales Demo');
        expect(payload).not.toHaveProperty('template');
        expect(payload.availableTemplates).toEqual([
          { template: 'exploratory', use: expect.stringContaining('viewer drives') },
          { template: 'storytelling', use: expect.stringContaining('author drives') },
        ]);
      });

      it("returns today's result when data app templates are off, even with a template", async () => {
        mocks.mockIsFeatureEnabled.mockImplementation(
          async (flag) => flag !== 'data-app-templates',
        );
        const payload = await invokeForPayload('Sales Review', 'storytelling');
        expect(payload).not.toHaveProperty('template');
        expect(payload).not.toHaveProperty('availableTemplates');
        expect(existsSync(payload.filePath)).toBe(true);
      });
    });
  });
});

async function invokeCallback(
  datappName: string,
  template?: DataAppTemplate,
): Promise<CallToolResult> {
  const tool = makeTool();
  const callback = await Provider.from(tool.callback);
  return await callback({ datappName, template }, getMockRequestHandlerExtra());
}

async function invokeForPayload(
  datappName: string,
  template?: DataAppTemplate,
): Promise<ScaffoldDataAppResult & { filePath: string }> {
  const result = await invokeCallback(datappName, template);
  expect(result.isError).toBeFalsy();
  invariant(result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}
