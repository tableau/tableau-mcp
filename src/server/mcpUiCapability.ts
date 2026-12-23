import { getUiCapability, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { ClientCapabilities } from '@modelcontextprotocol/server';

import { parseUrl } from '../utils/parseUrl.js';

/**
 * `ClientCapabilities` widened with the `extensions` field where a client advertises MCP Apps
 * support during the `initialize` handshake (`extensions["io.modelcontextprotocol/ui"]`). The
 * SDK's `ClientCapabilities` does not yet model `extensions` (pending SEP-1724); once it does,
 * this alias can collapse to `ClientCapabilities` directly.
 */
export type ClientCapabilitiesWithUiExtension = ClientCapabilities & {
  extensions?: Record<string, unknown>;
};

/**
 * Whether the connecting client advertised that it can render MCP Apps. Three outcomes:
 *
 * - `true` — the client advertised the SEP-1724 UI extension (read via ext-apps'
 *   `getUiCapability`), and its `mimeTypes`, if listed, include the MCP Apps MIME type.
 * - `false` — the client sent its capabilities but did NOT advertise a usable UI extension (e.g.
 *   Claude Code CLI). It cannot render an app card, so app tools must use the plain-tool / text
 *   fallback. Otherwise a HITL tool returns an approval panel that never renders and rejects every
 *   model `confirm:true`, so nothing can be confirmed.
 * - `undefined` — capabilities are unknown for this request. This happens with stateless HTTP
 *   (`DISABLE_SESSION_MANAGEMENT=true`), where only the `initialize` POST carries capabilities,
 *   and with stdio before the handshake. Callers decide the policy; see
 *   `server.web.ts _registerWebTool`. An unconditional capability gate was removed in W-24332896
 *   (#946) because it hid app tools from every client on stateless deployments.
 */
export function clientSupportsMcpUi(
  capabilities: ClientCapabilitiesWithUiExtension | undefined,
): boolean | undefined {
  if (!capabilities) {
    return undefined;
  }
  const uiCap: unknown = getUiCapability(capabilities);
  if (!uiCap || typeof uiCap !== 'object') {
    return false;
  }
  const { mimeTypes } = uiCap as { mimeTypes?: unknown };
  return !Array.isArray(mimeTypes) || mimeTypes.includes(RESOURCE_MIME_TYPE);
}

/**
 * OAuth `client_id` values of clients known to be unable to render MCP Apps. This check exists
 * for stateless HTTP (`DISABLE_SESSION_MANAGEMENT=true`, as on hosted): there,
 * {@link clientSupportsMcpUi} returns `undefined` on every tool call, while the `client_id`
 * comes from the bearer token and is present on every request.
 *
 * Entries are compared to the `client_id` reduced to `origin + pathname` for URL ids (Client ID
 * Metadata Document URLs), or as exact strings otherwise. Match on the full URL, not the host: a
 * host can serve both a UI-capable client and a CLI (for example claude.ai). Ids minted by
 * Dynamic Client Registration (`/oauth2/register`) are random per registration and can't be
 * listed here.
 *
 * Telemetry records the same reduced value as `oauth_client_id` (`sanitizeClientIdForTelemetry`),
 * so an entry can be read from `tool_call` events for the client.
 */
const knownNoUiClientIds: ReadonlySet<string> = new Set<string>([
  // TODO: Claude Code CLI. Its hosted `client_id` is unconfirmed. Find it from `tool_call`
  // telemetry (`oauth_client_id`) for a Claude Code session and add it here if it is a stable
  // metadata URL. Don't add a guessed value.
]);

function canonicalClientId(clientId: string): string {
  const url = parseUrl(clientId);
  return url ? `${url.origin}${url.pathname}` : clientId;
}

/**
 * True when the OAuth `client_id` is on the known-no-UI list ({@link knownNoUiClientIds}).
 * `ids` is injectable for tests.
 */
export function isKnownNoUiClient(
  clientId: string | undefined,
  ids: ReadonlySet<string> = knownNoUiClientIds,
): boolean {
  if (!clientId || ids.size === 0) {
    return false;
  }
  const canonical = canonicalClientId(clientId);
  for (const id of ids) {
    if (canonicalClientId(id) === canonical) {
      return true;
    }
  }
  return false;
}

/**
 * Inputs to {@link resolveMcpAppsRenderable}. Every field is per-client, per-request state that
 * `WebMcpServer` holds; the global `mcp-apps` flag and the known-incompatible-renderer check are
 * applied by the caller.
 */
export type McpAppsRenderableInputs = {
  /**
   * `MCP_APPS_RENDERABLE` from the `X-Tableau-MCP-Config` request header. Only `false` is ever
   * passed: the header can turn the MCP-Apps path off, never on (see
   * `getMcpAppsRenderableOverride` in requestUtils.ts).
   */
  headerOverride: false | undefined;
  capabilities: ClientCapabilitiesWithUiExtension | undefined;
  /** {@link isKnownNoUiClient} for the client's OAuth `client_id`. */
  knownNoUiClient: boolean;
  /** What to assume when nothing above decides (`UNKNOWN_UI_CAPABILITY_RENDERS_APPS`). */
  unknownDefault: boolean;
};

/**
 * Whether this client can render MCP-Apps cards. The first rule that matches wins:
 *
 * 1. The `MCP_APPS_RENDERABLE=false` request header → no. Set in the client's own MCP config by
 *    the user (the model can't set request headers), for clients that can't render panels and
 *    don't say so (e.g. Claude Code CLI on stateless HTTP).
 * 2. The client sent its capabilities without a usable UI extension → no.
 * 3. Its OAuth `client_id` is on the known-no-UI list → no.
 * 4. The client advertised the UI extension → yes.
 * 5. Otherwise (capabilities unknown: stateless HTTP) → `unknownDefault`.
 *
 * Every rule before the last can only turn the app path off, so no client-supplied value can
 * route a client that can't show a panel into a panel it never sees. A `false` result sends the
 * client to the text/token flow, where the model must get the user's approval in chat.
 */
export function resolveMcpAppsRenderable({
  headerOverride,
  capabilities,
  knownNoUiClient,
  unknownDefault,
}: McpAppsRenderableInputs): boolean {
  if (headerOverride === false) {
    return false;
  }
  const uiSupport = clientSupportsMcpUi(capabilities);
  if (uiSupport === false) {
    return false;
  }
  if (knownNoUiClient) {
    return false;
  }
  if (uiSupport === true) {
    return true;
  }
  return unknownDefault;
}
