import type { DataTable } from '../../../desktop/externalApi/types.js';

// Desktop can silently enforce a lower cap, so false assumes the default.
const API_DEFAULT_ROW_CAP = 10000;

export const MAX_TOOL_ROWS = 1000;

export function toolRowLimit(maxRows: number | undefined): number {
  return Math.min(maxRows ?? 200, MAX_TOOL_ROWS);
}

export function rowsToRequest(maxRows: number): number {
  return maxRows < API_DEFAULT_ROW_CAP ? maxRows + 1 : maxRows;
}

type CappedDataTable = DataTable & {
  maxRows: number;
  rows: unknown[][];
  truncated: boolean | null;
};

export function capRows(table: DataTable, maxRows: number): CappedDataTable {
  const rows = table.rows ?? [];
  // Desktop counts rows from the first column, which can contain only unsupported values.
  const unreadable = rows.length === 0 && (table.columns?.length ?? 0) > 0;
  const truncated =
    rows.length > maxRows ? true : rows.length >= API_DEFAULT_ROW_CAP || unreadable ? null : false;
  return { ...table, maxRows, rows: rows.slice(0, maxRows), truncated };
}
