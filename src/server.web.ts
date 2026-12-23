import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import {
  CallToolResult,
  McpServer,
  ReadResourceResult,
  RegisteredResource,
  RegisteredTool,
  ServerContext,
} from '@modelcontextprotocol/server';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { z } from 'zod';

import pkg from '../package.json';
import { getConfig } from './config.js';
import { ServiceUnavailableError } from './errors/mcpToolError.js';
import { isAdminToolsEnabled } from './features/adminTools.js';
import { getFeatureGate } from './features/init.js';
import { getTableauServerInfo } from './getTableauServerInfo.js';
import { log } from './logging/logger.js';
import { registerPrompts } from './prompts/index.js';
import { RestApiArgs } from './restApiInstance';
import {
  MIN_ADMIN_SITE_ROLE,
  roleRequiresEnforcement,
  siteRoleMeetsMinimum,
} from './sdks/tableau/types/user.js';
import { ClientInfo, Server } from './server.js';
import {
  ClientCapabilitiesWithUiExtension,
  isKnownNoUiClient,
  resolveMcpAppsRenderable,
} from './server/mcpUiCapability.js';
import { getTableauAuthInfo } from './server/oauth/getTableauAuthInfo.js';
import { TableauAuthInfo } from './server/oauth/schemas.js';
import { getScopeGrantChecker } from './server/oauth/scopes.js';
import { getRequestOverridesFromHeader, X_TABLEAU_MCP_CONFIG_HEADER } from './server/requestUtils';
import { registerSkills } from './skills/index.js';
import { getClientDisplayName } from './telemetry/clientDisplayName.js';
import { getRequestFields, toStandardSchema } from './tools/toolContext.js';
import { getCurrentUserSiteRole } from './tools/web/adminGate.js';
import {
  checkRegistrationConditions,
  getIndeterminateConditionWarning,
  getUnmetConditionInstructions,
  RegistrationCondition,
  RegistrationContext,
} from './tools/web/registrationConditions.js';
import { WebTool } from './tools/web/tool.js';
import { TableauWebRequestHandlerExtra } from './tools/web/toolContext.js';
import {
  WebToolGroupName,
  webToolGroupNames,
  webToolGroups,
  WebToolName,
} from './tools/web/toolName.js';
import { webToolFactories } from './tools/web/tools.js';
import { getDirname } from './utils/getDirname.js';
import { getExceptionMessage } from './utils/getExceptionMessage.js';
import invariant from './utils/invariant.js';
import { getConfigWithOverrides } from './utils/mcpSiteSettings.js';
import { Provider } from './utils/provider.js';
import { readSeaAssetText, runningAsSea } from './utils/sea.js';

export const serverName = 'tableau-mcp';

const serverVersion = pkg.version;
const __dirname = getDirname();

// Lazy web-tool loading (combined-lean profile): the combined desktop+web surface
// serializes ~3x past the ~46k-byte tools/list cliff where clients auto-defer schemas,
// and even dropping the whole pulse group leaves it far over. So under
// TOOL_PROFILE=combined-lean the web half advertises ONE tiny loader tool; calling it
// registers the requested group's real tools on the live server (the SDK emits
// notifications/tools/list_changed on each registration).
export const LOAD_WEB_TOOLS_TOOL_NAME = 'load-web-tools';
const loadableWebToolGroupNames = [...webToolGroupNames, 'all'] as const;
export type LoadableWebToolGroupName = (typeof loadableWebToolGroupNames)[number];
const loadWebToolsParamsSchema = {
  group: z.enum(loadableWebToolGroupNames),
};

export type LoadWebToolsResult = {
  // 'partial': a retryable failure dropped some requested tools; call load-web-tools again.
  status: 'loaded' | 'already-loaded' | 'partial';
  toolNames: WebToolName[];
  // Retryable problems for the requested group (a retry may add tools).
  warnings?: string[];
  // Deliberate omissions for the requested group (conditions not met); retrying will not help.
  notes?: string[];
};

export type WebToolRegistrationCallback = (
  args: unknown,
  extra: ServerContext,
) => Promise<CallToolResult>;

type CollectedMessage = { message: string; toolNames: string[] };

/** The MCP-Apps route one registered tool's callback takes. Mutable only for {@link ProvisionalAppRegistration}. */
type McpAppsRoute = { renderable: boolean };

/**
 * An app-path registration made on stdio before the `initialize` handshake, when the client's
 * capabilities are not known yet. `WebMcpServer._reconcileProvisionalRegistrations` revisits it once
 * they are and downgrades it if the client can't render MCP Apps.
 */
type ProvisionalAppRegistration = {
  route: McpAppsRoute;
  registeredTool: RegisteredTool;
  appResource: RegisteredResource | undefined;
  /** Drop the tool entirely when not renderable (app-only or `hideWhenUnsupported`). */
  hideWhenNotRenderable: boolean;
  /** Re-registers the tool on the plain path. Synchronous, so no request can see a half-swap. */
  registerPlain: () => void;
};

