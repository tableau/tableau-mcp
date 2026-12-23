import {
  fromJsonSchema,
  JsonSchemaType,
  StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { getConfig } from '../../../config.js';
import { McpToolError } from '../../../errors/mcpToolError.js';
import { isKnowledgeWriteToolsEnabled } from '../../../features/knowledgeTools.js';
import { log } from '../../../logging/logger.js';
import { useRestApi } from '../../../restApiInstance.js';
import {
  knowledgeToolManifestSchema,
  knowledgeToolSchema,
} from '../../../sdks/tableau/apis/knowledgeApi.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import type { WebMcpServer } from '../../../server.web.js';
import { TableauAuthInfo } from '../../../server/oauth/schemas.js';
import { getScopeGrantChecker, McpScope } from '../../../server/oauth/scopes.js';
import { isAxiosError } from '../../../utils/axios.js';
import { WebTool } from '../tool.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';
import { WebToolName } from '../toolName.js';

export type KnowledgeTool = z.infer<typeof knowledgeToolSchema>;

const MCP_READ_SCOPE = 'tableau:mcp:knowledge:read';
const MCP_WRITE_SCOPE = 'tableau:mcp:knowledge:write';

// The one list MCP keeps: which TK tools it offers, the MCP scope each needs, and the v1 tool it
// replaces (so INCLUDE_TOOLS/EXCLUDE_TOOLS keep working with the names admins already use). TK owns
// each tool's description, schemas and annotations.
export const OFFERED_KNOWLEDGE_TOOLS = {
  get_node: { mcpScope: MCP_READ_SCOPE, group: 'query-knowledge-context' },
  search_edges: { mcpScope: MCP_READ_SCOPE, group: 'query-knowledge-context' },
  query_graph: { mcpScope: MCP_READ_SCOPE, group: 'query-knowledge-context' },
  get_lineage: { mcpScope: MCP_READ_SCOPE, group: 'query-knowledge-context' },
  get_node_impact: { mcpScope: MCP_READ_SCOPE, group: 'query-knowledge-context' },
  calculated_field_duplications: { mcpScope: MCP_READ_SCOPE, group: 'query-knowledge-context' },
  list_graphs: { mcpScope: MCP_READ_SCOPE, group: 'inspect-knowledge-context' },
  search_semantic_statements: { mcpScope: MCP_READ_SCOPE, group: 'inspect-knowledge-context' },
  create_semantic_statements: { mcpScope: MCP_WRITE_SCOPE, group: 'manage-knowledge-context' },
  update_semantic_statements: { mcpScope: MCP_WRITE_SCOPE, group: 'manage-knowledge-context' },
  delete_semantic_statements: { mcpScope: MCP_WRITE_SCOPE, group: 'manage-knowledge-context' },
} as const satisfies Record<string, { mcpScope: McpScope; group: WebToolName }>;

type KnowledgeToolName = keyof typeof OFFERED_KNOWLEDGE_TOOLS;
type KnowledgeWebTool = WebTool<StandardSchemaWithJSON<Record<string, unknown>>>;

function isOffered(name: string): name is KnowledgeToolName {
  return Object.hasOwn(OFFERED_KNOWLEDGE_TOOLS, name);
}

export const REPLACED_KNOWLEDGE_V1_TOOLS: ReadonlySet<string> = new Set(
  Object.values(OFFERED_KNOWLEDGE_TOOLS).map(({ group }) => group),
);

const READ_SCOPE = 'tableau:knowledge:read';
const WRITE_SCOPE = 'tableau:knowledge:write';
const CACHE_TTL_MS = 5 * 60 * 1000;
const MANIFEST_TIMEOUT_MS = 2000;
const MANIFEST_ATTEMPTS = 3;

type Manifest = { tools: KnowledgeTool[]; instructions: string };
type CachedManifest = Manifest & { expiresAt: number };
const manifestCache = new Map<string, CachedManifest>();
const warnedUnsupportedToolNames = new Set<string>();

export function clearKnowledgeToolCache(): void {
  manifestCache.clear();
  warnedUnsupportedToolNames.clear();
}

/** The manifest depends on the user's role, so without a user id there is no safe key and no caching. */
function getCacheKey(
  authInfo: TableauAuthInfo | undefined,
  grantedScopes: ReadonlyArray<string> | undefined,
): string | undefined {
  if (!authInfo?.userId) {
    return undefined;
  }
  return [
    getConfig().server || authInfo.server,
    authInfo.siteId ?? '',
    authInfo.userId,
    [...(grantedScopes ?? [])].sort().join(' '),
  ].join('|');
}

/** Whether the client's MCP scopes allow the tool; with no scope grant to check, all are allowed. */
export function isAllowedByMcpScopes(
  mcpScope: McpScope,
  isGranted: ((scope: string) => boolean) | undefined,
): boolean {
  return !isGranted || isGranted(mcpScope);
}

function isWriteScope(mcpScope: McpScope): boolean {
  return mcpScope === MCP_WRITE_SCOPE;
}

function warnOnUnsupportedTools(tools: KnowledgeTool[]): void {
  for (const { name } of tools) {
    if (isOffered(name) || warnedUnsupportedToolNames.has(name)) continue;
    warnedUnsupportedToolNames.add(name);
    log({
      message: `knowledge v2 manifest lists ${name}, which this MCP version does not offer`,
      level: 'warning',
      logger: 'knowledge-v2',
    });
  }
}

async function getManifest(
  server: WebMcpServer,
  authInfo: TableauAuthInfo | undefined,
  grantedScopes: ReadonlyArray<string> | undefined,
): Promise<Manifest> {
  const key = getCacheKey(authInfo, grantedScopes);
  const cached = key === undefined ? undefined : manifestCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }
  deleteExpiredManifests();
  const manifest = await fetchManifestWithRetries(server, authInfo);
  const fetched = { tools: manifest.tools, instructions: manifest.instructions };
  if (key !== undefined) {
    manifestCache.set(key, { ...fetched, expiresAt: Date.now() + CACHE_TTL_MS });
  }
  return fetched;
}

