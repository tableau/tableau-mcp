import {
  getUiCapability,
  registerAppTool,
  RESOURCE_URI_META_KEY,
} from '@modelcontextprotocol/ext-apps/server';
import {
  CallToolResult,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
  ServerContext,
  Tool as McpTool,
} from '@modelcontextprotocol/server';

import pkg from '../package.json';
import { getDesktopConfig } from './config.desktop.js';
import { WORKSHEET_PREVIEW_ROUTE } from './desktop/appInstructions.js';
import {
  DATA_ROOT,
  getConfiguredExpertiseDir,
  readResourceAsset,
  RESOURCES_ROOT,
} from './desktop/assets.js';
import { createCallDeadline } from './desktop/callDeadline.js';
import {
  emitEpisodeEvent,
  TOOL_PROFILE_NAMES,
  type ToolSchemaProfile,
} from './desktop/episode-events.js';
import {
  getExpertiseCorpusEntryCount,
  listExpertiseResources,
  readExpertiseResource,
} from './desktop/expertise/index.js';
import { apiVersionAtLeast, MIN_SUPPORTED_API_VERSION } from './desktop/externalApi/apiVersion.js';
import { discoverInstances } from './desktop/externalApi/discovery.js';
import { ExternalApiInstance } from './desktop/externalApi/types.js';
import { DESKTOP_MCP_NAME } from './desktop/externalApi/userAgent.js';
import { buildDesktopInstructions, EXPERTISE_TOOL_NAMES } from './desktop/instructions.js';
import { SessionManager } from './desktop/session/sessionManager.js';
import { DesktopApiVersionTooOldError } from './errors/mcpToolError.js';
import { log } from './logging/logger.js';
import { ClientInfo, Server } from './server.js';
import { registerSkills } from './skills/index.js';
import { DesktopTool } from './tools/desktop/tool.js';
import { TableauDesktopRequestHandlerExtra } from './tools/desktop/toolContext.js';
import { DesktopToolName } from './tools/desktop/toolName.js';
import {
  desktopAppToolFactories,
  desktopToolFactories,
  episodeToolFactories,
} from './tools/desktop/tools.js';
import { getRequestFields, toInputJsonSchema, toStandardSchema } from './tools/toolContext.js';
import { Provider } from './utils/provider.js';
import { registerAppHtmlResource } from './web/apps/appResource.js';

const serverName = DESKTOP_MCP_NAME;
const serverVersion = pkg.version;

/**
 * Small tool set for demos, selected by TOOL_PROFILE=demo. Registering fewer tools keeps the
 * serialized schemas small, which cuts per-turn latency and token cost. It holds the fast-path
 * and coordination tools plus the fallback chain (get-xml, apply-worksheet) the model
 * needs when the fast path cannot finish. Experimental: it may change or be removed in a minor
 * release.
 */
export const DEMO_TOOL_PROFILE: ReadonlySet<DesktopToolName> = new Set<DesktopToolName>([
  'bind-template',
  'run-dashboard-batch',
  'list-instances',
  'get-sheets',
  'list-available-fields',
  'get-xml',
  'apply-workbook',
  'apply-worksheet',
]);

/**
 * The default tool set, used when TOOL_PROFILE is unset or `dynamic-authoring`. It is the lean
 * native authoring surface: the author-* tools (calcs, sets, parameters, actions),
 * format-worksheets, ask-user, bind-template for single-view asks, the guarded
 * template artifact fallback, and refine-worksheet for top-N and sort edits in place. It also
 * includes search-expertise and read-expertise-resource, which are dropped when the expertise
 * library is empty. Workbook and data reads, navigation, dialog handling and scoped cached-XML
 * fallbacks are included. Clients that need more can use TOOL_PROFILE=full.
 */