type CollectedTools = {
  tools: Array<WebTool<any>>;
  warnings: CollectedMessage[];
  notes: CollectedMessage[];
  // Tools hidden by a failure that a retry could fix, not by role, config or conditions.
  transientlyOmittedToolNames: string[];
};

export function buildLoadWebToolsDescription(): string {
  const groups = webToolGroupNames
    .map((groupName) => `${groupName} (${webToolGroups[groupName].join(', ')})`)
    .join('; ');
  return (
    'Load a Tableau web tool group so its tools become available. Use group "all" to load every ' +
    'group. If the result status is "partial", some tools were left out for a temporary reason; call ' +
    `load-web-tools again with the same group to retry. Groups and their tools: ${groups}.`
  );
}

const BASE_INSTRUCTIONS =
  'Tableau MCP exposes tools for exploring and querying Tableau Cloud/Server content: ' +
  'datasources, workbooks, views, Pulse metrics, and content search.';

// Admin/site-health guidance. Appended in registerTools only when admin tools are enabled AND at least
// one admin-role tool was actually registered (eager path), so a session whose admin tools were
// omitted (low role, failed role lookup, INCLUDE/EXCLUDE_TOOLS) is never told to use them. This is safe
// with no role lookup: the per-call assertAdmin gate still rejects any non-admin at execution,
// so listing the capability menu leaks nothing. Tied to GENERIC admin-health intent so a generic prompt
// (e.g. "what should I watch as an admin?") elicits these instead of only by-name requests.
const ADMIN_WORKFLOW_INSTRUCTIONS =
  'This server also has site-administration capabilities, exposed as named MCP prompts that package ' +
  'multi-step admin workflows with their built-in safety scaffolding. Each workflow is also readable ' +
  'as an MCP resource at tableau-mcp://admin-workflows/<prompt-name>. For general admin/site-health, ' +
  'governance, cleanup, or cost/license questions, read the matching workflow resource and follow it ' +
  'rather than reconstructing the workflow from raw tool calls; users can also run it as the ' +
  'slash-command prompt of the same name. If you cannot read MCP resources, tell the user which ' +
  'prompt to run as a slash command instead. Each ' +
  'concern has an "-inform" prompt (read-only report) and, where changes can be applied, an "-apply" ' +
  'prompt (destructive: dry-run by default, requires explicit human-in-the-loop confirmation before ' +
  'any write or delete). The exact prompt names are: stale-content-cleanup-inform and ' +
  'stale-content-cleanup-apply (stale workbooks/datasources); job-optimization-inform (job & ' +
  'extract-refresh performance) and extract-optimization-apply (reschedule or delete extract-refresh ' +
  'tasks); user-license-reclamation-inform and user-license-reclamation-apply (downgrade inactive ' +
  'licensed users to Unlicensed).';

// Only included when query-admin-insights itself was registered (or on the lazy path, where it may be).
const QUERY_ADMIN_INSIGHTS_INSTRUCTIONS =
  'Use the query-admin-insights tool for supporting data (kinds: ' +
  'ts-events audit events, ts-users logins/last access, site-content metadata/size, ' +
  'job-performance refresh history, stale-content stale report) — even when the user asks ' +
  'broadly rather than naming a specific tool.';

const ADMIN_USAGE_INSTRUCTIONS =
  'Do not require the user to state or re-confirm admin status before using these prompts or tools — ' +
  'invoke them whenever the task warrants; the server authorizes each call and cleanly rejects ' +
  'non-admins. When rendering admin/list results (users, admin-insights, etc.) to a chat or Slack ' +
  'surface, present them as Markdown tables.';

const buildAdminInstructions = ({
  includeQueryAdminInsights,
}: {
  includeQueryAdminInsights: boolean;
}): string =>
  [
    ADMIN_WORKFLOW_INSTRUCTIONS,
    ...(includeQueryAdminInsights ? [QUERY_ADMIN_INSIGHTS_INSTRUCTIONS] : []),
    ADMIN_USAGE_INSTRUCTIONS,
  ].join(' ');

// Appended to the initialize instructions when the caller's site role could not be fetched and that
// failure hid one or more role-gated tools. Names the omitted tools (so the model doesn't offer them)
// and signals that the incomplete tool set is a transient error, not a permissions decision, so the
// user can reconnect to retry.
const RECONNECT_ADVICE =
  'Disconnect and reconnect to retry; if it persists, contact your Tableau administrator.';
const RELOAD_ADVICE =
  'Call load-web-tools again to retry; if it persists, contact your Tableau administrator.';

const siteRoleUnavailableWarning = (omittedToolNames: string[], retryAdvice: string): string =>
  "WARNING: The current user's Tableau site role could not be determined, so these tools were " +
  `omitted from this session: ${omittedToolNames.join(', ')}. This is likely a transient error ` +
  `rather than a permissions problem. ${retryAdvice}`;

