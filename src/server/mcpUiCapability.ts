import { getUiCapability, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { ClientCapabilities } from '@modelcontextprotocol/server';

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
