import { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { resolveItemByNameOrId } from '../../../desktop/externalApi/toolUtils.js';
import { WorksheetUnderlyingDataQuery } from '../../../desktop/externalApi/types.js';
import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { ArgsValidationError } from '../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { sessionParam } from '../params.js';
import { DesktopTool } from '../tool.js';
import { qualifyColumnFields } from './qualifyColumnField.js';
import { capRows, rowsToRequest, toolRowLimit } from './rowCap.js';

const paramsSchema = {
  session: sessionParam(),
  worksheet: z.string().describe('Worksheet name/id.'),
  logicalTable: z
    .string()
    .describe("A logical table caption or id from the worksheet's logical tables."),
  maxRows: z.number().int().positive().optional().describe('Default 200; max 1000.'),
  includeAllColumns: z
    .boolean()
    .optional()
    .describe('Include every column, not only the ones the view references.'),
  columns: z
    .array(z.string())
    .optional()
    .describe('Field names to restrict the columns (e.g. "Region").'),
};
const title = 'Get Worksheet Underlying Data';

export const getWorksheetUnderlyingDataTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const getWorksheetUnderlyingData = new DesktopTool({
    server,
    name: 'get-worksheet-underlying-data',
    title,
    description:
      "Read rows from a worksheet's logical table. truncated: true means more rows exist; null means unknown.",
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (
      { session, worksheet, logicalTable, maxRows, includeAllColumns, columns },
      extra,
    ): Promise<CallToolResult> => {
      return await getWorksheetUnderlyingData.logAndExecute({
        extra,
        args: { session, worksheet, logicalTable, maxRows, includeAllColumns, columns },
        callback: async () => {
          return await runExternalApiReadTool({
            session,
            extra,
            callback: async (executor, _signal, read) => {
              const listResult = await read(
                'worksheet list',
                async (activeExecutor, activeSignal) =>
                  await activeExecutor.listWorksheets(activeSignal),
              );
              if (listResult.isErr()) {
                return listResult;
              }

              const worksheetResult = resolveItemByNameOrId(
                'Worksheet',
                worksheet,
                listResult.value.worksheets ?? [],
              );
              if (worksheetResult.isErr()) {
                return worksheetResult.error.toErr();
              }
              const worksheetId = worksheetResult.value.id;

              const tablesResult = await read(
                'worksheet logical tables',
                async (activeExecutor, activeSignal) =>
                  await activeExecutor.listWorksheetLogicalTables(worksheetId, activeSignal),
              );
              if (tablesResult.isErr()) {
                return tablesResult;
              }
              const tables = (tablesResult.value.tables ?? []).map((table) => ({
                id: table.id ?? '',
                name: table.caption ?? table.id ?? '',
              }));
              const tableMatch = resolveItemByNameOrId('Logical table', logicalTable, tables);
              if (tableMatch.isErr()) {
                return tableMatch.error.toErr();
              }
              const logicalTableId = tableMatch.value.id;

              let qualifiedColumns: Array<string> | undefined;
              if (columns && columns.length > 0) {
                const document = await read(
                  'worksheet document',
                  async (activeExecutor, activeSignal) =>
                    await activeExecutor.getWorksheetDocument(worksheetId, activeSignal),
                );
                if (document.isErr()) {
                  return document;
                }
                const qualified = qualifyColumnFields(document.value.xml, columns);
                if (!qualified.ok) {
                  return new ArgsValidationError(
                    `Cannot restrict columns: ${qualified.reason}.`,
                  ).toErr();
                }
                qualifiedColumns = qualified.columns;
              }

              const limit = toolRowLimit(maxRows);
              const query: WorksheetUnderlyingDataQuery = {
                maxRows: rowsToRequest(limit),
                ignoreSelection: true,
                ...(includeAllColumns !== undefined ? { includeAllColumns } : {}),
                ...(qualifiedColumns ? { columnsToIncludeByFieldName: qualifiedColumns } : {}),
              };

              const data = await read(
                'worksheet underlying data',
                async (activeExecutor, activeSignal) =>
                  await activeExecutor.getWorksheetUnderlyingData(
                    worksheetId,
                    logicalTableId,
                    query,
                    activeSignal,
                  ),
              );
              return data.map((table) => capRows(table, limit));
            },
          });
        },
      });
    },
  });

  return getWorksheetUnderlyingData;
};
