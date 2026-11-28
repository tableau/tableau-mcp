import { isObject, type Obj } from './jsonRuntime.js';
import type { CalculationValueType } from './prepCalculationFunctions.js';
import { type PrepRequirementGraph, type PrepStep, shortType } from './prepRequirementGraph.js';
import type { SchemaDiagnostic } from './previewDiagnostics.js';

type Names = ReadonlySet<string>;
type FieldKind = 'geometry' | 'scalar';
type Fields = ReadonlyMap<string, FieldKind | undefined>;

const scalarFieldTypes = new Set(['integer', 'real', 'string', 'boolean', 'date', 'datetime']);

function stringSet(value: unknown): Names | undefined {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return undefined;
  return new Set<string>(value);
}

function bulkSelection(value: unknown): ((name: string) => boolean) | undefined {
  if (!isObject(value) || !isObject(value.selectionRule)) return undefined;
  const included = stringSet(value.includedColumns);
  const excluded = stringSet(value.exemptedColumns);
  if (!included || !excluded) return undefined;

  const { type, columnNameSubStr, columnNamePrefix, columnNameSuffix } = value.selectionRule;
  let matches: (name: string) => boolean;
  switch (type) {
    case 'containsBasedColumnsSelection':
      if (typeof columnNameSubStr !== 'string') return undefined;
      matches = (name) => name.includes(columnNameSubStr);
      break;
    case 'prefixBasedColumnsSelection':
      if (typeof columnNamePrefix !== 'string') return undefined;
      matches = (name) => name.startsWith(columnNamePrefix);
      break;
    case 'suffixBasedColumnsSelection':
      if (typeof columnNameSuffix !== 'string') return undefined;
      matches = (name) => name.endsWith(columnNameSuffix);
      break;
    default:
      return undefined;
  }
  return (name) => matches(name) && (!included.size || included.has(name)) && !excluded.has(name);
}

function bulkOperation(value: unknown): ((name: string) => string) | undefined {
  if (!isObject(value)) return undefined;
  const {
    type,
    columnNamePrefix,
    columnNameSuffix,
    existingSubString,
    newSubString,
    existingPrefix,
    newPrefix,
    existingSuffix,
    newSuffix,
  } = value;
  switch (type) {
    case 'addColumnPrefixOperation':
      if (typeof columnNamePrefix === 'string') return (name) => columnNamePrefix + name;
      return undefined;
    case 'addColumnSuffixOperation':
      if (typeof columnNameSuffix === 'string') return (name) => name + columnNameSuffix;
      return undefined;
    case 'replaceColumnAllSubStringOperation':
      if (
        typeof existingSubString === 'string' &&
        existingSubString &&
        typeof newSubString === 'string'
      )
        return (name) => name.replaceAll(existingSubString, () => newSubString);
      return undefined;
    case 'replaceColumnPrefixOperation':
      if (typeof existingPrefix === 'string' && existingPrefix && typeof newPrefix === 'string')
        return (name) =>
          name.startsWith(existingPrefix) ? newPrefix + name.slice(existingPrefix.length) : name;
      return undefined;
    case 'replaceColumnSuffixOperation':
      if (typeof existingSuffix === 'string' && existingSuffix && typeof newSuffix === 'string')
        return (name) =>
          name.endsWith(existingSuffix) ? name.slice(0, -existingSuffix.length) + newSuffix : name;
      return undefined;
    default:
      return undefined;
  }
}

function inputFields(record: Obj): Fields | undefined {
  if (
    !Array.isArray(record.fields) ||
    record.selectedFields != null ||
    (Array.isArray(record.actions) && record.actions.length) ||
    (isObject(record.restrictedFields) && Object.keys(record.restrictedFields).length) ||
    (isObject(record.userRenamedFields) && Object.keys(record.userRenamedFields).length)
  )
    return undefined;

  const fields = new Map<string, FieldKind | undefined>();
  for (const field of record.fields) {
    if (!isObject(field) || typeof field.name !== 'string' || !field.name || fields.has(field.name))
      return undefined;
    const { name, type } = field;
    const kind =
      type === 'spatial'
        ? 'geometry'
        : typeof type === 'string' && scalarFieldTypes.has(type)
          ? 'scalar'
          : undefined;
    fields.set(name, kind);
  }
  return fields.size ? fields : undefined;
}

