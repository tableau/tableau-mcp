import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';
import { z } from 'zod';

import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { McpToolError, UnknownError } from '../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import {
  WORKSHEET_PREVIEW_DEFAULT_ROWS,
  WORKSHEET_PREVIEW_MAX_ROWS,
} from '../../../utils/worksheetPreviewRows.js';
import type { ToolName } from '../../toolName.js';
import { DesktopTool } from '../tool.js';
import { columnName, fetchWorksheetSummaryData, repeatMessage } from './summaryDataCore.js';

const summaryTool: ToolName = 'get-summary-data';

const paramsSchema = {
  worksheet: z.string().trim().min(1).describe('Worksheet name or ID.'),
  session: z.string().optional().describe('Desktop session ID. Omit if pinned or unique.'),
  maxRows: z
    .number()
    .int()
    .min(1)
    .max(WORKSHEET_PREVIEW_MAX_ROWS)
    .optional()
    .describe(
      `Rows to preview. Default ${WORKSHEET_PREVIEW_DEFAULT_ROWS}, maximum ${WORKSHEET_PREVIEW_MAX_ROWS}.`,
    ),
};

function rowLabel(count: number): string {
  return `${count} ${count === 1 ? 'row' : 'rows'}`;
}

function readError(): Err<UnknownError> {
  return new UnknownError(
    'Unable to preview worksheet data. Check the worksheet and Desktop session. If Desktop is busy, wait before retrying.',
  ).toErr();
}

export const getShowWorksheetDataTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'show-worksheet-data',
    title: 'Show Worksheet Data',
    description:
      'Open a table of worksheet rows for the user in chat, on clients that support MCP Apps. Use for asks to show or see sheet data. You get the shape and column names, not cell values. Ignores selection.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (args, extra): Promise<CallToolResult> => {
      const { session, worksheet, maxRows = WORKSHEET_PREVIEW_DEFAULT_ROWS } = args;
      return await tool.logAndExecute({
        extra,
        args,
        callback: async () => {
          // Keep raw endpoint errors and row payloads outside the logging and episode boundary.
          try {
            return await runExternalApiReadTool({
              session,
              extra,
              callback: async (_executor, _signal, read, resolvedSession) => {
                const summary = await fetchWorksheetSummaryData({
                  read,
                  worksheet,
                  maxRows,
                  materializeEmpty: true,
                  dropRepeatedRows: true,
                });
                if (summary.isErr()) {
                  return summary.error.type === 'request'
                    ? readError()
                    : summary.error.error.toErr();
                }
                const { id, name } = summary.value.worksheet;
                const columns = summary.value.columns.map(columnName);
                const { rows, truncated, repeatedRows } = summary.value;
                const rowCount = rows.length;
                return Ok({
                  worksheet: { id, name },
                  session: resolvedSession,
                  maxRows,
                  columns,
                  rowCount,
                  truncated,
                  ...(repeatedRows && { repeatedRows }),
                  note:
                    rowCount === 0
                      ? 'No rows returned for this worksheet.'
                      : `Call ${summaryTool} for values.`,
                  shape: `${rowLabel(rowCount)} x ${columns.length} ${columns.length === 1 ? 'column' : 'columns'}`,
                });
              },
            });
          } catch (error) {
            return error instanceof McpToolError ? error.toErr() : readError();
          }
        },
        getSuccessResult: (metadata) => {
          const preview = metadata.truncated
            ? `first ${rowLabel(metadata.rowCount)} (preview limit; the sheet may have more)`
            : metadata.truncated === null
              ? `${metadata.shape} (the sheet may have more)`
              : metadata.shape;
          const summary = [metadata.worksheet.name, preview, metadata.columns.join(', ')]
            .filter(Boolean)
            .join(' · ');
          const repeat = metadata.repeatedRows ? repeatMessage(metadata.repeatedRows, false) : '';
          return {
            structuredContent: metadata,
            content: [
              {
                type: 'text',
                text: [`${summary}.`, repeat, metadata.note].filter(Boolean).join(' '),
              },
            ],
          };
        },
      });
    },
  });
  return tool;
};
