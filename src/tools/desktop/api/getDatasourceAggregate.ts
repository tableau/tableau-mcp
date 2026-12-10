import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { resolveItemByNameOrId } from '../../../desktop/externalApi/toolUtils.js';
import { listAvailableFieldsFromWorkbook } from '../../../desktop/metadata/field-builder.js';
import { parseXML } from '../../../desktop/metadata/parser.js';
import type { FieldReference, ParsedWorkbook } from '../../../desktop/metadata/types.js';
import { qualifyDatasourceColumn } from '../../../desktop/wrappers/qualifyDatasourceColumn.js';
import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { DatasourceAggregateRefusedError } from '../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { artifactNameParam, sessionParam } from '../params.js';
import { jsonToolResult } from '../structuredContent.js';
import { DesktopTool } from '../tool.js';
import {
  Aggregate,
  aggregateColumnName,
  aggregateRows,
  AGGREGATES,
} from './datasourceAggregate.js';
import { resolveDatasourceRef } from './resolveDatasourceRef.js';

const ROW_CAP = 10000;
// No route reports a row count or the effective maxRows cap, so a read that lands exactly on a likely configured cap may be truncated.
const LIKELY_ROW_CAPS = new Set([1000, 2000, 2500, 5000]);
const MAX_GROUPS = 50;
const DIMENSION_FIELD_TYPES = new Set(['string', 'integer', 'boolean', 'real']);
const DIMENSION_COLUMN_TYPES = new Set(['cstring', 'string', 'integer', 'boolean', 'real']);

const paramsSchema = {
  session: sessionParam(),
  datasourceName: artifactNameParam('datasource', { min: 1 }),
  dimension: z.string().min(1).describe('Dimension name.'),
  measure: z.string().min(1).describe('Measure name.'),
  agg: z.enum(AGGREGATES).optional().default('SUM').describe('SUM if omitted.'),
  logicalTable: z.string().min(1).optional().describe('Logical table; only if needed.'),
};

type AggregateBody = {
  datasource: { name: string };
  aggregate: { dimension: string; measure: string; agg: Aggregate };
  receipt: {
    rowsScanned: number;
    complete: true;
    rowCapAssumed: number;
    dataSourceFilters: 'none' | 'unknown';
  };
  summaryData: {
    columns: Array<{ name: string; dataType?: string }>;
    rows: Array<[unknown, number | null]>;
  };
};

const refuse = (reason: string): Result<never, DatasourceAggregateRefusedError> =>
  new DatasourceAggregateRefusedError(reason).toErr();

const bareName = (columnName: string): string => columnName.replace(/^\[|\]$/g, '');
const headerOf = (field: FieldReference): string => field.caption ?? bareName(field.columnName);
const unsupportedDimensionType = (header: string, dataType: string | undefined): string =>
  `the dimension "${header}" has type ${dataType ?? 'unknown'}, which is not supported. Only text, number and boolean dimensions work.`;
const isNumericType = (dataType: string | undefined): boolean =>
  dataType === 'integer' || dataType === 'real';

function resolveField(
  requested: string,
  fields: FieldReference[],
  role: 'dimension' | 'measure',
): Result<FieldReference, DatasourceAggregateRefusedError> {
  const wanted = requested.trim();
  const byCaption = fields.filter((field) => field.caption === wanted);
  const matches =
    byCaption.length > 0
      ? byCaption
      : fields.filter((field) => bareName(field.columnName) === bareName(wanted));
  if (matches.length === 0) {
    return refuse(
      `the ${role} "${requested}" is not a plain field of this data source (calculations are the only way to read sets, parameters and hidden fields, and are not supported).`,
    );
  }
  if (matches.length > 1) {
    return refuse(`the ${role} "${requested}" matches more than one field.`);
  }
  const field = matches[0];
  if (field.formula !== undefined || field.isGroup) {
    return refuse(
      `the ${role} "${requested}" is a calculation, group, bin or LOD field. Only base fields are supported.`,
    );
  }
  return new Ok(field);
}

function hasFilterElement(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasFilterElement);
  if (node === null || typeof node !== 'object') return false;
  return Object.entries(node).some(
    ([key, value]) =>
      key === 'filter' ||
      key.endsWith('...filter') ||
      (!key.startsWith('@_') && hasFilterElement(value)),
  );
}

function hasAliases(node: Record<string, unknown>, columnName: string): boolean {
  const columns = Array.isArray(node.column) ? (node.column as Array<Record<string, unknown>>) : [];
  return columns.some(
    (column) =>
      typeof column['@_name'] === 'string' &&
      bareName(column['@_name']) === bareName(columnName) &&
      column.aliases !== undefined,
  );
}

