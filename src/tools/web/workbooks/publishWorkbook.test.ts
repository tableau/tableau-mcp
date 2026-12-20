import { CallToolResult, Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { AxiosError } from 'axios';

import * as loggerModule from '../../../logging/logger.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import { GranteeCapability } from '../../../sdks/tableau/types/permissions.js';
import { WebMcpServer } from '../../../server.web.js';
import { stubDefaultEnvVars } from '../../../testShared.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { toStandardSchema } from '../../toolContext.js';
import { getMockRequestHandlerExtra, MOCK_SITE_LUID, MOCK_USER_LUID } from '../toolContext.mock.js';
import { mockWorkbook } from './mockWorkbook.js';
import { getPublishWorkbookTool } from './publishWorkbook.js';

const mocks = vi.hoisted(() => ({
  mockReadFile: vi.fn(),
  mockPublishWorkbook: vi.fn(),
  mockQueryWorkbookPermissions: vi.fn(),
  mockPermissionsSignIn: vi.fn(),
  mockValidateWorkbookAndUpload: vi.fn(),
  mockUploadFileInChunks: vi.fn(),
  mockResolveStagedWorkbookUpload: vi.fn(),
  mockIsFeatureEnabled: vi.fn(),
  mockGetPersonalSpace: vi.fn(),
  mockDeleteObject: vi.fn(),
  mockTelemetrySend: vi.fn(),
  mockQueryWorkbooksForSite: vi.fn(),
  mockQueryWorkbookConnectionEmbedStates: vi.fn(),
  useRestApiCalls: [] as Array<{ jwtScopes: unknown }>,
  sessionEvents: [] as string[],
}));

vi.mock('fs/promises', () => ({
  readFile: mocks.mockReadFile,
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: vi.fn().mockImplementation(async (opts) => {
    mocks.useRestApiCalls.push({ jwtScopes: opts.jwtScopes });
    const session = opts.jwtScopes.includes('tableau:permissions:read')
      ? 'permissions'
      : opts.jwtScopes.includes('tableau:content:read')
        ? 'overwrite-check'
        : 'publish';
    mocks.sessionEvents.push(`open:${session}`);
    if (session === 'permissions') {
      await mocks.mockPermissionsSignIn();
    }
    try {
      return await opts.callback({
        workbooksMethods: {
          validateWorkbookAndUpload: mocks.mockValidateWorkbookAndUpload,
          publishWorkbook: mocks.mockPublishWorkbook,
          queryWorkbookPermissions: mocks.mockQueryWorkbookPermissions,
          queryWorkbooksForSite: mocks.mockQueryWorkbooksForSite,
          queryWorkbookConnectionEmbedStates: mocks.mockQueryWorkbookConnectionEmbedStates,
        },
        publishingMethods: {
          uploadFileInChunks: mocks.mockUploadFileInChunks,
        },
        personalSpaceMethods: {
          getPersonalSpace: mocks.mockGetPersonalSpace,
        },
        siteId: 'test-site-id',
      });
    } finally {
      mocks.sessionEvents.push(`close:${session}`);
    }
  }),
}));

vi.mock('./stagedWorkbookUpload.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./stagedWorkbookUpload.js')>()),
  resolveStagedWorkbookUpload: mocks.mockResolveStagedWorkbookUpload,
}));

vi.mock('../s3Client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../s3Client.js')>()),
  deleteObjectFromS3: mocks.mockDeleteObject,
}));

vi.mock('../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled })),
}));

