import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Ok } from 'ts-results-es';

import { getConfig } from '../../../config.js';
import { McpToolError } from '../../../errors/mcpToolError.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { prepAuthoringEnabled } from './engineClient.js';
import { inspectParams, inspectPrepFlow } from './workflow.js';

export const getInspectPrepFlowTool = (server: WebMcpServer): WebTool<typeof inspectParams> => {
  const tool = new WebTool({
    server,
    name: 'inspect-prep-flow',
    minRequiredRole: SiteRole.EXPLORER,
    description:
      'Inspect a prepared Prep flow without returning the whole authoring document. Views include summary, node listing, one node as strict JSON, upstream/downstream impact, bound requirement IDs, and an explicit full-document escape hatch. Use this before edit-prep-flow to keep MCP context small. Opt-in self-hosted stdio only.',
    paramsSchema: inspectParams,
    annotations: {
      title: 'Inspect Prep Flow',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    disabled: new Provider(() => !prepAuthoringEnabled(getConfig())),
    callback: async (args, extra): Promise<CallToolResult> =>
      await tool.logAndExecute({
        extra,
        args,
        callback: async () => {
          try {
            return new Ok(await inspectPrepFlow(args, extra));
          } catch (error) {
            if (error instanceof McpToolError) return error.toErr();
            throw error;
          }
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      }),
  });
  return tool;
};