function readDatasourceNode(
  xml: string,
  internalName: string,
): { workbook: ParsedWorkbook; node: Record<string, unknown> } | undefined {
  const parsed = parseXML(xml);
  if (parsed.datasource && typeof parsed.datasource === 'object') {
    const node = parsed.datasource as Record<string, unknown>;
    return { node, workbook: { workbook: { datasources: { datasource: node } } } };
  }
  const list = parsed.workbook?.datasources?.datasource;
  const candidates: Array<Record<string, unknown>> = Array.isArray(list)
    ? list
    : list
      ? [list]
      : [];
  const node = candidates.find((candidate) => candidate['@_name'] === internalName);
  return node ? { node, workbook: { workbook: { datasources: { datasource: node } } } } : undefined;
}

const normalizeTableId = (id: string): string => id.trim().replace(/^\[|\]$/g, '');

const title = 'Get Datasource Aggregate';

export const getDatasourceAggregateTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const getDatasourceAggregate = new DesktopTool({
    server,
    name: 'get-datasource-aggregate',
    title,
    description:
      'Aggregate a measure by a dimension over the whole data source. ' +
      'Under 10000 rows; base fields only (no calcs, groups, dates, aliases). ' +
      'Refuses if filtered or over 50 groups. COUNT skips nulls.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (
      { session, datasourceName, dimension, measure, agg: requestedAgg, logicalTable },
      extra,
    ): Promise<CallToolResult> => {
      const agg = requestedAgg ?? 'SUM';
      return await getDatasourceAggregate.logAndExecute({
        extra,
        args: { session, datasourceName, dimension, measure, agg, logicalTable },
        callback: async () => {
          const resolved = await resolveDatasourceRef({ session, datasourceName, extra });
          if (resolved.isErr()) {
            return resolved;
          }
          const { id: datasourceId, name: internalName, caption } = resolved.value;

          return await runExternalApiReadTool<AggregateBody>({
            session: resolved.value.resolvedSession,
            extra,
            callback: async (_executor, _signal, read) => {
              const document = await read(
                'datasource document',
                async (executor, signal) =>
                  await executor.getDatasourceDocument(datasourceId, signal),
              );
              if (document.isErr()) {
                return document;
              }

              let source: ReturnType<typeof readDatasourceNode>;
              try {
                source = readDatasourceNode(document.value.xml, internalName);
              } catch {
                return refuse('the data source document could not be read.');
              }
              if (!source) {
                return refuse('the data source document did not describe this data source.');
              }

              if (hasFilterElement(source.node)) {
                return refuse(
                  'the data source has filters (including extract filters), and this tool cannot yet confirm they are applied to the totals.',
                );
              }
              const fields = listAvailableFieldsFromWorkbook(source.workbook);
              const dataSourceFilters = fields.some((field) => field.contentUrl !== undefined)
                ? 'unknown'
                : 'none';

              const dimensionField = resolveField(dimension, fields, 'dimension');
              if (dimensionField.isErr()) return dimensionField;
              const measureField = resolveField(measure, fields, 'measure');
              if (measureField.isErr()) return measureField;
              const dimField = dimensionField.value;
              const meaField = measureField.value;

              if (dimField.columnName === meaField.columnName) {
                return refuse('the dimension and the measure are the same field.');
              }
              const dimHeader = headerOf(dimField);
              const meaHeader = headerOf(meaField);
              if (dimHeader === meaHeader) {
                return refuse('the dimension and the measure have the same display name.');
              }
              if (
                dimField.datatype !== undefined &&
                !DIMENSION_FIELD_TYPES.has(dimField.datatype)
              ) {
                return refuse(unsupportedDimensionType(dimHeader, dimField.datatype));
              }
              if (hasAliases(source.node, dimField.columnName)) {
                return refuse(
                  `the dimension "${dimHeader}" has aliases, and this tool can only return raw values, so its labels would not match Tableau.`,
                );
              }
              if (
                agg !== 'COUNT' &&
                agg !== 'COUNTD' &&
                meaField.datatype !== undefined &&
                !isNumericType(meaField.datatype)
              ) {
                return refuse(
                  `${agg} needs a numeric measure, but "${meaHeader}" is ${meaField.datatype}.`,
                );
              }
              if (dimField.approxCount !== undefined && dimField.approxCount > MAX_GROUPS) {
                return refuse(
                  `the dimension "${dimHeader}" has about ${dimField.approxCount} values; the limit is ${MAX_GROUPS} groups.`,
                );
              }

              const tablesResult = await read(
                'datasource logical tables',
                async (executor, signal) =>
                  await executor.listDatasourceLogicalTables(datasourceId, signal),
              );
              if (tablesResult.isErr()) {
                return tablesResult;
              }
              const tables = (tablesResult.value.tables ?? []).map((table) => ({
                id: table.id ?? '',
                name: table.caption ?? table.id ?? '',
              }));

              const fieldTableIds = [dimField.logicalTableId, meaField.logicalTableId];
              const known = fieldTableIds.filter((id): id is string => id !== undefined);
              const distinct = [...new Set(known.map(normalizeTableId))];
              if (distinct.length > 1) {
                return refuse(
                  `"${dimHeader}" and "${meaHeader}" are on different logical tables, so they cannot be totaled together.`,
                );
              }
              let logicalTableId: string | undefined;
              if (known.length === 2) {
                const match = tables.find((table) => normalizeTableId(table.id) === distinct[0]);
                if (!match) {
                  return refuse("the fields' logical table is not listed for this data source.");
                }
                logicalTableId = match.id;
              }
              if (logicalTable !== undefined) {
                const requested = resolveItemByNameOrId('Logical table', logicalTable, tables);
                if (requested.isErr()) {
                  return requested.error.toErr();
                }
                if (distinct.length === 1 && normalizeTableId(requested.value.id) !== distinct[0]) {
                  return refuse(
                    `logicalTable "${logicalTable}" is not the table that holds "${dimHeader}" and "${meaHeader}".`,
                  );
                }
                logicalTableId = requested.value.id;
              } else if (logicalTableId === undefined) {
                if (known.length === 1 || tables.length !== 1) {
                  return refuse(
                    'the data source has more than one logical table and the fields do not say which; pass logicalTable.',
                  );
                }
                logicalTableId = tables[0].id;
              }

              const data = await read(
                'datasource aggregate data',
                async (executor, signal) =>
                  await executor.getDatasourceLogicalTableData(
                    datasourceId,
                    logicalTableId,
                    {
                      maxRows: ROW_CAP,
                      columnsToIncludeByFieldName: [
                        qualifyDatasourceColumn(internalName, dimField.columnName),
                        qualifyDatasourceColumn(internalName, meaField.columnName),
                      ],
                    },
                    signal,
                  ),
              );
              if (data.isErr()) {
                return data;
              }

              const columns = data.value.columns ?? [];
              const rows = data.value.rows ?? [];
              if (rows.length >= ROW_CAP) {
                return refuse(
                  `the data source has ${ROW_CAP} or more rows, so the read may be truncated. This tool works only under ${ROW_CAP} rows.`,
                );
              }
              if (LIKELY_ROW_CAPS.has(rows.length)) {
                return refuse(
                  `the read returned exactly ${rows.length} rows, which matches a common row limit, so it may be truncated.`,
                );
              }
              const dimIndex = columns.findIndex((column) => column.name === dimHeader);
              const meaIndex = columns.findIndex((column) => column.name === meaHeader);
              if (columns.length !== 2 || dimIndex < 0 || meaIndex < 0) {
                return refuse(
                  `the data source returned columns [${columns.map((column) => column.name ?? '?').join(', ')}] instead of exactly "${dimHeader}" and "${meaHeader}".`,
                );
              }
              if (rows.length === 0) {
                return refuse('the data source returned no rows.');
              }
              if (rows.some((row) => row.length !== 2)) {
                return refuse('the data source returned rows that do not match the two columns.');
              }

              const dimType = columns[dimIndex].dataType;
              const meaType = columns[meaIndex].dataType ?? meaField.datatype;
              if (dimType === undefined || !DIMENSION_COLUMN_TYPES.has(dimType)) {
                return refuse(unsupportedDimensionType(dimHeader, dimType));
              }
              if (agg !== 'COUNT' && agg !== 'COUNTD' && !isNumericType(meaType)) {
                return refuse(
                  `${agg} needs a numeric measure, but "${meaHeader}" is ${meaType ?? 'untyped'}.`,
                );
              }

              const aggregated = aggregateRows(
                rows.map((row) => [row[dimIndex], row[meaIndex]]),
                agg,
              );
              if (!aggregated.ok) {
                return refuse(aggregated.reason);
              }
              if (aggregated.rows.length > MAX_GROUPS) {
                return refuse(
                  `the dimension "${dimHeader}" has ${aggregated.rows.length} groups; the limit is ${MAX_GROUPS}.`,
                );
              }
              if (
                agg === 'SUM' &&
                meaType === 'integer' &&
                aggregated.rows.some(([, value]) => value !== null && !Number.isSafeInteger(value))
              ) {
                return refuse('an integer total is too large to report exactly.');
              }

              const valueType =
                agg === 'COUNT' || agg === 'COUNTD' ? 'integer' : agg === 'AVG' ? 'real' : meaType;

              return new Ok({
                datasource: { name: caption },
                aggregate: { dimension: dimHeader, measure: meaHeader, agg },
                receipt: {
                  rowsScanned: rows.length,
                  complete: true as const,
                  rowCapAssumed: ROW_CAP,
                  dataSourceFilters,
                },
                summaryData: {
                  columns: [
                    { name: dimHeader, ...(dimType !== undefined ? { dataType: dimType } : {}) },
                    {
                      name: aggregateColumnName(agg, meaHeader),
                      ...(valueType !== undefined ? { dataType: valueType } : {}),
                    },
                  ],
                  rows: aggregated.rows,
                },
              });
            },
          });
        },
        getSuccessResult: (result) => jsonToolResult(result, { isError: false }),
      });
    },
  });

  return getDatasourceAggregate;
};