// No group ships yet, so the group tests run against a stand-in.
vi.mock('../../../server/oauth/groupScopes.js', () => ({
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

vi.mock('../../../telemetry/productTelemetry/telemetryForwarder.js', () => ({
  getProductTelemetry: () => ({ send: mocks.mockTelemetrySend }),
}));

const validArgs = {
  workbookUploadId: '123e4567-e89b-42d3-a456-426614174000',
  name: 'My New Workbook',
  projectId: 'target-project-id',
};

const validLocalArgs = {
  workbookFilePath: '/tmp/source-superstore.twb',
  name: 'My New Workbook',
  projectId: 'target-project-id',
};

const STAGED_KEY = 'workbook-uploads/site/user/upload/workbook.twb';
const STAGED_TWBX_KEY = 'workbook-uploads/site/user/upload/workbook.twbx';
const STAGED_DELETE = { key: STAGED_KEY, bucket: 'tableau-workbooks', region: 'us-east-1' };

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
});

describe('publishWorkbookTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    RestApi.version = '3.29';
    mocks.mockPublishWorkbook.mockReset();
    mocks.mockQueryWorkbookPermissions.mockReset();
    mocks.mockPermissionsSignIn.mockReset();
    mocks.mockValidateWorkbookAndUpload.mockReset();
    mocks.mockUploadFileInChunks.mockReset();
    mocks.mockResolveStagedWorkbookUpload.mockReset();
    mocks.mockReadFile.mockReset();
    mocks.mockIsFeatureEnabled.mockReset();
    mocks.mockGetPersonalSpace.mockReset();
    mocks.mockDeleteObject.mockReset();
    mocks.mockDeleteObject.mockResolvedValue(undefined);
    mocks.useRestApiCalls.length = 0;
    mocks.sessionEvents.length = 0;
    mocks.mockReadFile.mockResolvedValue(Buffer.from('<workbook source="local" />'));
    mocks.mockResolveStagedWorkbookUpload.mockResolvedValue({
      fileName: 'source-superstore.twb',
      bytes: Buffer.from('<workbook source="new" />'),
      stagedKey: STAGED_KEY,
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });
    mocks.mockIsFeatureEnabled.mockResolvedValue(false);
    // Benign default so project-publish tests that don't assert on permissions stay green.
    mocks.mockQueryWorkbookPermissions.mockResolvedValue([]);
    mocks.mockQueryWorkbooksForSite.mockReset();
    mocks.mockQueryWorkbooksForSite.mockResolvedValue({ pagination: {}, workbooks: [] });
    mocks.mockQueryWorkbookConnectionEmbedStates.mockReset();
    mocks.mockQueryWorkbookConnectionEmbedStates.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should create a tool instance with correct properties', async () => {
    const tool = getPublishWorkbookTool(new WebMcpServer());
    const annotations = await Provider.from(tool.annotations);
    const paramsSchema = toStandardSchema(await Provider.from(tool.paramsSchema));

    expect(tool.name).toBe('publish-workbook');
    expect(await Provider.from(tool.description)).toContain('Publishes a TWB or TWBX workbook');
    expect(annotations.destructiveHint).toBe(true);
    expect(paramsSchema.safeParse({ ...validArgs, name: '' }).success).toBe(false);
    expect(await Provider.from(tool.description)).toContain('Personal Space');
    expect(paramsSchema.safeParse({ ...validArgs, personalSpace: true }).success).toBe(true);
    expect(paramsSchema.safeParse({ ...validArgs, personalSpace: false }).success).toBe(true);
    expect(
      paramsSchema.safeParse({ ...validArgs, personalSpace: 'personal-space-luid' }).success,
    ).toBe(false);
    expect(paramsSchema.parse(validArgs).personalSpace).toBe(true);
  });

  it('advertises permission fields and Personal Space', async () => {
    const { McpServer } = await vi.importActual<typeof import('@modelcontextprotocol/server')>(
      '@modelcontextprotocol/server',
    );
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const tool = getPublishWorkbookTool(new WebMcpServer());
    const schema = await Provider.from(tool.paramsSchema);
    server.registerTool(
      tool.name,
      {
        description: await Provider.from(tool.description),
        inputSchema: toStandardSchema(schema),
      },
      async () => ({ content: [] }),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const { tools } = await client.listTools();
      const listed = tools.find(({ name }) => name === 'publish-workbook');
      expect(listed?.inputSchema.properties).toHaveProperty('projectId');
      expect(listed?.description).toContain('workbook permission rules');
      expect(listed?.description).toContain('permissionsNote');
      expect(listed?.description).not.toMatch(/permissionsMessage|PDS reminder|Full Data Query/);
      expect(listed?.inputSchema.properties).toHaveProperty('personalSpace');
      expect(listed?.inputSchema.required).not.toContain('projectId');
      expect(listed?.description).toContain('personalSpace');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('is enabled for ChatGPT', async () => {
    const tool = getPublishWorkbookTool(
      new WebMcpServer({ clientId: 'https://chatgpt.com/connector' }),
    );

    expect(await Provider.from(tool.disabled)).toBe(false);
  });

  it('is enabled for a non-Slack client', async () => {
    const tool = getPublishWorkbookTool(new WebMcpServer({ clientId: 'https://claude.ai/mcp' }));

    expect(await Provider.from(tool.disabled)).toBe(false);
  });

  it('is enabled for an unknown client', async () => {
    const tool = getPublishWorkbookTool(new WebMcpServer({ clientId: 'https://example.com/mcp' }));

    expect(await Provider.from(tool.disabled)).toBe(false);
  });

  it('is disabled for Slack unless authoring-with-slack is enabled', async () => {
    const tool = getPublishWorkbookTool(
      new WebMcpServer({ clientId: 'https://mcp.slack.com/connector' }),
    );

    expect(await Provider.from(tool.disabled)).toBe(true);
  });

  it('is enabled for Slack when the authoring-with-slack flag is ON', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(true);

    const tool = getPublishWorkbookTool(
      new WebMcpServer({ clientId: 'https://mcp.slack.com/connector' }),
    );

    expect(await Provider.from(tool.disabled)).toBe(false);
    expect(mocks.mockIsFeatureEnabled).toHaveBeenCalledWith('authoring-with-slack');
  });

  it('is enabled when there is no OAuth client id (stdio)', async () => {
    const tool = getPublishWorkbookTool(new WebMcpServer());

    expect(await Provider.from(tool.disabled)).toBe(false);
  });

  it('validates, publishes to the requested project, and returns the published workbook', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
      warnings: [
        {
          severity: 'WARNING',
          message: 'Unknown map source is used',
          line: 245,
          column: 18,
          elementName: 'map',
        },
      ],
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const response = JSON.parse(result.content[0].text);
    expect(response.status).toBe('published');
    expect(response.data.id).toBe(mockWorkbook.id);
    expect(response.url).toBe(
      'https://my-tableau-server.com/#/site/tc25/views/Superstore/Overview',
    );
    expect(response.warnings).toEqual([
      {
        severity: 'WARNING',
        message: 'Unknown map source is used',
        line: 245,
        column: 18,
        elementName: 'map',
      },
    ]);

    expect(mocks.mockValidateWorkbookAndUpload).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      filename: 'source-superstore.twb',
      workbook: Buffer.from('<workbook source="new" />'),
    });
    expect(mocks.mockResolveStagedWorkbookUpload).toHaveBeenCalledWith({
      workbookUploadId: validArgs.workbookUploadId,
      config: expect.objectContaining({ bucket: 'tableau-workbooks' }),
      tenant: { siteLuid: MOCK_SITE_LUID, userLuid: MOCK_USER_LUID },
    });
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      uploadSessionId: 'validated-upload-id',
      name: 'My New Workbook',
      workbookType: 'twb',
      projectId: 'target-project-id',
      overwrite: false,
    });
    expect(mocks.mockDeleteObject).toHaveBeenCalledExactlyOnceWith(STAGED_DELETE);
  });

  it('uploads and publishes a TWBX file without a separate validation step', async () => {
    mocks.mockResolveStagedWorkbookUpload.mockResolvedValue({
      fileName: 'source-superstore.twbx',
      bytes: Buffer.from('PK\x03\x04-fake-zip-bytes'),
      stagedKey: STAGED_TWBX_KEY,
    });
    mocks.mockUploadFileInChunks.mockResolvedValue('chunked-upload-session-id');
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const response = JSON.parse(result.content[0].text);
    expect(response.status).toBe('published');
    expect(response.data.id).toBe(mockWorkbook.id);

    expect(mocks.mockUploadFileInChunks).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      filename: 'source-superstore.twbx',
      content: Buffer.from('PK\x03\x04-fake-zip-bytes'),
    });
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      uploadSessionId: 'chunked-upload-session-id',
      name: 'My New Workbook',
      workbookType: 'twbx',
      projectId: 'target-project-id',
      overwrite: false,
    });
    expect(mocks.mockDeleteObject).toHaveBeenCalledExactlyOnceWith({
      ...STAGED_DELETE,
      key: STAGED_TWBX_KEY,
    });
  });

  describe('embedPublishedDataSourceCredentials', () => {
    const publishedDataSourceTwb =
      "<workbook><datasources><datasource name='sqlproxy.1'>" +
      "<connection class='sqlproxy' dbname='Superstore' server='tableau.example.com' />" +
      '</datasource></datasources></workbook>';
    const embedArgs = { ...validArgs, embedPublishedDataSourceCredentials: true };
    const embedEnabled = { embedAllowedForSite: true };

    function auditRecords(): unknown[] {
      return vi
        .mocked(loggerModule.log)
        .mock.calls.map(([entry]) => entry)
        .filter((entry) => entry.message === 'publish-embed-credentials-audit')
        .map((entry) => ({ logger: entry.logger, ...(entry.data as object) }));
    }

    async function stagedTwbx(twb: string): Promise<Buffer> {
      const { ZipArchive } = await import('archiver');
      const archive = new ZipArchive();
      const chunks: Buffer[] = [];
      const done = new Promise<void>((resolve, reject) => {
        archive.on('data', (chunk: Buffer) => chunks.push(chunk));
        archive.on('end', () => resolve());
        archive.on('error', reject);
      });
      archive.append(twb, { name: 'App.twb' });
      void archive.finalize();
      await done;
      return Buffer.concat(chunks);
    }

    beforeEach(() => {
      mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
        timestamp: '2026-06-10T14:32:18.456Z',
        uploadId: 'validated-upload-id',
      });
      mocks.mockResolveStagedWorkbookUpload.mockResolvedValue({
        fileName: 'source-superstore.twb',
        bytes: Buffer.from(publishedDataSourceTwb),
        stagedKey: STAGED_KEY,
      });
    });

    it('is unset by default', async () => {
      const tool = getPublishWorkbookTool(new WebMcpServer());
      const paramsSchema = toStandardSchema(await Provider.from(tool.paramsSchema));

      expect(paramsSchema.parse(validArgs).embedPublishedDataSourceCredentials).toBeUndefined();
    });

    it('is rejected before any REST session unless enabled for the site', async () => {
      const result = await getToolResult(embedArgs);

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(
        'PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED=true',
      );
      expect(result.content[0].text).toContain("site's MCP settings");
      expect(mocks.useRestApiCalls).toEqual([]);
      expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    });

    it('asks Tableau to embed credentials for the published data source servers', async () => {
      const result = await getToolResult(embedArgs, embedEnabled);

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      const response = JSON.parse(result.content[0].text);
      expect(response.warnings).toEqual([]);
      expect(response.embeddedCredentialsForServers).toEqual(['tableau.example.com']);
      expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        uploadSessionId: 'validated-upload-id',
        name: 'My New Workbook',
        workbookType: 'twb',
        projectId: 'target-project-id',
        overwrite: false,
        embedCredentialsForServers: ['tableau.example.com'],
      });
    });

    it('records the embedding on the audit logger', async () => {
      await getToolResult(embedArgs, embedEnabled);

      expect(auditRecords()).toEqual([
        expect.objectContaining({
          logger: 'audit',
          tool: 'publish-workbook',
          actor: expect.objectContaining({ siteLuid: MOCK_SITE_LUID, userLuid: MOCK_USER_LUID }),
          workbook: expect.objectContaining({ id: mockWorkbook.id, personalSpace: false }),
          servers: ['tableau.example.com'],
          result: 'completed',
        }),
      ]);
    });

    it('records a failed publish on the audit logger', async () => {
      mocks.mockPublishWorkbook.mockRejectedValue(
        tableauAxiosError(403, { error: { code: '403007', summary: 'Forbidden' } }),
      );

      const result = await getToolResult(embedArgs, embedEnabled);

      expect(result.isError).toBe(true);
      expect(auditRecords()).toEqual([
        expect.objectContaining({ servers: ['tableau.example.com'], result: 'failed' }),
      ]);
    });

    it('records an embedding that Tableau accepted even when the tool then reports an error', async () => {
      mocks.mockGetPersonalSpace.mockResolvedValue({
        luid: 'personal-space-luid',
        ownerLuid: 'owner-luid',
        readOnly: false,
      });
      // The publish lands in a project instead of the requested Personal Space.
      mocks.mockPublishWorkbook.mockResolvedValue({
        ...mockWorkbook,
        project: { id: 'some-project-id', name: 'Some project' },
        location: { id: 'some-project-id', type: 'Project' },
      });

      const result = await getToolResult(
        {
          workbookUploadId: validArgs.workbookUploadId,
          name: validArgs.name,
          embedPublishedDataSourceCredentials: true,
        },
        embedEnabled,
      );

      expect(result.isError).toBe(true);
      expect(auditRecords()).toEqual([expect.objectContaining({ result: 'completed' })]);
    });

    it('records an unknown outcome when the publish request gets no Tableau response', async () => {
      mocks.mockPublishWorkbook.mockRejectedValue(new Error('socket hang up'));

      await getToolResult(embedArgs, embedEnabled);

      expect(auditRecords()).toEqual([expect.objectContaining({ result: 'unknown' })]);
    });

    it('records the OAuth client in the audit actor', async () => {
      const extra = getMockExtra(embedEnabled);
      extra.authInfo = { token: 'test-token', clientId: 'agent-client', scopes: [] };
      const callback = await Provider.from(getPublishWorkbookTool(new WebMcpServer()).callback);

      await callback({ ...embedArgs, personalSpace: true, overwrite: false }, extra);

      expect(auditRecords()).toEqual([
        expect.objectContaining({ actor: expect.objectContaining({ clientId: 'agent-client' }) }),
      ]);
    });

    it('embeds credentials for the root workbook of a TWBX file', async () => {
      mocks.mockResolveStagedWorkbookUpload.mockResolvedValue({
        fileName: 'source-superstore.twbx',
        bytes: await stagedTwbx(publishedDataSourceTwb),
        stagedKey: STAGED_TWBX_KEY,
      });
      mocks.mockUploadFileInChunks.mockResolvedValue('chunked-upload-session-id');

      const result = await getToolResult(embedArgs, embedEnabled);

      expect(result.isError).toBe(false);
      expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
        expect.objectContaining({
          workbookType: 'twbx',
          embedCredentialsForServers: ['tableau.example.com'],
        }),
      );
    });

    it('does not read the workbook or embed credentials unless asked', async () => {
      await getToolResult(validArgs, embedEnabled);

      expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
        expect.not.objectContaining({ embedCredentialsForServers: expect.anything() }),
      );
      expect(auditRecords()).toEqual([]);
    });

    it('publishes with a warning when the workbook has no published data sources', async () => {
      mocks.mockResolveStagedWorkbookUpload.mockResolvedValue({
        fileName: 'source-superstore.twb',
        bytes: Buffer.from('<workbook source="new" />'),
        stagedKey: STAGED_KEY,
      });

      const result = await getToolResult(embedArgs, embedEnabled);

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      const response = JSON.parse(result.content[0].text);
      expect(response.status).toBe('published');
      expect(response.embeddedCredentialsForServers).toEqual([]);
      expect(response.warnings).toEqual([
        expect.objectContaining({
          severity: 'WARNING',
          message: expect.stringContaining('no connections to published data sources'),
        }),
      ]);
      expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
        expect.not.objectContaining({ embedCredentialsForServers: expect.anything() }),
      );
      expect(auditRecords()).toEqual([]);
    });

    it('warns about published data source connections without a server', async () => {
      mocks.mockResolveStagedWorkbookUpload.mockResolvedValue({
        fileName: 'source-superstore.twb',
        bytes: Buffer.from("<workbook><connection class='sqlproxy' dbname='a' /></workbook>"),
        stagedKey: STAGED_KEY,
      });

      const result = await getToolResult(embedArgs, embedEnabled);

      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text).warnings).toEqual([
        expect.objectContaining({ message: expect.stringContaining('have no server address') }),
      ]);
    });

    it('fails before uploading when a TWBX workbook cannot be read', async () => {
      mocks.mockResolveStagedWorkbookUpload.mockResolvedValue({
        fileName: 'source-superstore.twbx',
        bytes: Buffer.from('PK\x03\x04-fake-zip-bytes'),
        stagedKey: STAGED_TWBX_KEY,
      });

      const result = await getToolResult(embedArgs, embedEnabled);

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Could not read the workbook inside the TWBX file');
      expect(mocks.mockUploadFileInChunks).not.toHaveBeenCalled();
      expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    });
  });

  describe('overwriting a workbook that embeds published data source credentials', () => {
    const overwriteArgs = { ...validArgs, overwrite: true };

    function existingWorkbook({
      embeds,
      projectId = 'target-project-id',
    }: {
      embeds: boolean;
      projectId?: string;
    }): void {
      mocks.mockQueryWorkbooksForSite.mockResolvedValue({
        pagination: {},
        workbooks: [{ ...mockWorkbook, id: 'existing-workbook-id', project: { id: projectId } }],
      });
      mocks.mockQueryWorkbookConnectionEmbedStates.mockResolvedValue([
        { id: 'connection-1', type: 'sqlproxy', embedPassword: embeds },
        { id: 'connection-2', type: 'textscan', embedPassword: false },
      ]);
    }

    beforeEach(() => {
      mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
        timestamp: '2026-06-10T14:32:18.456Z',
        uploadId: 'validated-upload-id',
      });
    });

    it('stops before uploading when the parameter is unset', async () => {
      existingWorkbook({ embeds: true });

      const result = await getToolResult(overwriteArgs);

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(
        "that this publish overwrites embeds an identity, possibly another user's",
      );
      expect(mocks.mockQueryWorkbooksForSite).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        filter: 'name:eq:My New Workbook',
        pageSize: 1000,
      });
      expect(mocks.mockQueryWorkbookConnectionEmbedStates).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        workbookId: 'existing-workbook-id',
      });
      expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
      expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    });

    it('checks in its own session that closes before the publish session opens', async () => {
      existingWorkbook({ embeds: false });

      await getToolResult(overwriteArgs);

      expect(mocks.sessionEvents.slice(0, 3)).toEqual([
        'open:overwrite-check',
        'close:overwrite-check',
        'open:publish',
      ]);
      expect(mocks.useRestApiCalls[0]).toEqual({
        jwtScopes: ['tableau:content:read', 'tableau:projects:read'],
      });
    });

    it('overwrites when the workbook does not embed', async () => {
      existingWorkbook({ embeds: false });

      const result = await getToolResult(overwriteArgs);

      expect(result.isError).toBe(false);
      expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
        expect.objectContaining({ overwrite: true }),
      );
    });

    it.each([false, true])(
      'overwrites without checking when the parameter is %s',
      async (embedPublishedDataSourceCredentials) => {
        existingWorkbook({ embeds: true });

        const result = await getToolResult(
          { ...overwriteArgs, embedPublishedDataSourceCredentials },
          { embedAllowedForSite: true },
        );

        expect(result.isError).toBe(false);
        expect(mocks.mockQueryWorkbooksForSite).not.toHaveBeenCalled();
        expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
          expect.objectContaining({ overwrite: true }),
        );
      },
    );

    it('ignores a workbook with the same name in another project', async () => {
      existingWorkbook({ embeds: true, projectId: 'other-project-id' });

      const result = await getToolResult(overwriteArgs);

      expect(result.isError).toBe(false);
      expect(mocks.mockQueryWorkbookConnectionEmbedStates).not.toHaveBeenCalled();
    });

    it('matches the Personal Space workbook by location', async () => {
      mocks.mockGetPersonalSpace.mockResolvedValue({
        luid: 'personal-space-luid',
        ownerLuid: 'owner-luid',
        readOnly: false,
      });
      mocks.mockQueryWorkbooksForSite.mockResolvedValue({
        pagination: {},
        workbooks: [
          {
            ...mockWorkbook,
            id: 'existing-workbook-id',
            project: undefined,
            location: { id: 'personal-space-luid', type: 'PersonalSpace' },
          },
        ],
      });
      mocks.mockQueryWorkbookConnectionEmbedStates.mockResolvedValue([
        { id: 'connection-1', type: 'sqlproxy', embedPassword: true },
      ]);

      const result = await getToolResult({
        workbookUploadId: validArgs.workbookUploadId,
        name: validArgs.name,
        overwrite: true,
      });

      expect(result.isError).toBe(true);
      expect(mocks.mockQueryWorkbookConnectionEmbedStates).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        workbookId: 'existing-workbook-id',
      });
    });

    it('tells the agent to ask the user when the site allows embedding', async () => {
      existingWorkbook({ embeds: true });

      const result = await getToolResult(overwriteArgs, { embedAllowedForSite: true });

      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Ask the user which they want');
      expect(result.content[0].text).toContain('Do not choose for the user.');
    });

    it('says the embedding cannot be kept when the site does not allow embedding', async () => {
      existingWorkbook({ embeds: true });

      const result = await getToolResult(overwriteArgs);

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('cannot embed an identity on this site');
      expect(result.content[0].text).toContain('only if the user agrees to remove the embedding');
      expect(result.content[0].text).not.toContain('to true to keep');
      expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    });

    it('does not check when overwrite is false', async () => {
      await getToolResult(validArgs);

      expect(mocks.mockQueryWorkbooksForSite).not.toHaveBeenCalled();
      expect(mocks.sessionEvents).not.toContain('open:overwrite-check');
    });

    it('names the missing optional scope and opens no session when it is withheld', async () => {
      const extra = getMockExtra();
      extra.config.oauth = { ...extra.config.oauth, enforceScopes: true, advertiseApiScopes: true };
      extra.authInfo = { token: 'test-token', clientId: 'test-client', scopes: [] };
      const callback = await Provider.from(getPublishWorkbookTool(new WebMcpServer()).callback);

      const result = await callback({ ...validArgs, personalSpace: true, overwrite: true }, extra);

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(
        'because the optional tableau:content:read scope was not granted',
      );
      expect(mocks.sessionEvents).not.toContain('open:overwrite-check');
      expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    });

    it('asks for an explicit choice when the lookup has more results than one page', async () => {
      mocks.mockQueryWorkbooksForSite.mockResolvedValue({
        pagination: { pageNumber: 1, pageSize: 1000, totalAvailable: 1001 },
        workbooks: [{ ...mockWorkbook, project: { id: 'other-project-id' } }],
      });

      const result = await getToolResult(overwriteArgs);

      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Could not check whether the workbook');
    });

    it('asks for an explicit choice when a same-named workbook has no project', async () => {
      mocks.mockQueryWorkbooksForSite.mockResolvedValue({
        pagination: { pageNumber: 1, pageSize: 1000, totalAvailable: 1 },
        workbooks: [{ ...mockWorkbook, project: undefined }],
      });

      const result = await getToolResult(overwriteArgs);

      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Could not check whether the workbook');
    });

    it('asks for an explicit choice when a published data source connection has no embed state', async () => {
      existingWorkbook({ embeds: false });
      mocks.mockQueryWorkbookConnectionEmbedStates.mockResolvedValue([
        { id: 'connection-1', type: 'sqlproxy', embedPassword: undefined },
      ]);

      const result = await getToolResult(overwriteArgs);

      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Could not check whether the workbook');
    });

    it('ignores a same-named workbook in a Personal Space when publishing to a project', async () => {
      mocks.mockQueryWorkbooksForSite.mockResolvedValue({
        pagination: { pageNumber: 1, pageSize: 1000, totalAvailable: 1 },
        workbooks: [
          {
            ...mockWorkbook,
            id: 'someones-personal-copy',
            project: undefined,
            location: { id: 'someones-personal-space', type: 'PersonalSpace' },
          },
        ],
      });

      const result = await getToolResult(overwriteArgs);

      expect(result.isError).toBe(false);
      expect(mocks.mockQueryWorkbookConnectionEmbedStates).not.toHaveBeenCalled();
      expect(mocks.mockPublishWorkbook).toHaveBeenCalled();
    });

    it('checks passthrough sessions instead of treating their scopes as withheld', async () => {
      existingWorkbook({ embeds: true });
      const extra = getMockExtra();
      extra.config.oauth = { ...extra.config.oauth, enforceScopes: true, advertiseApiScopes: true };
      extra.authInfo = { token: 'passthrough', clientId: 'passthrough', scopes: [] };
      extra.tableauAuthInfo = {
        type: 'Passthrough',
        username: 'user',
        userId: MOCK_USER_LUID,
        server: 'https://my-tableau-server.com',
        siteId: MOCK_SITE_LUID,
        siteName: 'tc25',
        raw: 'test-token',
      };
      const callback = await Provider.from(getPublishWorkbookTool(new WebMcpServer()).callback);

      const result = await callback({ ...validArgs, personalSpace: true, overwrite: true }, extra);

      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('that this publish overwrites embeds an identity');
      expect(mocks.sessionEvents).toContain('open:overwrite-check');
    });

    it('lets the publish report a Personal Space that cannot be resolved', async () => {
      mocks.mockGetPersonalSpace.mockRejectedValue(
        tableauAxiosError(404, { error: { code: '404000', summary: 'Not Found' } }),
      );

      const result = await getToolResult({
        workbookUploadId: validArgs.workbookUploadId,
        name: validArgs.name,
        overwrite: true,
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).not.toContain('Could not check whether the workbook');
      expect(mocks.mockQueryWorkbooksForSite).not.toHaveBeenCalled();
      expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    });

    it('asks for an explicit choice when a connection has no type', async () => {
      existingWorkbook({ embeds: false });
      mocks.mockQueryWorkbookConnectionEmbedStates.mockResolvedValue([
        { id: 'connection-1', type: undefined },
      ]);

      const result = await getToolResult(overwriteArgs);

      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Could not check whether the workbook');
    });

    it('removes an embedding with false even where embedding is not enabled', async () => {
      existingWorkbook({ embeds: true });

      const result = await getToolResult({
        ...overwriteArgs,
        embedPublishedDataSourceCredentials: false,
      });

      expect(result.isError).toBe(false);
      expect(mocks.mockQueryWorkbooksForSite).not.toHaveBeenCalled();
      expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
        expect.not.objectContaining({ embedCredentialsForServers: expect.anything() }),
      );
    });

    it('asks for an explicit choice when the check fails', async () => {
      mocks.mockQueryWorkbooksForSite.mockRejectedValue(new Error('403 Forbidden'));

      const result = await getToolResult(overwriteArgs);

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Could not check whether the workbook');
      expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    });

    it('asks for an explicit choice for a name that a REST filter cannot express', async () => {
      const result = await getToolResult({ ...overwriteArgs, name: 'Sales, East' });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Could not check whether the workbook');
      expect(result.content[0].text).toContain('because the workbook name contains a comma');
      expect(mocks.mockQueryWorkbooksForSite).not.toHaveBeenCalled();
    });
  });

  it('returns an error when Tableau rejects an invalid TWBX workbook during publish', async () => {
    mocks.mockResolveStagedWorkbookUpload.mockResolvedValue({
      fileName: 'source-superstore.twbx',
      bytes: Buffer.from('PK\x03\x04-fake-zip-bytes'),
    });
    mocks.mockUploadFileInChunks.mockResolvedValue('chunked-upload-session-id');
    mocks.mockPublishWorkbook.mockRejectedValue(
      tableauAxiosError(400, {
        error: { code: '400011', summary: 'Bad Request', detail: 'The workbook is corrupt.' },
      }),
    );

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(
      'Tableau could not publish the workbook. Check that the workbook file is valid. Tableau error 400011: Bad Request: The workbook is corrupt.',
    );
  });

  it.each([
    [400, '400020', 'The workbook file name must end in .twb or .twbx.'],
    [403, '403007', 'You may lack publish permission on the project'],
    [403, '403130', 'Set overwrite to true to replace it'],
    [404, '404005', 'Use list-projects to find a valid projectId.'],
    [404, '404006', 'Retry with overwrite set to false.'],
  ])(
    'maps documented publish error %i/%s to actionable guidance',
    async (status, code, guidance) => {
      mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
        timestamp: '2026-06-10T14:32:18.456Z',
        uploadId: 'validated-upload-id',
      });
      mocks.mockPublishWorkbook.mockRejectedValue(
        tableauAxiosError(status, { error: { code, detail: 'Tableau detail.' } }),
      );

      const result = await getToolResult(validArgs);

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(guidance);
      expect(result.content[0].text).toContain(`Tableau error ${code}: Tableau detail.`);
    },
  );

  it("returns Tableau's reason for an undocumented 4xx publish error", async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockRejectedValue(
      tableauAxiosError(409, { error: { code: '409093', detail: 'Workbook already exists.' } }),
    );

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(
      'Tableau rejected the workbook publish. Tableau error 409093: Workbook already exists.',
    );
  });

  it('falls back to the generic error for a 400 without a Tableau error body', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockRejectedValue(tableauAxiosError(400, '<html>Bad Request</html>'));

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Request failed with status code 400');
  });

  it('does not map 5xx publish failures', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockRejectedValue(
      tableauAxiosError(500, { error: { code: '500000', detail: 'Internal error.' } }),
    );

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Request failed with status code 500');
    expect(result.content[0].text).not.toContain('Tableau error');
  });

  it('uploads and publishes a local TWBX workbook file path without a separate validation step', async () => {
    mocks.mockReadFile.mockResolvedValue(Buffer.from('PK\x03\x04-fake-zip-bytes'));
    mocks.mockUploadFileInChunks.mockResolvedValue('chunked-upload-session-id');
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });

    const result = await getToolResult(
      { ...validLocalArgs, workbookFilePath: '/tmp/source-superstore.twbx' },
      { bucketS3Enabled: false },
    );

    expect(result.isError).toBe(false);
    expect(mocks.mockReadFile).toHaveBeenCalledWith('/tmp/source-superstore.twbx');
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockUploadFileInChunks).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      filename: 'source-superstore.twbx',
      content: Buffer.from('PK\x03\x04-fake-zip-bytes'),
    });
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
      expect.objectContaining({ workbookType: 'twbx' }),
    );
    expect(mocks.mockDeleteObject).not.toHaveBeenCalled();
  });

  it('defaults overwrite to false when publishing', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });

    await getToolResult(validArgs);

    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
      expect.objectContaining({ overwrite: false }),
    );
  });

  it('returns an error without overwriting when Tableau rejects a duplicate workbook name', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockRejectedValue(
      new Error('A workbook named My New Workbook already exists in the target project.'),
    );

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('already exists in the target project');
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'My New Workbook', overwrite: false }),
    );
    // Kept so the user can retry the publish.
    expect(mocks.mockDeleteObject).not.toHaveBeenCalled();
  });

  it('passes overwrite true through when publishing', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });

    await getToolResult({ ...validArgs, overwrite: true });

    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
      expect.objectContaining({ overwrite: true }),
    );
  });

  it('resolves the staged workbookUploadId before validation', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });
    const workbookUploadId = '123e4567-e89b-42d3-a456-426614174000';

    await getToolResult({
      workbookUploadId,
      name: 'My New Workbook',
      projectId: 'target-project-id',
    });

    expect(mocks.mockResolveStagedWorkbookUpload).toHaveBeenCalledWith({
      workbookUploadId,
      config: expect.objectContaining({ bucket: 'tableau-workbooks' }),
      tenant: { siteLuid: MOCK_SITE_LUID, userLuid: MOCK_USER_LUID },
    });
    expect(mocks.mockValidateWorkbookAndUpload).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      filename: 'source-superstore.twb',
      workbook: Buffer.from('<workbook source="new" />'),
    });
  });

  it('fails closed without reading the staged upload when the session has no valid tenant LUIDs', async () => {
    const result = await getToolResult(validArgs, { extraOverrides: { _userLuid: 'not-a-luid' } });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      "couldn't determine the signed-in Tableau site and user",
    );
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
  });

  it('validates and publishes a local workbook file path', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });

    const result = await getToolResult(validLocalArgs, { bucketS3Enabled: false });

    expect(result.isError).toBe(false);
    expect(mocks.mockReadFile).toHaveBeenCalledWith('/tmp/source-superstore.twb');
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockValidateWorkbookAndUpload).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      filename: 'source-superstore.twb',
      workbook: Buffer.from('<workbook source="local" />'),
    });
  });

  it('rejects local workbook file paths when staged S3 uploads are configured', async () => {
    const result = await getToolResult(validLocalArgs, { bucketS3Enabled: true });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      'workbookFilePath is only supported when staged S3 uploads are not configured',
    );
    expect(mocks.mockReadFile).not.toHaveBeenCalled();
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
  });

  it('returns an args-validation error when local workbook path is neither twb nor twbx', async () => {
    const result = await getToolResult(
      {
        ...validLocalArgs,
        workbookFilePath: '/tmp/source-superstore.xml',
      },
      { bucketS3Enabled: false },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('workbookFilePath must point to a .twb or .twbx file');
    expect(mocks.mockReadFile).not.toHaveBeenCalled();
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
  });

  it('returns an args-validation error when local workbook file is empty', async () => {
    mocks.mockReadFile.mockResolvedValue(Buffer.from(''));

    const result = await getToolResult(validLocalArgs, { bucketS3Enabled: false });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('workbookFilePath must not point to an empty');
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
  });

  it('returns an error when both local path and staged upload id are provided', async () => {
    const result = await getToolResult({
      ...validLocalArgs,
      workbookUploadId: validArgs.workbookUploadId,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      'Provide either workbookFilePath or workbookUploadId, not both',
    );
    expect(mocks.mockReadFile).not.toHaveBeenCalled();
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
  });

  it('returns an error when neither local path nor staged upload id is provided', async () => {
    const result = await getToolResult({ name: validArgs.name, projectId: validArgs.projectId });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Either workbookFilePath or workbookUploadId');
    expect(mocks.mockReadFile).not.toHaveBeenCalled();
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
  });

  it('returns validation errors and does not publish when the workbook is invalid', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      errors: [
        {
          severity: 'ERROR',
          message: 'Missing required closing tag for element',
          line: 127,
          column: 5,
          elementName: 'preferences',
        },
      ],
    });

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const response = JSON.parse(result.content[0].text);
    expect(response).toEqual({
      status: 'invalid',
      errors: [
        {
          severity: 'ERROR',
          message: 'Missing required closing tag for element',
          line: 127,
          column: 5,
          elementName: 'preferences',
        },
      ],
      warnings: [],
    });
    expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    expect(mocks.mockDeleteObject).not.toHaveBeenCalled();
  });

  it('sends the published workbook LUID in the tool_call telemetry parameters', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(false);
    expect(mocks.mockTelemetrySend).toHaveBeenCalledExactlyOnceWith(
      'tool_call',
      expect.objectContaining({
        parameters: JSON.stringify({ object_type: 'workbook', object_luid: mockWorkbook.id }),
      }),
    );
  });

  it('sends no workbook LUID in the tool_call telemetry parameters when the workbook is invalid', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      errors: [
        {
          severity: 'ERROR',
          message: 'Missing required closing tag for element',
          line: 127,
          column: 5,
          elementName: 'preferences',
        },
      ],
    });

    await getToolResult(validArgs);

    expect(mocks.mockTelemetrySend).toHaveBeenCalledExactlyOnceWith(
      'tool_call',
      expect.objectContaining({ parameters: '' }),
    );
    expect(JSON.stringify(mocks.mockTelemetrySend.mock.calls)).not.toContain(mockWorkbook.id);
  });

  it('returns an error before validation when the requested project is outside bounded context', async () => {
    const result = await getToolResult(validArgs, {
      boundedProjectIds: new Set(['different-project-id']),
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('not allowed by this MCP server');
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
  });

  it('rejects personalSpace false without projectId before any API or file access', async () => {
    const result = await getToolResult({
      workbookUploadId: validArgs.workbookUploadId,
      name: validArgs.name,
      personalSpace: false,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('projectId is required');
    expect(mocks.useRestApiCalls).toHaveLength(0);
    expect(mocks.mockGetPersonalSpace).not.toHaveBeenCalled();
    expect(mocks.mockReadFile).not.toHaveBeenCalled();
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockUploadFileInChunks).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
  });

  it('lets projectId win over personalSpace true', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({ uploadId: 'validated-upload-id' });

    const result = await getToolResult({ ...validArgs, personalSpace: true });

    expect(result.isError).toBe(false);
    expect(mocks.mockGetPersonalSpace).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'target-project-id' }),
    );
    expect(mocks.mockPublishWorkbook.mock.calls[0][0]).not.toHaveProperty('location');
  });

  it('publishes to the project when personalSpace is explicitly false', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });

    const result = await getToolResult({ ...validArgs, personalSpace: false });

    expect(result.isError).toBe(false);
    expect(mocks.mockGetPersonalSpace).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'target-project-id' }),
    );
    expect(mocks.mockPublishWorkbook.mock.calls[0][0]).not.toHaveProperty('location');
  });

  it('publishes to the caller Personal Space when projectId and personalSpace are both omitted', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockGetPersonalSpace.mockResolvedValue({
      luid: 'personal-space-luid',
      ownerLuid: 'owner-luid',
      readOnly: false,
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: undefined,
      location: { id: 'personal-space-luid', type: 'PersonalSpace' },
    });

    const result = await getToolResult({
      workbookUploadId: validArgs.workbookUploadId,
      name: validArgs.name,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const response = JSON.parse(result.content[0].text);
    expect(response.status).toBe('published');
    expect(response.data.location).toEqual({ id: 'personal-space-luid', type: 'PersonalSpace' });

    expect(mocks.mockGetPersonalSpace).toHaveBeenCalledWith({ siteId: 'test-site-id' });
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      uploadSessionId: 'validated-upload-id',
      name: 'My New Workbook',
      workbookType: 'twb',
      location: 'personal-space-luid',
      overwrite: false,
    });
    // Personal Space path must not pass projectId to the SDK.
    expect(mocks.mockPublishWorkbook.mock.calls[0][0]).not.toHaveProperty('projectId');
  });

  it('does not run the bounded-context check on the explicit Personal Space path', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockGetPersonalSpace.mockResolvedValue({
      luid: 'personal-space-luid',
      ownerLuid: 'owner-luid',
      readOnly: false,
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: undefined,
      location: { id: 'personal-space-luid', type: 'PersonalSpace' },
    });

    // A bounded context that would reject the personal-space luid if it were checked.
    const result = await getToolResult(
      { workbookUploadId: validArgs.workbookUploadId, name: validArgs.name, personalSpace: true },
      { boundedProjectIds: new Set(['only-this-project']) },
    );

    expect(result.isError).toBe(false);
    expect(mocks.mockPublishWorkbook).toHaveBeenCalled();
  });

  it('errors without publishing when Personal Space is read-only', async () => {
    mocks.mockGetPersonalSpace.mockResolvedValue({
      luid: 'personal-space-luid',
      ownerLuid: 'owner-luid',
      readOnly: true,
    });

    const result = await getToolResult({
      workbookUploadId: validArgs.workbookUploadId,
      name: validArgs.name,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('read-only');
    expect(result.content[0].text).toContain('pass projectId');
    expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
  });

  it('errors without publishing when Personal Space cannot be resolved', async () => {
    mocks.mockGetPersonalSpace.mockRejectedValue(new Error('404 personalSpace not found'));

    const result = await getToolResult({
      workbookUploadId: validArgs.workbookUploadId,
      name: validArgs.name,
      personalSpace: true,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Could not resolve your Personal Space');
    expect(result.content[0].text).toContain('404 personalSpace not found');
    expect(result.content[0].text).toContain('pass projectId');
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
  });

  it('never resolves Personal Space when an explicit projectId is provided', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });

    await getToolResult(validArgs);

    expect(mocks.mockGetPersonalSpace).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'target-project-id' }),
    );
  });

  it('keeps optional permission scopes separate from the base publish scopes', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockGetPersonalSpace.mockResolvedValue({
      luid: 'personal-space-luid',
      ownerLuid: 'owner-luid',
      readOnly: false,
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: undefined,
      location: { id: 'personal-space-luid', type: 'PersonalSpace' },
    });

    await getToolResult({
      workbookUploadId: validArgs.workbookUploadId,
      name: validArgs.name,
      personalSpace: true,
    });
    expect(mocks.useRestApiCalls.at(-1)?.jwtScopes).toEqual([
      'tableau:workbooks:create',
      'tableau:file_uploads:create',
      'tableau:projects:read',
      'tableau:mcp_site_settings:read',
    ]);

    mocks.useRestApiCalls.length = 0;
    mocks.mockIsFeatureEnabled.mockResolvedValue(false);
    mocks.mockPublishWorkbook.mockResolvedValue(mockWorkbook);
    await getToolResult(validArgs);
    expect(mocks.useRestApiCalls[0]?.jwtScopes).toEqual([
      'tableau:workbooks:create',
      'tableau:file_uploads:create',
      'tableau:projects:read',
      'tableau:mcp_site_settings:read',
    ]);
    expect(mocks.useRestApiCalls[1]?.jwtScopes).toEqual(['tableau:permissions:read']);
    expect(mocks.useRestApiCalls).toHaveLength(2);
  });

  it.each([undefined, true, false])(
    'discloses project permissions when personalSpace is %s',
    async (personalSpace) => {
      mocks.mockIsFeatureEnabled.mockResolvedValue(true);
      mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
        timestamp: '2026-06-10T14:32:18.456Z',
        uploadId: 'validated-upload-id',
      });
      mocks.mockPublishWorkbook.mockResolvedValue({
        ...mockWorkbook,
        project: { id: 'target-project-id', name: 'Marketing Analytics' },
      });
      const granteeCapabilities = [
        {
          group: { id: 'group-1', name: 'Analysts' },
          capabilities: { capability: [{ name: 'Read', mode: 'Allow' }] },
        },
      ];
      mocks.mockQueryWorkbookPermissions.mockResolvedValue(granteeCapabilities);

      const result = await getToolResult({ ...validArgs, personalSpace });

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      const response = JSON.parse(result.content[0].text);
      expect(response.status).toBe('published');
      expect(response.permissions).toEqual(granteeCapabilities);
      expect(response.permissionsNote).toBeUndefined();
      expect(mocks.mockQueryWorkbookPermissions).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        workbookId: mockWorkbook.id,
      });
      expect(mocks.useRestApiCalls).toEqual([
        {
          jwtScopes: [
            'tableau:workbooks:create',
            'tableau:file_uploads:create',
            'tableau:projects:read',
            'tableau:mcp_site_settings:read',
          ],
        },
        { jwtScopes: ['tableau:permissions:read'] },
      ]);
      expect(mocks.mockPublishWorkbook).toHaveBeenCalledBefore(mocks.mockPermissionsSignIn);
      // The permissions session must not overlap the publish session (a second PAT sign-in can
      // invalidate the first).
      expect(mocks.sessionEvents).toEqual([
        'open:publish',
        'close:publish',
        'open:permissions',
        'close:permissions',
      ]);
    },
  );

  describe('raw permissions in the tool response', () => {
    const allowed = ['Read', 'Connect', 'VizqlDataApiAccess'].map((name) => ({
      name,
      mode: 'Allow',
    }));
    const group = (capability = allowed): GranteeCapability => ({
      group: { id: 'group-1' },
      capabilities: { capability },
    });
    const user: GranteeCapability = {
      user: { id: 'user-1' },
      capabilities: { capability: allowed },
    };

    it.each<{ label: string; rules: GranteeCapability[] }>([
      { label: 'all required grants on a group', rules: [group()] },
      { label: 'all required grants on multiple principals', rules: [group(), user] },
      { label: 'empty rules', rules: [] },
      {
        label: 'missing capabilities object',
        rules: [{ group: { id: 'group-1' } }],
      },
      {
        label: 'missing capability array',
        rules: [{ user: { id: 'user-1' }, capabilities: {} }],
      },
      {
        label: 'mixed complete and incomplete rules',
        rules: [user, group(allowed.slice(0, 2))],
      },
      {
        label: 'AI Access does not replace API Access',
        rules: [group([...allowed.slice(0, 2), { name: 'AIAccess', mode: 'Allow' }])],
      },
      {
        label: 'conflicting entries',
        rules: [group([...allowed, { name: 'Read', mode: 'Deny' }])],
      },
      ...['Read', 'Connect', 'VizqlDataApiAccess'].flatMap((name) =>
        ['Deny', 'Unspecified', 'missing'].map((mode) => ({
          label: `${name} ${mode}`,
          rules: [
            group(
              mode === 'missing'
                ? allowed.filter((entry) => entry.name !== name)
                : allowed.map((entry) => (entry.name === name ? { name, mode } : entry)),
            ),
          ],
        })),
      ),
    ])(
      'preserves $label without interpretation in text and structuredContent',
      async ({ rules }) => {
        mocks.mockValidateWorkbookAndUpload.mockResolvedValue({ uploadId: 'validated-upload-id' });
        mocks.mockQueryWorkbookPermissions.mockResolvedValue(rules);
        const publishedName = 'Published workbook name';
        mocks.mockPublishWorkbook.mockResolvedValue({ ...mockWorkbook, name: publishedName });

        const result = await getToolResult(validArgs);

        expect(result.isError).toBe(false);
        invariant(result.content[0].type === 'text');
        const response = JSON.parse(result.content[0].text);
        expect(result.structuredContent).toEqual(response);
        expect(response.permissions).toEqual(rules);
        expect(response).not.toHaveProperty('permissionsMessage');
        expect(mocks.mockQueryWorkbookPermissions).toHaveBeenCalledOnce();
      },
    );
  });

  it.each([
    { granted: false, enforceScopes: true, advertiseApiScopes: true, expected: false },
    { granted: true, enforceScopes: true, advertiseApiScopes: true, expected: true },
    { granted: false, enforceScopes: false, advertiseApiScopes: true, expected: true },
    { granted: false, enforceScopes: true, advertiseApiScopes: false, expected: true },
  ])(
    'respects optional OAuth scope consent: $granted, $enforceScopes, $advertiseApiScopes',
    async ({ granted, enforceScopes, advertiseApiScopes, expected }) => {
      mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
        timestamp: '2026-06-10T14:32:18.456Z',
        uploadId: 'validated-upload-id',
      });
      const extra = getMockExtra();
      extra.config.oauth = { ...extra.config.oauth, enforceScopes, advertiseApiScopes };
      extra.authInfo = {
        token: 'test-token',
        clientId: 'test-client',
        scopes: granted ? ['tableau:permissions:read'] : [],
      };
      const callback = await Provider.from(getPublishWorkbookTool(new WebMcpServer()).callback);

      const result = await callback(
        {
          ...validArgs,
          workbookFilePath: undefined,
          personalSpace: true,
          overwrite: false,
          embedPublishedDataSourceCredentials: false,
        },
        extra,
      );

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      const response = JSON.parse(result.content[0].text);
      expect(response.status).toBe('published');
      expect(mocks.mockPermissionsSignIn).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(mocks.mockQueryWorkbookPermissions).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) {
        expect(response.permissions).toEqual([]);
        expect(response.permissionsNote).toBeUndefined();
      } else {
        // Optional scope withheld: the read is skipped (consent boundary), not attempted-and-failed,
        // so the note names the missing scope rather than reporting a retrieval failure.
        expect(response.permissions).toBeUndefined();
        expect(response.permissionsNote).toContain('was not granted');
        expect(response).not.toHaveProperty('permissionsMessage');
      }
    },
  );

  it.each([
    { groupings: true, expected: true },
    { groupings: false, expected: false },
  ])(
    'counts a group scope as granting the optional scope when scope groupings are $groupings',
    async ({ groupings, expected }) => {
      vi.stubEnv('ENABLE_SCOPE_GROUPINGS', String(groupings));
      mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
        timestamp: '2026-06-10T14:32:18.456Z',
        uploadId: 'validated-upload-id',
      });
      const extra = getMockExtra();
      extra.config.oauth = { ...extra.config.oauth, enforceScopes: true, advertiseApiScopes: true };
      extra.authInfo = {
        token: 'test-token',
        clientId: 'test-client',
        scopes: ['tableau:test_group:all'],
      };
      const callback = await Provider.from(getPublishWorkbookTool(new WebMcpServer()).callback);

      const result = await callback(
        { ...validArgs, workbookFilePath: undefined, personalSpace: true, overwrite: false },
        extra,
      );

      expect(result.isError).toBe(false);
      expect(mocks.mockQueryWorkbookPermissions).toHaveBeenCalledTimes(expected ? 1 : 0);
    },
  );

  it.each([
    { groupings: true, checks: true },
    { groupings: false, checks: false },
  ])(
    'counts a group scope for the overwrite check when scope groupings are $groupings',
    async ({ groupings, checks }) => {
      vi.stubEnv('ENABLE_SCOPE_GROUPINGS', String(groupings));
      mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
        timestamp: '2026-06-10T14:32:18.456Z',
        uploadId: 'validated-upload-id',
      });
      const extra = getMockExtra();
      extra.config.oauth = { ...extra.config.oauth, enforceScopes: true, advertiseApiScopes: true };
      extra.authInfo = {
        token: 'test-token',
        clientId: 'test-client',
        scopes: ['tableau:test_group:all'],
      };
      const callback = await Provider.from(getPublishWorkbookTool(new WebMcpServer()).callback);

      const result = await callback(
        { ...validArgs, workbookFilePath: undefined, personalSpace: true, overwrite: true },
        extra,
      );

      expect(mocks.sessionEvents.includes('open:overwrite-check')).toBe(checks);
      invariant(result.content[0].type === 'text');
      if (checks) {
        expect(result.isError).toBe(false);
      } else {
        expect(result.content[0].text).toContain(
          'because the optional tableau:content:read scope was not granted',
        );
      }
    },
  );

  it('does not fetch permissions for a Personal Space publish', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(true);
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockGetPersonalSpace.mockResolvedValue({
      luid: 'personal-space-luid',
      ownerLuid: 'owner-luid',
      readOnly: false,
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: undefined,
      location: { id: 'personal-space-luid', type: 'PersonalSpace' },
    });

    const result = await getToolResult({
      workbookUploadId: validArgs.workbookUploadId,
      name: validArgs.name,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const response = JSON.parse(result.content[0].text);
    expect(response.status).toBe('published');
    expect(response.permissions).toBeUndefined();
    expect(response.permissionsNote).toBeUndefined();
    expect(response).not.toHaveProperty('permissionsMessage');
    expect(mocks.mockQueryWorkbookPermissions).not.toHaveBeenCalled();
    expect(mocks.mockPermissionsSignIn).not.toHaveBeenCalled();
    expect(mocks.useRestApiCalls).toHaveLength(1);
  });

  it('still returns the published workbook when the permissions fetch fails', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(true);
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'target-project-id', name: 'Marketing Analytics' },
    });
    mocks.mockQueryWorkbookPermissions.mockRejectedValue(new Error('403 Forbidden'));

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const response = JSON.parse(result.content[0].text);
    expect(response.status).toBe('published');
    expect(response.data.id).toBe(mockWorkbook.id);
    expect(response.permissions).toBeUndefined();
    expect(response.permissionsNote).toContain('could not be retrieved');
    expect(response).not.toHaveProperty('permissionsMessage');
  });

  it('still returns the published workbook when deleting the staged upload fails', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({ uploadId: 'validated-upload-id' });
    mocks.mockDeleteObject.mockRejectedValue(new Error('AccessDenied'));

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const response = JSON.parse(result.content[0].text);
    expect(response.status).toBe('published');
    expect(response.data.id).toBe(mockWorkbook.id);
    expect(mocks.mockDeleteObject).toHaveBeenCalledWith(STAGED_DELETE);
  });

  it('still returns the published workbook when optional permissions authentication fails', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({ uploadId: 'validated-upload-id' });
    mocks.mockPermissionsSignIn.mockRejectedValue(new Error('Scope not granted'));

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      status: 'published',
      data: { id: mockWorkbook.id },
      permissionsNote: expect.stringContaining('could not be retrieved'),
    });
    expect(result.structuredContent).not.toHaveProperty('permissions');
    expect(mocks.mockPublishWorkbook).toHaveBeenCalledOnce();
    expect(mocks.mockQueryWorkbookPermissions).not.toHaveBeenCalled();
  });

  it('errors when a Personal Space publish silently lands in a project instead', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockGetPersonalSpace.mockResolvedValue({
      luid: 'personal-space-luid',
      ownerLuid: 'owner-luid',
      readOnly: false,
    });
    mocks.mockPublishWorkbook.mockResolvedValue({
      ...mockWorkbook,
      project: { id: 'default-project-id', name: 'Default' },
      location: { id: 'default-project-id', type: 'Project' },
    });

    const result = await getToolResult({
      workbookUploadId: validArgs.workbookUploadId,
      name: validArgs.name,
      personalSpace: true,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      `published the workbook (id: ${mockWorkbook.id}) to the "Default" project`,
    );
    expect(mocks.mockDeleteObject).toHaveBeenCalledExactlyOnceWith(STAGED_DELETE);
  });

  it('maps the site-disabled personal-space publish error to a clean message', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
      uploadId: 'validated-upload-id',
    });
    mocks.mockGetPersonalSpace.mockResolvedValue({
      luid: 'personal-space-luid',
      ownerLuid: 'owner-luid',
      readOnly: false,
    });
    const axiosError = new AxiosError('Request failed with status code 400');
    axiosError.response = {
      status: 400,
      data: {
        error: {
          code: '400000',
          detail:
            'Payload is either malformed or incomplete. (0x5CE10192 : Publishing a workbook directly to personal space is not enabled for this site.)',
        },
      },
    } as AxiosError['response'];
    mocks.mockPublishWorkbook.mockRejectedValue(axiosError);

    const result = await getToolResult({
      workbookUploadId: validArgs.workbookUploadId,
      name: validArgs.name,
      personalSpace: true,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('not enabled for this Tableau site');
    expect(mocks.mockDeleteObject).not.toHaveBeenCalled();
  });

  it('returns an error and does not publish when Tableau does not return an upload id', async () => {
    mocks.mockValidateWorkbookAndUpload.mockResolvedValue({
      timestamp: '2026-06-10T14:32:18.456Z',
    });

    const result = await getToolResult(validArgs);

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('did not return an uploadId');
    expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
    expect(mocks.mockDeleteObject).not.toHaveBeenCalled();
  });

  it('returns a clear compatibility error on REST API versions before 3.29', async () => {
    const originalVersionIsAtLeast = RestApi.versionIsAtLeast;
    RestApi.version = '3.28';
    RestApi.versionIsAtLeast = vi.fn().mockReturnValue(false);

    const result = await getToolResult(validArgs).finally(() => {
      RestApi.versionIsAtLeast = originalVersionIsAtLeast;
      RestApi.version = '3.29';
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('requires Tableau REST API version 3.29 or later');
    expect(result.content[0].text).toContain('REST API version 3.28');
    expect(mocks.mockResolveStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockValidateWorkbookAndUpload).not.toHaveBeenCalled();
    expect(mocks.mockPublishWorkbook).not.toHaveBeenCalled();
  });

  it('redacts staged workbookUploadId details passed to shared logging', async () => {
    const tool = getPublishWorkbookTool(new WebMcpServer());
    const callback = await Provider.from(tool.callback);
    const logAndExecute = vi
      .spyOn(tool, 'logAndExecute')
      .mockResolvedValue({ isError: false, content: [] } as CallToolResult);

    await callback(
      {
        workbookUploadId: '123e4567-e89b-42d3-a456-426614174000',
        workbookFilePath: undefined,
        name: validArgs.name,
        projectId: validArgs.projectId,
        personalSpace: true,
        overwrite: false,
        embedPublishedDataSourceCredentials: false,
      },
      getMockRequestHandlerExtra(),
    );

    const loggedArgs = logAndExecute.mock.calls[0][0].args;
    expect(loggedArgs).toEqual({
      workbookUploadId: '<redacted>',
      workbookFilePath: undefined,
      name: validArgs.name,
      projectId: validArgs.projectId,
      personalSpace: true,
      overwrite: false,
      embedPublishedDataSourceCredentials: false,
    });
    expect(JSON.stringify(loggedArgs)).not.toContain('123e4567-e89b-42d3-a456-426614174000');
  });
});

