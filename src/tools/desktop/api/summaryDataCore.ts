import { Err, Ok, Result } from 'ts-results-es';

import { ExecuteCommandError } from '../../../desktop/externalApi/executorTypes.js';
import { ExternalApiToolExecutor } from '../../../desktop/externalApi/externalApiToolExecutor.js';
import { resolveItemByNameOrId } from '../../../desktop/externalApi/toolUtils.js';
import { DataTable, WorksheetItem } from '../../../desktop/externalApi/types.js';
import { ArgsValidationError, McpToolError } from '../../../errors/mcpToolError.js';
import { capRows, MAX_TOOL_ROWS, rowsToRequest } from './rowCap.js';

export type SummaryDataRead = <T>(
  endpoint: string,
  read: (
    executor: ExternalApiToolExecutor,
    signal: AbortSignal,
  ) => Promise<Result<T, ExecuteCommandError>>,
  options?: { errorContext?: string },
) => Promise<Result<T, McpToolError>>;

export const SUMMARY_ROW_ORDER = {
  status: 'unspecified',
  usableFor: 'value_readback',
  notUsableFor: 'visual_sort_verification',
} as const;

export type SummaryRowOrder = typeof SUMMARY_ROW_ORDER;

export const SUMMARY_DATA_READ_SCOPE = {
  target: 'worksheet',
  ignoreSelection: true,
} as const;

export type SummaryDataReadScope = typeof SUMMARY_DATA_READ_SCOPE;

export type RepeatedRows = { copiesDropped: number; timesEach: number } | { copiesKept: number };

export type WorksheetSummaryData = {
  repeatedRows?: RepeatedRows;
  rereadCanRemove?: boolean;
  worksheet: WorksheetItem;
  columns: unknown[];
  rows: unknown[][];
  /** true: more rows exist. null: unknown. false assumes the API's default 10000-row cap; a server configured lower can cut rows silently. */
  truncated: boolean | null;
  rowOrder: SummaryRowOrder;
  readScope: SummaryDataReadScope;
};

export type WorksheetSummaryDataError =
  | { type: 'worksheet'; error: ArgsValidationError }
  | { type: 'columns'; error: ArgsValidationError }
  | { type: 'request'; error: McpToolError };

