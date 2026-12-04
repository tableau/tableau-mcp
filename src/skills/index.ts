import {
  ProtocolError,
  ProtocolErrorCode,
  type ReadResourceResult,
} from '@modelcontextprotocol/server';

import { getFeatureGate } from '../features/init.js';
import { log } from '../logging/logger.js';
import { type Server } from '../server.js';
import { registerSkillMethodHandlers } from './methods.js';
import { getSkillRegistry, type SkillRegistry } from './registry.js';

const LOGGER = 'skills';

// registeredServer tracks if a server already has registered its skills. Guards against
// double-registration on the combined variant, where WebMcpServer and DesktopMcpServer both run
// registerTools() against the *same* shared McpServer and registerResource throws on a duplicate
// URI. HTTP mode builds a fresh McpServer per request, so this never suppresses across requests.
const registeredServer = new WeakSet<object>();

// Files whose MIME type is textual are served as UTF-8 `text`; everything else as a base64 binary blob
function isTextMimeType(mimeType: string): boolean {
  return mimeType.startsWith('text/') || /(?:json|xml|javascript|yaml|csv|markdown)/.test(mimeType);
}

/**
 * When skills-over-mcp is enabled, this is called once on startup. Registers the `skills/list` and `skills/get`
 * handlers and serves every skill file as an individual `resources/read` resource so clients can
 * fetch `SKILL.md` and its referenced files on demand. If called multiple times, skills are still only registered once.
 */
export async function registerSkills(server: Server): Promise<void> {
  if (!(await getFeatureGate().isFeatureEnabled('skills-over-mcp'))) {
    return;
  }

  const mcp = server.mcpServer;
  if (registeredServer.has(mcp)) {
    return;
  }
  // Track this specific server instance: HTTP builds a fresh McpServer per
  // request that must each register, while the combined variant shares one server across the web +
  // desktop registerTools() paths and must register only once.
  registeredServer.add(mcp);

  let registry: SkillRegistry;
  try {
    registry = await getSkillRegistry();
  } catch {
    // A failed download must not prevent unrelated tools from registering, or look
    // like a successfully loaded empty catalog. The process caches the failure.
    const unavailable = (): never => {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Skills repository unavailable.');
    };
    registerSkillMethodHandlers(mcp, { list: unavailable, get: unavailable, files: () => [] });
    return;
  }
  // Registered even when the catalog is empty: an empty skills/list is a valid response.
  registerSkillMethodHandlers(mcp, registry);

  const files = registry.files();

  if (files.length === 0) {
    log({
      level: 'info',
      message: 'No skills to register; serving 0 skill resources.',
      logger: LOGGER,
    });
    return;
  }

  for (const { uri, read, mimeType } of files) {
    // The URI is unique per file, so it doubles as the resource's registration name.
    mcp.registerResource(uri, uri, { mimeType }, async (): Promise<ReadResourceResult> => {
      const bytes = read();
      let text: string | undefined;
      if (isTextMimeType(mimeType)) {
        try {
          // Preserve the exact bytes, including a BOM, for advertised digest verification.
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          // Invalid UTF-8 must be served losslessly rather than replacing bytes.
        }
      }
      return {
        contents: [
          text !== undefined
            ? { uri, mimeType, text }
            : { uri, mimeType, blob: bytes.toString('base64') },
        ],
      };
    });
  }

  log({
    level: 'info',
    message: `Registered ${files.length} skill resource(s).`,
    logger: LOGGER,
  });
}
