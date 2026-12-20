import {
  CallToolResult,
  fromJsonSchema,
  JsonSchemaType,
  ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';

import { getConfig } from '../../../config.js';
import { log } from '../../../logging/logger.js';
import { useRestApi } from '../../../restApiInstance.js';
import { knowledgeToolSchema } from '../../../sdks/tableau/apis/knowledgeApi.js';
import type { WebMcpServer } from '../../../server.web.js';
import { getTableauAuthInfo } from '../../../server/oauth/getTableauAuthInfo.js';
import { TableauAuthInfo } from '../../../server/oauth/schemas.js';
import { getScopeGrantChecker } from '../../../server/oauth/scopes.js';
import { isAxiosError } from '../../../utils/axios.js';
import { getRequestFields } from '../../toolContext.js';

export type KnowledgeTool = z.infer<typeof knowledgeToolSchema>;

// The one list MCP keeps: which TK tools it offers. TK owns each tool's description and schemas.
export const OFFERED_KNOWLEDGE_TOOLS: ReadonlySet<string> = new Set([
  'calculated_field_duplications',
  'get_lineage',
  'get_node',
  'get_node_impact',
  'list_graphs',
  'list_nodes',
  'query_graph',
  'search_edges',
  'search_nodes',
  'search_semantic_statements',
  'search_sources',
  'search_suggestions',
]);

// TK offers no write tool on MCP yet, so manage-knowledge-context stays.
export const REPLACED_KNOWLEDGE_V1_TOOLS: ReadonlySet<string> = new Set([
  'query-knowledge-context',
  'inspect-knowledge-context',
]);

const READ_SCOPE = 'tableau:knowledge:read';
const WRITE_SCOPE = 'tableau:knowledge:write';
const MCP_READ_SCOPE = 'tableau:mcp:knowledge:read';
const MCP_WRITE_SCOPE = 'tableau:mcp:knowledge:write';
const CACHE_TTL_MS = 5 * 60 * 1000;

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
  tool: KnowledgeTool,
  isGranted: ((scope: string) => boolean) | undefined,
): boolean {
  return !isGranted || isGranted(tool.annotations.readOnlyHint ? MCP_READ_SCOPE : MCP_WRITE_SCOPE);
}

function warnOnUnsupportedTools(tools: KnowledgeTool[]): void {
  for (const { name } of tools) {
    if (OFFERED_KNOWLEDGE_TOOLS.has(name) || warnedUnsupportedToolNames.has(name)) continue;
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
  const config = getConfig();
  const manifest = await useRestApi({
    config,
    server,
    signal: AbortSignal.timeout(config.maxRequestTimeoutMs),
    tableauAuthInfo: authInfo,
    setSiteLuid: () => {},
    setUserLuid: () => {},
    disableLogging: true,
    jwtScopes: [READ_SCOPE],
    callback: (restApi) => restApi.knowledgeMethods.listTools(),
  });
  const fetched = { tools: manifest.tools, instructions: manifest.instructions };
  if (key !== undefined) {
    manifestCache.set(key, { ...fetched, expiresAt: Date.now() + CACHE_TTL_MS });
  }
  return fetched;
}

function deleteExpiredManifests(): void {
  const now = Date.now();
  for (const [key, { expiresAt }] of manifestCache) {
    if (expiresAt <= now) manifestCache.delete(key);
  }
}

async function callKnowledgeTool(
  server: WebMcpServer,
  tool: KnowledgeTool,
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<CallToolResult> {
  const startedAt = Date.now();
  let outcome = 'success';
  try {
    const result = await useRestApi({
      ...getRequestFields(ctx),
      config: getConfig(),
      server,
      tableauAuthInfo: getTableauAuthInfo(ctx.http?.authInfo),
      setSiteLuid: () => {},
      setUserLuid: () => {},
      jwtScopes: [tool.annotations.readOnlyHint ? READ_SCOPE : WRITE_SCOPE],
      callback: (restApi) => restApi.knowledgeMethods.callTool(tool.name, args),
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      ...(isObject(result) && { structuredContent: result }),
    };
  } catch (error) {
    if (isAxiosError(error) && error.response && error.response.status < 500) {
      outcome = `client_error_${error.response.status}`;
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(error.response.data) }],
      };
    }
    outcome = 'error';
    throw error;
  } finally {
    log({
      message: `knowledge v2 tool ${tool.name} ${outcome} in ${Date.now() - startedAt} ms`,
      level: 'info',
      logger: 'knowledge-v2',
    });
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Register each TK tool that MCP offers, the caller's role and site allow, and the client's scopes allow. */
export async function registerKnowledgeV2Tools(
  server: WebMcpServer,
  authInfo: TableauAuthInfo | undefined,
  grantedScopes: ReadonlyArray<string> | undefined,
): Promise<{ toolNames: string[]; instructions: string }> {
  const manifest = await getManifest(server, authInfo, grantedScopes);
  warnOnUnsupportedTools(manifest.tools);
  const isGranted =
    getConfig().oauth.enforceScopes && grantedScopes?.length
      ? await getScopeGrantChecker(grantedScopes)
      : undefined;
  const tools = manifest.tools.filter(
    (tool) => OFFERED_KNOWLEDGE_TOOLS.has(tool.name) && isAllowedByMcpScopes(tool, isGranted),
  );
  for (const tool of tools) {
    server.mcpServer.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(tool.inputSchema as JsonSchemaType),
        annotations: { title: tool.title, ...tool.annotations },
      },
      (args: Record<string, unknown>, ctx: ServerContext) =>
        callKnowledgeTool(server, tool, args, ctx),
    );
  }
  return { toolNames: tools.map((tool) => tool.name), instructions: manifest.instructions };
}
