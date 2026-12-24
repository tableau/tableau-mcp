import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { objectIdParam } from '../params.js';
import { jsonToolResult } from '../structuredContent.js';
import { DesktopTool } from '../tool.js';
import {
  fetchWorksheetSummaryData,
  type SummaryDataReadScope,
  type SummaryRowOrder,
} from './summaryDataCore.js';

const DEFAULT_MAX_ROWS = 200;
const MAX_ROWS_CAP = 1000;

const paramsSchema = {
  session: z.string().optional().describe('Session ID; omit if pinned or unique.'),
  worksheetId: objectIdParam('worksheet'),
  maxRows: z.number().int().positive().optional().describe('Default 200; max 1000.'),
  columns: z
    .array(z.string())
    .optional()
    .describe('Field names to restrict the returned columns (e.g. "Region").'),
};

type SummaryDataResult = {
  worksheetId: string;
  worksheetName: string;
  maxRows: number;
  shape: string;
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
      'Read aggregated summary rows from a worksheet, ignoring selection (only fields on the view). These rows do not verify values shown by a worksheet instance in a dashboard. Cells are raw values. Rows stop at maxRows with no truncation flag.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (
      { session, worksheetId, maxRows, columns },
      extra,
    ): Promise<CallToolResult> => {
      return await getSummaryData.logAndExecute({
        extra,
        args: { session, worksheetId, maxRows, columns },
        callback: async () => {
          const resolvedMaxRows = Math.min(maxRows ?? DEFAULT_MAX_ROWS, MAX_ROWS_CAP);
          return await runExternalApiReadTool<SummaryDataResult>({
            session,
            extra,
            callback: async (_executor, _signal, read) => {
              const summaryResult = await fetchWorksheetSummaryData({
                read,
                worksheet: worksheetId,
                maxRows: resolvedMaxRows,
                columns,
                materializeEmpty: true,
              });
              if (summaryResult.isErr()) {
                return summaryResult.error.error.toErr();
              }
              const resolvedWorksheet = summaryResult.value.worksheet;
              const dataColumns = summaryResult.value.columns;
              const dataRows = summaryResult.value.rows;
              return new Ok({
                worksheetId: resolvedWorksheet.id,
                worksheetName: resolvedWorksheet.name,
                maxRows: resolvedMaxRows,
                shape: `${dataRows.length} rows x ${dataColumns.length} columns`,
                rowOrder: summaryResult.value.rowOrder,
                readScope: summaryResult.value.readScope,
                summaryData: { columns: dataColumns, rows: dataRows },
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
