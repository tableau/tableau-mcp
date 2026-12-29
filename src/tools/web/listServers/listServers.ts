import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok, Result } from 'ts-results-es';

import { Config, getConfig } from '../../../config.js';
import { FeatureDisabledError } from '../../../errors/mcpToolError.js';
import { isMultiTargetQueryingEnabled } from '../../../features/multiTargetQuerying.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { normalizeServerUrl } from '../../../serverList.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';

const paramsSchema = {};

export type ListServersResult = {
  servers: Array<{ id: string; url: string; description?: string; isDefault: boolean }>;
};

const DESCRIPTION =
  'Lists the Tableau servers this MCP server is configured to connect to. Each entry has an `id`, a `url`, an optional `description`, and `isDefault`, which marks the server used when none is specified. Use this when the user refers to a Tableau server by name, or asks which servers are available.';

export function toListServersResult(
  config: Pick<Config, 'server' | 'serverList'>,
): Result<ListServersResult, FeatureDisabledError> {
  // Unreachable while the tool is hidden without a list, but fail cleanly rather than on an invariant.
  if (config.serverList === null) {
    return new Err(new FeatureDisabledError('No server list is configured for this MCP server.'));
  }

  // The default is SERVER: tools target it when no server is given. SERVER is validated to be in the
  // list at startup, so exactly one entry is the default. Both sides are normalized before comparing.
  const defaultUrl = normalizeServerUrl(config.server);
  return Ok({
    servers: config.serverList.servers.map(({ id, url, description }) => ({
      id,
      url,
      ...(description === undefined ? {} : { description }),
      isDefault: url === defaultUrl,
    })),
  });
}

export const getListServersTool = (server: WebMcpServer): WebTool<typeof paramsSchema> => {
  const config = getConfig();

  const listServersTool = new WebTool({
    server,
    name: 'list-servers',
    minRequiredRole: SiteRole.VIEWER,
    description: DESCRIPTION,
    paramsSchema,
    annotations: {
      title: 'List Servers',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    // With no list there is only SERVER, so there is nothing to choose.
    disabled: new Provider(
      async () => config.serverList === null || !(await isMultiTargetQueryingEnabled(config)),
    ),
    callback: async (_args, extra): Promise<CallToolResult> =>
      listServersTool.logAndExecute<ListServersResult>({
        extra,
        args: {},
        callback: async () => toListServersResult(extra.config),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      }),
  });

  return listServersTool;
};
