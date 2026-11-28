import { DOMParser } from '@xmldom/xmldom';

import { isObject, type Obj, object } from './jsonRuntime.js';
import { readArchivePart } from './nativeArchive.js';
import { pointer, type SchemaDiagnostic } from './previewDiagnostics.js';

const fileInputUnion = /^\.v\d+(?:_\d+)*\.Load(?:Csv|Excel)InputUnion$/u;
const timestampAttributes = ['DateCreated', 'DateModified', 'DateAccessed'];
const fileDates = new Set(timestampAttributes);
const spreadsheetNamespaces = new Set([
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  'http://purl.oclc.org/ooxml/spreadsheetml/main',
]);
const worksheetReference = /^\['((?:[^']|'')+)\$'\]$/u;
const filterInclusivity = { enum: ['Inclusive', 'Exclusive', null] };
const filterUnit = {
  enum: [
    'Years',
    'Quarters',
    'Months',
    'Weeks',
    'Days',
    'Hours',
    'Minutes',
    'Seconds',
    'Milliseconds',
    'Bytes',
    'Kilobytes',
    'Megabytes',
    'Gigabytes',
    'Terabytes',
    null,
  ],
};
const optionalLong = { type: ['integer', 'null'] };
const int = { type: 'integer', minimum: -2_147_483_648, maximum: 2_147_483_647 };
export const inputUnionFilters = {
  type: ['array', 'null'],
  items: {
    type: 'object',
    required: ['filterType', 'attribute'],
    properties: {
      filterType: { enum: ['Regex', 'Simple', 'Range', 'Rank', 'Relative'] },
      filterInclusivity,
      attribute: { enum: ['FileName', 'SheetName', 'TableName', 'Size', ...timestampAttributes] },
      pattern: { type: ['string', 'null'] },
      operator: { enum: ['Equal', 'Greater', 'GreaterEqual', 'Lesser', 'LesserEqual', null] },
      operand: optionalLong,
      unit: filterUnit,
      rangeFilterType: { enum: ['Range', 'Minimum', 'Maximum', null] },
      appliedMin: optionalLong,
      appliedMax: optionalLong,
      minInclusivity: filterInclusivity,
      maxInclusivity: filterInclusivity,
      minUnit: filterUnit,
      maxUnit: filterUnit,
      rankFrom: { enum: ['Greatest', 'Least', null] },
      limit: int,
      relativeFilterType: {
        enum: ['Previous', 'Current', 'Next', 'LastMultiple', 'NextMultiple', 'PeriodToDate', null],
      },
      units: filterUnit,
      lastTimeIntervals: int,
      nextTimeIntervals: int,
      anchorStatus: { enum: ['Anchored', 'Unanchored', null] },
      anchorValue: optionalLong,
    },
  },
};

function workbookSheets(workbook: Buffer): ReadonlySet<string> | undefined {
  try {
    const part = readArchivePart(workbook, 'xl/workbook.xml', 1024 * 1024);
    if (!part) return undefined;
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(part);
    if (/<!DOCTYPE/i.test(xml)) return undefined;
    let malformed = false;
    const root = new DOMParser({
      onError: () => {
        malformed = true;
      },
    }).parseFromString(xml, 'application/xml').documentElement;
    const namespace = root?.namespaceURI;
    if (
      malformed ||
      root?.localName !== 'workbook' ||
      !namespace ||
      !spreadsheetNamespaces.has(namespace)
    )
      return undefined;
    const lists = root.getElementsByTagNameNS(namespace, 'sheets');
    if (lists.length !== 1) return undefined;
    const sheets = lists.item(0)?.getElementsByTagNameNS(namespace, 'sheet');
    if (!sheets?.length) return undefined;
    const names = Array.from(sheets, (sheet) => sheet.getAttribute('name'));
    if (names.some((name) => !name)) return undefined;
    return new Set(names.map((name) => name!.toLowerCase()));
  } catch {
    // Only report a missing sheet when the workbook's catalog can be read.
    return undefined;
  }
}

export function packagedInputUnionIssues(
  document: Obj,
  files: ReadonlyMap<string, Buffer>,
): SchemaDiagnostic[] {
  const issues: SchemaDiagnostic[] = [];
  const catalogs = new Map<Buffer, ReadonlySet<string> | undefined>();
  const visit = (flow: Obj, path: string, parents: Obj[]): void => {
    const scopes = [flow, ...parents];
    const connection = (field: 'connections' | 'dataConnections', id: string): Obj | undefined =>
      scopes.map((scope) => object(scope[field])[id]).find(isObject);
    for (const [id, node] of Object.entries(object(flow.nodes))) {
      if (!isObject(node)) continue;
      const nodePath = path + pointer(['nodes', id]);
      if (isObject(node.loomContainer))
        visit(node.loomContainer, nodePath + '/loomContainer', scopes);
      if (
        typeof node.nodeType !== 'string' ||
        !fileInputUnion.test(node.nodeType) ||
        typeof node.connectionId !== 'string'
      )
        continue;

      const query = connection('dataConnections', node.connectionId);
      const baseId =
        typeof query?.baseConnectionId === 'string' ? query.baseConnectionId : node.connectionId;
      if (connection('connections', baseId)?.isPackaged !== true) continue;

      const filters = Array.isArray(node.inputFileFilters) ? node.inputFileFilters : [];
      const dateIndex = filters.findIndex(
        (filter) =>
          isObject(filter) &&
          typeof filter.attribute === 'string' &&
          fileDates.has(filter.attribute),
      );
      if (dateIndex !== -1)
        issues.push({
          code: 'INPUT_UNION_PACKAGE_DATE_FILTER',
          path: nodePath + pointer(['inputFileFilters', dateIndex, 'attribute']),
          message: 'Use TFL with accessible files to keep input-union date filters.',
        });

      if (!Array.isArray(node.generatedInputs)) continue;
      for (const [index, value] of node.generatedInputs.entries()) {
        const entry = object(value);
        const child = object(entry.inputNode);
        const { filename } = object(child.connectionAttributes);
        if (typeof filename !== 'string') continue;
        const childPath = nodePath + pointer(['generatedInputs', index, 'inputNode']);
        const file = files.get(`Data/${baseId}/${filename.replaceAll('\\', '/')}`);
        if (!file) {
          issues.push({
            code: 'RESOURCE_UNAVAILABLE',
            path: childPath + '/connectionAttributes/filename',
            message: 'Attach the selected file in the input-union connection folder.',
          });
          continue;
        }

        if (
          !node.nodeType.endsWith('.LoadExcelInputUnion') ||
          entry.inputUnionInputType !== '.ExcelInputUnionInput' ||
          !/\.xlsx$/i.test(filename)
        )
          continue;
        const relation = object(child.relation);
        const selected =
          relation.type === 'table' && typeof relation.table === 'string'
            ? worksheetReference.exec(relation.table)?.[1]
            : undefined;
        if (!selected) continue;
        if (!catalogs.has(file)) catalogs.set(file, workbookSheets(file));
        if (catalogs.get(file)?.has(selected.replaceAll("''", "'").toLowerCase()) === false)
          issues.push({
            code: 'EXCEL_UNION_SHEET_MISSING',
            path: childPath + '/relation/table',
            message: 'Select a worksheet that exists in the attached workbook.',
          });
      }
    }
  };
  visit(object(document.flow), '/flow', []);
  return issues;
}