function afterStep(
  step: PrepStep,
  input: Fields | undefined,
  upstream: PrepStep | undefined,
  diagnostics: SchemaDiagnostic[],
  expressionTypes: ReadonlyMap<Obj, CalculationValueType> | undefined,
): Fields | undefined {
  const { record, path } = step;
  const type = shortType(record);
  if (record.baseType === 'input')
    return type === 'LoadCsv' || type === 'LoadExcel' ? inputFields(record) : undefined;
  if (step.children || (type === 'SuperTransform' && record.actionNode == null)) return input;

  const invalidName = (field: string, code: string, message: string): undefined => {
    diagnostics.push({ code, path: path + field, message });
    return undefined;
  };
  const collision = (field: string): undefined =>
    invalidName(field, 'DUPLICATE_FIELD_NAME', 'Choose an unused field name.');

  if (type === 'MergeColumns') {
    const sources = stringSet(record.mergeColumnsList);
    if (!sources) return undefined;
    if (!sources.size)
      return invalidName('/mergeColumnsList', 'MERGE_SOURCES_REQUIRED', 'Choose a source field.');

    // An input's saved field list can be stale. Keep Only explicitly limits the fields passed on.
    const allowed =
      upstream && shortType(upstream.record) === 'KeepOnlyColumns'
        ? stringSet(upstream.record.columnNames)
        : undefined;
    const missing = allowed && [...sources].find((name) => !allowed.has(name));
    if (missing !== undefined)
      return invalidName(
        '/mergeColumnsList',
        'MERGE_SOURCE_MISSING',
        `Source field ${JSON.stringify(missing.slice(0, 80))} was excluded by Keep Only.`,
      );

    if (!input) return undefined;
    const kinds = new Set([...sources].map((name) => input.get(name)));
    if (expressionTypes && kinds.has('geometry') && kinds.has('scalar'))
      invalidName(
        '/mergeColumnsList',
        'MERGE_SPATIAL_TYPE_MISMATCH',
        'Choose only spatial fields or only nonspatial fields.',
      );
    if ([...sources].some((name) => !input.has(name))) return undefined;
    const merged = new Map([...input].filter(([name]) => !sources.has(name)));
    const name = record.mergedColumnName;
    if (typeof name === 'string' && name && name === name.trim() && !merged.has(name)) {
      // A failed or uncertain merge leaves only its result type unknown.
      const kind = kinds.size === 1 ? kinds.values().next().value : undefined;
      merged.set(name, kind);
    }
    return merged;
  }

  if (type === 'AddColumn') {
    const name = record.columnName;
    if (!input || typeof name !== 'string' || !name) return undefined;
    if (!expressionTypes && input.has(name)) return input;
    const calculated = input.has(name) ? undefined : expressionTypes?.get(record);
    const kind = calculated === 'geometry' ? 'geometry' : calculated ? 'scalar' : undefined;
    const fields = new Map(input);
    fields.set(name, kind);
    return fields;
  }

  if (!input) return undefined;

  switch (type) {
    case 'RenameColumn': {
      const { columnName, rename } = record;
      if (typeof columnName !== 'string' || !input.has(columnName) || typeof rename !== 'string')
        return undefined;
      if (columnName === rename) return input;
      if (input.has(rename)) return collision('/rename');
      const renamed = new Map(input);
      renamed.delete(columnName);
      renamed.set(rename, input.get(columnName));
      return renamed;
    }
    case 'BulkRenameColumns': {
      const selects = bulkSelection(record.columnsSelection);
      const rename = bulkOperation(record.columnsOperation);
      if (!selects || !rename) return undefined;
      const output = new Map<string, FieldKind | undefined>();
      for (const [name, kind] of input) {
        const target = selects(name) ? rename(name) : name;
        if (target !== name && !target.trim())
          return invalidName('/columnsOperation', 'EMPTY_FIELD_NAME', 'Use a nonblank field name.');
        if (output.has(target))
          return invalidName(
            '/columnsOperation',
            'DUPLICATE_FIELD_NAME',
            `Field name ${JSON.stringify(target.slice(0, 80))} is used twice.`,
          );
        output.set(target, kind);
      }
      return output;
    }
    case 'SuperNewRows': {
      const action = record.actionNode;
      if (!isObject(action) || shortType(action) !== 'NewRows') return undefined;
      const generator = action.newRowsGenerator;
      if (!isObject(generator)) return undefined;
      if (
        generator.generatorType === 'newRowsOneColumnGenerator' &&
        generator.newColumnName == null
      )
        return input;
      if (
        generator.generatorType !== 'newRowsOneColumnGenerator' &&
        generator.generatorType !== 'newRowsTwoColumnGenerator'
      )
        return undefined;
      const name = generator.newColumnName;
      if (typeof name !== 'string' || !name) return undefined;
      if (input.has(name)) return collision('/actionNode/newRowsGenerator/newColumnName');
      const output = new Map(input);
      output.set(name, undefined);
      return output;
    }
    case 'KeepOnlyColumns':
    case 'RemoveColumns': {
      const selected = stringSet(record.columnNames);
      if (!selected) return undefined;
      return new Map(
        [...input].filter(([name]) => selected.has(name) === (type === 'KeepOnlyColumns')),
      );
    }
    case 'FilterOperation':
      return input;
    default:
      return undefined;
  }
}

export function fieldNameIssues(
  graph: PrepRequirementGraph,
  expressionTypes?: ReadonlyMap<Obj, CalculationValueType>,
): SchemaDiagnostic[] {
  if (!graph.hasStepType('RenameColumn', 'BulkRenameColumns', 'SuperNewRows', 'MergeColumns'))
    return [];
  const routing = graph.acyclicDataflow();
  if (!routing) return [];

  const { vertices, edges, reverse } = routing;
  const incoming = reverse.map((sources) => sources.length);
  const queue = vertices.flatMap((_, index) => (incoming[index] === 0 ? [index] : []));
  const output = new Map<number, Fields>();
  const diagnostics: SchemaDiagnostic[] = [];
  for (let head = 0; head < queue.length; head++) {
    const vertex = queue[head];
    const sources = reverse[vertex];
    const preceding = sources.length === 1 ? sources[0] : undefined;
    const names = afterStep(
      vertices[vertex],
      preceding === undefined ? undefined : output.get(preceding),
      preceding === undefined ? undefined : vertices[preceding],
      diagnostics,
      expressionTypes,
    );
    if (names) output.set(vertex, names);
    for (const successor of edges[vertex]) if (--incoming[successor] === 0) queue.push(successor);
  }
  return diagnostics;
}