function tableauAxiosError(status: number, data: unknown): AxiosError {
  const error = new AxiosError(`Request failed with status code ${status}`);
  error.response = { status, data } as AxiosError['response'];
  return error;
}

async function getToolResult(
  params: {
    workbookUploadId?: string;
    workbookFilePath?: string;
    name: string;
    projectId?: string;
    personalSpace?: boolean;
    overwrite?: boolean;
    embedPublishedDataSourceCredentials?: boolean;
  },
  options: Parameters<typeof getMockExtra>[0] = {},
): Promise<CallToolResult> {
  const tool = getPublishWorkbookTool(new WebMcpServer());
  const callback = await Provider.from(tool.callback);
  return await callback(
    {
      workbookUploadId: params.workbookUploadId,
      workbookFilePath: params.workbookFilePath,
      name: params.name,
      projectId: params.projectId,
      personalSpace: params.personalSpace ?? true,
      overwrite: params.overwrite ?? false,
      embedPublishedDataSourceCredentials: params.embedPublishedDataSourceCredentials,
    },
    getMockExtra(options),
  );
}

function getMockExtra({
  boundedProjectIds = null,
  bucketS3Enabled = true,
  embedAllowedForSite = false,
  extraOverrides = {},
}: {
  boundedProjectIds?: Set<string> | null;
  bucketS3Enabled?: boolean;
  embedAllowedForSite?: boolean;
  extraOverrides?: Parameters<typeof getMockRequestHandlerExtra>[0];
} = {}): ReturnType<typeof getMockRequestHandlerExtra> {
  const extra = getMockRequestHandlerExtra(extraOverrides);
  return {
    ...extra,
    getConfigWithOverrides: vi.fn().mockResolvedValue({
      boundedContext: {
        projectIds: boundedProjectIds,
        datasourceIds: null,
        workbookIds: null,
        viewIds: null,
        tags: null,
      },
      publishEmbedPublishedDataSourceCredentialsEnabled: embedAllowedForSite,
    }),
    config: {
      ...extra.config,
      bucketS3: {
        enabled: bucketS3Enabled,
        bucket: 'tableau-workbooks',
        region: 'us-east-1',
        keyPrefix: 'mcp/',
        presignTtlSeconds: 300,
      },
    },
  };
}