export async function fetchWorksheetSummaryData({
  read,
  worksheet,
  maxRows,
  columns,
  materializeEmpty = false,
  dropRepeatedRows = false,
}: {
  read: SummaryDataRead;
  worksheet: string | undefined;
  maxRows: number;
  columns?: string[];
  materializeEmpty?: boolean;
  dropRepeatedRows?: boolean;
}): Promise<Result<WorksheetSummaryData, WorksheetSummaryDataError>> {
  const worksheetsResult = await read(
    'worksheet list',
    async (activeExecutor, activeSignal) => await activeExecutor.listWorksheets(activeSignal),
  );
  if (worksheetsResult.isErr()) {
    return Err({ type: 'request', error: worksheetsResult.error });
  }

  const worksheetResult = resolveWorksheet(worksheet, worksheetsResult.value.worksheets ?? []);
  if (worksheetResult.isErr()) {
    return Err({ type: 'worksheet', error: worksheetResult.error });
  }

  const resolvedWorksheet = worksheetResult.value;
  if (resolvedWorksheet.datasources?.length === 0) {
    return Ok({
      worksheet: resolvedWorksheet,
      columns: [],
      rows: [],
      truncated: false,
      rowOrder: SUMMARY_ROW_ORDER,
      readScope: SUMMARY_DATA_READ_SCOPE,
    });
  }

  // No columnsToIncludeByFieldName: it matches only a column-instance name, not a plain field
  // name, so it would silently no-op. Columns are projected from the returned data below instead.
  const readLimit = dropRepeatedRows ? 2 * maxRows : maxRows;
  const requestedRows = rowsToRequest(readLimit);
  const querySummary = async (): Promise<Result<DataTable, McpToolError>> =>
    await read(
      'summary-data',
      async (activeExecutor, activeSignal) =>
        await activeExecutor.getWorksheetSummaryData(
          resolvedWorksheet.id,
          {
            maxRows: requestedRows,
            ignoreSelection: SUMMARY_DATA_READ_SCOPE.ignoreSelection,
          },
          activeSignal,
        ),
    );

  let summaryResult = await querySummary();
  if (summaryResult.isErr()) {
    return Err({ type: 'request', error: summaryResult.error });
  }

  if (materializeEmpty && (summaryResult.value.columns?.length ?? 0) === 0) {
    const materializeResult = await read(
      'worksheet image',
      async (activeExecutor, activeSignal) =>
        await activeExecutor.exportWorksheetImage(
          resolvedWorksheet.id,
          { mimeType: 'image/png' },
          activeSignal,
        ),
      {
        errorContext: `Operation: get-summary-data materialization requested a worksheet image for worksheet ${JSON.stringify(resolvedWorksheet.name)} (${JSON.stringify(resolvedWorksheet.id)}).`,
      },
    );
    if (materializeResult.isErr()) {
      return Err({ type: 'request', error: materializeResult.error });
    }
    summaryResult = await querySummary();
    if (summaryResult.isErr()) {
      return Err({ type: 'request', error: summaryResult.error });
    }
  }

  const returnedColumns = summaryResult.value.columns ?? [];
  const response = capRows(summaryResult.value, readLimit);
  const summary: WorksheetSummaryData = {
    worksheet: resolvedWorksheet,
    columns: returnedColumns,
    // Projecting first could make different marks look identical.
    ...(dropRepeatedRows
      ? checkRepeatedRows(response, maxRows)
      : { rows: response.rows, truncated: response.truncated }),
    rowOrder: SUMMARY_ROW_ORDER,
    readScope: SUMMARY_DATA_READ_SCOPE,
  };
  if (!columns || columns.length === 0) return Ok(summary);

  const projection = resolveColumnProjection(columns, returnedColumns);
  if (projection.isErr()) {
    return Err({ type: 'columns', error: projection.error });
  }
  return Ok({
    ...summary,
    columns: projection.value.map((index) => returnedColumns[index]),
    rows: summary.rows.map((row) => projection.value.map((index) => row[index])),
  });
}

export function repeatMessage(repeats: RepeatedRows, canReadMore: boolean): string {
  if ('copiesDropped' in repeats) {
    const { timesEach, copiesDropped } = repeats;
    return `Tableau returned every row exactly ${timesEach} times, usually one copy per mark layer (as on a dual-axis chart); the tool removed ${copiesDropped} ${copiesDropped === 1 ? 'copy' : 'copies'}.`;
  }

  const { copiesKept } = repeats;
  const message = `${copiesKept} of the returned rows ${copiesKept === 1 ? 'repeats' : 'repeat'} an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up.`;
  return canReadMore
    ? message +
        ` Re-read with a larger maxRows (up to ${MAX_TOOL_ROWS}); copies from extra mark layers are removed when the whole response fits.`
    : message;
}

const AGGREGATE_HEADER =
  /^(?:AGG|ATTR|SUM|AVG|MIN|MAX|MEDIAN|COUNT|COUNTD|CNT|CNTD|STDEV|STDEVP|VAR|VARP)\(.+\)$/i;

// Other types (time, binary, table, unknown, or a new one) can arrive as null, so distinct marks
// could look identical.
const VALUE_TYPES = new Set([
  'boolean',
  'cstring',
  'date',
  'datetime',
  'integer',
  'real',
  'spatial',
  'tuple',
]);

