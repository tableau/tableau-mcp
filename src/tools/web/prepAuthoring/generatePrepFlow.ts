import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Ok } from 'ts-results-es';

import { getConfig } from '../../../config.js';
import { McpToolError } from '../../../errors/mcpToolError.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { prepAuthoringEnabled } from './engineClient.js';
import type { PreviewDiagnostic } from './previewDiagnostics.js';
import { generateParams, generatePrepFlow } from './workflow.js';

const MAX_COMPACT_ISSUES = 3;

function oneLine(value: string): string {
  return value.replace(
    /[\p{Cc}\p{Zl}\p{Zp}]/gu,
    (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

function issueLine(issue: PreviewDiagnostic): string {
  const position = issue.code === 'JSON_STRUCTURE' ? issue.range?.start : undefined;
  const location =
    issue.path || (position ? `JSON ${position.line + 1}:${position.character + 1}` : 'JSON');
  const requirement = issue.requirementId ? ` (${issue.requirementId})` : '';
  return oneLine(`${location} — ${issue.message}${requirement}`);
}

export const getGeneratePrepFlowTool = (server: WebMcpServer): WebTool<typeof generateParams> => {
  const tool = new WebTool({
    server,
    name: 'generate-prep-flow',
    minRequiredRole: SiteRole.EXPLORER,
    description:
      'Preview the current server-side Prep authoring JSON revision, then generate a new local TFL/TFLX. Preview returns a success line and previewSha256 in structuredContent, or up to three issue lines. Use responseFormat="detailed" for diagnostic codes and ranges. Generate requires that SHA256 for the unchanged document, format and target. Read compatibility notices. Opt-in stdio.',
    paramsSchema: generateParams,
    annotations: {
      title: 'Generate Prep Flow',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    disabled: new Provider(() => !prepAuthoringEnabled(getConfig())),
    callback: async (args, extra): Promise<CallToolResult> =>
      await tool.logAndExecute({
        extra,
        args,
        callback: async () => {
          try {
            return new Ok(await generatePrepFlow(args, extra));
          } catch (error) {
            if (error instanceof McpToolError) return error.toErr();
            throw error;
          }
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
        getSuccessResult: (result) => {
          if (args.mode !== 'preview' || args.responseFormat === 'legacy')
            return { isError: false, content: [{ type: 'text', text: JSON.stringify(result) }] };
          if (result.valid) {
            const { previewSha256, compatibility, requirementSummary } = result;
            return {
              content: [{ type: 'text', text: 'Prep preview passed.' }],
              structuredContent: {
                valid: true,
                previewSha256,
                compatibility,
                requirementSummary,
                revision: result.revision,
                documentSha256: result.documentSha256,
              },
            };
          }
          const { errorCount, diagnostics, canvasPalette } = result;
          const state = { revision: result.revision, documentSha256: result.documentSha256 };
          if (args.responseFormat === 'detailed')
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    valid: false,
                    errorCount,
                    diagnostics,
                    canvasPalette,
                    ...state,
                  }),
                },
              ],
            };
          const issues = [...new Set((diagnostics ?? []).map(issueLine))].slice(
            0,
            MAX_COMPACT_ISSUES,
          );
          const count = errorCount ?? issues.length;
          const heading =
            count > issues.length
              ? `Prep preview failed (${issues.length} of ${count} shown).`
              : `Prep preview failed (${count}).`;
          return {
            content: [{ type: 'text', text: [heading, ...issues].join('\n') }],
            structuredContent: { valid: false, errorCount: count, ...state },
          };
        },
      }),
  });
  return tool;
};