export const DYNAMIC_AUTHORING_TOOL_PROFILE: ReadonlySet<DesktopToolName> =
  new Set<DesktopToolName>([
    'bind-template',
    'list-templates',
    'build-worksheets-from-templates',
    'refine-worksheet',
    'add-field',
    'remove-field',
    'resolve-field',
    // The manual field-edit path's read leg: mints the worksheetFile cache path that
    // add-field/remove-field/apply-worksheet consume. Without it the manual path cannot start.
    'get-xml',
    'export-worksheet-image',
    'export-dashboard-image',
    'export-storyboard-image',
    // The edit leg. apply-* no longer accepts a document, so the agent needs a way to
    // read a slice of the cached file and splice an edit back into it. Without these
    // two, an edit that add-field/remove-field/refine-worksheet cannot express has no
    // route at all.
    'read-cached-xml',
    'write-cached-xml',
    'apply-worksheet',
    'apply-dashboard',
    'apply-storyboard',
    'apply-workbook',
    'run-dashboard-batch',
    // Atomic navigation fallback: switch the workbook active window directly.
    'activate-sheet',
    'delete-sheet',
    'rename-sheet',
    'sort-worksheet',
    'show-me',
    'add-worksheet',
    'add-dashboard',
    'add-storyboard',
    'compose-story',
    'open-file',
    'list-saved-datasources',
    'set-start-page-visibility',
    'set-data-source-page-active',
    'save-workbook',
    'workbook-export-as',
    'close-workbook',
    'set-auto-updates-paused',
    'refresh-auto-updates',
    'reload-extensions',
    'get-workbook-extensions',
    'get-workspace-extensions',
    'reload-workspace-extension',
    'scaffold-data-app',
    // Workbook-level undo/redo — recover from a bad edit without hand-reverting XML.
    'undo-redo-workbook',
    'ask-user',
    'list-instances',
    'get-desktop-state',
    'get-app-info',
    'get-capabilities',
    'get-operations',
    'get-diagnostics',
    'get-active-dialogs',
    'invoke-dialog-action',
    'list-available-fields',
    'search-workbook-fields',
    'get-sheets',
    'get-show-me-options',
    'get-summary-data',
    'list-worksheet-logical-tables',
    'get-worksheet-underlying-data',
    'list-datasource-logical-tables',
    'get-datasource-underlying-data',
    'capture-window-screenshot',
    'get-datasources',
    'apply-datasource',
    'refresh-datasource',
    'author-calc',
    'validate-calculated-field',
    'author-set',
    'author-parameter',
    'author-action',
    'format-worksheets',
    'format-dashboard-zones',
    'set-member-colors',
    'read-expertise-resource',
    'search-expertise',
  ]);

/** Claude Code keeps these loaded under tool search; evals showed agents calling each blind. */
export const ALWAYS_LOAD_TOOL_NAMES: ReadonlySet<DesktopToolName> = new Set<DesktopToolName>([
  'rename-sheet',
  'read-expertise-resource',
  'run-dashboard-batch',
  'get-xml',
  'invoke-dialog-action',
  'search-expertise',
]);

const worksheetResourceUri = 'ui://tableau/worksheet.html';
const worksheetApp = {
  ui: { resourceUri: worksheetResourceUri },
  [RESOURCE_URI_META_KEY]: worksheetResourceUri,
};

function getDesktopToolMeta(
  name: DesktopToolName,
  annotations: McpTool['annotations'],
  appsEnabled: boolean,
): Pick<McpTool, '_meta'> {
  const app = name === 'show-worksheet-data' ? worksheetApp : undefined;
  const alwaysLoad = ALWAYS_LOAD_TOOL_NAMES.has(name);
  const modelOnly = appsEnabled && annotations?.readOnlyHint !== true;
  if (!app && !alwaysLoad && !modelOnly) return {};

  return {
    _meta: {
      ...app,
      ...(alwaysLoad && { 'anthropic/alwaysLoad': true }),
      ...(modelOnly && { ui: { ...app?.ui, visibility: ['model'] } }),
    },
  };
}

/**
 * Select the tools to register for a TOOL_PROFILE value (already trimmed and lowercased by
 * Config). Unset or `dynamic-authoring` gives the default lean set. `demo` gives its named
 * subset. `full` and `combined-lean` give every Desktop tool (the lean half of
 * `combined-lean` is the Web side, handled by WebMcpServer). Any other value logs a warning and
 * gives the default set. Pure apart from that warning, so it can be unit-tested without the
 * server or env.
 */
