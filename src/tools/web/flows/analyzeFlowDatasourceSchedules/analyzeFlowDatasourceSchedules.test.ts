import { CallToolResult } from '@modelcontextprotocol/server';

import * as loggerModule from '../../../../logging/logger.js';
import { OverridableConfig } from '../../../../overridableConfig.js';
import { RestApi } from '../../../../sdks/tableau/restApi.js';
import { WebMcpServer } from '../../../../server.web.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { resourceAccessChecker } from '../../resourceAccessChecker.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import {
  AnalyzeFlowDatasourceSchedulesResult,
  getAnalyzeFlowDatasourceSchedulesTool,
} from './analyzeFlowDatasourceSchedules.js';

const DS_A = '11111111-1111-4111-8111-111111111111';
const DS_B = '22222222-2222-4222-8222-222222222222';
const FLOW_W1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FLOW_W2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FLOW_C1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FLOW_C2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const mocks = vi.hoisted(() => ({
  mockGraphql: vi.fn(),
  mockGetFlowRunTasks: vi.fn(),
  mockGetLinkedTasks: vi.fn(),
  mockListExtractRefreshTasks: vi.fn(),
  mockGetFlowRuns: vi.fn(),
  mockListDatasources: vi.fn(),
  mockQueryFlowsForSite: vi.fn(),
  mockIsFeatureEnabled: vi.fn(),
}));

vi.mock('../../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled })),
}));

vi.mock('../../../../restApiInstance.js', () => ({
  useRestApi: vi.fn().mockImplementation(async ({ callback }) =>
    callback({
      siteId: 'test-site-id',
      metadataMethods: {
        graphql: mocks.mockGraphql,
      },
      tasksMethods: {
        getFlowRunTasks: mocks.mockGetFlowRunTasks,
        getLinkedTasks: mocks.mockGetLinkedTasks,
        listExtractRefreshTasks: mocks.mockListExtractRefreshTasks,
      },
      flowsMethods: {
        getFlowRuns: mocks.mockGetFlowRuns,
        queryFlowsForSite: mocks.mockQueryFlowsForSite,
      },
      datasourcesMethods: {
        listDatasources: mocks.mockListDatasources,
      },
    }),
  ),
}));

vi.mock('../../../../config.js', () => ({
  getConfig: vi.fn(() => ({
    productTelemetryEndpoint: 'https://test.com',
    server: 'https://test.tableau.com',
  })),
}));

const SHARED_METADATA_RESPONSE = {
  data: {
    publishedDatasourcesConnection: {
      totalCount: 2,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          luid: DS_A,
          name: 'Shared Revenue Mart',
          projectName: 'Finance',
          hasExtracts: true,
          extractLastRefreshTime: '2026-12-06T05:00:00Z',
          upstreamFlowsConnection: {
            totalCount: 2,
            pageInfo: { hasNextPage: false },
            nodes: [
              { luid: FLOW_W1, name: 'Revenue Writer 1', downstreamFlows: [] },
              { luid: FLOW_W2, name: 'Revenue Writer 2', downstreamFlows: [] },
            ],
          },
          downstreamFlowsConnection: {
            totalCount: 2,
            pageInfo: { hasNextPage: false },
            nodes: [
              { luid: FLOW_C1, name: 'FP&A Rollup', upstreamFlows: [] },
              { luid: FLOW_C2, name: 'Executive Dashboard Prep', upstreamFlows: [] },
            ],
          },
        },
        {
          luid: DS_B,
          name: 'Single Consumer DS',
          projectName: 'Finance',
          hasExtracts: false,
          upstreamFlowsConnection: {
            totalCount: 0,
            pageInfo: { hasNextPage: false },
            nodes: [],
          },
          downstreamFlowsConnection: {
            totalCount: 1,
            pageInfo: { hasNextPage: false },
            nodes: [{ luid: FLOW_C1, name: 'FP&A Rollup', upstreamFlows: [] }],
          },
        },
      ],
    },
  },
};

