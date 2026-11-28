import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Ok } from 'ts-results-es';

import { getConfig } from '../../../config.js';
import { McpToolError } from '../../../errors/mcpToolError.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { prepAuthoringEnabled } from './engineClient.js';
import { editParams, editPrepFlow } from './workflow.js';

export const getEditPrepFlowTool = (server: WebMcpServer): WebTool<typeof editParams> => {
  const tool = new WebTool({
    server,
    name: 'edit-prep-flow',
    minRequiredRole: SiteRole.EXPLORER,
    description:
      'Apply a bounded RFC 6902-inspired JSON Patch to the server-side Prep authoring JSON. Pass node to make patch paths relative to one node, or omit node for document-level structural edits. Supports add, remove, replace, move, copy and test, plus expectedRevision optimistic concurrency. Returns only the new revision, document hash and affected paths. Validate afterwards with generate-prep-flow preview. Opt-in self-hosted stdio only.',
    paramsSchema: editParams,
    annotations: {
      title: 'Edit Prep Flow JSON',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    disabled: new Provider(() => !prepAuthoringEnabled(getConfig())),
    callback: async (args, extra): Promise<CallToolResult> =>
      await tool.logAndExecute({
        extra,
        args: { ...args, operationsJson: '[omitted from invocation logs]' },
        callback: async () => {
          try {
            return new Ok(await editPrepFlow(args, extra));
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