export function selectToolsForProfile<T extends { name: DesktopToolName }>(
  tools: T[],
  profile: string,
): T[] {
  if (profile === '' || profile === 'dynamic-authoring') {
    return selectDefaultTools(tools);
  }
  if (profile === 'demo') {
    return tools.filter((tool) => DEMO_TOOL_PROFILE.has(tool.name));
  }
  if (profile === 'full' || profile === 'combined-lean') {
    return tools;
  }
  log({
    message: `Unknown TOOL_PROFILE "${profile}"; expected one of ${TOOL_PROFILE_NAMES.join(', ')}. Using the default (dynamic-authoring).`,
    level: 'warning',
    logger: 'DesktopMcpServer',
  });
  return selectDefaultTools(tools);
}

function selectDefaultTools<T extends { name: DesktopToolName }>(tools: T[]): T[] {
  return tools.filter((tool) => DYNAMIC_AUTHORING_TOOL_PROFILE.has(tool.name));
}

export function withoutUnservedExpertiseTools<T extends { name: DesktopToolName }>(
  tools: T[],
  expertiseAvailable: boolean,
): T[] {
  return expertiseAvailable ? tools : tools.filter((tool) => !EXPERTISE_TOOL_NAMES.has(tool.name));
}

export function pinnedApiVersion(
  instances: Array<ExternalApiInstance>,
  pinnedSessionId: string | undefined,
): string | undefined {
  if (pinnedSessionId === undefined) {
    return undefined;
  }
  return instances.find((instance) => String(instance.pid) === pinnedSessionId)?.apiVersion;
}

/**
 * Drop tools whose {@link DesktopTool.minApiVersion} floor exceeds the connected Desktop's
 * API version. Fails open: an unknown connected version keeps every tool.
 */
export function filterToolsByApiVersion<T extends { minApiVersion?: string }>(
  tools: T[],
  connectedApiVersion: string | undefined,
): T[] {
  if (connectedApiVersion === undefined) {
    return tools;
  }
  return tools.filter(
    (tool) =>
      tool.minApiVersion === undefined ||
      apiVersionAtLeast(connectedApiVersion, tool.minApiVersion),
  );
}

export function assertServesApiVersion<T extends { name: string; minApiVersion?: string }>(
  tool: T,
  registeredTools: T[],
  desktopApiVersion: string | undefined,
): void {
  const { name, minApiVersion } = tool;
  if (
    minApiVersion === undefined ||
    desktopApiVersion === undefined ||
    apiVersionAtLeast(desktopApiVersion, minApiVersion)
  ) {
    return;
  }
  const served = new Set(filterToolsByApiVersion(registeredTools, desktopApiVersion));
  throw new DesktopApiVersionTooOldError({
    tool: name,
    minApiVersion,
    desktopApiVersion,
    unservedTools: registeredTools
      .filter((registered) => !served.has(registered))
      .map((registered) => registered.name),
  });
}

export function warnIfUnsupportedApiVersion(connectedApiVersion: string | undefined): void {
  if (
    connectedApiVersion === undefined ||
    apiVersionAtLeast(connectedApiVersion, MIN_SUPPORTED_API_VERSION)
  ) {
    return;
  }
  log({
    message: `The connected Desktop serves External Client API v${connectedApiVersion}, which is older than v${MIN_SUPPORTED_API_VERSION}, the oldest version this server supports. Update Tableau Desktop.`,
    level: 'warning',
    logger: 'DesktopMcpServer',
  });
}

export { DATA_ROOT, RESOURCES_ROOT };

// Default (unpinned) routing guidance sent at initialize, so clients without a skill still
// get routing for the template fast path. The server builds per-session text at connect time,
// and demo gets different text. Generated from the typed route table so route
// edits are pinned by tests instead of drifting as prose.
export const DESKTOP_INSTRUCTIONS = buildDesktopInstructions({
  sessionPinned: false,
  expertiseAvailable: true,
});

