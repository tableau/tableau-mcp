import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import { getConfig } from '../../../../config.js';
import {
  DatasourceNotAllowedError,
  FeatureDisabledError,
} from '../../../../errors/mcpToolError.js';
import { isFlowReadToolsEnabled } from '../../../../features/flowTools.js';
import { BoundedContext } from '../../../../overridableConfig.js';
import { useRestApi } from '../../../../restApiInstance.js';
import { luidSchema } from '../../../../sdks/routeSafety/ids.js';
import { RestApi } from '../../../../sdks/tableau/restApi.js';
import { ExtractRefreshTask } from '../../../../sdks/tableau/types/extractRefreshTask.js';
import { FlowRun } from '../../../../sdks/tableau/types/flow.js';
import { FlowRunTask } from '../../../../sdks/tableau/types/flowRunTask.js';
import { LinkedTask } from '../../../../sdks/tableau/types/linkedTask.js';
import { SiteRole } from '../../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../../server.web.js';
import {
  ANALYZE_FLOW_DATASOURCE_SCHEDULES_BASE_API_SCOPES,
  ANALYZE_FLOW_DATASOURCE_SCHEDULES_EXTRACT_TASKS_API_SCOPES,
  ANALYZE_FLOW_DATASOURCE_SCHEDULES_FLOWS_READ_API_SCOPES,
  ANALYZE_FLOW_DATASOURCE_SCHEDULES_LINKED_TASKS_API_SCOPES,
  ANALYZE_FLOW_DATASOURCE_SCHEDULES_RUNS_API_SCOPES,
} from '../../../../server/oauth/scopes.js';
import { getExceptionMessage } from '../../../../utils/getExceptionMessage.js';
import { getHttpStatus } from '../../../../utils/getHttpStatus.js';
import { MAX_PAGE_SIZE, paginate } from '../../../../utils/paginate.js';
import { Provider } from '../../../../utils/provider.js';
import { buildTruncationInfo, TruncationReason } from '../../_lib/truncation.js';
import { resourceAccessChecker } from '../../resourceAccessChecker.js';
import { ConstrainedResult, WebTool } from '../../tool.js';
import {
  buildPublishedDatasourceFlowLineageQuery,
  parsePublishedDatasourceFlowLineageResponse,
  PublishedDatasourceFlowLineage,
} from './datasourceFlowLineageQuery.js';
import { analyzeDatasourceSchedules, DatasourceScheduleAnalysis } from './scheduleSkewAnalyzer.js';

const METADATA_PAGE_SIZE = 100;
const MAX_METADATA_SCAN_PAGES = 5;
const MAX_SCAN_DATASOURCES = METADATA_PAGE_SIZE * MAX_METADATA_SCAN_PAGES;
const MAX_RUN_HISTORY_FLOWS = 40;
const RUN_FETCH_CONCURRENCY = 5;
const LINKED_TASKS_MIN_REST_VERSION = '3.15';
const FLOW_RUNS_MIN_REST_VERSION = '3.10';

const paramsSchema = {
  datasourceLuid: luidSchema
    .optional()
    .describe(
      'LUID of a specific published data source to investigate. Omit to scan the site for published data sources shared across multiple Tableau Prep flows.',
    ),
  minDownstreamFlows: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .default(2)
    .describe(
      'Minimum number of downstream Prep flows consuming a published data source to include in a site-wide scan (default: 2). Ignored when datasourceLuid is provided.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .default(10)
    .describe(
      'Maximum number of shared published data sources to return in a site-wide scan (default: 10, max: 50). Ignored when datasourceLuid is provided.',
    ),
  includeExtractRefreshes: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      'Include extract refresh schedules targeting each published data source (requires tableau:tasks:read; skipped gracefully if unavailable).',
    ),
  includeLinkedTasks: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      'Include Prep Linked Task schedules (requires REST API 3.15+ and tableau:linked_tasks:read; skipped gracefully if unavailable).',
    ),
  includeRecentRuns: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      'Include recent flow run history for upstream writer and downstream consumer flows to detect observed refresh/read interleaving (requires REST API 3.10+ and tableau:flow_runs:read; skipped gracefully if unavailable).',
    ),
  lookbackHours: z
    .number()
    .int()
    .min(1)
    .max(720)
    .optional()
    .default(168)
    .describe(
      'Hours of recent flow run history to inspect when includeRecentRuns is true (default: 168 = 7 days, max: 720 = 30 days).',
    ),
  runLimitPerFlow: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .default(20)
    .describe(
      'Maximum number of recent runs fetched per related flow when includeRecentRuns is true (default: 20, max: 50).',
    ),
};

