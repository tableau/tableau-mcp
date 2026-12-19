import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import { ValidationResult } from '../../../desktop/externalApi/types.js';
import { dashboardSizeValidRule } from '../../../desktop/validation/rules/dashboardSizeValid.js';
import { wellFormedXmlRule } from '../../../desktop/validation/rules/wellFormedXml.js';
import { ValidationIssue } from '../../../desktop/validation/types.js';
import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { DesktopTool } from '../tool.js';

const paramsSchema = {
  session: z.string().optional().describe('Session ID; optional if pinned or unique.'),
  xml: z.string().describe(''),
};

type LocalValidationResult = {
  type: 'local';
  issues: ValidationIssue[];
  sizeWarnings?: ValidationIssue[];
};

type ServerValidationResult = {
  type: 'server';
  result: ValidationResult;
  sizeWarnings?: ValidationIssue[];
};

// Desktop's validator accepts sizes that later assert (6A063CF5), so report them locally.
function sizeWarningContent(
  sizeWarnings: readonly ValidationIssue[] = [],
): Array<{ type: 'text'; text: string }> {
  if (sizeWarnings.length === 0) return [];
  const list = sizeWarnings.map((issue, i) => `${i + 1}. ${issue.message}`).join('\n');
  return [
    {
      type: 'text',
      text: `Dashboard size warning(s) (${sizeWarnings.length}):\n\n${list}`,
    },
  ];
}

type WorkbookValidationResult = LocalValidationResult | ServerValidationResult;

const toolTitle = 'Validating workbook draft';
export const getValidateWorkbookXmlTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'validate-workbook-xml',
    title: toolTitle,
    description: 'Check workbook content before apply-workbook.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ session, xml }, extra): Promise<CallToolResult> => {
      return await tool.logAndExecute<WorkbookValidationResult>({
        extra,
        args: { session, xml },
        callback: async () => {
          const localIssues = wellFormedXmlRule.validate(xml);
          if (localIssues.length > 0) {
            return new Ok({ type: 'local', issues: localIssues });
          }
          const sizeWarnings = dashboardSizeValidRule.validate(xml);
          const withSizeWarnings = sizeWarnings.length > 0 ? { sizeWarnings } : {};

          const serverValidation = await runExternalApiReadTool<WorkbookValidationResult>({
            session,
            extra,
            callback: async (_executor, _signal, read) => {
              const result = await read(
                'workbook validation',
                async (executor, signal) => await executor.validateWorkbookDocument(xml, signal),
              );
              if (result.isErr()) {
                return result;
              }
              return new Ok({ type: 'server', result: result.value, ...withSizeWarnings });
            },
          });
          // Offline honesty: with no reachable Desktop the local well-formed
          // check is still a real answer — degrade to it instead of erroring.
          if (
            serverValidation.isErr() &&
            serverValidation.error.type === 'no-desktop-instances-found'
          ) {
            return new Ok({ type: 'local', issues: [], ...withSizeWarnings });
          }
          return serverValidation;
        },
        getSuccessResult: (validation) => {
          if (validation.type === 'server') {
            return {
              isError: !validation.result.isValid,
              content: [
                { type: 'text', text: JSON.stringify(validation.result) },
                ...sizeWarningContent(validation.sizeWarnings),
              ],
            };
          }

          const { issues } = validation;
          if (issues.length === 0) {
            return {
              content: [
                { type: 'text', text: 'Workbook structure is well-formed.' },
                ...sizeWarningContent(validation.sizeWarnings),
              ],
            };
          }
          const errorList = issues.map((issue, i) => `${i + 1}. ${issue.message}`).join('\n');
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Workbook structure has ${issues.length} error(s):\n\n${errorList}\n\nFix these errors before calling apply-workbook.`,
              },
            ],
          };
        },
      });
    },
  });
  return tool;
};
