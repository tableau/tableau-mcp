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
 * Default SEP-2549 / SEP-2640 cache hints for `skills/list` and `skills/get`.
 *
 * The skill registry is shared across all callers (no per-user filtering), so `cacheScope` is
 * `'public'`. `ttlMs: 0` is conservative until remote skill syncing defines a refresh interval.
 */
export const SKILLS_CACHE_HINT = {
  ttlMs: 0,
  cacheScope: 'public',
} as const;

/**
 * Registers the skills request handlers on the given server, backed by the registry.
 */
export function registerSkillMethodHandlers(mcp: McpServer, registry: SkillRegistry): void {
  mcp.server.setRequestHandler(
    'skills/list',
    { params: SkillsHandlerParamsSchema },
    async (params): Promise<SkillsListResult> => {
      const parsed = SkillsListRequestSchema.shape.params.safeParse(params);
      if (!parsed.success) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid skills/list params');
      }
      try {
        // resultType stays 'complete' per the skills spec, even for a partial page
        return {
          resultType: 'complete',
          ...registry.list(parsed.data?.cursor),
          ...SKILLS_CACHE_HINT,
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
      const skill = registry.get(uri);
      if (!skill) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Skill ${uri} not found`);
      }
      return { resultType: 'complete', skill, ...SKILLS_CACHE_HINT };
    },
  );
}