function logAppToolCall(
  name: DesktopToolName,
  args: unknown,
  result: CallToolResult | undefined,
  ms: number,
): void {
  const { session, maxRows } = (args ?? {}) as { session?: unknown; maxRows?: unknown };
  const parts = [`MCP Apps tool call (model or view): ${name}`];
  if (typeof session === 'string') {
    parts.push(`session=${/^\d{1,10}$/.test(session) ? session : 'invalid'}`);
  }
  if (Number.isFinite(maxRows)) parts.push(`maxRows=${maxRows}`);

  if (name === 'show-worksheet-data') {
    const data = result?.structuredContent;
    if (
      data &&
      typeof data === 'object' &&
      'rowCount' in data &&
      typeof data.rowCount === 'number'
    ) {
      parts.push(`rows=${data.rowCount}`);
    }
  } else if (name === 'get-summary-data') {
    try {
      const block = result?.content.find((item) => item.type === 'text');
      const rows = block && JSON.parse(block.text)?.summaryData?.rows;
      if (Array.isArray(rows)) parts.push(`rows=${rows.length}`);
    } catch {
      // Errors can arrive as plain text.
    }
  }

  parts.push(`ms=${Math.round(ms)}`, !result || result.isError ? 'error' : 'ok');
  log({ message: parts.join(' '), level: 'info', logger: 'DesktopMcpServer' });
}

export class DesktopMcpServer extends Server {
  private readonly sessionManager = new SessionManager();
  private expertiseCorpusChecked = false;
  private appClientSupportLogged = false;
  private servedTools = new Set<DesktopToolName>();

  isToolServed(name: DesktopToolName): boolean {
    return this.servedTools.has(name);
  }

  constructor({ mcpServer, clientInfo }: { mcpServer?: McpServer; clientInfo?: ClientInfo } = {}) {
    const config = getDesktopConfig();
    super({
      mcpServer,
      clientInfo,
      serverName,
      serverVersion,
      instructions: buildDesktopInstructions({
        sessionPinned: config.desktopSessionId !== undefined,
        profile: config.toolProfile,
        appRoutes:
          mcpServer === undefined && config.desktopMcpApps ? [WORKSHEET_PREVIEW_ROUTE] : [],
        expertiseAvailable: getExpertiseCorpusEntryCount() > 0,
      }),
    });
  }

  registerResources = async (): Promise<void> => {
    if (!this.expertiseCorpusChecked) {
      this.expertiseCorpusChecked = true;
      if (getExpertiseCorpusEntryCount() === 0) {
        const configuredDir = getConfiguredExpertiseDir();
        log({
          message: configuredDir
            ? `Expertise corpus is empty; expected assets under ${configuredDir}`
            : 'Expertise corpus is empty; set TABLEAU_EXPERTISE_DIR to an expertise root to serve one',
          level: 'warning',
          logger: 'DesktopMcpServer',
        });
      }
    }
    await this._registerDashboardXmlGuide();
    if (getExpertiseCorpusEntryCount() > 0) {
      this._registerExpertiseResources();
    }
  };

  private logAppClientSupport = (): void => {
    if (this.appClientSupportLogged) return;
    this.appClientSupportLogged = true;

    const client = this.clientInfo;
    const ui = getUiCapability(this.capabilities);
    const mimeTypes = Array.isArray(ui?.mimeTypes)
      ? ui.mimeTypes.filter((type) => typeof type === 'string')
      : [];
    const support = ui ? `declared (${mimeTypes.join(', ') || 'no MIME types'})` : 'not declared';
    log({
      message: `MCP Apps client support: ${support}${client ? ` [${client.name} ${client.version}]` : ''}`,
      level: 'info',
      logger: 'DesktopMcpServer',
    });
  };

