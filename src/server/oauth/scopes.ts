/**
 * OAuth Scope Definitions and Utilities
 *
 * Defines MCP scopes for Tableau MCP server and provides utilities
 * for scope validation and management.
 */

import { getConfig } from '../../config.js';
import { isAdminToolsEnabled } from '../../features/adminTools.js';
import { isAuthoringAllowedForClient } from '../../features/authoringAccess.js';
import { isFlowReadToolsEnabled, isFlowWriteToolsEnabled } from '../../features/flowTools.js';
import { getFeatureGate } from '../../features/init.js';
import {
  isKnowledgeToolsEnabled,
  isKnowledgeWriteToolsEnabled,
} from '../../features/knowledgeTools.js';
import { isMcpWildcardScopeEnabled } from '../../features/mcpWildcardScope.js';
import { isScopeGroupingsEnabled } from '../../features/scopeGroupings.js';
import { isTableauAgentToolsEnabled } from '../../features/tableauAgentTools.js';
import { getTableauServerInfo } from '../../getTableauServerInfo.js';
import { REGISTRATION_CONDITION_API_SCOPES } from '../../tools/web/registrationConditions.js';
import { isDataAppVersionSupported } from '../../tools/web/scaffoldDataApp/dataAppVersion.js';
import type { WebToolName } from '../../tools/web/toolName.js';
import { GROUP_SCOPES } from './groupScopes.js';

/**
 * MCP Scopes supported by the Tableau MCP server
 *
 * These scopes represent permissions that clients can request
 * when authenticating with the MCP server.
 */
export type McpScope =
  | 'tableau:mcp:content:read'
  | 'tableau:mcp:datasource:read'
  | 'tableau:mcp:datasource:create'
  | 'tableau:mcp:workbook:read'
  | 'tableau:mcp:workbook:create'
  | 'tableau:mcp:view:read'
  | 'tableau:mcp:view:download'
  | 'tableau:mcp:flow:read'
  | 'tableau:mcp:flow:run'
  | 'tableau:mcp:flow:cancel'
  | 'tableau:mcp:pulse:read'
  | 'tableau:mcp:insight:create'
  | 'tableau:mcp:tasks:read'
  | 'tableau:mcp:tasks:write'
  | 'tableau:mcp:jobs:read'
  | 'tableau:mcp:content:delete'
  | 'tableau:mcp:users:read'
  | 'tableau:mcp:users:write'
  | 'tableau:mcp:workbook:write'
  | 'tableau:mcp:knowledge:read'
  | 'tableau:mcp:knowledge:write'
  | 'tableau:mcp:tableau_agent:ask';

export type TableauApiScope =
  | 'tableau:content:read'
  | 'tableau:projects:read'
  | 'tableau:viz_data_service:read'
  | 'tableau:views:download'
  | 'tableau:views:embed'
  | 'tableau:views:embed_authoring'
  | 'tableau:flows:read'
  | 'tableau:flows:download'
  | 'tableau:flows:run'
  | 'tableau:flow_connections:read'
  | 'tableau:flow_runs:read'
  | 'tableau:flow_runs:update'
  | 'tableau:flow_tasks:run'
  | 'tableau:insight_definitions_metrics:read'
  | 'tableau:insight_metrics:read'
  | 'tableau:metric_subscriptions:read'
  | 'tableau:insights:read'
  | 'tableau:entitlements:read'
  | 'tableau:insight_brief:create'
  | 'tableau:mcp_site_settings:read'
  | 'tableau:tasks:read'
  | 'tableau:tasks:delete'
  | 'tableau:tasks:update'
  | 'tableau:workbook_tags:update'
  | 'tableau:workbook_tags:delete'
  | 'tableau:workbooks:download'
  | 'tableau:workbooks:delete'
  | 'tableau:workbooks:create'
  | 'tableau:file_uploads:create'
  | 'tableau:datasource_tags:update'
  | 'tableau:datasource_tags:delete'
  | 'tableau:datasources:delete'
  | 'tableau:datasources:create'
  | 'tableau:jobs:read'
  | 'tableau:flow_tasks:read'
  // Documented on Get Linked Tasks / Get Linked Task (API 3.27+, Cloud Dec 2025 / Server 2025.3).
  | 'tableau:linked_tasks:read'
  | 'tableau:users:read'
  | 'tableau:users:update'
  | 'tableau:workbooks:update'
  | 'tableau:knowledge:read'
  | 'tableau:knowledge:write'
  | 'tableau:permissions:read'
  | 'tableau:packages:read';

/**
 * Default scopes supported by the MCP server
 *
 * This list can be configured via environment variable or config file.
 */
export const DEFAULT_SCOPES_SUPPORTED: ReadonlyArray<McpScope> = [
  'tableau:mcp:datasource:read',
  'tableau:mcp:datasource:create',
  'tableau:mcp:tasks:read',
  'tableau:mcp:tasks:write',
  'tableau:mcp:jobs:read',
  'tableau:mcp:users:read',
  'tableau:mcp:workbook:read',
  'tableau:mcp:workbook:create',
  'tableau:mcp:content:read',
  'tableau:mcp:content:delete',
  'tableau:mcp:users:write',
  'tableau:mcp:workbook:write',
  'tableau:mcp:view:read',
  'tableau:mcp:view:download',
  'tableau:mcp:flow:read',
  'tableau:mcp:pulse:read',
  'tableau:mcp:insight:create',
  'tableau:mcp:knowledge:read',
  'tableau:mcp:knowledge:write',
];

