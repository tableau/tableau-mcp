import { randomBytes } from 'node:crypto';

import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';
import { z } from 'zod';

import type { ExternalApiToolExecutor } from '../../../desktop/externalApi/externalApiToolExecutor.js';
import { refineOptions } from '../../../desktop/refine/refineWorksheet.js';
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

const REFINE_READ_MS = 1000;
const RETURN_MARGIN_MS = 250;
// Parsing can't be cancelled, so cap its cost to fit inside the return margin.
const REFINE_MAX_XML_LENGTH = 1_000_000;
type Refine = ReturnType<typeof refineOptions> & { id: string };

async function readRefine(
  executor: ExternalApiToolExecutor,
  id: string,
  callSignal: AbortSignal,
  makeId: () => string,
): Promise<Refine | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const signal = AbortSignal.any([callSignal, AbortSignal.timeout(REFINE_READ_MS)]);
    // Some transports may still be waiting after cancellation.
    const document = await Promise.race([
      executor.getWorksheetDocument(id, signal),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), REFINE_READ_MS);
      }),
    ]);
    if (!document?.isOk() || signal.aborted) return undefined;
    if (document.value.xml.length > REFINE_MAX_XML_LENGTH) return undefined;
    return { ...refineOptions(document.value.xml), id: makeId() };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function refineText({ id, sortBy, target, topN }: Refine): string {
  const options = sortBy.map(({ label, ref }, i) => `${i + 1} ${label} (${ref})`).join(', ');
  const sort =
    target && options
      ? `${options}; target ${target.label} (${target.ref}).`
      : 'Sort: not available on this sheet.';
  return `Sort options for refine-worksheet (refine id ${id}): ${sort} Top 10: ${topN.ok ? 'allowed' : `not allowed (${topN.reason})`}.`;
}

export const getShowWorksheetDataTool = (
  server: DesktopMcpServer,
  makeId: () => string = () => randomBytes(4).toString('hex'),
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
      const started = performance.now();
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
              callback: async (executor, signal, read, resolvedSession) => {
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
                const remaining =
                  (extra.deadline?.budgetMs ?? Infinity) - (performance.now() - started);
                const refine =
                  server.isToolServed('refine-worksheet') &&
                  !signal.aborted &&
                  remaining > REFINE_READ_MS + RETURN_MARGIN_MS
                    ? await readRefine(executor, id, signal, makeId)
                    : undefined;
                return Ok({
                  worksheet: { id, name },
                  session: resolvedSession,
                  ...(refine && { refine }),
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
                text: [
                  `${summary}.`,
                  repeat,
                  metadata.note,
                  metadata.refine && refineText(metadata.refine),
                ]
                  .filter(Boolean)
                  .join(' '),
              },
            ],
          };
        },
      });
    },
  });
  return tool;
};