async function invokeTool(
  args: Record<string, unknown>,
  extraOverrides?: Partial<ReturnType<typeof getMockRequestHandlerExtra>>,
): Promise<CallToolResult> {
  const tool = getAnalyzeFlowDatasourceSchedulesTool(new WebMcpServer());
  const callback = await Provider.from(tool.callback);
  const extra = {
    ...getMockRequestHandlerExtra(),
    ...extraOverrides,
  };
  return await callback(
    {
      minDownstreamFlows: 2,
      limit: 10,
      includeExtractRefreshes: true,
      includeLinkedTasks: true,
      includeRecentRuns: true,
      lookbackHours: 168,
      runLimitPerFlow: 20,
      ...args,
    },
    extra,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
  vi.spyOn(RestApi, 'versionIsAtLeast').mockReturnValue(true);
  mocks.mockIsFeatureEnabled.mockResolvedValue(true);
  mocks.mockGraphql.mockResolvedValue(SHARED_METADATA_RESPONSE);
  mocks.mockGetFlowRunTasks.mockResolvedValue([
    {
      id: 'task-w1',
      flow: { id: FLOW_W1, name: 'Revenue Writer 1' },
      schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T05:00:00Z' },
    },
    {
      id: 'task-w2',
      flow: { id: FLOW_W2, name: 'Revenue Writer 2' },
      schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T07:00:00Z' },
    },
    {
      id: 'task-c1',
      flow: { id: FLOW_C1, name: 'FP&A Rollup' },
      schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
    },
    {
      id: 'task-c2',
      flow: { id: FLOW_C2, name: 'Executive Dashboard Prep' },
      schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T08:00:00Z' },
    },
  ]);
  mocks.mockGetLinkedTasks.mockResolvedValue([]);
  mocks.mockListExtractRefreshTasks.mockResolvedValue([]);
  mocks.mockGetFlowRuns.mockResolvedValue([]);
});

