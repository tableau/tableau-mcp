import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { deprecatedArtifactAliasParam, resolveArtifactNameArg } from '../params.js';
import { jsonToolResult } from '../structuredContent.js';
import { DesktopTool } from '../tool.js';
import { toolRowLimit } from './rowCap.js';
import {
  fetchWorksheetSummaryData,
  type RepeatedRows,
  repeatMessage,
  type SummaryDataReadScope,
  type SummaryRowOrder,
} from './summaryDataCore.js';

const paramsSchema = {
  session: z.string().optional().describe('Session ID; optional if pinned or unique.'),
  worksheetName: z.string().optional().describe('Worksheet name/id; omit if unique.'),
  worksheet: deprecatedArtifactAliasParam('worksheet'),
  maxRows: z.number().int().positive().optional().describe('Default 200; max 1000.'),
  columns: z
    .array(z.string())
    .optional()
    .describe('Field names to restrict the returned columns (e.g. "Region").'),
};

type SummaryDataResult = {
  worksheet: { id: string; name: string };
  maxRows: number;
  shape: string;
  repeatedRows?: RepeatedRows;
  message?: string;
  truncated: boolean | null;
  rowOrder: SummaryRowOrder;
  readScope: SummaryDataReadScope;
  summaryData: { columns: unknown[]; rows: unknown[] };
};

const title = 'Get Summary Data';
export const getSummaryDataTool = (server: DesktopMcpServer): DesktopTool<typeof paramsSchema> => {
  const getSummaryData = new DesktopTool({
    server,
    name: 'get-summary-data',
    title,
    description:
      'Read aggregated summary rows from a worksheet, ignoring selection (only fields on the view). These rows do not verify values shown by a worksheet instance in a dashboard. Cells are raw values. truncated: true means more rows exist; null means unknown.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (
      { session, worksheetName, worksheet, maxRows, columns },
      extra,
    ): Promise<CallToolResult> => {
      return await getSummaryData.logAndExecute({
        extra,
        args: { session, worksheetName, worksheet, maxRows, columns },
        callback: async () => {
          // The worksheet selector stays optional (omit when unique); the resolver here
          // only rejects a worksheetName/alias conflict and coalesces the two keys.
          const worksheetArg = resolveArtifactNameArg('worksheet', worksheetName, worksheet, {
            allowMissing: true,
          });
          if (worksheetArg.isErr()) {
            return worksheetArg;
          }
          const resolvedMaxRows = toolRowLimit(maxRows);
          return await runExternalApiReadTool<SummaryDataResult>({
            session,
            extra,
            callback: async (_executor, _signal, read) => {
              const summaryResult = await fetchWorksheetSummaryData({
                read,
                worksheet: worksheetArg.value,
                maxRows: resolvedMaxRows,
                columns,
                materializeEmpty: true,
                dropRepeatedRows: true,
              });
              if (summaryResult.isErr()) {
                return summaryResult.error.error.toErr();
              }
              const {
                worksheet: resolvedWorksheet,
                columns: dataColumns,
                rows,
                truncated,
                repeatedRows,
                rereadCanRemove,
                rowOrder,
                readScope,
              } = summaryResult.value;
              return new Ok({
                worksheet: { id: resolvedWorksheet.id, name: resolvedWorksheet.name },
                maxRows: resolvedMaxRows,
                truncated,
                shape: `${rows.length} rows x ${dataColumns.length} columns`,
                rowOrder,
                readScope,
                ...(repeatedRows && {
                  repeatedRows,
                  message: repeatMessage(repeatedRows, rereadCanRemove === true),
                }),
                summaryData: { columns: dataColumns, rows },
              });
            },
          });
        },
        getSuccessResult: (result) => jsonToolResult(result, { isError: false }),
      });
    },
  });

  return getSummaryData;
};