export const RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:content:read',
  'tableau:mcp_site_settings:read',
];

/**
 * Scopes the resource access checker needs to fetch a *flow* for a
 * bounded-context check. Flows are gated by `tableau:flows:read` (NOT
 * `tableau:content:read`, which covers workbooks/datasources/views), so this
 * is intentionally kept separate from RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES
 * to avoid forcing the flow scope onto every other resource check (which would
 * break those checks for connected apps that do not grant `tableau:flows:read`).
 */
export const RESOURCE_ACCESS_CHECKER_FLOW_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:flows:read',
  'tableau:mcp_site_settings:read',
];

/**
 * Tableau API scopes for the `get-flow` tool, defined here so the tool composes
 * its per-call scope set from named constants instead of scattering scope
 * string literals across the codebase.
 *
 * `get-flow` requests the *minimum* scopes needed for each call rather than the
 * full superset: Tableau Connected Apps reject a JWT mint that asks for an
 * un-granted scope, so a metadata-only deployment (a connected app granting
 * only `tableau:flows:read`) must be able to call `get-flow` without the
 * sidecar scopes. `GET_FLOW_BASE_API_SCOPES` is always required; the
 * connections / runs scopes are added only when the caller opts into that
 * sidecar.
 *
 * The maximum set (`toolScopeMap['get-flow'].api`, used for the MCP-layer OAuth
 * gate) is composed from these same constants, so there is a single source of
 * truth for the get-flow scope surface.
 */
export const GET_FLOW_BASE_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:flows:read',
  'tableau:mcp_site_settings:read',
];
export const GET_FLOW_CONNECTIONS_API_SCOPE: TableauApiScope = 'tableau:flow_connections:read';
export const GET_FLOW_RUNS_API_SCOPE: TableauApiScope = 'tableau:flow_runs:read';

/**
 * Per-call scopes for `list-flow-runs`. The run fetch is the primary result and
 * must not request the optional Query Flow scope used only to build a
 * best-effort failure-insight link. The static tool scope map remains the
 * maximum surface and is composed from these constants.
 */
export const LIST_FLOW_RUNS_PRIMARY_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:flow_runs:read',
  'tableau:mcp_site_settings:read',
];
export const LIST_FLOW_RUNS_FAILURE_INSIGHT_API_SCOPE: TableauApiScope = 'tableau:flows:read';

/**
 * Minimum scopes needed by `describe-flow`. This is also the tool's complete
 * static scope surface, so both runtime JWT minting and OAuth discovery share
 * one source of truth.
 */
export const DESCRIBE_FLOW_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:flows:read',
  'tableau:flows:download',
  'tableau:mcp_site_settings:read',
];

/**
 * Per-call scopes for `analyze-flow-datasource-schedules`.
 *
 * The core call reads Metadata API lineage (`tableau:content:read`) and flow
 * run tasks (`tableau:flow_tasks:read`). Linked tasks, extract refresh tasks,
 * flow runs, and flow metadata (used for project/tag bounded-context filtering)
 * run in separate optional sessions so deployments without those grants still
 * register and execute the core schedule audit with explicit coverage gaps.
 */
export const ANALYZE_FLOW_DATASOURCE_SCHEDULES_BASE_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:content:read',
  'tableau:flow_tasks:read',
  'tableau:mcp_site_settings:read',
];
export const ANALYZE_FLOW_DATASOURCE_SCHEDULES_LINKED_TASKS_API_SCOPES: ReadonlyArray<TableauApiScope> =
  ['tableau:linked_tasks:read', 'tableau:mcp_site_settings:read'];
export const ANALYZE_FLOW_DATASOURCE_SCHEDULES_EXTRACT_TASKS_API_SCOPES: ReadonlyArray<TableauApiScope> =
  ['tableau:tasks:read', 'tableau:mcp_site_settings:read'];
export const ANALYZE_FLOW_DATASOURCE_SCHEDULES_RUNS_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:flow_runs:read',
  'tableau:mcp_site_settings:read',
];
export const ANALYZE_FLOW_DATASOURCE_SCHEDULES_FLOWS_READ_API_SCOPES: ReadonlyArray<TableauApiScope> =
  ['tableau:flows:read', 'tableau:mcp_site_settings:read'];

/**
 * Tableau API scopes required by `scaffold-data-app`. The tool reads the site's external
 * allowed-origins allow-list from the experimental packages endpoint to enrich its output.
 */
export const SCAFFOLD_DATA_APP_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:packages:read',
];

/**
 * Tableau API scopes required by the `publish-workbook` tool. Unlike `get-flow`, this tool does
 * NOT narrow its base JWT scopes per call — it always requests this set via `tool.requiredApiScopes`
 * (see publishWorkbook.ts). Accepted tradeoff: a direct-trust/UAT Connected App must grant
 * `tableau:projects:read` for the Personal Space lookup before ANY publish-workbook call succeeds,
 * not just personal-space ones —
 * simplicity over narrowing the blast radius.
 *
 * The optional permissions read uses a separate REST session so a missing permissions scope
 * cannot prevent publishing. Its scope is advertised when publishing is enabled and optional
 * scopes are requested.
 */
export const PUBLISH_WORKBOOK_API_SCOPES: ReadonlyArray<TableauApiScope> = [
  'tableau:workbooks:create',
  'tableau:file_uploads:create',
  'tableau:projects:read',
  'tableau:mcp_site_settings:read',
];

