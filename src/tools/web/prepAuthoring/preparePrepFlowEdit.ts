import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Ok } from 'ts-results-es';

import { getConfig } from '../../../config.js';
import { McpToolError } from '../../../errors/mcpToolError.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { prepAuthoringEnabled } from './engineClient.js';
import { prepareParams, preparePrepEdit } from './workflow.js';

export const getPreparePrepFlowEditTool = (server: WebMcpServer): WebTool<typeof prepareParams> => {
  const tool = new WebTool({
    server,
    name: 'prepare-prep-flow-edit',
    minRequiredRole: SiteRole.EXPLORER,
    description:
      'Create starter authoring JSON, prepare a local TFL/TFLX from the configured workspace, or download an authorized published Prep flow. The server retains the strict JSON document; prepare returns only a handle, hashes, summary and resource metadata. JSON uses $id, $include and $path reference objects; displaySettings, attachments and large values stay outside the normal edit context. Optionally bind Prep Alloy requirementsJson. Use inspect-prep-flow and edit-prep-flow for partial exploration/editing, then generate-prep-flow. Provider-specific database settings, custom SQL and inline credentials are excluded. Opt-in self-hosted stdio only; no publishing or flow/expression execution.',
    paramsSchema: prepareParams,
    annotations: {
      title: 'Prepare Prep Flow JSON',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    disabled: new Provider(() => !prepAuthoringEnabled(getConfig())),
    callback: async (args, extra): Promise<CallToolResult> =>
      await tool.logAndExecute({
        extra,
        args: {
          ...args,
          requirementsJson:
            args.requirementsJson === undefined ? undefined : '[omitted from invocation logs]',
        },
        callback: async () => {
          try {
            return new Ok(await preparePrepEdit(args, extra));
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