  registerTools = async (): Promise<void> => {
    const config = getDesktopConfig();
    const tools = await this._getToolsToRegister();
    this.servedTools = new Set(tools.map((tool) => tool.name));
    const appsEnabled = this.ownsMcpServer && config.desktopMcpApps;
    const hasView = tools.some((tool) => tool.name === 'show-worksheet-data');
    if (appsEnabled) {
      this.mcpServer.server.oninitialized = this.logAppClientSupport;
    }
    const listedTools = await Promise.all(
      tools.map((tool) => getDesktopToolListEntry(tool, appsEnabled)),
    );

    log({
      message: 'Desktop transport ACTIVE: External Client API (Athena V0)',
      level: 'info',
      logger: 'DesktopMcpServer',
    });

    for (const [index, tool] of tools.entries()) {
      const { name, title, description, paramsSchema, callback } = tool;
      const { annotations, _meta } = listedTools[index];
      const ui = _meta?.ui as { visibility?: string[] } | undefined;
      const logCalls = appsEnabled && hasView && (ui?.visibility?.includes('app') ?? true);
      const toolCallback = async (args: unknown, extra: ServerContext): Promise<CallToolResult> => {
        const tableauToolCallback = await Provider.from(callback);
        // One clock per tool call, composed into extra.signal so the socket really aborts.
        const deadline = createCallDeadline({
          clientSignal: extra.mcpReq.signal,
          budgetMs: config.desktopCallTimeoutMs,
        });

        const start = logCalls ? performance.now() : undefined;
        let result: CallToolResult | undefined;
        try {
          const tableauRequestHandlerExtra: TableauDesktopRequestHandlerExtra = {
            ...getRequestFields(extra),
            signal: deadline.signal,
            deadline,
            config,
            getExecutor: async (sessionId: string) => {
              const executor = await this.sessionManager.getExecutor(sessionId);
              assertServesApiVersion(tool, tools, executor.desktopApiVersion);
              return executor;
            },
            server: this,
          };

          result = await tableauToolCallback(args, tableauRequestHandlerExtra);
          return result;
        } finally {
          deadline.dispose();
          if (start !== undefined) logAppToolCall(name, args, result, performance.now() - start);
        }
      };

      const definition = {
        title: await Provider.from(title),
        description: await Provider.from(description),
        inputSchema: toStandardSchema(await Provider.from(paramsSchema)),
        annotations,
      };
      if (_meta && typeof _meta[RESOURCE_URI_META_KEY] === 'string') {
        registerAppTool(this.mcpServer, name, { ...definition, _meta }, toolCallback);
        registerAppHtmlResource(
          this.mcpServer,
          name,
          _meta[RESOURCE_URI_META_KEY],
          'desktop/apps/worksheet.html',
          undefined,
          (uri) =>
            log({
              message: `MCP Apps resource read: ${uri}`,
              level: 'info',
              logger: 'DesktopMcpServer',
            }),
        );
      } else {
        this.mcpServer.registerTool(name, { ...definition, _meta }, toolCallback);
      }
    }

    const instructions = buildDesktopInstructions({
      sessionPinned: config.desktopSessionId !== undefined,
      profile: config.toolProfile,
      appRoutes: hasView ? [WORKSHEET_PREVIEW_ROUTE] : [],
      expertiseAvailable: getExpertiseCorpusEntryCount() > 0,
    });
    await emitEpisodeEvent(config, {
      type: 'tool_schemas_registered',
      surface: 'desktop',
      profile: normalizeToolSchemaProfile(config.toolProfile),
      tool_count: listedTools.length,
      schemas_json_chars: JSON.stringify(listedTools.map(getModelFacingToolEntry)).length,
      instructions_chars: instructions.length,
    });

    // Slim tools/list (no $schema dialect tags): only when this server owns the
    // McpServer. On the combined variant's shared server, overriding tools/list
    // would hide the web half's tools (including ones combined-lean registers late).
    if (this.ownsMcpServer) {
      this.mcpServer.server.setRequestHandler('tools/list', async () => ({
        tools: listedTools,
      }));
    }

    await this.enableSkillsCapability();
    await registerSkills(this);
  };