export type SignalCoverageStatus =
  | 'fetched'
  | 'skipped_by_request'
  | 'skipped_version'
  | 'skipped_bounded_context'
  | 'partial'
  | 'unavailable';

export type ScheduleAuditGap = {
  code:
    | 'METADATA_SCAN_TRUNCATED'
    | 'METADATA_PARTIAL_ERRORS'
    | 'FLOW_TASKS_UNAVAILABLE'
    | 'LINKED_TASKS_UNAVAILABLE'
    | 'LINKED_TASKS_VERSION_UNSUPPORTED'
    | 'EXTRACT_REFRESH_TASKS_UNAVAILABLE'
    | 'FLOW_RUNS_UNAVAILABLE'
    | 'FLOW_RUNS_VERSION_UNSUPPORTED'
    | 'FLOW_RUNS_PARTIAL'
    | 'BOUNDED_CONTEXT_FLOW_FILTER_UNAVAILABLE';
  severity: 'WARNING';
  message: string;
  httpStatus?: string;
};

export type AnalyzeFlowDatasourceSchedulesResult = {
  mode: 'single_datasource' | 'site_scan';
  datasources: DatasourceScheduleAnalysis[];
  mcp: {
    resultInfo: {
      returnedCount: number;
      matchedCount: number;
      scannedDatasourceCount: number;
      truncated: boolean;
      truncationReason?: TruncationReason;
      scanTruncated: boolean;
    };
    coverage: {
      metadataLineage: SignalCoverageStatus;
      flowTasks: SignalCoverageStatus;
      linkedTasks: SignalCoverageStatus;
      extractRefreshTasks: SignalCoverageStatus;
      flowRuns: SignalCoverageStatus;
    };
    gaps: ScheduleAuditGap[];
    visibilityNotes: string[];
  };
};

function hasFlowBoundedContext(boundedContext: BoundedContext): boolean {
  return Boolean(boundedContext.projectIds || boundedContext.tags);
}

function hasDatasourceBoundedContext(boundedContext: BoundedContext): boolean {
  return Boolean(boundedContext.datasourceIds || boundedContext.projectIds || boundedContext.tags);
}

function filterLineageToAllowedFlows(
  lineage: PublishedDatasourceFlowLineage,
  allowedFlowIds: Set<string>,
): PublishedDatasourceFlowLineage {
  const upstreamFlows = lineage.upstreamFlows.filter((f) => allowedFlowIds.has(f.luid));
  const downstreamFlows = lineage.downstreamFlows.filter((f) => allowedFlowIds.has(f.luid));
  return {
    ...lineage,
    upstreamFlows,
    downstreamFlows,
    upstreamFlowsTotalCount: upstreamFlows.length,
    downstreamFlowsTotalCount: downstreamFlows.length,
  };
}

function sortAnalyses(analyses: DatasourceScheduleAnalysis[]): DatasourceScheduleAnalysis[] {
  return [...analyses].sort((a, b) => {
    if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
    if (b.metrics.downstreamConsumerFlowCount !== a.metrics.downstreamConsumerFlowCount) {
      return b.metrics.downstreamConsumerFlowCount - a.metrics.downstreamConsumerFlowCount;
    }
    if (b.metrics.activeRefreshScheduleCount !== a.metrics.activeRefreshScheduleCount) {
      return b.metrics.activeRefreshScheduleCount - a.metrics.activeRefreshScheduleCount;
    }
    return a.datasource.name.localeCompare(b.datasource.name);
  });
}

