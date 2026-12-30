import {
  fromJsonSchema,
  JsonSchemaType,
  StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';

import { getConfig } from '../../../config.js';
import { FeatureDisabledError, McpToolError } from '../../../errors/mcpToolError.js';
import {
  isKnowledgeToolsEnabled,
  isKnowledgeWriteToolsEnabled,
} from '../../../features/knowledgeTools.js';
import { log } from '../../../logging/logger.js';
import { useRestApi } from '../../../restApiInstance.js';
import type {
  KnowledgeTool,
  KnowledgeToolManifest,
} from '../../../sdks/tableau/apis/knowledgeApi.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import type { WebMcpServer } from '../../../server.web.js';
import { TableauAuthInfo } from '../../../server/oauth/schemas.js';
import type { TableauApiScope } from '../../../server/oauth/scopes.js';
import { isAxiosError } from '../../../utils/axios.js';
import { ExpiringMap } from '../../../utils/expiringMap.js';
import { milliseconds } from '../../../utils/milliseconds.js';
import { retry } from '../../../utils/retry.js';
import { REGISTRATION_CONDITION_API_SCOPES } from '../registrationConditions.js';
import { WebTool } from '../tool.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';
import type { WebToolName } from '../toolName.js';
import {
  isOfferedKnowledgeTool,
  KnowledgeToolName,
  OFFERED_KNOWLEDGE_TOOLS,
  WRITE_KNOWLEDGE_GROUP,
} from './offeredKnowledgeTools.js';

type KnowledgeWebTool = WebTool<StandardSchemaWithJSON<Record<string, unknown>>>;

export const REPLACED_KNOWLEDGE_V1_TOOLS: ReadonlySet<string> = new Set(
  Object.values(OFFERED_KNOWLEDGE_TOOLS).map(({ group }) => group),
);

// Covers a PAT sign-in as well as the manifest request.
const MANIFEST_ATTEMPT_TIMEOUT_MS = 1500;
const MANIFEST_ATTEMPTS = 3;

const warnedUnsupportedToolNames = new Set<string>();
// Each entry is set with the configured TTL; the default only satisfies the constructor.
const manifestCache = new ExpiringMap<string, KnowledgeToolManifest>({
  defaultExpirationTimeMs: milliseconds.fromMinutes(1),
  maxSize: 1000,
});

function isWriteTool(name: KnowledgeToolName): boolean {
  return OFFERED_KNOWLEDGE_TOOLS[name].group === WRITE_KNOWLEDGE_GROUP;
}

function warnOnUnsupportedTools(tools: KnowledgeTool[]): void {
  for (const { name } of tools) {
    if (isOfferedKnowledgeTool(name) || warnedUnsupportedToolNames.has(name)) continue;
    warnedUnsupportedToolNames.add(name);
    log({
      message: `knowledge v2 manifest lists ${name}, which this MCP version does not offer`,
      level: 'warning',
      logger: 'knowledge-v2',
    });
  }
}

/** Only a timeout, network error or 5xx may change on a retry; a 4xx or a schema mismatch will not. */
function isRetryable(error: unknown): boolean {
  return isAxiosError(error) && (!error.response || error.response.status >= 500);
}

/** The manifest depends on the user's site role, so without a user id there is no safe key. */
function getCacheKey(authInfo: TableauAuthInfo | undefined): string | undefined {
  if (!authInfo?.userId) return undefined;
  return [getConfig().server || authInfo.server, authInfo.siteId ?? '', authInfo.userId].join('|');
}

async function getManifest(
  server: WebMcpServer,
  authInfo: TableauAuthInfo | undefined,
): Promise<KnowledgeToolManifest> {
  const ttlMs = getConfig().knowledgeToolsV2ManifestCacheTtlSeconds * 1000;
  const key = ttlMs > 0 ? getCacheKey(authInfo) : undefined;
  const cached = key === undefined ? undefined : manifestCache.get(key);
  if (cached) return cached;
  const manifest = await fetchManifest(server, authInfo);
  if (key !== undefined) manifestCache.set(key, manifest, ttlMs);
  return manifest;
}

function fetchManifest(
  server: WebMcpServer,
  authInfo: TableauAuthInfo | undefined,
): Promise<KnowledgeToolManifest> {
  return retry(
    () =>
      useRestApi({
        config: getConfig(),
        server,
        signal: AbortSignal.timeout(MANIFEST_ATTEMPT_TIMEOUT_MS),
        tableauAuthInfo: authInfo,
        setSiteLuid: () => {},
        setUserLuid: () => {},
        disableLogging: true,
        jwtScopes: REGISTRATION_CONDITION_API_SCOPES.RequiresKnowledge,
        callback: (restApi) => restApi.knowledgeMethods.listTools(),
      }),
    {
      maxRetries: MANIFEST_ATTEMPTS - 1,
      retryIf: isRetryable,
    },
  );
}

async function callKnowledgeTool(
  extra: TableauWebRequestHandlerExtra,
  toolName: KnowledgeToolName,
  args: Record<string, unknown>,
  jwtScopes: ReadonlyArray<TableauApiScope>,
): Promise<Result<unknown, McpToolError>> {
  try {
    return new Ok(
      await useRestApi({
        ...extra,
        jwtScopes,
        callback: (restApi) => restApi.knowledgeMethods.callTool(toolName, args),
      }),
    );
  } catch (error) {
    if (!isAxiosError(error) || !error.response) throw error;
    const { status, data } = error.response;
    // 401/403 are rethrown so WebTool's auth error handling explains them.
    if (status === 401 || status === 403 || status >= 500) throw error;
    return new McpToolError({
      type: 'knowledge-tool-client-error',
      message:
        data === undefined || data === ''
          ? error.message
          : typeof data === 'string'
            ? data
            : JSON.stringify(data),
      statusCode: status,
    }).toErr();
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function areKnowledgeWriteToolsEnabled(): Promise<boolean> {
  const config = getConfig();
  return (await isKnowledgeToolsEnabled(config)) && (await isKnowledgeWriteToolsEnabled(config));
}

function createKnowledgeTool(
  server: WebMcpServer,
  spec: KnowledgeTool & { name: KnowledgeToolName },
): KnowledgeWebTool {
  const isWrite = isWriteTool(spec.name);
  const tool: KnowledgeWebTool = new WebTool({
    server,
    // WebTool is typed for v1 names; getScopeConfig in scopes.ts resolves a v2 name's scopes.
    name: spec.name as unknown as WebToolName,
    description: spec.description,
    paramsSchema: fromJsonSchema<Record<string, unknown>>(spec.inputSchema as JsonSchemaType),
    annotations: { ...spec.annotations, title: spec.title },
    minRequiredRole: isWrite ? SiteRole.CREATOR : SiteRole.VIEWER,
    callback: async (args, extra) =>
      tool.logAndExecute({
        extra,
        args,
        callback: async () => {
          if (isWrite && !(await areKnowledgeWriteToolsEnabled())) {
            return new FeatureDisabledError('Knowledge write tools are disabled.').toErr();
          }
          return callKnowledgeTool(extra, spec.name, args, tool.requiredApiScopes);
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
        getSuccessResult: (result) => ({
          content: [{ type: 'text', text: JSON.stringify(result) }],
          ...(isObject(result) && { structuredContent: result }),
        }),
      }),
  });
  return tool;
}

/** Build each TK tool that MCP offers and `isAllowed` accepts. */
export async function getKnowledgeV2Tools(
  server: WebMcpServer,
  authInfo: TableauAuthInfo | undefined,
  isAllowed: (name: KnowledgeToolName) => boolean,
): Promise<{ tools: KnowledgeWebTool[]; instructions: string }> {
  const manifest = await getManifest(server, authInfo);
  warnOnUnsupportedTools(manifest.tools);
  // A repeated name would make registerTool throw and fail the whole session.
  const uniqueSpecs = [...new Map(manifest.tools.map((spec) => [spec.name, spec])).values()];
  const tools = uniqueSpecs
    .filter(
      (spec): spec is KnowledgeTool & { name: KnowledgeToolName } =>
        isOfferedKnowledgeTool(spec.name) && isAllowed(spec.name),
    )
    .map((spec) => createKnowledgeTool(server, spec));
  return { tools, instructions: manifest.instructions };
}