export const PUBLISH_WORKBOOK_PERMISSIONS_API_SCOPE: TableauApiScope = 'tableau:permissions:read';

/**
 * Optional scope publish-workbook uses before an overwrite to check whether the existing workbook
 * embeds credentials for published data sources. Without it, such an overwrite asks the caller to
 * set embedPublishedDataSourceCredentials explicitly.
 */
export const PUBLISH_WORKBOOK_OVERWRITE_CHECK_API_SCOPE: TableauApiScope = 'tableau:content:read';

/**
 * Reading the per-site MCP security layer requires this Tableau API scope. It is mandatory when
 * MCP site settings are enabled and API scopes are enforced and advertised
 * (see isSiteSettingsScopeRequired).
 */
export const MCP_SITE_SETTINGS_READ_SCOPE: TableauApiScope = 'tableau:mcp_site_settings:read';

const MCP_SCOPE_PREFIX = 'tableau:mcp:';

/**
 * Grants every MCP scope the server supports. Advertised in place of the explicit MCP scopes so the
 * list clients request stays short. It never grants Tableau API scopes.
 */
export const MCP_WILDCARD_SCOPE = `${MCP_SCOPE_PREFIX}*`;

export function isMcpScope(scope: string): boolean {
  return scope.startsWith(MCP_SCOPE_PREFIX);
}

export type ScopeGrantOptIns = { wildcard: boolean; groupings: boolean };

/**
 * Whether `grantedScopes` grant a scope: explicitly, for an MCP scope through
 * {@link MCP_WILDCARD_SCOPE} when `wildcard` is on, or through a group scope when `groupings` is on.
 * Takes the opt-ins instead of reading them so it stays synchronous; {@link getScopeGrantChecker}
 * reads them once per grant.
 */
export function isScopeGranted(
  scope: string,
  grantedScopes: ReadonlyArray<string>,
  { wildcard, groupings }: ScopeGrantOptIns,
): boolean {
  return (
    grantedScopes.includes(scope) ||
    (wildcard && isMcpScope(scope) && grantedScopes.includes(MCP_WILDCARD_SCOPE)) ||
    (groupings && isScopeGrantedByGroup(scope, grantedScopes))
  );
}

/**
 * Lists {@link MCP_WILDCARD_SCOPE} in place of the MCP scopes when `scopes` grant every supported MCP
 * scope, so a scope challenge never spells out the full MCP list.
 */
export function collapseMcpScopes(
  scopes: ReadonlyArray<string>,
  supportedMcpScopes: ReadonlyArray<string>,
): string[] {
  const grantsAllMcpScopes =
    supportedMcpScopes.length > 0 &&
    supportedMcpScopes.every((scope) =>
      isScopeGranted(scope, scopes, { wildcard: true, groupings: false }),
    );
  return grantsAllMcpScopes
    ? [MCP_WILDCARD_SCOPE, ...scopes.filter((scope) => !isMcpScope(scope))]
    : [...scopes];
}

function isGroupScope(scope: string): boolean {
  return Object.hasOwn(GROUP_SCOPES, scope);
}

function isScopeGrantedByGroup(scope: string, grantedScopes: ReadonlyArray<string>): boolean {
  return grantedScopes.some(
    (granted) => isGroupScope(granted) && GROUP_SCOPES[granted].includes(scope),
  );
}

/**
 * Lists a group scope instead of its members wherever two or more of them appear, and drops members
 * a listed group already covers. A lone member stays as it is.
 */
export function collapseGroupScopes(scopes: ReadonlyArray<string>): string[] {
  let collapsed = [...scopes];
  // Overlapping groups may collapse differently by order, but the granted access never shrinks.
  for (const [group, members] of Object.entries(GROUP_SCOPES)) {
    const isMember = (scope: string): boolean => members.includes(scope);
    const hasGroup = collapsed.includes(group);
    if (!hasGroup && collapsed.filter(isMember).length < 2) {
      continue;
    }

    collapsed = collapsed.filter((scope) => !isMember(scope));
    if (!hasGroup) {
      collapsed.push(group);
    }
  }

  return collapsed;
}

/**
 * {@link isScopeGranted} for `grantedScopes` with the wildcard and scope-groupings opt-ins read once,
 * so checking many scopes doesn't query the feature gate for each.
 */
export async function getScopeGrantChecker(
  grantedScopes: ReadonlyArray<string>,
): Promise<(scope: string) => boolean> {
  const optIns: ScopeGrantOptIns = {
    wildcard: await isMcpWildcardScopeEnabled(),
    groupings: await isScopeGroupingsEnabled(getConfig()),
  };
  return (scope) => isScopeGranted(scope, grantedScopes, optIns);
}

/**
 * Validates that a scope string is a valid MCP scope
 */
export async function isValidScope(scope: string, clientId?: string): Promise<boolean> {
  return (await getSupportedMcpScopes(clientId)).some((supported) => supported === scope);
}

const toolScopeMap: Record<
  WebToolName,
  {
    mcp: ReadonlyArray<McpScope>;
    api: ReadonlySet<TableauApiScope>;
    // Checking registration conditions for a tool involves calling REST APIs.
    // Each condition check has its own set of scopes used. Each tool needs to provide
    // the set of scopes used to check all conditions it requires.
    conditionApiScopes?: ReadonlySet<TableauApiScope>;
    // Scopes a tool may use that are not essential for the tool's usability.
    // A missing optional scope must not keep the tool from being registered.
    optionalApiScopes?: ReadonlySet<TableauApiScope>;
  }