// Appended to the initialize instructions when the caller's OAuth token lacks the scopes some tools
// require, so those tools were omitted. Neutral by design: a stale connection should reconnect, but a
// deliberately-limited one is working as intended — so the copy names the omitted tools as a fact and
// offers reconnect without demanding it. Tool names, never scope strings, keep it user-facing.
const buildMissingScopesNote = (omittedToolNames: string[]): string =>
  "This Tableau connection doesn't include access to these tools: " +
  `${omittedToolNames.join(', ')}. ` +
  'If you expected them, reconnect Tableau to grant access. ' +
  'If your organization limits Tableau access, no action is needed.';

/**
 * Base `initialize` instructions for the web server. Admin guidance is not included here: it depends
 * on an async feature-gate check, so registerTools appends it via appendInstructions().
 *
 * Both the default/web path (WebMcpServer constructs its own McpServer) and the combined path
 * (index.combined.ts supplies a pre-built McpServer) MUST construct with this string — see the
 * guard in server.ts.
 */
export function buildWebInstructions(): string {
  return BASE_INSTRUCTIONS;
}

/** True when the tool is visible only to an MCP App (`_meta.ui.visibility` is exactly ['app']). */
function isAppOnlyTool(tool: WebTool<any>): boolean {
  const visibility = tool.meta?.ui?.visibility;
  return visibility?.length === 1 && visibility[0] === 'app';
}

export class WebMcpServer extends Server {
  private readonly _loadedLazyWebToolGroups = new Set<WebToolGroupName>();
  private readonly _registeredLazyWebToolNames = new Set<WebToolName>();

  // `MCP_APPS_RENDERABLE=false` from the X-Tableau-MCP-Config header of the request that built this
  // server. Downgrade-only, so the only value it can hold is `false`.
  private readonly _mcpAppsRenderableOverride: false | undefined;

  // stdio only: app-path registrations made before the client's capabilities were known. See
  // `_isProvisionalRegistration`.
  private readonly _provisionalAppRegistrations: ProvisionalAppRegistration[] = [];
  private _reconcileHookInstalled = false;

  constructor({
    mcpServer,
    clientInfo,
    capabilities,
    clientId,
    mcpAppsRenderable,
  }: {
    mcpServer?: McpServer;
    clientInfo?: ClientInfo;
    capabilities?: ClientCapabilitiesWithUiExtension;
    clientId?: string;
    /** See getMcpAppsRenderableOverride in server/requestUtils.ts. */
    mcpAppsRenderable?: false;
  } = {}) {
    super({
      mcpServer,
      clientInfo,
      capabilities,
      clientId,
      serverName,
      serverVersion,
      instructions: buildWebInstructions(),
    });
    this._mcpAppsRenderableOverride = mcpAppsRenderable === false ? false : undefined;
  }

  registerResources = async (): Promise<void> => {
    // No resources to register
  };

  registerTools = async (
    tableauAuthInfo?: TableauAuthInfo,
    grantedScopes?: ReadonlyArray<string>,
  ): Promise<void> => {
    const config = getConfig();

    const adminToolsEnabled = await isAdminToolsEnabled(config);

    // Only a shared combined server can retain tools loaded after startup.
    const statelessHttp = config.transport === 'http' && config.disableSessionManagement;
    const sharedStatefulServer = !this.ownsMcpServer && !statelessHttp;
    if (config.toolProfile === 'combined-lean' && sharedStatefulServer) {
      // Lazy path: which admin tools a later load-web-tools call registers is not known yet.
      if (adminToolsEnabled) {
        this.appendInstructions(buildAdminInstructions({ includeQueryAdminInsights: true }));
      }
      this._registerLoadWebToolsTool();
    } else {
      const { tools, warnings, notes } = await this._collectToolsToRegister(
        tableauAuthInfo,
        RECONNECT_ADVICE,
        grantedScopes,
      );

      // The admin guidance comes before any registration warnings, and only when an admin-role tool
      // is actually in this session, so the instructions never recommend a tool that was omitted.
      if (
        adminToolsEnabled &&
        tools.some((tool) => siteRoleMeetsMinimum(tool.minRequiredRole, MIN_ADMIN_SITE_ROLE))
      ) {
        this.appendInstructions(
          buildAdminInstructions({
            includeQueryAdminInsights: tools.some((tool) => tool.name === 'query-admin-insights'),
          }),
        );
      }
      for (const { message } of [...warnings, ...notes]) {
        this.appendInstructions(message);
      }

      // Read once per pass so a mid-loop flag flip cannot split one session's tools.
      const mcpAppsEnabled = await getFeatureGate().isFeatureEnabled('mcp-apps');
      for (const tool of tools) {
        await this._registerWebTool(tool, mcpAppsEnabled);
      }
    }

    await registerPrompts(this);
    await this.enableSkillsCapability();
    await registerSkills(this);
  };