describe('analyzeFlowDatasourceSchedulesTool', () => {
  it('registers with read-only annotations and follows FLOW_READ_TOOLS_ENABLED / feature gate', async () => {
    const tool = getAnalyzeFlowDatasourceSchedulesTool(new WebMcpServer());
    const annotations = await Provider.from(tool.annotations);
    expect(tool.name).toBe('analyze-flow-datasource-schedules');
    expect(annotations?.readOnlyHint).toBe(true);
    expect(await Provider.from(tool.disabled)).toBe(false);

    mocks.mockIsFeatureEnabled.mockResolvedValueOnce(false);
    const disabledTool = getAnalyzeFlowDatasourceSchedulesTool(new WebMcpServer());
    expect(await Provider.from(disabledTool.disabled)).toBe(true);
  });

  it('scans the site, filters by minDownstreamFlows, and flags split schedules', async () => {
    const result = await invokeTool({});
    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const payload = JSON.parse(result.content[0].text) as AnalyzeFlowDatasourceSchedulesResult;

    expect(payload.mode).toBe('site_scan');
    expect(payload.datasources).toHaveLength(1);
    expect(payload.datasources[0].datasource.luid).toBe(DS_A);
    expect(payload.datasources[0].riskLevel).toBe('high');
    expect(payload.datasources[0].findings.map((f) => f.code)).toContain(
      'CONSUMER_SCHEDULES_SPLIT_ACROSS_REFRESH',
    );
    expect(payload.mcp.resultInfo.scannedDatasourceCount).toBe(2);
    expect(payload.mcp.resultInfo.matchedCount).toBe(1);
    expect(payload.mcp.coverage).toEqual({
      metadataLineage: 'fetched',
      flowTasks: 'fetched',
      linkedTasks: 'fetched',
      extractRefreshTasks: 'fetched',
      flowRuns: 'fetched',
    });
  });

  it('investigates a specific datasourceLuid even when downstream count is below minDownstreamFlows', async () => {
    mocks.mockGraphql.mockResolvedValueOnce({
      data: {
        publishedDatasourcesConnection: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [SHARED_METADATA_RESPONSE.data.publishedDatasourcesConnection.nodes[1]],
        },
      },
    });
    vi.spyOn(resourceAccessChecker, 'isDatasourceAllowed').mockResolvedValueOnce({
      allowed: true,
    });

    const result = await invokeTool({ datasourceLuid: DS_B, minDownstreamFlows: 5 });
    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const payload = JSON.parse(result.content[0].text) as AnalyzeFlowDatasourceSchedulesResult;
    expect(payload.mode).toBe('single_datasource');
    expect(payload.datasources).toHaveLength(1);
    expect(payload.datasources[0].datasource.luid).toBe(DS_B);
  });

  it('degrades gracefully when optional Linked Tasks, Extract Refresh Tasks, and Flow Runs fail', async () => {
    mocks.mockGetLinkedTasks.mockRejectedValueOnce(new Error('403 missing linked_tasks scope'));
    mocks.mockListExtractRefreshTasks.mockRejectedValueOnce(new Error('403 admin required'));
    mocks.mockGetFlowRuns.mockRejectedValue(new Error('403 missing execute permission'));

    const result = await invokeTool({});
    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const payload = JSON.parse(result.content[0].text) as AnalyzeFlowDatasourceSchedulesResult;

    expect(payload.datasources).toHaveLength(1);
    expect(payload.mcp.coverage.linkedTasks).toBe('unavailable');
    expect(payload.mcp.coverage.extractRefreshTasks).toBe('unavailable');
    expect(payload.mcp.coverage.flowRuns).toBe('unavailable');
    expect(payload.mcp.gaps.map((g) => g.code)).toEqual(
      expect.arrayContaining([
        'LINKED_TASKS_UNAVAILABLE',
        'EXTRACT_REFRESH_TASKS_UNAVAILABLE',
        'FLOW_RUNS_UNAVAILABLE',
      ]),
    );
  });

  it('skips version-gated optional signals on older Tableau Server REST versions', async () => {
    vi.spyOn(RestApi, 'versionIsAtLeast').mockReturnValue(false);

    const result = await invokeTool({});
    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const payload = JSON.parse(result.content[0].text) as AnalyzeFlowDatasourceSchedulesResult;

    expect(payload.mcp.coverage.linkedTasks).toBe('skipped_version');
    expect(payload.mcp.coverage.flowRuns).toBe('skipped_version');
    expect(mocks.mockGetLinkedTasks).not.toHaveBeenCalled();
    expect(mocks.mockGetFlowRuns).not.toHaveBeenCalled();
  });

  it('fails cleanly when DISABLE_METADATA_API_REQUESTS is enabled', async () => {
    const baseExtra = getMockRequestHandlerExtra();
    const baseConfig = await baseExtra.getConfigWithOverrides();
    const result = await invokeTool(
      {},
      {
        getConfigWithOverrides: async () =>
          Object.assign(Object.create(Object.getPrototypeOf(baseConfig)), baseConfig, {
            disableMetadataApiRequests: true,
          }) as OverridableConfig,
      },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('DISABLE_METADATA_API_REQUESTS');
  });

  it('rejects disallowed datasourceLuid under bounded context', async () => {
    vi.spyOn(resourceAccessChecker, 'isDatasourceAllowed').mockResolvedValueOnce({
      allowed: false,
      message: 'Datasource not in allowed set.',
    });

    const result = await invokeTool({ datasourceLuid: DS_A });
    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Datasource not in allowed set.');
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('fails closed on flow schedules when project bounded context flow lookup fails', async () => {
    const baseExtra = getMockRequestHandlerExtra();
    const baseConfig = await baseExtra.getConfigWithOverrides();
    vi.spyOn(resourceAccessChecker, 'isDatasourceAllowed').mockResolvedValueOnce({
      allowed: true,
    });
    mocks.mockQueryFlowsForSite.mockRejectedValueOnce(new Error('403 flows:read missing'));
    mocks.mockGraphql.mockResolvedValueOnce({
      data: {
        publishedDatasourcesConnection: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [SHARED_METADATA_RESPONSE.data.publishedDatasourcesConnection.nodes[0]],
        },
      },
    });

    const result = await invokeTool(
      { datasourceLuid: DS_A },
      {
        getConfigWithOverrides: async () =>
          Object.assign(Object.create(Object.getPrototypeOf(baseConfig)), baseConfig, {
            boundedContext: {
              ...baseConfig.boundedContext,
              projectIds: new Set(['proj-allowed']),
            },
          }) as OverridableConfig,
      },
    );

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const payload = JSON.parse(result.content[0].text) as AnalyzeFlowDatasourceSchedulesResult;
    expect(payload.mcp.coverage.flowTasks).toBe('skipped_bounded_context');
    expect(payload.mcp.coverage.linkedTasks).toBe('skipped_bounded_context');
    expect(payload.mcp.coverage.flowRuns).toBe('skipped_bounded_context');
    expect(payload.mcp.gaps.map((g) => g.code)).toContain(
      'BOUNDED_CONTEXT_FLOW_FILTER_UNAVAILABLE',
    );
    expect(payload.datasources[0].writers).toEqual([]);
    expect(payload.datasources[0].consumers).toEqual([]);
    expect(mocks.mockGetFlowRunTasks).not.toHaveBeenCalled();
  });
});
