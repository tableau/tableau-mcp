import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';

import { InvalidSkillsCursorError } from './cursor.js';
import { type SkillRegistry } from './registry.js';
import {
  SkillsGetRequestSchema,
  type SkillsGetResult,
  SkillsHandlerParamsSchema,
  SkillsListRequestSchema,
  type SkillsListResult,
} from './types.js';

/**
 * Registers the skills request handlers on the given server, backed by the registry.
 */
export function registerSkillMethodHandlers(
  mcp: McpServer,
  getRegistry: () => Promise<SkillRegistry>,
): void {
  mcp.server.setRequestHandler(
    'skills/list',
    { params: SkillsHandlerParamsSchema },
    async (params): Promise<SkillsListResult> => {
      const parsed = SkillsListRequestSchema.shape.params.safeParse(params);
      if (!parsed.success) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid skills/list params');
      }
      const registry = await getRegistry();
      try {
        // resultType stays 'complete' per the skills spec, even for a partial page
        return {
          resultType: 'complete',
          // Public snapshot; do not introduce a separate client-side cache lifetime.
          ttlMs: 0,
          cacheScope: 'public',
          ...registry.list(parsed.data?.cursor),
        };
      } catch (error) {
        if (error instanceof InvalidSkillsCursorError) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor');
        }
        throw error;
      }
    },
  );

  mcp.server.setRequestHandler(
    'skills/get',
    { params: SkillsHandlerParamsSchema },
    async (params): Promise<SkillsGetResult> => {
      const parsed = SkillsGetRequestSchema.shape.params.safeParse(params);
      if (!parsed.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'skills/get requires a string uri parameter',
        );
      }
      const { uri } = parsed.data;
      const registry = await getRegistry();
      const skill = registry.get(uri);
      if (!skill) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Skill ${uri} not found`);
      }
      return { resultType: 'complete', ttlMs: 0, cacheScope: 'public', skill };
    },
  );
}
