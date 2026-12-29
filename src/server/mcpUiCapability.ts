import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import {
  CLIENT_CAPABILITIES_META_KEY,
  ClientCapabilities,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { z } from 'zod';

/**
 * `ClientCapabilities` widened with the `extensions` field where a client advertises MCP Apps
 * support during the `initialize` handshake (`extensions["io.modelcontextprotocol/ui"]`). The
 * SDK's `ClientCapabilities` does not yet model `extensions` (pending SEP-1724); once it does,
 * this alias can collapse to `ClientCapabilities` directly.
 */
export type ClientCapabilitiesWithUiExtension = ClientCapabilities & {
  extensions?: Record<string, unknown>;
};

/** The MCP Apps extension id (ext-apps `EXTENSION_ID`, SEP-1865). */
export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';

/** The first protocol revision that carries client capabilities on every request (SEP-2575). */
export const FIRST_PER_REQUEST_CAPABILITIES_PROTOCOL_VERSION = '2026-07-28';

/**
 * MCP Apps support as declared by ONE request.
 *
 * - `legacy`: a 2025-era request. Capabilities only arrive in the `initialize` handshake, so this
 *   helper makes no claim and callers keep their existing (2025) behaviour.
 * - `modern`: a 2026-07-28+ request. `clientSupportsMcpApps` is read from this request's own
 *   `_meta` client capabilities and nothing else.
 */
export type RequestMcpAppsSupport =
  { era: 'legacy' } | { era: 'modern'; protocolVersion: string; clientSupportsMcpApps: boolean };

const protocolVersionSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const uiCapabilitySchema = z.object({ mimeTypes: z.array(z.string()) });
const capabilitiesSchema = z.object({ extensions: z.record(z.string(), z.unknown()).optional() });

/**
 * Whether the given capabilities declare the MCP Apps UI extension (`io.modelcontextprotocol/ui`)
 * with the MCP App MIME type (`text/html;profile=mcp-app`). Both are required, as in the ext-apps
 * negotiation rules. Anything malformed or absent means "not supported".
 */
export function capabilitiesDeclareMcpApps(capabilities: unknown): boolean {
  const parsedCapabilities = capabilitiesSchema.safeParse(capabilities);
  if (!parsedCapabilities.success) return false;
  const uiCapability = uiCapabilitySchema.safeParse(
    parsedCapabilities.data.extensions?.[MCP_APPS_EXTENSION_ID],
  );
  return uiCapability.success && uiCapability.data.mimeTypes.includes(RESOURCE_MIME_TYPE);
}

/**
 * Reads the protocol era and MCP Apps support from one request's `_meta`.
 *
 * On 2026-07-28 the protocol version and client capabilities travel in `_meta` on every request,
 * and servers MUST NOT infer capabilities from prior requests (SEP-2575). This function is pure:
 * it looks only at the `_meta` it is given, never at session or handshake state.
 *
 * A request whose `_meta` has no valid protocol version at or after 2026-07-28 is `legacy`.
 */
export function getRequestMcpAppsSupport(meta: unknown): RequestMcpAppsSupport {
  if (!meta || typeof meta !== 'object') return { era: 'legacy' };
  const envelope = meta as Record<string, unknown>;
  const protocolVersion = protocolVersionSchema.safeParse(envelope[PROTOCOL_VERSION_META_KEY]);
  if (
    !protocolVersion.success ||
    protocolVersion.data < FIRST_PER_REQUEST_CAPABILITIES_PROTOCOL_VERSION
  ) {
    return { era: 'legacy' };
  }
  return {
    era: 'modern',
    protocolVersion: protocolVersion.data,
    clientSupportsMcpApps: capabilitiesDeclareMcpApps(envelope[CLIENT_CAPABILITIES_META_KEY]),
  };
}