async function fetchRunsForFlows({
  flowIds,
  runLimitPerFlow,
  fetchOne,
}: {
  flowIds: string[];
  runLimitPerFlow: number;
  fetchOne: (flowId: string) => Promise<FlowRun[]>;
}): Promise<{ runsByFlowId: Map<string, FlowRun[]>; failedFlowIds: string[] }> {
  const runsByFlowId = new Map<string, FlowRun[]>();
  const failedFlowIds: string[] = [];

  for (let i = 0; i < flowIds.length; i += RUN_FETCH_CONCURRENCY) {
    const chunk = flowIds.slice(i, i + RUN_FETCH_CONCURRENCY);
    const settled = await Promise.allSettled(
      chunk.map(async (flowId) => ({
        flowId,
        runs: await fetchOne(flowId),
      })),
    );
    for (let j = 0; j < settled.length; j += 1) {
      const outcome = settled[j];
      const flowId = chunk[j];
      if (outcome.status === 'fulfilled') {
        runsByFlowId.set(flowId, outcome.value.runs.slice(0, runLimitPerFlow));
      } else {
        failedFlowIds.push(flowId);
      }
    }
  }

  return { runsByFlowId, failedFlowIds };
}

export const getAnalyzeFlowDatasourceSchedulesTool = (
  server: WebMcpServer,
): WebTool<typeof paramsSchema> => {
  const config = getConfig();

  const analyzeTool = new WebTool({
    server,
    name: 'analyze-flow-datasource-schedules',
    minRequiredRole: SiteRole.VIEWER,
    disabled: new Provider(async () => !(await isFlowReadToolsEnabled(config))),
    description: `
  Audits published Tableau data sources reused across multiple Tableau Prep flows to diagnose repeated updates, overlapping refresh schedules, and cross-flow timing skew that can cause numeric discrepancies between flows.

  Combines Metadata API published-datasource/flow lineage with scheduled flow run tasks, and optionally Prep Linked Tasks (API 3.15+), extract refresh tasks, and recent flow run history (API 3.10+). Optional signals degrade gracefully and are reported in \`mcp.coverage\` and \`mcp.gaps\`.

  **Modes**
  - **Targeted (\`datasourceLuid\` provided):** inspects one published data source in detail regardless of \`minDownstreamFlows\`.
  - **Site-wide scan (\`datasourceLuid\` omitted):** scans published data sources consumed by at least \`minDownstreamFlows\` Prep flows (default: 2) and returns the highest-risk / most-reused entries up to \`limit\` (default: 10).

  **When to use this vs. other tools**
  - Use this tool to investigate cross-flow numeric drift on a shared published data source or to find shared data sources refreshed by multiple flows/schedules.
  - Use \`list-flow-tasks\` / \`get-flow-task\` for raw schedule listings, or \`list-flow-runs\` / \`get-flow\` for single-flow execution debugging.

  **Response & Reporting**
  Returns \`{ mode, datasources, mcp: { resultInfo, coverage, gaps, visibilityNotes } }\`. Each datasource entry includes \`riskLevel\` (\`high\` | \`medium\` | \`low\` | \`unknown\`), \`riskScore\`, evidence-backed \`findings\` (multi-writer flows, multiple or high-frequency refresh schedules, consumer schedules split across an intermediate refresh, unserialized overlaps, observed run interleaving/concurrency, and writer failures), and per-flow schedules/runs.
  - Non-admin callers only see flow run tasks for flows they own and flow runs for flows they can execute. Flows labeled \`unscheduled_or_hidden\` must not be reported as unscheduled for non-admin callers.
  - Always check \`mcp.coverage\` and \`mcp.gaps\`. \`riskLevel: "unknown"\` or partial coverage never proves numeric consistency across flows.
  `,
    paramsSchema,
    annotations: {
      title: 'Analyze Flow Datasource Schedules',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (
      {
        datasourceLuid,
        minDownstreamFlows,
        limit,
        includeExtractRefreshes,
        includeLinkedTasks,
        includeRecentRuns,
        lookbackHours,
        runLimitPerFlow,
      },
      extra,
    ): Promise<CallToolResult> => {
      const configWithOverrides = await extra.getConfigWithOverrides();

      return await analyzeTool.logAndExecute<AnalyzeFlowDatasourceSchedulesResult>({
        extra,
        args: {
          datasourceLuid,
          minDownstreamFlows,
          limit,
          includeExtractRefreshes,
          includeLinkedTasks,
          includeRecentRuns,
          lookbackHours,
          runLimitPerFlow,
        },
        callback: async () => {
          if (configWithOverrides.disableMetadataApiRequests) {
            return new FeatureDisabledError(
              'Metadata API requests are disabled on this server (DISABLE_METADATA_API_REQUESTS=true), so published data source to Prep flow lineage cannot be queried.',
            ).toErr();
          }

          const boundedContext = configWithOverrides.boundedContext;
          if (datasourceLuid) {
            const access = await resourceAccessChecker.isDatasourceAllowed({
              datasourceLuid,
              extra,
            });
            if (!access.allowed) {
              return new DatasourceNotAllowedError(access.message).toErr();
            }
          }

          const gaps: ScheduleAuditGap[] = [];
          const coverage: AnalyzeFlowDatasourceSchedulesResult['mcp']['coverage'] = {
            metadataLineage: 'fetched',
            flowTasks: 'fetched',
            linkedTasks: includeLinkedTasks ? 'fetched' : 'skipped_by_request',
            extractRefreshTasks: includeExtractRefreshes ? 'fetched' : 'skipped_by_request',
            flowRuns: includeRecentRuns ? 'fetched' : 'skipped_by_request',
          };

          // When a project/tag bounded context is active, resolve allowed flows before joining
          // flow tasks / linked tasks (which carry no project or tag fields). Fail closed if unavailable.
          let allowedFlowIds: Set<string> | undefined;
          if (hasFlowBoundedContext(boundedContext)) {
            try {
              const flows = await useRestApi({
                ...extra,
                jwtScopes: ANALYZE_FLOW_DATASOURCE_SCHEDULES_FLOWS_READ_API_SCOPES,
                callback: async (restApi) =>
                  await paginate({
                    pageConfig: { pageSize: MAX_PAGE_SIZE, limit: MAX_SCAN_DATASOURCES },
                    getDataFn: async (pageConfig) => {
                      const { pagination, flows: pageFlows } =
                        await restApi.flowsMethods.queryFlowsForSite({
                          siteId: restApi.siteId,
                          pageSize: pageConfig.pageSize,
                          pageNumber: pageConfig.pageNumber,
                        });
                      return { pagination, data: pageFlows };
                    },
                  }),
              });
              allowedFlowIds = new Set(
                flows
                  .filter((flow) => {
                    if (
                      boundedContext.projectIds &&
                      (!flow.project?.id || !boundedContext.projectIds.has(flow.project.id))
                    ) {
                      return false;
                    }
                    if (boundedContext.tags) {
                      const flowTags = flow.tags?.tag?.map((t) => t.label) ?? [];
                      if (!flowTags.some((t) => boundedContext.tags?.has(t))) {
                        return false;
                      }
                    }
                    return true;
                  })
                  .map((flow) => flow.id),
              );
            } catch (error) {
              gaps.push({
                code: 'BOUNDED_CONTEXT_FLOW_FILTER_UNAVAILABLE',
                severity: 'WARNING',
                message: `Could not verify allowed flows under the active project/tag bounded context (${getExceptionMessage(error)}); flow tasks and linked tasks were withheld (fail-closed).`,
                httpStatus: error instanceof Error ? getHttpStatus(error) || undefined : undefined,
              });
            }
          }

          // 1. Core session: optional bounded-context datasource allow-list + Metadata API lineage + Flow Run Tasks.
          const collectedLineage: PublishedDatasourceFlowLineage[] = [];
          let scannedDatasourceCount = 0;
          let scanTruncated = false;
          let flowTasks: FlowRunTask[] = [];
          const graphqlErrorMessages: string[] = [];

          await useRestApi({
            ...extra,
            jwtScopes: ANALYZE_FLOW_DATASOURCE_SCHEDULES_BASE_API_SCOPES,
            callback: async (restApi) => {
              let allowedDatasourceLuids: string[] | undefined;
              if (!datasourceLuid && hasDatasourceBoundedContext(boundedContext)) {
                if (boundedContext.projectIds || boundedContext.tags) {
                  const allDatasources = await paginate({
                    pageConfig: { pageSize: MAX_PAGE_SIZE, limit: MAX_SCAN_DATASOURCES },
                    getDataFn: async (pageConfig) => {
                      const { pagination, datasources } =
                        await restApi.datasourcesMethods.listDatasources({
                          siteId: restApi.siteId,
                          filter: '',
                          pageSize: pageConfig.pageSize,
                          pageNumber: pageConfig.pageNumber,
                        });
                      return { pagination, data: datasources };
                    },
                  });
                  if (allDatasources.length >= MAX_SCAN_DATASOURCES) {
                    scanTruncated = true;
                  }
                  allowedDatasourceLuids = allDatasources
                    .filter((ds) => {
                      if (
                        boundedContext.datasourceIds &&
                        !boundedContext.datasourceIds.has(ds.id)
                      ) {
                        return false;
                      }
                      if (
                        boundedContext.projectIds &&
                        (!ds.project?.id || !boundedContext.projectIds.has(ds.project.id))
                      ) {
                        return false;
                      }
                      if (boundedContext.tags) {
                        const dsTags = ds.tags?.tag?.map((t) => t.label) ?? [];
                        if (!dsTags.some((t) => boundedContext.tags?.has(t))) {
                          return false;
                        }
                      }
                      return true;
                    })
                    .map((ds) => ds.id);
                } else if (boundedContext.datasourceIds) {
                  allowedDatasourceLuids = [...boundedContext.datasourceIds];
                }
              }

              if (
                !datasourceLuid &&
                allowedDatasourceLuids !== undefined &&
                allowedDatasourceLuids.length === 0
              ) {
                return;
              }

              if (datasourceLuid) {
                const query = buildPublishedDatasourceFlowLineageQuery({
                  datasourceLuids: [datasourceLuid],
                  first: 1,
                });
                const page = parsePublishedDatasourceFlowLineageResponse(
                  await restApi.metadataMethods.graphql(query),
                );
                graphqlErrorMessages.push(...page.graphqlErrors);
                scannedDatasourceCount = page.datasources.length;
                collectedLineage.push(...page.datasources);
              } else {
                let after: string | undefined;
                let pagesFetched = 0;
                let hasMore = true;

                while (hasMore && pagesFetched < MAX_METADATA_SCAN_PAGES) {
                  const query = buildPublishedDatasourceFlowLineageQuery({
                    datasourceLuids: allowedDatasourceLuids,
                    first: METADATA_PAGE_SIZE,
                    after,
                  });
                  const page = parsePublishedDatasourceFlowLineageResponse(
                    await restApi.metadataMethods.graphql(query),
                  );
                  graphqlErrorMessages.push(...page.graphqlErrors);
                  pagesFetched += 1;
                  scannedDatasourceCount += page.datasources.length;
                  collectedLineage.push(...page.datasources);

                  if (page.hasNextPage && page.endCursor) {
                    after = page.endCursor;
                  } else {
                    hasMore = false;
                  }
                }

                if (hasMore) {
                  scanTruncated = true;
                }
              }

              if (hasFlowBoundedContext(boundedContext) && !allowedFlowIds) {
                coverage.flowTasks = 'skipped_bounded_context';
              } else {
                try {
                  const fetchedTasks = await restApi.tasksMethods.getFlowRunTasks({
                    siteId: restApi.siteId,
                  });
                  flowTasks = allowedFlowIds
                    ? fetchedTasks.filter((t) => !!t.flow?.id && allowedFlowIds.has(t.flow.id))
                    : fetchedTasks;
                } catch (error) {
                  coverage.flowTasks = 'unavailable';
                  gaps.push({
                    code: 'FLOW_TASKS_UNAVAILABLE',
                    severity: 'WARNING',
                    message: `Failed to fetch scheduled flow run tasks: ${getExceptionMessage(error)}`,
                    httpStatus:
                      error instanceof Error ? getHttpStatus(error) || undefined : undefined,
                  });
                }
              }
            },
          });

          if (graphqlErrorMessages.length > 0) {
            coverage.metadataLineage = 'partial';
            gaps.push({
              code: 'METADATA_PARTIAL_ERRORS',
              severity: 'WARNING',
              message: `Metadata API returned partial GraphQL error(s): ${graphqlErrorMessages.slice(0, 3).join('; ')}`,
            });
          }

          if (scanTruncated) {
            gaps.push({
              code: 'METADATA_SCAN_TRUNCATED',
              severity: 'WARNING',
              message: `Site scan reached the ${MAX_SCAN_DATASOURCES}-datasource safety cap; additional published data sources on the site were not scanned. Pass datasourceLuid to inspect a specific data source.`,
            });
          }

          // Apply flow-level bounded context filtering if active.
          const scopedLineage = collectedLineage.map((entry) => {
            if (!hasFlowBoundedContext(boundedContext)) return entry;
            if (!allowedFlowIds) {
              return {
                ...entry,
                upstreamFlows: [],
                downstreamFlows: [],
                upstreamFlowsTotalCount: 0,
                downstreamFlowsTotalCount: 0,
              };
            }
            return filterLineageToAllowedFlows(entry, allowedFlowIds);
          });

          const candidateLineage = datasourceLuid
            ? scopedLineage
            : scopedLineage.filter((entry) => entry.downstreamFlows.length >= minDownstreamFlows);

          // Short-circuit optional sidecar fetches when no matching datasources exist.
          if (candidateLineage.length === 0) {
            return new Ok({
              mode: datasourceLuid ? 'single_datasource' : 'site_scan',
              datasources: [],
              mcp: {
                resultInfo: {
                  returnedCount: 0,
                  matchedCount: 0,
                  scannedDatasourceCount,
                  truncated: false,
                  scanTruncated,
                },
                coverage,
                gaps,
                visibilityNotes: buildVisibilityNotes(),
              },
            } satisfies AnalyzeFlowDatasourceSchedulesResult);
          }

          // 2. Optional session: Linked Tasks (REST API 3.15+, tableau:linked_tasks:read).
          let linkedTasks: LinkedTask[] = [];
          if (includeLinkedTasks) {
            if (hasFlowBoundedContext(boundedContext) && !allowedFlowIds) {
              coverage.linkedTasks = 'skipped_bounded_context';
            } else if (!RestApi.versionIsAtLeast(LINKED_TASKS_MIN_REST_VERSION)) {
              coverage.linkedTasks = 'skipped_version';
              gaps.push({
                code: 'LINKED_TASKS_VERSION_UNSUPPORTED',
                severity: 'WARNING',
                message: `Prep Linked Tasks require Tableau REST API version ${LINKED_TASKS_MIN_REST_VERSION} or later; linked-task serialization could not be checked.`,
              });
            } else {
              try {
                const fetched = await useRestApi({
                  ...extra,
                  jwtScopes: ANALYZE_FLOW_DATASOURCE_SCHEDULES_LINKED_TASKS_API_SCOPES,
                  callback: async (restApi) =>
                    await restApi.tasksMethods.getLinkedTasks({ siteId: restApi.siteId }),
                });
                linkedTasks = allowedFlowIds
                  ? fetched
                      .map((lt) => ({
                        ...lt,
                        steps: lt.steps.filter((s) => {
                          const id = s.flow?.id ?? s.flowRunTask?.flow?.id;
                          return !!id && allowedFlowIds.has(id);
                        }),
                      }))
                      .filter((lt) => lt.steps.length > 0)
                  : fetched;
              } catch (error) {
                coverage.linkedTasks = 'unavailable';
                gaps.push({
                  code: 'LINKED_TASKS_UNAVAILABLE',
                  severity: 'WARNING',
                  message: `Linked task schedules were unavailable (may require Data Management license or tableau:linked_tasks:read scope): ${getExceptionMessage(error)}`,
                  httpStatus:
                    error instanceof Error ? getHttpStatus(error) || undefined : undefined,
                });
              }
            }
          }

          // 3. Optional session: Extract Refresh Tasks (tableau:tasks:read).
          let extractRefreshTasks: ExtractRefreshTask[] = [];
          if (includeExtractRefreshes) {
            try {
              const fetched = await useRestApi({
                ...extra,
                jwtScopes: ANALYZE_FLOW_DATASOURCE_SCHEDULES_EXTRACT_TASKS_API_SCOPES,
                callback: async (restApi) =>
                  await restApi.tasksMethods.listExtractRefreshTasks({ siteId: restApi.siteId }),
              });
              const candidateLuidSet = new Set(candidateLineage.map((d) => d.luid));
              extractRefreshTasks = fetched.filter(
                (t) => !!t.datasource?.id && candidateLuidSet.has(t.datasource.id),
              );
            } catch (error) {
              coverage.extractRefreshTasks = 'unavailable';
              gaps.push({
                code: 'EXTRACT_REFRESH_TASKS_UNAVAILABLE',
                severity: 'WARNING',
                message: `Extract refresh tasks were unavailable (may require tableau:tasks:read scope or site-administrator visibility): ${getExceptionMessage(error)}`,
                httpStatus: error instanceof Error ? getHttpStatus(error) || undefined : undefined,
              });
            }
          }

          // Determine the effective result cap before fetching per-flow run history.
          const maxResultLimit = configWithOverrides.getMaxResultLimit(analyzeTool.name);
          const effectiveLimit = datasourceLuid
            ? 1
            : Math.min(limit, maxResultLimit ?? Number.MAX_SAFE_INTEGER);

          const hasScheduleVisibilityGaps =
            coverage.flowTasks !== 'fetched' ||
            (includeLinkedTasks && coverage.linkedTasks !== 'fetched') ||
            (includeExtractRefreshes && coverage.extractRefreshTasks !== 'fetched');

          // Preliminary schedule-only pass to select top `effectiveLimit` datasources in site_scan mode
          // so per-flow run history only queries flows for the returned datasources.
          const nowMs = Date.now();
          const preliminary = sortAnalyses(
            candidateLineage.map((lineage) =>
              analyzeDatasourceSchedules({
                lineage,
                flowTasks,
                linkedTasks,
                extractRefreshTasks,
                nowMs,
                hasScheduleVisibilityGaps,
                lookbackHours,
              }),
            ),
          );
          const selectedLuids = new Set(
            preliminary.slice(0, effectiveLimit).map((item) => item.datasource.luid),
          );
          const selectedLineage = candidateLineage.filter((d) => selectedLuids.has(d.luid));

          // 4. Optional session: Recent Flow Runs (REST API 3.10+, tableau:flow_runs:read).
          let runsByFlowId: Map<string, FlowRun[]> | undefined;
          if (includeRecentRuns) {
            if (hasFlowBoundedContext(boundedContext) && !allowedFlowIds) {
              coverage.flowRuns = 'skipped_bounded_context';
            } else if (!RestApi.versionIsAtLeast(FLOW_RUNS_MIN_REST_VERSION)) {
              coverage.flowRuns = 'skipped_version';
              gaps.push({
                code: 'FLOW_RUNS_VERSION_UNSUPPORTED',
                severity: 'WARNING',
                message: `Flow run history requires Tableau REST API version ${FLOW_RUNS_MIN_REST_VERSION} or later; observed interleaving could not be checked.`,
              });
            } else {
              const uniqueFlowIds = [
                ...new Set(
                  selectedLineage.flatMap((d) => [
                    ...d.upstreamFlows.map((f) => f.luid),
                    ...d.downstreamFlows.map((f) => f.luid),
                  ]),
                ),
              ];
              const flowsToFetch = uniqueFlowIds.slice(0, MAX_RUN_HISTORY_FLOWS);
              const skippedFlowCount = uniqueFlowIds.length - flowsToFetch.length;

              if (flowsToFetch.length > 0) {
                const cutoffIso = new Date(nowMs - lookbackHours * 3_600_000)
                  .toISOString()
                  .replace(/\.\d{3}Z$/, 'Z');
                try {
                  const outcome = await useRestApi({
                    ...extra,
                    jwtScopes: ANALYZE_FLOW_DATASOURCE_SCHEDULES_RUNS_API_SCOPES,
                    callback: async (restApi) =>
                      await fetchRunsForFlows({
                        flowIds: flowsToFetch,
                        runLimitPerFlow,
                        fetchOne: async (flowId) =>
                          await restApi.flowsMethods.getFlowRuns({
                            siteId: restApi.siteId,
                            filter: `flowId:eq:${flowId},startedAt:gte:${cutoffIso}`,
                            sort: 'startedAt:desc',
                            pageSize: runLimitPerFlow,
                          }),
                      }),
                  });

                  if (outcome.runsByFlowId.size === 0 && outcome.failedFlowIds.length > 0) {
                    coverage.flowRuns = 'unavailable';
                    gaps.push({
                      code: 'FLOW_RUNS_UNAVAILABLE',
                      severity: 'WARNING',
                      message: `Failed to fetch recent flow runs for ${outcome.failedFlowIds.length} related flow(s).`,
                    });
                  } else {
                    runsByFlowId = outcome.runsByFlowId;
                    if (outcome.failedFlowIds.length > 0 || skippedFlowCount > 0) {
                      coverage.flowRuns = 'partial';
                      gaps.push({
                        code: 'FLOW_RUNS_PARTIAL',
                        severity: 'WARNING',
                        message: [
                          ...(outcome.failedFlowIds.length > 0
                            ? [
                                `Flow run history could not be fetched for ${outcome.failedFlowIds.length} of ${flowsToFetch.length} related flow(s).`,
                              ]
                            : []),
                          ...(skippedFlowCount > 0
                            ? [
                                `Skipped run history for ${skippedFlowCount} additional related flow(s) beyond the ${MAX_RUN_HISTORY_FLOWS}-flow per-call cap.`,
                              ]
                            : []),
                        ].join(' '),
                      });
                    }
                  }
                } catch (error) {
                  coverage.flowRuns = 'unavailable';
                  gaps.push({
                    code: 'FLOW_RUNS_UNAVAILABLE',
                    severity: 'WARNING',
                    message: `Recent flow runs were unavailable (may require tableau:flow_runs:read scope or Execute permission on the flows): ${getExceptionMessage(error)}`,
                    httpStatus:
                      error instanceof Error ? getHttpStatus(error) || undefined : undefined,
                  });
                }
              }
            }
          }

          const hasAnyVisibilityGaps =
            hasScheduleVisibilityGaps || (includeRecentRuns && coverage.flowRuns !== 'fetched');

          const finalAnalyses = sortAnalyses(
            selectedLineage.map((lineage) =>
              analyzeDatasourceSchedules({
                lineage,
                flowTasks,
                linkedTasks,
                extractRefreshTasks,
                runsByFlowId,
                nowMs,
                hasScheduleVisibilityGaps: hasAnyVisibilityGaps,
                lookbackHours,
              }),
            ),
          );

          const matchedCount = candidateLineage.length;
          const { truncated, truncationReason } = datasourceLuid
            ? { truncated: false, truncationReason: undefined }
            : buildTruncationInfo({
                truncatedByLimit: matchedCount > finalAnalyses.length,
                maxResultLimit,
                llmLimit: limit,
                effectiveLimit,
              });

          return new Ok({
            mode: datasourceLuid ? 'single_datasource' : 'site_scan',
            datasources: finalAnalyses,
            mcp: {
              resultInfo: {
                returnedCount: finalAnalyses.length,
                matchedCount,
                scannedDatasourceCount,
                truncated,
                ...(truncationReason && { truncationReason }),
                scanTruncated,
              },
              coverage,
              gaps,
              visibilityNotes: buildVisibilityNotes(),
            },
          } satisfies AnalyzeFlowDatasourceSchedulesResult);
        },
        constrainSuccessResult: (result) => constrainAnalyzeResult(result, datasourceLuid),
      });
    },
  });

  return analyzeTool;
};

function buildVisibilityNotes(): string[] {
  return [
    'Non-admin callers only see flow run tasks for flows they own and flow runs for flows they have Execute permission on; flows marked "unscheduled_or_hidden" may still have schedules owned by other users.',
    'Absence of findings under partial coverage or non-admin visibility does not prove that downstream flows read identical snapshots.',
  ];
}

export function constrainAnalyzeResult(
  result: AnalyzeFlowDatasourceSchedulesResult,
  datasourceLuid?: string,
): ConstrainedResult<AnalyzeFlowDatasourceSchedulesResult> {
  if (result.datasources.length === 0) {
    if (datasourceLuid) {
      return {
        type: 'empty',
        message: `Published data source with LUID ${datasourceLuid} was not found in the Metadata API catalog, or you do not have permission to view it.`,
      };
    }
    return {
      type: 'empty',
      message:
        'No published data sources matching the minimum downstream Prep flow threshold were found within the scanned catalog.',
    };
  }

  return {
    type: 'success',
    result,
  };
}

export const exportedForTesting = {
  analyzeFlowDatasourceSchedulesParamsSchema: paramsSchema,
};