  protected _getToolsToRegister = async (): Promise<Array<DesktopTool<any>>> => {
    const config = getDesktopConfig();
    const factories = [
      ...desktopToolFactories,
      ...(config.episodeEventsEnabled ? episodeToolFactories : []),
    ];
    const allTools = factories.map((toolFactory) => toolFactory(this));
    const baseTools = withoutUnservedExpertiseTools(
      selectToolsForProfile(allTools, config.toolProfile),
      getExpertiseCorpusEntryCount() > 0,
    );

    const profileTools =
      this.ownsMcpServer &&
      config.desktopMcpApps &&
      baseTools.some((tool) => tool.name === 'get-summary-data')
        ? [...baseTools, ...desktopAppToolFactories.map((factory) => factory(this))]
        : baseTools;

    const connectedApiVersion = pinnedApiVersion(
      discoverInstances({ discoveryDir: config.externalApiDiscoveryDir }),
      config.desktopSessionId,
    );
    warnIfUnsupportedApiVersion(connectedApiVersion);
    const gatedTools = filterToolsByApiVersion(profileTools, connectedApiVersion);

    if (gatedTools.length < profileTools.length) {
      const dropped = profileTools
        .filter((tool) => !gatedTools.includes(tool))
        .map((tool) => tool.name);
      log({
        message: `Hiding ${dropped.length} tool(s) the connected Desktop API v${connectedApiVersion} does not serve: ${dropped.join(', ')}`,
        level: 'info',
        logger: 'DesktopMcpServer',
      });
    }
    return gatedTools;
  };

  private _registerExpertiseResources = (): void => {
    const template = new ResourceTemplate('expertise://tableau/{+slug}', {
      list: () => ({
        resources: listExpertiseResources().map(({ uri, name, description, mimeType }) => ({
          uri,
          name,
          description,
          mimeType,
        })),
      }),
    });

    this.registerResource({
      name: 'tableau-expertise',
      title: 'Tableau authoring expertise',
      description:
        'Expertise modules scanned from the configured expertise root (TABLEAU_EXPERTISE_DIR)',
      template,
      readTemplateCallback: (uri, variables) => {
        const slug = variables['slug'];
        if (typeof slug !== 'string' || !slug) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Missing expertise slug in URI.',
          );
        }
        const text = readExpertiseResource(`expertise://tableau/${slug}`);
        if (!text) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Unknown expertise resource: expertise://tableau/${slug}`,
          );
        }
        return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] };
      },
    });
  };

  private _registerDashboardXmlGuide = async (): Promise<void> => {
    const text = readResourceAsset('dashboard-xml-guide.md');
    if (text === null) {
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        'Dashboard layout guide asset not found.',
      );
    }
    this.registerResource({
      name: 'dashboard-xml-guide',
      uri: 'tableau://docs/dashboard-xml-guide',
      title: 'Dashboard layout editing guide',
      description: 'Zone positioning, layouts, and best practices for dashboard editing',
      text,
      mimeType: 'text/markdown',
    });
  };
}

function normalizeToolSchemaProfile(profile: string): ToolSchemaProfile {
  return (TOOL_PROFILE_NAMES as readonly string[]).includes(profile)
    ? (profile as ToolSchemaProfile)
    : 'dynamic-authoring';
}

export async function getDesktopToolListEntry(
  tool: DesktopTool<any>,
  appsEnabled = false,
): Promise<McpTool> {
  // Same conversion the SDK's own tools/list applies, minus the $schema dialect tag.
  const inputSchema = toInputJsonSchema(
    toStandardSchema(await Provider.from(tool.paramsSchema)),
  ) as McpTool['inputSchema'] & { $schema?: string };
  delete inputSchema.$schema;
  stripEmptySchemaNoise(inputSchema);
  const annotations = await Provider.from(tool.annotations);

  return {
    name: tool.name,
    title: await Provider.from(tool.title),
    description: await Provider.from(tool.description),
    inputSchema,
    annotations,
    ...getDesktopToolMeta(tool.name, annotations, appsEnabled),
  };
}

// zod 4 emits empty descriptions and `propertyNames: {type: 'string'}` on every record (JSON keys
// are always strings); neither tells the model anything, and both count against the size budget.
export function stripEmptySchemaNoise(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(stripEmptySchemaNoise);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (obj.description === '') delete obj.description;
  const names = obj.propertyNames as Record<string, unknown> | undefined;
  if (
    obj.type === 'object' &&
    names &&
    Object.keys(names).length === 1 &&
    names.type === 'string'
  ) {
    delete obj.propertyNames;
  }
  Object.values(obj).forEach(stripEmptySchemaNoise);
}

// _meta is a client flag (Claude Code reads alwaysLoad from it); it never reaches the model.
export function getModelFacingToolEntry({ _meta, ...modelFacing }: McpTool): McpTool {
  return modelFacing;
}