function checkRepeatedRows(
  response: ReturnType<typeof capRows>,
  maxRows: number,
): Pick<WorksheetSummaryData, 'rows' | 'truncated' | 'repeatedRows' | 'rereadCanRemove'> {
  const distinct = new Map<string, { row: unknown[]; count: number }>();
  let copiesKept = 0;
  let maxCount = 0;
  for (const [index, row] of response.rows.entries()) {
    const key = JSON.stringify(row);
    const entry = distinct.get(key);
    if (entry) {
      entry.count++;
      maxCount = Math.max(maxCount, entry.count);
      if (index < maxRows) copiesKept++;
    } else {
      distinct.set(key, { row, count: 1 });
    }
  }

  const entries = [...distinct.values()];
  const timesEach = entries[0]?.count ?? 0;
  const columns = response.columns ?? [];
  const layersComparable =
    columns.some(({ name }) => AGGREGATE_HEADER.test(trimColumnName(name ?? ''))) &&
    columns.every(({ dataType }) => VALUE_TYPES.has(dataType ?? '')) &&
    entries.every(({ row }) => row.every(isPrimitive));
  if (
    response.truncated === false &&
    layersComparable &&
    timesEach >= 2 &&
    entries.every(({ count }) => count === timesEach)
  ) {
    return {
      rows: entries.map(({ row }) => row),
      truncated: false,
      rereadCanRemove: false,
      repeatedRows: { timesEach, copiesDropped: response.rows.length - distinct.size },
    };
  }
  const { rows, truncated } = capRows(response, maxRows);
  return {
    rows,
    truncated,
    // A read at the limit holds 2 * MAX_TOOL_ROWS rows, and each distinct row needs at least maxCount.
    rereadCanRemove:
      response.truncated === true &&
      layersComparable &&
      maxRows < MAX_TOOL_ROWS &&
      maxCount * distinct.size <= 2 * MAX_TOOL_ROWS,
    ...(copiesKept > 0 && { repeatedRows: { copiesKept } }),
  };
}

function isPrimitive(cell: unknown): boolean {
  return (
    cell === null || typeof cell === 'string' || Number.isFinite(cell) || typeof cell === 'boolean'
  );
}

function resolveColumnProjection(
  requested: string[],
  returned: unknown[],
): Result<number[], ArgsValidationError> {
  const available = returned.map(columnName);
  const indexes: number[] = [];
  for (const rawRequest of requested) {
    const request = rawRequest.trim();
    const exactMatches = available
      .map((name, index) => ({ name, index }))
      .filter(({ name }) => name === request);
    if (exactMatches.length === 1) {
      indexes.push(exactMatches[0].index);
      continue;
    }

    if (exactMatches.length > 1) {
      return new ArgsValidationError(
        `Requested summary column "${request}" matches more than one returned column: ${exactMatches.map(({ name }) => name).join(', ')}. Available columns: ${available.join(', ') || '(none)'}`,
      ).toErr();
    }

    const normalized = normalizeColumnName(request);
    const matches = available
      .map((name, index) => ({ name, index }))
      .filter(({ name }) => normalizeColumnName(name) === normalized);
    if (matches.length === 1) {
      indexes.push(matches[0].index);
      continue;
    }

    const detail =
      matches.length > 1
        ? `matches more than one returned column: ${matches.map(({ name }) => name).join(', ')}`
        : 'was not returned by the worksheet';
    return new ArgsValidationError(
      `Requested summary column "${request}" ${detail}. Available columns: ${available.join(', ') || '(none)'}`,
    ).toErr();
  }
  return Ok(indexes);
}

export function columnName(column: unknown): string {
  if (typeof column !== 'object' || column === null || !('name' in column)) return '';
  return typeof column.name === 'string' ? column.name : '';
}

function trimColumnName(name: string): string {
  return name.trim().replace(/^\[|\]$/g, '');
}

function normalizeColumnName(name: string): string {
  const trimmed = trimColumnName(name);
  const wrapped = trimmed.match(/^[A-Z][A-Z0-9_]*\((.*)\)$/i);
  return trimColumnName(wrapped?.[1] ?? trimmed).toLocaleLowerCase();
}

function resolveWorksheet(
  worksheet: string | undefined,
  worksheets: WorksheetItem[],
): Result<WorksheetItem, ArgsValidationError> {
  const requested = worksheet?.trim();
  if (!requested) {
    if (worksheets.length === 1) {
      return new Ok(worksheets[0]);
    }
    return new ArgsValidationError(
      `Multiple worksheets exist. Specify worksheet by name or id. Available worksheets: ${formatWorksheets(
        worksheets,
      )}`,
    ).toErr();
  }

  return resolveItemByNameOrId('Worksheet', worksheet ?? '', worksheets);
}

function formatWorksheets(worksheets: WorksheetItem[]): string {
  return worksheets.map((item) => `${item.name} (${item.id})`).join(', ');
}