/** A 4xx answer will not change on a retry; a timeout, network error or 5xx may. */
function isRetryable(error: unknown): boolean {
  return !(isAxiosError(error) && error.response && error.response.status < 500);
}

async function fetchManifestWithRetries(
  server: WebMcpServer,
  authInfo: TableauAuthInfo | undefined,
): Promise<z.infer<typeof knowledgeToolManifestSchema>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchManifest(server, authInfo);
    } catch (error) {
      if (attempt >= MANIFEST_ATTEMPTS || !isRetryable(error)) throw error;
    }
  }
}

function fetchManifest(
  server: WebMcpServer,
  authInfo: TableauAuthInfo | undefined,
): Promise<z.infer<typeof knowledgeToolManifestSchema>> {
  return useRestApi({
    config: getConfig(),
    server,
    signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    tableauAuthInfo: authInfo,
    setSiteLuid: () => {},
    setUserLuid: () => {},
    disableLogging: true,
    jwtScopes: [READ_SCOPE],
    callback: (restApi) => restApi.knowledgeMethods.listTools(),
  });
}

function deleteExpiredManifests(): void {
  const now = Date.now();
  for (const [key, { expiresAt }] of manifestCache) {
    if (expiresAt <= now) manifestCache.delete(key);
  }
}

async function callKnowledgeTool(
  extra: TableauWebRequestHandlerExtra,
  toolName: KnowledgeToolName,
  args: Record<string, unknown>,
): Promise<Result<unknown, McpToolError>> {
  const isWrite = isWriteScope(OFFERED_KNOWLEDGE_TOOLS[toolName].mcpScope);
  try {
    return new Ok(
      await useRestApi({
        ...extra,
        jwtScopes: [isWrite ? WRITE_SCOPE : READ_SCOPE],
        callback: (restApi) => restApi.knowledgeMethods.callTool(toolName, args),
      }),
    );
  } catch (error) {
    if (isAxiosError(error) && error.response && error.response.status < 500) {
      return new McpToolError({
        type: 'knowledge-tool-client-error',
        message: JSON.stringify(error.response.data),
        statusCode: error.response.status,
      }).toErr();
    }
    throw error;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createKnowledgeTool(
  server: WebMcpServer,
  spec: KnowledgeTool & { name: KnowledgeToolName },
): KnowledgeWebTool {
  const { mcpScope, group } = OFFERED_KNOWLEDGE_TOOLS[spec.name];
  const tool: KnowledgeWebTool = new WebTool({
    server,
    // WebTool looks up scopes by a known tool name, so it is built as its v1 group (same scopes)
    // and renamed below.
    name: group,
    description: spec.description,
    paramsSchema: fromJsonSchema<Record<string, unknown>>(spec.inputSchema as JsonSchemaType),
    annotations: {
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
      ...spec.annotations,
      title: spec.title,
    },
    minRequiredRole: isWriteScope(mcpScope) ? SiteRole.CREATOR : SiteRole.VIEWER,
    callback: async (args, extra) =>
      tool.logAndExecute({
        extra,
        args,
        callback: () => callKnowledgeTool(extra, spec.name, args),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
        getSuccessResult: (result) => ({
          content: [{ type: 'text', text: JSON.stringify(result) }],
          ...(isObject(result) && { structuredContent: result }),
        }),
      }),
  });
  Object.assign(tool, { name: spec.name });
  return tool;
}

/** Build each TK tool that MCP offers and the admin lists, the caller's role and site, and the client's scopes allow. */
export async function getKnowledgeV2Tools(
  server: WebMcpServer,
  authInfo: TableauAuthInfo | undefined,
  grantedScopes: ReadonlyArray<string> | undefined,
  { includeTools, excludeTools }: { includeTools: WebToolName[]; excludeTools: WebToolName[] },
): Promise<{ tools: KnowledgeWebTool[]; instructions: string }> {
  const manifest = await getManifest(server, authInfo, grantedScopes);
  warnOnUnsupportedTools(manifest.tools);
  const isGranted =
    getConfig().oauth.enforceScopes && grantedScopes?.length
      ? await getScopeGrantChecker(grantedScopes)
      : undefined;
  const writesEnabled = await isKnowledgeWriteToolsEnabled(getConfig());
  const tools = manifest.tools
    .filter((spec): spec is KnowledgeTool & { name: KnowledgeToolName } => isOffered(spec.name))
    .filter(({ name }) => {
      const { mcpScope, group } = OFFERED_KNOWLEDGE_TOOLS[name];
      return (
        (writesEnabled || !isWriteScope(mcpScope)) &&
        (includeTools.length === 0 || includeTools.includes(group)) &&
        !excludeTools.includes(group) &&
        isAllowedByMcpScopes(mcpScope, isGranted)
      );
    })
    .map((spec) => createKnowledgeTool(server, spec));
  return { tools, instructions: manifest.instructions };
}
