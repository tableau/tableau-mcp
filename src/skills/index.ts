import { isUtf8 } from 'node:buffer';

import {
  ProtocolError,
  ProtocolErrorCode,
  type ReadResourceResult,
  ResourceNotFoundError,
  ResourceTemplate,
} from '@modelcontextprotocol/server';

import { getFeatureGate } from '../features/init.js';
import { log } from '../logging/logger.js';
import { type Server } from '../server.js';
import { registerSkillMethodHandlers } from './methods.js';
import { getSkillRegistry, getSkillRegistryIfReady, type SkillRegistry } from './registry.js';

// registeredServer tracks if a server already has registered its skills. Guards against
// double-registration on the combined variant, where WebMcpServer and DesktopMcpServer both run
// registerTools() against the *same* shared McpServer and registerResource throws on a duplicate
// template. Stateless HTTP builds a fresh McpServer per request, so this guard is per instance.
const registeredServer = new WeakSet<object>();

// Files whose MIME type is textual are served as UTF-8 `text`; everything else as a base64 binary blob
function isTextMimeType(mimeType: string): boolean {
  return mimeType.startsWith('text/') || /(?:json|xml|javascript|yaml|csv|markdown)/.test(mimeType);
}

/** Register lazy skill handlers without putting GitHub on the connection setup path. */
export async function registerSkills(server: Server): Promise<void> {
  const enabled = await getFeatureGate().isFeatureEnabled('skills-over-mcp');
  if (!enabled) return;
  const mcp = server.mcpServer;
  if (registeredServer.has(mcp)) return;
  registeredServer.add(mcp);

  // Resolve at request time so a live server does not capture a snapshot or failure stub.
  const getRegistry = async (): Promise<SkillRegistry> => {
    try {
      return await getSkillRegistry();
    } catch {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Skills repository unavailable.');
    }
  };
  registerSkillMethodHandlers(mcp, getRegistry);
  let watchingResourceReadiness = false;
  mcp.registerResource(
    'public-skills',
    new ResourceTemplate('skill://{skill}/{+path}', {
      list: () => {
        const registry = getSkillRegistryIfReady();
        if (!registry && !watchingResourceReadiness) {
          watchingResourceReadiness = true;
          void getSkillRegistry()
            .then(
              async (ready) => {
                if (ready.files().length === 0) return;
                // Let the initial empty list response complete before announcing the change.
                await new Promise<void>((resolve) => setImmediate(resolve));
                if (mcp.isConnected()) await mcp.server.sendResourceListChanged();
              },
              // Repository failures are logged by the loader and reported by skill requests.
              () => undefined,
            )
            .catch((error: unknown) => {
              log({
                level: 'debug',
                logger: 'skills',
                message: 'Could not notify client that skill resources are ready.',
                data: error,
              });
            });
        }
        return {
          resources: (registry?.files() ?? []).map(({ uri, mimeType }) => ({
            uri,
            name: uri,
            mimeType,
          })),
        };
      },
    }),
    {},
    async (uri): Promise<ReadResourceResult> => {
      const file = (await getRegistry()).getFile(uri.href);
      if (!file) {
        throw new ResourceNotFoundError(uri.href);
      }
      const bytes = file.read();
      const text =
        isTextMimeType(file.mimeType) && isUtf8(bytes) ? bytes.toString('utf-8') : undefined;
      return {
        contents: [
          text !== undefined
            ? { uri: file.uri, mimeType: file.mimeType, text }
            : { uri: file.uri, mimeType: file.mimeType, blob: bytes.toString('base64') },
        ],
      };
    },
  );
}