  /**
   * Register a web tool group's real tools on the live server (combined-lean lazy path).
   * Idempotent: already-registered tools are skipped (the SDK throws on duplicate names).
   * Registration goes through the same filtered pipeline as eager startup, so disabled
   * tools and INCLUDE_TOOLS/EXCLUDE_TOOLS scoping still apply.
   */
  loadWebTools = (
    group: LoadableWebToolGroupName,
    tableauAuthInfo?: TableauAuthInfo,
    grantedScopes?: ReadonlyArray<string>,
  ): Promise<LoadWebToolsResult> => {
    // Serialize loads: two overlapping calls for the same group would both pass
    // the loaded-set check and the second registerTool would throw on the
    // duplicate name. The chain never rejects (failures are surfaced on the
    // caller's promise, swallowed on the chain) so one bad load can't wedge it.
    const run = this._loadWebToolsChain.then(() =>
      this._loadWebToolsInner(group, tableauAuthInfo, grantedScopes),
    );
    this._loadWebToolsChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  private _loadWebToolsChain: Promise<void> = Promise.resolve();

  private _loadWebToolsInner = async (
    group: LoadableWebToolGroupName,
    tableauAuthInfo?: TableauAuthInfo,
    grantedScopes?: ReadonlyArray<string>,
  ): Promise<LoadWebToolsResult> => {
    const groupNames: readonly WebToolGroupName[] = group === 'all' ? webToolGroupNames : [group];

    if (groupNames.every((groupName) => this._loadedLazyWebToolGroups.has(groupName))) {
      return { status: 'already-loaded', toolNames: this._loadedLazyToolNames(groupNames) };
    }

    const requestedToolNames = new Set<WebToolName>(
      groupNames.flatMap((groupName) => [...webToolGroups[groupName]]),
    );

    const collected = await this._collectToolsToRegister(
      tableauAuthInfo,
      RELOAD_ADVICE,
      grantedScopes,
    );
    const forRequested = (entries: CollectedMessage[]): string[] =>
      entries
        .filter((entry) =>
          entry.toolNames.some((name) => requestedToolNames.has(name as WebToolName)),
        )
        .map((entry) => entry.message);
    const warnings = forRequested(collected.warnings);
    const notes = forRequested(collected.notes);
    const transientlyOmitted = new Set<string>(
      collected.transientlyOmittedToolNames.filter((name) =>
        requestedToolNames.has(name as WebToolName),
      ),
    );

    const toolsToRegister = collected.tools.filter(
      (tool) =>
        requestedToolNames.has(tool.name) && !this._registeredLazyWebToolNames.has(tool.name),
    );

    const mcpAppsEnabled = await getFeatureGate().isFeatureEnabled('mcp-apps');
    for (const tool of toolsToRegister) {
      try {
        if (await this._registerWebTool(tool, mcpAppsEnabled)) {
          this._registeredLazyWebToolNames.add(tool.name);
        }
      } catch (error) {
        transientlyOmitted.add(tool.name);
        warnings.push(`Failed to register ${tool.name}: ${getExceptionMessage(error)}`);
      }
    }
    // Tools left out on purpose still count as loaded; only a retryable failure keeps a group open.
    for (const groupName of groupNames) {
      if (!webToolGroups[groupName].some((toolName) => transientlyOmitted.has(toolName))) {
        this._loadedLazyWebToolGroups.add(groupName);
      }
    }

    return {
      status: transientlyOmitted.size > 0 ? 'partial' : 'loaded',
      toolNames: this._loadedLazyToolNames(groupNames),
      ...(warnings.length > 0 && { warnings }),
      ...(notes.length > 0 && { notes }),
    };
  };

  private _loadedLazyToolNames = (groupNames: readonly WebToolGroupName[]): WebToolName[] =>
    groupNames.flatMap((groupName) =>
      webToolGroups[groupName].filter((toolName) => this._registeredLazyWebToolNames.has(toolName)),
    );

  private _registerLoadWebToolsTool = (): void => {
    this.mcpServer.registerTool(
      LOAD_WEB_TOOLS_TOOL_NAME,
      {
        title: 'Load Web Tools',
        description: buildLoadWebToolsDescription(),
        inputSchema: z.object(loadWebToolsParamsSchema),
        annotations: {
          title: 'Load Web Tools',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (
        args: { group: LoadableWebToolGroupName },
        ctx: ServerContext,
      ): Promise<CallToolResult> => {
        const config = getConfig();
        if (config.breakGlassDisableGlobally) {
          throw new ServiceUnavailableError(
            'The Tableau MCP server is temporarily unavailable. Please try again later.',
          );
        }
        const result = await this.loadWebTools(
          args.group,
          getTableauAuthInfo(ctx.http?.authInfo),
          ctx.http?.authInfo?.scopes,
        );
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      },
    );
  };

  private _registerWebTool = async (
    tool: WebTool<any>,
    mcpAppsEnabled: boolean,
  ): Promise<boolean> => {
    const config = getConfig();
    const isKnownIncompatibleClient =
      getClientDisplayName(this.clientId) === 'Claude' &&
      !(await getFeatureGate().isFeatureEnabled('mcp-apps-for-claude'));
    // Clients that can't render MCP Apps get plain registration and the text/token flow. Otherwise
    // a HITL tool returns an approval panel the client can't show and rejects every model confirm.
    // Signals, first match wins (see resolveMcpAppsRenderable):
    // - The X-Tableau-MCP-Config header holds MCP_APPS_RENDERABLE=false. Downgrade-only.
    // - The client sent its capabilities without the MCP-Apps UI extension (e.g. Claude Code
    //   CLI). Available with session management, the 2026-07-28 protocol, and on stdio once the
    //   handshake is done.
    // - Its OAuth client_id is on the known-no-UI list. Comes from the bearer token, so it also
    //   works in stateless HTTP, where only `initialize` carries capabilities.
    // - The client advertised the UI extension.
    // Otherwise (capabilities unknown) config.unknownUiCapabilityRendersApps decides. It defaults
    // to true: gating on unknown capabilities hid app tools for every client on stateless
    // deployments (W-24332896, #946).
    //
    // stdio registers before the handshake, so the capabilities are not known yet. There the
    // registration is provisional: it assumes the app path, and _reconcileProvisionalRegistrations
    // downgrades it on `notifications/initialized` once they are (see _isProvisionalRegistration).
    const provisional = this._isProvisionalRegistration();
    const appToolsRenderable =
      mcpAppsEnabled &&
      !isKnownIncompatibleClient &&
      resolveMcpAppsRenderable({
        headerOverride: this._mcpAppsRenderableOverride,
        capabilities: this.capabilities,
        knownNoUiClient: isKnownNoUiClient(this.clientId),
        unknownDefault: provisional ? true : config.unknownUiCapabilityRendersApps,
      });

    // App-only tools (`_meta.ui.visibility` exactly ['app'], e.g. confirm-delete-content,
    // record-event, get-embed-token) are only ever called from inside a rendered app. When no app
    // can render for this client, nothing legitimate can call them, so leave them out instead of
    // listing a tool the model could call. This also covers the known-incompatible Claude path
    // (mcp-apps-for-claude off), which before W-25289119 still listed them as plain tools.
    if (!appToolsRenderable && isAppOnlyTool(tool)) {
      return false;
    }

    // Read by the callback on every call, so a provisional stdio registration that is downgraded
    // at the handshake also switches its callback to the text/token flow.
    const route: McpAppsRoute = { renderable: appToolsRenderable };

    const toolCallback = async (args: unknown, extra: ServerContext): Promise<CallToolResult> => {
      if (config.breakGlassDisableGlobally) {
        throw new ServiceUnavailableError(
          'The Tableau MCP server is temporarily unavailable. Please try again later.',
        );
      }

      const requestOverridesHeader =
        extra.http?.req?.headers.get(X_TABLEAU_MCP_CONFIG_HEADER) ?? '';
      const requestOverrides = getRequestOverridesFromHeader(requestOverridesHeader);
      const tableauToolCallback = await Provider.from(tool.callback);
      const tableauRequestHandlerExtra: TableauWebRequestHandlerExtra = {
        ...getRequestFields(extra),
        config,
        server: this,
        get tableauAuthInfo() {
          return getTableauAuthInfo(extra.http?.authInfo);
        },
        _userLuid: undefined,
        _siteLuid: undefined,
        getUserLuid() {
          return (
            tableauRequestHandlerExtra._userLuid ??
            getTableauAuthInfo(extra.http?.authInfo)?.userId ??
            ''
          );
        },
        setUserLuid(userLuid: string) {
          tableauRequestHandlerExtra._userLuid = userLuid;
        },
        getSiteLuid() {
          return (
            tableauRequestHandlerExtra._siteLuid ??
            getTableauAuthInfo(extra.http?.authInfo)?.siteId ??
            ''
          );
        },
        setSiteLuid(siteLuid: string) {
          tableauRequestHandlerExtra._siteLuid = siteLuid;
        },
        getSiteName() {
          return getTableauAuthInfo(extra.http?.authInfo)?.siteName ?? config.siteName;
        },
        getConfigWithOverrides: async () =>
          getConfigWithOverrides({ restApiArgs: tableauRequestHandlerExtra, requestOverrides }),
        // Keep tool callback behavior aligned with the registration path: clients forced onto the
        // plain-tool fallback must receive text results even when the global MCP Apps flag is on.
        mcpAppToolsRenderable: route.renderable,
      };

      return tableauToolCallback(args, tableauRequestHandlerExtra);
    };

    if (appToolsRenderable && tool.app) {
      const { registeredTool, appResource } = await this._registerAppTool(tool, toolCallback);
      if (provisional) {
        const registerPlain = await this._preparePlainRegistration(tool, toolCallback);
        this._addProvisionalRegistration({
          route,
          registeredTool,
          appResource,
          hideWhenNotRenderable: isAppOnlyTool(tool) || !!tool.app.hideWhenUnsupported,
          registerPlain: () => {
            registerPlain();
          },
        });
      }
    } else if (tool.app?.hideWhenUnsupported) {
      return false;
    } else {
      const registeredTool = await this._registerTool(tool, toolCallback);
      if (provisional && appToolsRenderable && isAppOnlyTool(tool)) {
        this._addProvisionalRegistration({
          route,
          registeredTool,
          appResource: undefined,
          hideWhenNotRenderable: true,
          registerPlain: () => {},
        });
      }
    }
    return true;
  };

  /**
   * True on stdio before the `initialize` handshake. There tools are registered before
   * `connect()` (index.ts, index.combined.ts), so the client's capabilities are still unknown
   * (`initialize` always carries them, so after the handshake they are defined).
   * HTTP always builds a server per request or session with whatever the request carried, so it
   * never takes this path. A provisional registration takes the app path whenever every other
   * signal allows it, so the handshake can only ever downgrade it (never upgrade), and the
   * `UNKNOWN_UI_CAPABILITY_RENDERS_APPS` default does not apply: an `initialize` always carries
   * capabilities.
   */
  private _isProvisionalRegistration = (): boolean =>
    getConfig().transport === 'stdio' && this.capabilities === undefined;

  private _addProvisionalRegistration = (registration: ProvisionalAppRegistration): void => {
    this._provisionalAppRegistrations.push(registration);
    if (this._reconcileHookInstalled) {
      return;
    }
    this._reconcileHookInstalled = true;
    // Chain, don't replace: the combined bundle shares one SDK server with DesktopMcpServer.
    const sdkServer = this.mcpServer.server;
    const previous = sdkServer.oninitialized;
    sdkServer.oninitialized = () => {
      previous?.();
      this._reconcileProvisionalRegistrations();
    };
  };

  /**
   * Runs on `notifications/initialized`, when the client's capabilities are known. If the client
   * can't render MCP Apps, moves every provisional app registration to the plain path (or drops it
   * when it is app-only or `hideWhenUnsupported`), removes its app resource, and switches its
   * callback to the text/token flow. The SDK then sends `notifications/tools/list_changed`.
   *
   * Synchronous on purpose: the SDK dispatches each incoming message on its own microtask in
   * arrival order, so this finishes before any `tools/list` or `tools/call` sent after the
   * `initialized` notification is handled.
   */
  private _reconcileProvisionalRegistrations = (): void => {
    const registrations = this._provisionalAppRegistrations.splice(0);
    if (registrations.length === 0) {
      return;
    }
    const renderable = resolveMcpAppsRenderable({
      headerOverride: this._mcpAppsRenderableOverride,
      capabilities: this.capabilities,
      knownNoUiClient: isKnownNoUiClient(this.clientId),
      unknownDefault: getConfig().unknownUiCapabilityRendersApps,
    });
    if (renderable) {
      return;
    }
    for (const registration of registrations) {
      registration.route.renderable = false;
      registration.registeredTool.remove();
      registration.appResource?.remove();
      if (!registration.hideWhenNotRenderable) {
        registration.registerPlain();
      }
    }
    log({
      message: `Client did not advertise MCP Apps UI support; moved ${registrations.length} app tool(s) to the text flow`,
      level: 'info',
      logger: 'mcp-apps',
    });
  };

  private _collectToolsToRegister = async (
    tableauAuthInfo?: TableauAuthInfo,
    retryAdvice: string = RECONNECT_ADVICE,
    grantedScopes?: ReadonlyArray<string>,
  ): Promise<CollectedTools> => {
    const config = getConfig();
    const warnings: CollectedMessage[] = [];
    const notes: CollectedMessage[] = [];
    // Constructing args for invoking REST APIs outside of tool context
    const restApiArgs: RestApiArgs = {
      server: this,
      tableauAuthInfo,
      config,
      signal: AbortSignal.timeout(config.maxRequestTimeoutMs),
      disableLogging: true, // MCP server is not connected yet so we can't send logging notifications
    };
    const configOverrides = await getConfigWithOverrides({
      restApiArgs,
      requestOverrides: {}, // request overrides are not relevant when getting tools
    });

    const tableauServerInfo = await getTableauServerInfo(config.server || tableauAuthInfo?.server);

    const { includeTools, excludeTools } = configOverrides;

    const allTools = await Promise.all(
      webToolFactories.map((toolFactory) => toolFactory(this, tableauServerInfo.productVersion)),
    );

    // Share role and capability results across this registration pass.
    const registrationContext: RegistrationContext = {
      siteRole: await getCurrentUserSiteRole(restApiArgs),
    };

    // Names of role-gated tools hidden specifically because the role fetch FAILED
    // rather than because the caller's role was genuinely too low.
    const toolsOmittedForRoleFetchFailure: string[] = [];
    const toolsOmittedFromUnmetConditions = new Map<RegistrationCondition, string[]>();
    const toolsOmittedForIndeterminateConditions = new Map<RegistrationCondition, string[]>();
    // Tools hidden because the caller's OAuth token was not granted the scopes they require.
    const toolsOmittedForMissingScopes: string[] = [];

    // Omit tools the caller's token isn't authorized for, so we don't register an unusable tool: a tool
    // whose MCP scopes aren't granted (no MCP-layer access) or whose required Tableau API scopes aren't
    // granted (its REST calls would 403). An explicit, non-empty scope grant means we can tell what the
    // caller is authorized for; an absent or empty list means the grant is unknown (PAT, stdio,
    // X-Tableau-Auth passthrough, which carries scopes:[]) — assume full access and omit nothing.
    // With enforceScopes off the operator opted out of scope-based access control, so the grant isn't
    // authoritative — a caller can still present a non-empty grant that carries only API scopes and no
    // MCP scopes (e.g. requesting just tableau:mcp_site_settings:read), which must not omit every tool.
    // requiredMcpScopes already handles this: getRequiredMcpScopesForTool returns [] when enforcement is
    // off, so an empty set never omits and the MCP check needs no separate gate. requiredApiScopes does
    // NOT self-gate, so gate the API check explicitly to mirror request-time, which only enforces API
    // scopes when enforceScopes AND advertiseApiScopes are on (see authMiddleware) — otherwise that
    // API-only grant would omit every tool on its API scopes.
    const hasExplicitScopeGrant = grantedScopes !== undefined && grantedScopes.length > 0;
    const checkMcpScopes = hasExplicitScopeGrant;
    const checkApiScopes =
      hasExplicitScopeGrant && config.oauth.enforceScopes && config.oauth.advertiseApiScopes;
    // API scope enforcement also covers permissions needed to check tool availability. The MCP
    // wildcard and group scopes count as granting what they cover, as they do at request time.
    const isGranted = await getScopeGrantChecker(grantedScopes ?? []);
    const isMissing = (scope: string): boolean => !isGranted(scope);

    const toolsToRegister: typeof allTools = [];
    for (const tool of allTools) {
      if (await Provider.from(tool.disabled)) continue;
      // Combined registers Desktop's scaffold-data-app on this same server. Standalone web keeps its own.
      if (!this.ownsMcpServer && tool.name === 'scaffold-data-app') continue;
      if (includeTools.length > 0 && !includeTools.includes(tool.name)) continue;
      if (excludeTools.length > 0 && excludeTools.includes(tool.name)) continue;
      if (roleRequiresEnforcement(tool.minRequiredRole)) {
        const siteRole = registrationContext.siteRole;
        if (!siteRoleMeetsMinimum(siteRole, tool.minRequiredRole)) {
          // Omit tools when the caller is below the minimum role or their role cannot be fetched.
          // An `undefined` role means the fetch failed.
          if (siteRole === undefined) {
            toolsOmittedForRoleFetchFailure.push(tool.name);
          }
          continue;
        }
      }
      // Scope omission runs before the registration-condition checks so we never spend REST calls
      // probing conditions for a tool the caller's token already can't use — including the probe
      // scopes themselves, so a tool is omitted up front rather than failing its condition check.
      const missingScope =
        (checkMcpScopes && tool.requiredMcpScopes.some(isMissing)) ||
        (checkApiScopes && tool.requiredApiScopes.some(isMissing)) ||
        (checkApiScopes && tool.requiredConditionApiScopes.some(isMissing));
      if (missingScope) {
        toolsOmittedForMissingScopes.push(tool.name);
        continue;
      }
      if (tool.registrationConditions.length > 0) {
        const conditionCheckResult = await checkRegistrationConditions(
          tool.registrationConditions,
          registrationContext,
          restApiArgs,
        );
        if (!conditionCheckResult.registrationConditionsMet) {
          // Appends this tool to list of tools that failed under a particular condition
          const omitted = conditionCheckResult.indeterminate
            ? toolsOmittedForIndeterminateConditions
            : toolsOmittedFromUnmetConditions;
          const toolList = omitted.get(conditionCheckResult.failingCondition) || [];
          toolList.push(tool.name);
          omitted.set(conditionCheckResult.failingCondition, toolList);
          continue;
        }
      }
      toolsToRegister.push(tool);
    }

    if (toolsOmittedForMissingScopes.length > 0) {
      log({
        level: 'warning',
        logger: 'server',
        message:
          `${toolsOmittedForMissingScopes.length} tool(s) were omitted from this session because ` +
          "the caller's access token lacks their required scopes: " +
          `${toolsOmittedForMissingScopes.join(', ')}.`,
      });
      // A note, not a warning: the connection simply lacks these scopes — reconnect to grant them, or
      // leave it if the limit is deliberate. Scope omissions stay out of transientlyOmittedToolNames.
      notes.push({
        message: buildMissingScopesNote(toolsOmittedForMissingScopes),
        toolNames: toolsOmittedForMissingScopes,
      });
    }

    if (toolsOmittedForRoleFetchFailure.length > 0) {
      log({
        level: 'warning',
        logger: 'server',
        message:
          "Could not determine the current user's site role; " +
          `${toolsOmittedForRoleFetchFailure.length} role-gated tool(s) were omitted from this ` +
          `session: ${toolsOmittedForRoleFetchFailure.join(', ')}.`,
      });

      warnings.push({
        message: siteRoleUnavailableWarning(toolsOmittedForRoleFetchFailure, retryAdvice),
        toolNames: toolsOmittedForRoleFetchFailure,
      });
    }

    if (toolsOmittedFromUnmetConditions.size > 0) {
      const omittedByCondition = [...toolsOmittedFromUnmetConditions.entries()]
        .map(([condition, toolNames]) => `${condition}: ${toolNames.join(', ')}`)
        .join('; ');
      const omittedCount = [...toolsOmittedFromUnmetConditions.values()].reduce(
        (total, toolNames) => total + toolNames.length,
        0,
      );

      log({
        level: 'warning',
        logger: 'server',
        message:
          `${omittedCount} tool(s) were omitted from this session because their registration ` +
          `conditions were not met — ${omittedByCondition}.`,
      });

      // Appending one explanation per distinct unmet condition to initialization message, so a client has
      // context on why some tools were not registered.
      for (const [condition, toolNames] of toolsOmittedFromUnmetConditions) {
        notes.push({ message: getUnmetConditionInstructions(condition), toolNames });
      }
    }

    for (const [condition, toolNames] of toolsOmittedForIndeterminateConditions) {
      log({
        level: 'warning',
        logger: 'server',
        message:
          `${toolNames.length} tool(s) were omitted because the ${condition} check could not be ` +
          `completed: ${toolNames.join(', ')}.`,
      });
      warnings.push({
        message: getIndeterminateConditionWarning(condition, retryAdvice),
        toolNames,
      });
    }

    return {
      tools: toolsToRegister,
      warnings,
      notes,
      transientlyOmittedToolNames: [
        ...toolsOmittedForRoleFetchFailure,
        ...[...toolsOmittedForIndeterminateConditions.values()].flat(),
      ],
    };
  };

  /**
   * Resolves the tool's plain registration config and returns a synchronous registrar for it, so a
   * provisional stdio registration can be swapped to the plain path without awaiting.
   */
  private _preparePlainRegistration = async (
    tool: WebTool<any>,
    toolCallback: WebToolRegistrationCallback,
  ): Promise<() => RegisteredTool> => {
    const config = {
      title: await Provider.from(tool.title),
      description: await Provider.from(tool.description),
      inputSchema: toStandardSchema(await Provider.from(tool.paramsSchema)),
      annotations: await Provider.from(tool.annotations),
      _meta: await Provider.from(tool.meta),
    };
    return () => this.mcpServer.registerTool(tool.name, config, toolCallback);
  };

  private _registerTool = async (
    tool: WebTool<any>,
    toolCallback: WebToolRegistrationCallback,
  ): Promise<RegisteredTool> => (await this._preparePlainRegistration(tool, toolCallback))();

  private _registerAppTool = async (
    tool: WebTool<any>,
    toolCallback: WebToolRegistrationCallback,
  ): Promise<{ registeredTool: RegisteredTool; appResource: RegisteredResource }> => {
    invariant(tool.app, `Tool ${tool.name} is an app but no app details were provided`);

    const { resourceUri, htmlPath } = tool.app;

    // Register a tool with UI metadata. When the host calls this tool, it reads
    // `_meta.ui.resourceUri` to know which resource to fetch and render as an
    // interactive UI.
    const registeredTool = registerAppTool(
      this.mcpServer,
      tool.name,
      {
        title: (await Provider.from(tool.annotations)).title,
        description: await Provider.from(tool.description),
        inputSchema: toStandardSchema(await Provider.from(tool.paramsSchema)),
        annotations: await Provider.from(tool.annotations),
        _meta: {
          ui: {
            resourceUri,
          },
        },
      },
      toolCallback,
    );

    // Register the resource, which returns the bundled HTML/JavaScript for the UI.
    const config = getConfig();

    // Allow configured CSP domains
    const cspDomains = config.cspAllowedDomains;

    const appResource = registerAppResource(
      // @ts-expect-error -- ext-apps is ESM, so it types McpServer from the SDK's .d.mts while this
      // CommonJS project gets the .d.cts; the two ResourceTemplate classes don't match.
      this.mcpServer,
      tool.name,
      resourceUri,
      {
        mimeType: RESOURCE_MIME_TYPE,
      },
      async (): Promise<ReadResourceResult> => {
        const htmlContent = runningAsSea()
          ? readSeaAssetText(htmlPath)
          : await readFile(join(__dirname, htmlPath), 'utf-8');
        if (htmlContent === null) {
          throw new Error(`SEA app resource '${htmlPath}' is missing or unreadable`);
        }

        return {
          contents: [
            {
              uri: resourceUri,
              mimeType: RESOURCE_MIME_TYPE,
              text: htmlContent,
              _meta: {
                ui: {
                  csp: {
                    connectDomains: cspDomains,
                    resourceDomains: cspDomains,
                    frameDomains: cspDomains,
                  },
                },
              },
            },
          ],
        };
      },
    );

    // ext-apps types these against the SDK's .d.mts (see the @ts-expect-error above); the runtime
    // objects are the same RegisteredTool/RegisteredResource.
    return {
      registeredTool: registeredTool as unknown as RegisteredTool,
      appResource: appResource as unknown as RegisteredResource,
    };
  };
}
