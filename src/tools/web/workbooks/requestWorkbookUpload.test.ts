import { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import * as loggerModule from '../../../logging/logger.js';
import { WebMcpServer } from '../../../server.web.js';
import { stubDefaultEnvVars } from '../../../testShared.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra, MOCK_SITE_LUID, MOCK_USER_LUID } from '../toolContext.mock.js';
import { getRequestWorkbookUploadTool } from './requestWorkbookUpload.js';
import { MAX_STAGED_WORKBOOK_BYTES } from './stagedWorkbookUpload.js';

const FILE_SIZE_BYTES = 482133;

const mocks = vi.hoisted(() => ({
  mockIsFeatureEnabled: vi.fn(),
  mockRequestStagedWorkbookUpload: vi.fn(),
  mockUseRestApi: vi.fn(),
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: mocks.mockUseRestApi,
}));

vi.mock('../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled })),
}));

vi.mock('./stagedWorkbookUpload.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./stagedWorkbookUpload.js')>()),
  requestStagedWorkbookUpload: mocks.mockRequestStagedWorkbookUpload,
}));

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
});

describe('requestWorkbookUploadTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    mocks.mockIsFeatureEnabled.mockImplementation(async (flag) => flag !== 'authoring-with-slack');
    mocks.mockUseRestApi.mockImplementation(async (opts) => opts.callback({}));
    mocks.mockRequestStagedWorkbookUpload.mockResolvedValue({
      workbookUploadId: '123e4567-e89b-42d3-a456-426614174000',
      uploadUrl: 'https://s3.example.com/signed-put',
      expiresAt: '2026-08-12T18:05:00.000Z',
      maxSizeBytes: MAX_STAGED_WORKBOOK_BYTES,
      requiredHeaders: { 'Content-Type': 'application/xml' },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates a tool instance with staged upload properties', () => {
    const tool = getRequestWorkbookUploadTool(new WebMcpServer());

    expect(tool.name).toBe('request-workbook-upload');
    expect(tool.description).toContain('staged upload URL');
    expect(tool.paramsSchema).toMatchObject({
      fileName: expect.any(Object),
      fileSizeBytes: expect.any(Object),
    });
  });

  it('requires fileSizeBytes to be a positive integer within the staged upload cap', async () => {
    const tool = getRequestWorkbookUploadTool(new WebMcpServer());
    const schema = z.object(await Provider.from(tool.paramsSchema));
    const fileName = 'BoltBikes Workbook.twb';

    expect(schema.safeParse({ fileName }).success).toBe(false);
    for (const fileSizeBytes of [0, -1, 1.5, MAX_STAGED_WORKBOOK_BYTES + 1]) {
      expect(schema.safeParse({ fileName, fileSizeBytes }).success).toBe(false);
    }
    for (const fileSizeBytes of [1, MAX_STAGED_WORKBOOK_BYTES]) {
      expect(schema.safeParse({ fileName, fileSizeBytes }).success).toBe(true);
    }
  });

  it('is enabled for ChatGPT', async () => {
    const tool = getRequestWorkbookUploadTool(
      new WebMcpServer({ clientId: 'https://chatgpt.com/connector' }),
    );

    expect(await Provider.from(tool.disabled)).toBe(false);
  });

  it('is enabled for a non-Slack client', async () => {
    const tool = getRequestWorkbookUploadTool(
      new WebMcpServer({ clientId: 'https://claude.ai/mcp' }),
    );

    expect(await Provider.from(tool.disabled)).toBe(false);
  });

  it('is enabled for an unknown client', async () => {
    const tool = getRequestWorkbookUploadTool(
      new WebMcpServer({ clientId: 'https://example.com/mcp' }),
    );

    expect(await Provider.from(tool.disabled)).toBe(false);
  });

  it('is disabled for Slack unless authoring-with-slack is enabled', async () => {
    const tool = getRequestWorkbookUploadTool(
      new WebMcpServer({ clientId: 'https://mcp.slack.com/connector' }),
    );

    expect(await Provider.from(tool.disabled)).toBe(true);
  });

  it('is enabled for Slack when the authoring-with-slack flag is ON', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(true);

    const tool = getRequestWorkbookUploadTool(
      new WebMcpServer({ clientId: 'https://mcp.slack.com/connector' }),
    );

    expect(await Provider.from(tool.disabled)).toBe(false);
    expect(mocks.mockIsFeatureEnabled).toHaveBeenCalledWith('authoring-with-slack');
  });

  it('is enabled when there is no OAuth client id (stdio)', async () => {
    const tool = getRequestWorkbookUploadTool(new WebMcpServer());

    expect(await Provider.from(tool.disabled)).toBe(false);
  });

  it('returns a staged upload URL from the OAuth session LUIDs without useRestApi', async () => {
    const result = await getToolResult(
      { fileName: 'BoltBikes Workbook.twb' },
      {
        config: { ...getMockExtra().config, auth: 'oauth' },
        tableauAuthInfo: {
          type: 'X-Tableau-Auth',
          accessToken: 'tableau-token',
          username: 'user@example.com',
          server: 'https://tableau.example.com',
          siteName: 'test-site',
          siteId: MOCK_SITE_LUID,
          userId: MOCK_USER_LUID,
        },
      },
    );

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toEqual({
      workbookUploadId: '123e4567-e89b-42d3-a456-426614174000',
      uploadUrl: 'https://s3.example.com/signed-put',
      expiresAt: '2026-08-12T18:05:00.000Z',
      maxSizeBytes: MAX_STAGED_WORKBOOK_BYTES,
      requiredHeaders: { 'Content-Type': 'application/xml' },
    });
    expect(mocks.mockRequestStagedWorkbookUpload).toHaveBeenCalledWith({
      fileName: 'BoltBikes Workbook.twb',
      fileSizeBytes: FILE_SIZE_BYTES,
      config: expect.objectContaining({
        enabled: true,
        bucket: 'tableau-workbooks',
        region: 'us-east-1',
      }),
      tenant: { siteLuid: MOCK_SITE_LUID, userLuid: MOCK_USER_LUID },
    });
    expect(mocks.mockUseRestApi).not.toHaveBeenCalled();
  });

  it.each(['pat', 'uat', 'direct-trust', 'oauth'] as const)(
    'signs in and stages under the signed-in identity even when the session has LUIDs for AUTH=%s',
    async (auth) => {
      const { config } = getMockExtra();
      const identity = {
        username: 'user@example.com',
        server: config.server,
        siteName: config.siteName,
      };
      const signedIn = {
        siteLuid: '11111111-2222-4333-8444-555555555555',
        userLuid: '66666666-7777-4888-9999-000000000000',
      };
      mocks.mockUseRestApi.mockImplementation(async (opts) => {
        opts.setSiteLuid(signedIn.siteLuid);
        opts.setUserLuid(signedIn.userLuid);
        return opts.callback({});
      });
      let siteLuid = MOCK_SITE_LUID;
      let userLuid = MOCK_USER_LUID;

      const result = await getToolResult(
        { fileName: 'BoltBikes Workbook.twb' },
        {
          config: { ...config, auth },
          tableauAuthInfo:
            auth === 'oauth'
              ? { type: 'ExternalJwt', raw: 'idp-jwt', ...identity }
              : { type: 'X-Tableau-Auth', siteId: siteLuid, userId: userLuid, ...identity },
          getSiteLuid: () => siteLuid,
          getUserLuid: () => userLuid,
          setSiteLuid: (luid: string) => {
            siteLuid = luid;
          },
          setUserLuid: (luid: string) => {
            userLuid = luid;
          },
        },
      );

      expect(result.isError).toBe(false);
      expect(mocks.mockUseRestApi).toHaveBeenCalledTimes(1);
      expect(mocks.mockRequestStagedWorkbookUpload).toHaveBeenCalledWith(
        expect.objectContaining({ tenant: signedIn }),
      );
    },
  );

  it('signs in without API scopes and stages under the signed-in identity when the session has no tenant LUIDs', async () => {
    const signedIn = {
      siteLuid: '11111111-2222-4333-8444-555555555555',
      userLuid: '66666666-7777-4888-9999-000000000000',
    };
    mocks.mockUseRestApi.mockImplementation(async (opts) => {
      opts.setSiteLuid(signedIn.siteLuid);
      opts.setUserLuid(signedIn.userLuid);
      return opts.callback({});
    });
    let siteLuid = '';
    let userLuid = '';

    const result = await getToolResult(
      { fileName: 'BoltBikes Workbook.twb' },
      {
        getSiteLuid: () => siteLuid,
        getUserLuid: () => userLuid,
        setSiteLuid: (luid: string) => {
          siteLuid = luid;
        },
        setUserLuid: (luid: string) => {
          userLuid = luid;
        },
      },
    );

    expect(result.isError).toBe(false);
    expect(mocks.mockUseRestApi).toHaveBeenCalledTimes(1);
    expect(mocks.mockUseRestApi.mock.calls[0][0].jwtScopes).toEqual([]);
    expect(mocks.mockRequestStagedWorkbookUpload).toHaveBeenCalledWith(
      expect.objectContaining({ tenant: signedIn }),
    );
  });

  it('fails closed without staging when the session still has no valid tenant LUIDs after sign-in', async () => {
    const result = await getToolResult({ fileName: 'BoltBikes Workbook.twb' }, { _siteLuid: '' });

    expect(result.isError).toBe(true);
    expect(mocks.mockUseRestApi).toHaveBeenCalledTimes(1);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      "couldn't determine the signed-in Tableau site and user",
    );
    expect(mocks.mockRequestStagedWorkbookUpload).not.toHaveBeenCalled();
  });

  it('returns a staged upload URL for a .twbx filename', async () => {
    mocks.mockRequestStagedWorkbookUpload.mockResolvedValue({
      workbookUploadId: '123e4567-e89b-42d3-a456-426614174000',
      uploadUrl: 'https://s3.example.com/signed-put',
      expiresAt: '2026-08-12T18:05:00.000Z',
      maxSizeBytes: MAX_STAGED_WORKBOOK_BYTES,
      requiredHeaders: { 'Content-Type': 'application/octet-stream' },
    });

    const result = await getToolResult({
      fileName: 'BoltBikes Workbook.twbx',
    });

    expect(result.isError).toBe(false);
    expect(mocks.mockRequestStagedWorkbookUpload).toHaveBeenCalledWith({
      fileName: 'BoltBikes Workbook.twbx',
      fileSizeBytes: FILE_SIZE_BYTES,
      config: expect.objectContaining({ enabled: true }),
      tenant: { siteLuid: MOCK_SITE_LUID, userLuid: MOCK_USER_LUID },
    });
  });

  it('returns an error when S3 is not configured', async () => {
    const result = await getToolResult(
      { fileName: 'BoltBikes Workbook.twb' },
      {
        config: {
          ...getMockRequestHandlerExtra().config,
          bucketS3: {
            enabled: false,
            bucket: '',
            region: '',
            keyPrefix: '',
            presignTtlSeconds: 60,
          },
        },
      },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('MCP_S3_BUCKET must be configured');
    expect(mocks.mockRequestStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockUseRestApi).not.toHaveBeenCalled();
  });

  it('returns an error for Passthrough auth before creating a signed upload URL', async () => {
    const result = await getToolResult(
      { fileName: 'BoltBikes Workbook.twb' },
      {
        tableauAuthInfo: {
          type: 'Passthrough',
          username: 'viewer@example.com',
          userId: 'test-user-id',
          server: 'https://tableau.example.com',
          siteId: 'test-site-id',
          siteName: 'test-site',
          raw: 'passthrough-token',
        },
      },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Passthrough authentication');
    expect(mocks.mockRequestStagedWorkbookUpload).not.toHaveBeenCalled();
    expect(mocks.mockUseRestApi).not.toHaveBeenCalled();
  });

  it('redacts no presigned URL from logs because it is only produced after execution', async () => {
    const tool = getRequestWorkbookUploadTool(new WebMcpServer());
    const callback = await Provider.from(tool.callback);
    const logAndExecute = vi
      .spyOn(tool, 'logAndExecute')
      .mockResolvedValue({ isError: false, content: [] } as CallToolResult);

    await callback(
      {
        fileName: 'BoltBikes Workbook.twb',
        fileSizeBytes: FILE_SIZE_BYTES,
      },
      getMockExtra(),
    );

    expect(logAndExecute.mock.calls[0][0].args).toEqual({
      fileName: 'BoltBikes Workbook.twb',
      fileSizeBytes: FILE_SIZE_BYTES,
    });
  });
});

async function getToolResult(
  params: { fileName: string },
  extraOverrides: Parameters<typeof getMockExtra>[0] = {},
): Promise<CallToolResult> {
  const tool = getRequestWorkbookUploadTool(new WebMcpServer());
  const callback = await Provider.from(tool.callback);
  return await callback(
    {
      fileName: params.fileName,
      fileSizeBytes: FILE_SIZE_BYTES,
    },
    getMockExtra(extraOverrides),
  );
}

function getMockExtra(
  overrides: Partial<ReturnType<typeof getMockRequestHandlerExtra>> = {},
): ReturnType<typeof getMockRequestHandlerExtra> {
  const extra = getMockRequestHandlerExtra(overrides);
  return {
    ...extra,
    config: {
      ...extra.config,
      bucketS3: {
        enabled: true,
        bucket: 'tableau-workbooks',
        region: 'us-east-1',
        keyPrefix: 'mcp/',
        presignTtlSeconds: 300,
      },
      ...overrides.config,
    },
  };
}