> = {
  'list-datasources': {
    mcp: ['tableau:mcp:datasource:read'],
    api: new Set(['tableau:content:read', 'tableau:mcp_site_settings:read']),
  },
  'list-extract-refresh-tasks': {
    mcp: ['tableau:mcp:tasks:read'],
    api: new Set(['tableau:tasks:read', 'tableau:users:read', 'tableau:mcp_site_settings:read']),
  },
  // tasks:read: the signed confirmation / app-approval token's pre-state is a hash of the task's
  // CURRENT schedule, read via Get Extract Refresh Tasks on both preview and confirm
  // (resolveExtractRefreshTaskTarget, includeScheduleState).
  'update-cloud-extract-refresh-task': {
    mcp: ['tableau:mcp:tasks:write'],
    api: new Set(['tableau:tasks:update', 'tableau:tasks:read', 'tableau:users:read']),
  },
  // Admin-only, app-only confirm step for update-cloud-extract-refresh-task (MCP-Apps HITL). Invoked
  // ONLY by a human gesture in the rendered iframe (visibility:['app']), never the model. Applies the
  // schedule change (tasks:update); re-reads the task's current schedule for the approval token's
  // pre-state (tasks:read); adminGate.assertAdmin → GET /sites/{siteId}/users/{userId} → users:read.
  'confirm-update-cloud-extract-refresh-task': {
    mcp: ['tableau:mcp:tasks:write'],
    api: new Set(['tableau:tasks:update', 'tableau:tasks:read', 'tableau:users:read']),
  },
  'list-jobs': {
    mcp: ['tableau:mcp:jobs:read'],
    api: new Set(['tableau:jobs:read', 'tableau:users:read']),
  },
  'query-knowledge-context': {
    mcp: ['tableau:mcp:knowledge:read'],
    api: new Set(['tableau:knowledge:read', 'tableau:mcp_site_settings:read']),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresKnowledge),
  },
  'inspect-knowledge-context': {
    mcp: ['tableau:mcp:knowledge:read'],
    api: new Set(['tableau:knowledge:read', 'tableau:mcp_site_settings:read']),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresKnowledge),
  },
  // The duplicate check on create and the existence check on delete read before writing.
  'manage-knowledge-context': {
    mcp: ['tableau:mcp:knowledge:write'],
    api: new Set(['tableau:knowledge:write', 'tableau:knowledge:read']),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresKnowledge),
  },
  'list-users': {
    mcp: ['tableau:mcp:users:read'],
    api: new Set(['tableau:users:read', 'tableau:mcp_site_settings:read']),
  },
  'update-user': {
    mcp: ['tableau:mcp:users:write'],
    api: new Set(['tableau:users:update', 'tableau:users:read']),
  },
  'list-workbooks': {
    mcp: ['tableau:mcp:workbook:read'],
    api: new Set(['tableau:content:read', 'tableau:mcp_site_settings:read']),
  },
  'request-workbook-upload': {
    mcp: ['tableau:mcp:workbook:create'],
    api: new Set([]),
  },
  'publish-workbook': {
    mcp: ['tableau:mcp:workbook:create'],
    api: new Set(PUBLISH_WORKBOOK_API_SCOPES),
    optionalApiScopes: new Set([
      PUBLISH_WORKBOOK_PERMISSIONS_API_SCOPE,
      PUBLISH_WORKBOOK_OVERWRITE_CHECK_API_SCOPE,
    ]),
  },
  'request-datasource-upload': {
    mcp: ['tableau:mcp:datasource:create'],
    api: new Set([]),
  },
  'publish-datasource': {
    mcp: ['tableau:mcp:datasource:create'],
    api: new Set([
      'tableau:datasources:create',
      'tableau:file_uploads:create',
      'tableau:mcp_site_settings:read',
    ]),
  },
  'list-projects': {
    mcp: ['tableau:mcp:content:read'],
    api: new Set(['tableau:content:read', 'tableau:mcp_site_settings:read']),
  },
  'list-views': {
    mcp: ['tableau:mcp:view:read'],
    api: new Set(['tableau:content:read', 'tableau:mcp_site_settings:read']),
  },
  'list-custom-views': {
    mcp: ['tableau:mcp:view:read'],
    api: new Set(['tableau:content:read', 'tableau:mcp_site_settings:read']),
  },
  'list-flows': {
    mcp: ['tableau:mcp:flow:read'],
    api: new Set(['tableau:flows:read', 'tableau:mcp_site_settings:read']),
  },
  'get-flow': {
    mcp: ['tableau:mcp:flow:read'],
    // Maximum scope surface for the MCP-layer OAuth gate, composed from the same
    // constants get-flow uses to build its per-call minimum set (single source
    // of truth — see GET_FLOW_BASE_API_SCOPES).
    api: new Set([
      ...GET_FLOW_BASE_API_SCOPES,
      GET_FLOW_CONNECTIONS_API_SCOPE,
      GET_FLOW_RUNS_API_SCOPE,
    ]),
  },
  'list-flow-runs': {
    mcp: ['tableau:mcp:flow:read'],
    // `flows:read` is needed in addition to `flow_runs:read` because, when the
    // returned window contains a Failed run, the tool resolves one flow's
    // `webpageUrl` (Query Flow) to build a run-history deep link for the caller.
    api: new Set([...LIST_FLOW_RUNS_PRIMARY_API_SCOPES, LIST_FLOW_RUNS_FAILURE_INSIGHT_API_SCOPE]),
  },
  'list-flow-tasks': {
    mcp: ['tableau:mcp:flow:read'],
    api: new Set(['tableau:flow_tasks:read', 'tableau:mcp_site_settings:read']),
  },
  'analyze-flow-datasource-schedules': {
    mcp: ['tableau:mcp:flow:read'],
    api: new Set(ANALYZE_FLOW_DATASOURCE_SCHEDULES_BASE_API_SCOPES),
    optionalApiScopes: new Set<TableauApiScope>([
      'tableau:linked_tasks:read',
      'tableau:tasks:read',
      'tableau:flow_runs:read',
      'tableau:flows:read',
    ]),
  },
  'describe-flow': {
    mcp: ['tableau:mcp:flow:read'],
    api: new Set(DESCRIBE_FLOW_API_SCOPES),
  },
  'get-flow-task': {
    mcp: ['tableau:mcp:flow:read'],
    api: new Set(['tableau:flow_tasks:read', 'tableau:mcp_site_settings:read']),
  },
  'run-flow': {
    // flows:read: resourceAccessChecker.isFlowAllowed under bounded contexts. flow_runs:read: the
    // signed confirmation token's pre-state (the flow's newest runs, see flowRunPreState.ts).
    mcp: ['tableau:mcp:flow:run'],
    api: new Set([
      'tableau:flows:run',
      'tableau:flows:read',
      'tableau:flow_runs:read',
      'tableau:mcp_site_settings:read',
    ]),
  },
  'run-flow-task': {
    // flow_tasks:read + flow_runs:read: the signed confirmation token's pre-state (resolve the task's
    // flow, then that flow's newest runs, see flowRunPreState.ts).
    mcp: ['tableau:mcp:flow:run'],
    api: new Set([
      'tableau:flow_tasks:run',
      'tableau:flow_tasks:read',
      'tableau:flow_runs:read',
      'tableau:mcp_site_settings:read',
    ]),
  },
  'cancel-flow-run': {
    mcp: ['tableau:mcp:flow:cancel'],
    api: new Set(['tableau:flow_runs:update', 'tableau:mcp_site_settings:read']),
  },
  'query-datasource': {
    mcp: ['tableau:mcp:datasource:read'],
    api: new Set(['tableau:viz_data_service:read', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
  },
  'get-datasource-metadata': {
    mcp: ['tableau:mcp:datasource:read'],
    api: new Set([
      'tableau:content:read',
      'tableau:viz_data_service:read',
      ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES,
    ]),
  },
  'get-embed-token': {
    mcp: [],
    api: new Set<TableauApiScope>(['tableau:views:embed']),
  },
  'get-workbook': {
    mcp: ['tableau:mcp:workbook:read'],
    api: new Set([
      'tableau:content:read',
      'tableau:viz_data_service:read',
      ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES,
    ]),
  },
  'download-workbook': {
    mcp: ['tableau:mcp:workbook:read'],
    api: new Set(['tableau:workbooks:download', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
  },
  'move-workbook': {
    mcp: ['tableau:mcp:workbook:write'],
    api: new Set([
      'tableau:workbooks:update',
      'tableau:projects:read',
      ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES,
    ]),
  },
  'get-view': {
    mcp: ['tableau:mcp:view:read'],
    api: new Set(['tableau:content:read', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
  },
  'get-view-data': {
    mcp: ['tableau:mcp:view:download'],
    api: new Set(['tableau:views:download', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
  },
  'get-view-image': {
    mcp: ['tableau:mcp:view:download'],
    api: new Set(['tableau:views:download', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
  },
  'get-custom-view-data': {
    mcp: ['tableau:mcp:view:download'],
    api: new Set(['tableau:views:download', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
  },
  'get-custom-view-image': {
    mcp: ['tableau:mcp:view:download'],
    api: new Set(['tableau:views:download', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
  },
  'list-all-pulse-metric-definitions': {
    mcp: ['tableau:mcp:pulse:read'],
    api: new Set(['tableau:insight_definitions_metrics:read', 'tableau:mcp_site_settings:read']),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresPulse),
  },
  'list-pulse-metric-definitions-from-definition-ids': {
    mcp: ['tableau:mcp:pulse:read'],
    api: new Set(['tableau:insight_definitions_metrics:read', 'tableau:mcp_site_settings:read']),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresPulse),
  },
  'list-pulse-metrics-from-metric-definition-id': {
    mcp: ['tableau:mcp:pulse:read'],
    api: new Set(['tableau:insight_definitions_metrics:read', 'tableau:mcp_site_settings:read']),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresPulse),
  },
  'list-pulse-metrics-from-metric-ids': {
    mcp: ['tableau:mcp:pulse:read'],
    api: new Set(['tableau:insight_metrics:read', 'tableau:mcp_site_settings:read']),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresPulse),
  },
  'list-pulse-metric-subscriptions': {
    mcp: ['tableau:mcp:pulse:read'],
    // 'tableau:insight_metrics:read' is only required if datasource scoping is enabled.
    // Since we don't have an easy way to determine if datasource scoping is enabled, we include it in all cases.
    api: new Set([
      'tableau:metric_subscriptions:read',
      'tableau:insight_metrics:read',
      'tableau:mcp_site_settings:read',
    ]),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresPulse),
  },
  'generate-pulse-metric-value-insight-bundle': {
    mcp: ['tableau:mcp:insight:create'],
    api: new Set(['tableau:insights:read', 'tableau:mcp_site_settings:read']),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresPulse),
  },
  'generate-pulse-insight-brief': {
    mcp: ['tableau:mcp:insight:create'],
    api: new Set(['tableau:insight_brief:create', 'tableau:mcp_site_settings:read']),
    conditionApiScopes: new Set([
      ...REGISTRATION_CONDITION_API_SCOPES.RequiresPulse,
      ...REGISTRATION_CONDITION_API_SCOPES.RequiresPulsePremium,
    ]),
  },
  'generate-insight-cards': {
    mcp: ['tableau:mcp:insight:create', 'tableau:mcp:datasource:read'],
    api: new Set([
      'tableau:insights:read',
      'tableau:content:read',
      'tableau:viz_data_service:read',
      'tableau:mcp_site_settings:read',
    ]),
    conditionApiScopes: new Set([
      ...REGISTRATION_CONDITION_API_SCOPES.RequiresPulse,
      ...REGISTRATION_CONDITION_API_SCOPES.RequiresPulsePremium,
    ]),
  },
  'search-content': {
    mcp: ['tableau:mcp:content:read'],
    api: new Set(['tableau:content:read', 'tableau:mcp_site_settings:read']),
  },
  // Token lifecycle: no Tableau REST API calls, no content scope required.
  // Any authenticated user may revoke their own token regardless of granted scopes.
  'revoke-access-token': {
    mcp: [],
    api: new Set<TableauApiScope>(),
  },
  // Consent lifecycle: no Tableau REST API calls. Bearer-only (Tableau authZ server).
  // Any authenticated user may reset their own consent regardless of granted scopes.
  'reset-consent': {
    mcp: [],
    api: new Set<TableauApiScope>(),
  },
  // MCP-app event telemetry relay: no Tableau REST API calls, no content scope required.
  'record-event': {
    mcp: [],
    api: new Set<TableauApiScope>(),
  },
  'render-interactive-viz': {
    mcp: ['tableau:mcp:view:read', 'tableau:mcp:workbook:read'],
    api: new Set(['tableau:content:read', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
  },
  // Dispatches on `kind` to ts-events, site-content, job-performance (raw VDS) or stale-content
  // (server-side anti-join). Union of the scopes required by all four kinds.
  'query-admin-insights': {
    mcp: ['tableau:mcp:datasource:read'],
    api: new Set([
      'tableau:viz_data_service:read',
      'tableau:content:read',
      'tableau:mcp_site_settings:read',
      'tableau:users:read',
    ]),
  },
  // Dispatches on `resourceType` to workbook, datasource, or extract-refresh-task. Gated on a
  // single umbrella MCP scope (`tableau:mcp:content:delete`). Workbook and datasource paths still
  // route through resourceAccessChecker.
  // Workbook/datasource paths also query Admin Insights Site Content (VDS) for the staleness
  // precondition (W-24311035). `action: "remove-pending-tags"` additionally needs the tag-delete
  // scopes (W-24199845).
  'delete-content': {
    mcp: ['tableau:mcp:content:delete'],
    api: new Set([
      'tableau:workbooks:delete',
      'tableau:workbook_tags:update',
      'tableau:workbook_tags:delete',
      'tableau:datasources:delete',
      'tableau:datasource_tags:update',
      'tableau:datasource_tags:delete',
      'tableau:tasks:read',
      'tableau:tasks:delete',
      'tableau:users:read',
      'tableau:viz_data_service:read',
      'tableau:content:read',
      'tableau:mcp_site_settings:read',
      ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES,
    ]),
  },
  // Admin-only, app-only confirm step for delete-content (MCP-Apps HITL). Invoked ONLY by a human gesture in the rendered iframe (visibility:['app']), never the model.
  'confirm-delete-content': {
    mcp: ['tableau:mcp:content:delete'],
    api: new Set([
      'tableau:workbooks:delete',
      'tableau:workbook_tags:update',
      'tableau:datasources:delete',
      'tableau:datasource_tags:update',
      'tableau:tasks:delete',
      'tableau:users:read',
      'tableau:viz_data_service:read',
      'tableau:content:read',
      'tableau:mcp_site_settings:read',
      ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES,
    ]),
  },
  // Requires the site's external allowed-origins policy before returning the bundled template
  // (or uploading it to S3 and presigning a GET URL).
  // Datasource wiring is entirely the caller's/skill's responsibility, applied outside this tool.
  'scaffold-data-app': {
    mcp: [],
    api: new Set(SCAFFOLD_DATA_APP_API_SCOPES),
  },
  // Demo/experimental CABU (Tableau Agent) tools -- gated off by default, see
  // isTableauAgentToolsEnabled. `embed_authoring` is required to establish/continue a CABU
  // conversation against a dashboard's datasource; see `.work/specs/W-24280234-cabu-tools.md`.
  'tableau-agent-start-conversation': {
    mcp: ['tableau:mcp:tableau_agent:ask'],
    api: new Set(['tableau:views:embed_authoring', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresTableauAgent),
  },
  'tableau-agent-ask': {
    mcp: ['tableau:mcp:tableau_agent:ask'],
    api: new Set(['tableau:views:embed_authoring', ...RESOURCE_ACCESS_CHECKER_REQUIRED_API_SCOPES]),
    conditionApiScopes: new Set(REGISTRATION_CONDITION_API_SCOPES.RequiresTableauAgent),
  },
  // No Tableau REST API calls; reads TMCP config only. The list holds no secrets.
  'list-servers': {
    mcp: [],
    api: new Set<TableauApiScope>(),
  },
};

async function getEnabledToolNames(clientId?: string): Promise<Set<WebToolName>> {
  const config = getConfig();
  const featureGate = getFeatureGate();
  const enabledTools = new Set<WebToolName>(Object.keys(toolScopeMap) as WebToolName[]);
  const mcpAppsEnabled = await featureGate.isFeatureEnabled('mcp-apps');
  const interactiveVizEnabled =
    mcpAppsEnabled && (await featureGate.isFeatureEnabled('interactive-viz'));
  // Mirrors the per-client `disabled` provider on the authoring tool registrations.
  const authoringAllowedForClient = await isAuthoringAllowedForClient(clientId);
  const datasourceAuthoringEnabled =
    (await featureGate.isFeatureEnabled('datasource-authoring')) && authoringAllowedForClient;
  const flowReadToolsEnabled = await isFlowReadToolsEnabled(config);
  const flowWriteToolsEnabled = await isFlowWriteToolsEnabled(config);
  const knowledgeToolsEnabled = await isKnowledgeToolsEnabled(config);
  const knowledgeWriteToolsEnabled = await isKnowledgeWriteToolsEnabled(config);
  const adminToolsEnabled = await isAdminToolsEnabled(config);
  const tableauAgentToolsEnabled = await isTableauAgentToolsEnabled(config);

  // Remove disabled tools based on feature flags
  if (!adminToolsEnabled) {
    enabledTools.delete('list-extract-refresh-tasks');
    enabledTools.delete('update-cloud-extract-refresh-task');
    enabledTools.delete('confirm-update-cloud-extract-refresh-task');
    enabledTools.delete('confirm-delete-content');
    enabledTools.delete('list-jobs');
    enabledTools.delete('list-users');
    enabledTools.delete('update-user');
    enabledTools.delete('query-admin-insights');
    enabledTools.delete('delete-content');
  }

  // Remove the MCP-Apps-only tools if the mcp-apps feature is disabled. The confirm-* tools are the
  // human-gesture confirm steps for their preview tools and only exist when the iframe can render.
  if (!mcpAppsEnabled) {
    enabledTools.delete('record-event');
    enabledTools.delete('confirm-update-cloud-extract-refresh-task');
    enabledTools.delete('confirm-delete-content');
  }

  if (!interactiveVizEnabled) {
    enabledTools.delete('get-embed-token');
    enabledTools.delete('render-interactive-viz');
  }

  // Disabled Flow tools are not registered, so their scopes must not be advertised or enforced
  // either — otherwise a client could be asked to hold scopes for tools that don't exist.
  if (!flowReadToolsEnabled) {
    enabledTools.delete('list-flows');
    enabledTools.delete('get-flow');
    enabledTools.delete('list-flow-runs');
    enabledTools.delete('list-flow-tasks');
    enabledTools.delete('analyze-flow-datasource-schedules');
    enabledTools.delete('describe-flow');
    enabledTools.delete('get-flow-task');
  }

  if (!flowWriteToolsEnabled) {
    enabledTools.delete('run-flow');
    enabledTools.delete('run-flow-task');
    enabledTools.delete('cancel-flow-run');
  }

  if (!knowledgeToolsEnabled) {
    enabledTools.delete('query-knowledge-context');
    enabledTools.delete('inspect-knowledge-context');
  }
  if (!knowledgeToolsEnabled || !knowledgeWriteToolsEnabled) {
    enabledTools.delete('manage-knowledge-context');
  }

  if (!authoringAllowedForClient) {
    enabledTools.delete('request-workbook-upload');
    enabledTools.delete('publish-workbook');
    enabledTools.delete('download-workbook');
  }

  if (!datasourceAuthoringEnabled) {
    enabledTools.delete('request-datasource-upload');
    enabledTools.delete('publish-datasource');
  }

  if (!authoringAllowedForClient) {
    enabledTools.delete('scaffold-data-app');
  }

  if (enabledTools.has('scaffold-data-app')) {
    const { productVersion } = await getTableauServerInfo(config.server);
    if (!isDataAppVersionSupported(productVersion)) {
      enabledTools.delete('scaffold-data-app');
    }
  }

  if (!tableauAgentToolsEnabled) {
    enabledTools.delete('tableau-agent-start-conversation');
    enabledTools.delete('tableau-agent-ask');
  }

  return enabledTools;
}

export async function getSupportedMcpScopes(clientId?: string): Promise<McpScope[]> {
  const enabledTools = await getEnabledToolNames(clientId);
  const scopes = new Set<McpScope>();

  for (const [toolName, scopeConfig] of Object.entries(toolScopeMap)) {
    if (enabledTools.has(toolName as WebToolName)) {
      for (const scope of scopeConfig.mcp) {
        scopes.add(scope);
      }
    }
  }

  return Array.from(scopes);
}

export async function getSupportedApiScopes(
  clientId?: string,
  { includeOptionalScopes = true }: { includeOptionalScopes?: boolean } = {},
): Promise<TableauApiScope[]> {
  const enabledTools = await getEnabledToolNames(clientId);
  const scopes = new Set<TableauApiScope>();

  for (const [toolName, scopeConfig] of Object.entries(toolScopeMap)) {
    if (enabledTools.has(toolName as WebToolName)) {
      for (const scope of scopeConfig.api) {
        scopes.add(scope);
      }
      if (includeOptionalScopes) {
        for (const scope of scopeConfig.optionalApiScopes ?? []) {
          scopes.add(scope);
        }
      }
      // Include the scopes needed to check this tool's registration conditions.
      for (const scope of scopeConfig.conditionApiScopes ?? []) {
        scopes.add(scope);
      }
    }
  }

  return Array.from(scopes);
}

/**
 * The explicit scopes the server supports, split by kind. MCP scopes are never collapsed into
 * {@link MCP_WILDCARD_SCOPE}. An API scope is optional only when no enabled tool requires it.
 */
export async function getScopeInfo(clientId?: string): Promise<{
  mcpScopes: McpScope[];
  requiredApiScopes: TableauApiScope[];
  optionalApiScopes: TableauApiScope[];
}> {
  const requiredApiScopes = await getSupportedApiScopes(clientId, { includeOptionalScopes: false });
  const allApiScopes = await getSupportedApiScopes(clientId);
  return {
    mcpScopes: await getSupportedMcpScopes(clientId),
    requiredApiScopes,
    optionalApiScopes: allApiScopes.filter((scope) => !requiredApiScopes.includes(scope)),
  };
}

/**
 * Every scope the embedded authorization server accepts in an authorize or token request: each
 * explicit MCP scope, the MCP wildcard when enabled, and (when `includeApiScopes`) the Tableau API
 * scopes plus the group scopes when scope groupings are on. A request for any other scope is rejected
 * with `invalid_scope`.
 *
 * With the wildcard or groupings on, this is broader than {@link getAdvertisedScopes}, which collapses
 * scopes, so clients that request explicit scopes or a subset still get a token.
 */
export async function getSupportedScopes({
  includeApiScopes,
  clientId,
}: {
  includeApiScopes: boolean;
  clientId?: string;
}): Promise<string[]> {
  const explicitMcpScopes = await getSupportedMcpScopes(clientId);
  const mcpScopes = (await isMcpWildcardScopeEnabled())
    ? [MCP_WILDCARD_SCOPE, ...explicitMcpScopes]
    : explicitMcpScopes;
  if (!includeApiScopes) {
    return mcpScopes;
  }

  const apiScopes = await getSupportedApiScopes(clientId);
  const groupScopes = (await isScopeGroupingsEnabled(getConfig())) ? Object.keys(GROUP_SCOPES) : [];
  return [...mcpScopes, ...apiScopes, ...groupScopes];
}

/**
 * The scopes advertised to clients and granted by default: the MCP wildcard in place of the
 * explicit MCP scopes when enabled, plus (when `includeApiScopes`) the Tableau API scopes, with group
 * scopes in place of their members when scope groupings are on.
 */
export async function getAdvertisedScopes({
  includeApiScopes,
  clientId,
}: {
  includeApiScopes: boolean;
  clientId?: string;
}): Promise<string[]> {
  const mcpScopes = (await isMcpWildcardScopeEnabled())
    ? [MCP_WILDCARD_SCOPE]
    : await getSupportedMcpScopes(clientId);
  if (!includeApiScopes) {
    return mcpScopes;
  }

  const apiScopes = await getSupportedApiScopes(clientId);
  return [
    ...mcpScopes,
    ...((await isScopeGroupingsEnabled(getConfig())) ? collapseGroupScopes(apiScopes) : apiScopes),
  ];
}

/**
 * Parses a space-separated scope string into an array of scopes
 *
 * @param scopeString - Space-separated scope string (e.g., "read write")
 * @returns Array of valid scope strings
 */
export function parseScopes(scopeString: string | undefined): string[] {
  if (!scopeString || scopeString.trim() === '') {
    return [];
  }
  const scopes = scopeString
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return [...new Set(scopes)];
}

/**
 * Validates an array of scopes against the supported scopes
 *
 * @param requestedScopes - Array of scope strings to validate
 * @param supportedScopes - Array of supported scope strings
 * @returns Object with valid and invalid scopes
 */
export function validateScopes(
  requestedScopes: string[],
  supportedScopes: string[],
): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];

  for (const scope of requestedScopes) {
    if (supportedScopes.includes(scope)) {
      valid.push(scope);
    } else {
      invalid.push(scope);
    }
  }

  return { valid, invalid };
}

/**
 * Determines the required scopes for a given MCP endpoint/tool
 *
 * This function maps MCP tools to their required scopes.
 * This is used to provide scope guidance in WWW-Authenticate headers.
 *
 * @param endpoint - The MCP endpoint or tool name
 * @returns Array of required scopes for the endpoint
 */
export function getRequiredMcpScopesForTool(toolName: WebToolName): ReadonlyArray<McpScope> {
  const oauthConfig = getConfig().oauth;
  if (!oauthConfig || !oauthConfig.enforceScopes) {
    return [];
  }

  return toolScopeMap[toolName].mcp;
}

export function getRequiredApiScopesForTool(toolName: WebToolName): ReadonlyArray<TableauApiScope> {
  return Array.from(toolScopeMap[toolName].api);
}

/**
 * The API scopes used when checking a tool's registration condition as declared in {@link toolScopeMap}.
 * Must match what the tool instance's `registrationConditions` map to; a parity test guards against
 * the two drifting apart.
 */
export function getConditionApiScopesForTool(toolName: WebToolName): ReadonlySet<TableauApiScope> {
  return toolScopeMap[toolName].conditionApiScopes ?? new Set();
}

/**
 * Formats scopes as a space-separated string (RFC 6749 format)
 *
 * @param scopes - Array of scope strings
 * @returns Space-separated scope string
 */
export function formatScopes(scopes: string[]): string {
  return scopes.join(' ');
}
