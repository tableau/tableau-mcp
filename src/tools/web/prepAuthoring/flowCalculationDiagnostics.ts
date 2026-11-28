import { z } from 'zod';

import { isObject, Json, Obj, object } from './jsonRuntime.js';
import { CalculationValueType } from './prepCalculationFunctions.js';
import {
  MAX_PREP_CALCULATION_DIAGNOSTICS,
  prepCalculationDiagnosticSchema,
  validatePrepCalculation,
} from './prepCalculationLanguage.js';
import {
  noPrepParameters,
  PrepParameterScope,
  prepParameterScope,
} from './prepParameterBindings.js';
import { PrepRequirementGraph } from './prepRequirementGraph.js';

export const flowCalculationDiagnosticSchema = prepCalculationDiagnosticSchema.extend({
  path: z.string().max(4096),
});
type Diagnostic = z.infer<typeof flowCalculationDiagnosticSchema>;
type Calculation = {
  path: string;
  record: Obj;
  key: 'expression' | 'filterExpression' | 'leftExpression' | 'rightExpression' | 'calc';
  parameters: PrepParameterScope;
  expectedType?: CalculationValueType;
  singleValueMovingAverage?: boolean;
};

const persistedCalculationTypes = new Set([
  'AddColumn',
  'CalculatedField',
  'MultiRowCalc',
  'QuickCalcColumn',
  'QuickDateCalcColumn',
  'QuickDateNameCalcColumn',
  'CustomFiscalYearCalcColumn',
]);

export const isPrepCalculationType = (type: string): boolean => persistedCalculationTypes.has(type);

const pointerSegment = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');

function isSingleValueMovingAverage(node: Obj): boolean {
  const calculation = node.specificRowCalc;
  if (
    !isObject(calculation) ||
    calculation.calcType !== 'movingCalc' ||
    !isObject(calculation.resultsOptions)
  )
    return false;
  const { aggregationType, previousCount, nextCount, includeCurrentValue } =
    calculation.resultsOptions;
  return (
    aggregationType === 'AVG' &&
    (previousCount === 0 || previousCount === 1) &&
    (nextCount === 0 || nextCount === 1) &&
    typeof includeCurrentValue === 'boolean' &&
    previousCount + nextCount + Number(includeCurrentValue) === 1
  );
}

export function* calculations(
  value: Json | undefined,
  path: string,
  parameters = noPrepParameters,
): Generator<Calculation> {
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries())
      yield* calculations(child, `${path}/${index}`, parameters);
  } else if (isObject(value)) {
    const type =
      typeof value.nodeType === 'string'
        ? /^\.v\d+(?:_\d+)*\.(\w+)$/.exec(value.nodeType)?.[1]
        : undefined;
    if (
      type &&
      isPrepCalculationType(type) &&
      ((type !== 'MultiRowCalc' && type !== 'CalculatedField') ||
        Object.hasOwn(value, 'expression'))
    ) {
      yield {
        path: `${path}/expression`,
        record: value,
        key: 'expression',
        parameters,
        singleValueMovingAverage: type === 'MultiRowCalc' && isSingleValueMovingAverage(value),
      };
    }
    if (type === 'FilterOperation')
      yield {
        path: `${path}/filterExpression`,
        record: value,
        key: 'filterExpression',
        parameters,
        expectedType: 'boolean',
      };
    if (type === 'ChangeColumnType')
      for (const [field, settings] of Object.entries(object(value.fields)))
        if (isObject(settings) && Object.hasOwn(settings, 'calc') && settings.calc !== null)
          yield {
            path: `${path}/fields/${pointerSegment(field)}/calc`,
            record: settings,
            key: 'calc',
            parameters,
          };
    if (type === 'SimpleJoin' && Array.isArray(value.conditions))
      for (const [index, condition] of value.conditions.entries())
        if (isObject(condition))
          for (const key of ['leftExpression', 'rightExpression'] as const)
            if (typeof condition[key] === 'string')
              yield {
                path: `${path}/conditions/${index}/${key}`,
                record: condition,
                key,
                parameters,
                expectedType: condition.comparator === 'st_intersects' ? 'geometry' : undefined,
              };
    if (value.baseType === 'input' && Array.isArray(value.filters))
      for (const [index, filter] of value.filters.entries())
        if (isObject(filter))
          yield {
            path: `${path}/filters/${index}/filterExpression`,
            record: filter,
            key: 'filterExpression',
            parameters,
            expectedType: 'boolean',
          };
    for (const [key, child] of Object.entries(value))
      yield* calculations(
        child,
        `${path}/${pointerSegment(key)}`,
        key === 'loomContainer' ? prepParameterScope(child, parameters) : parameters,
      );
  }
}

export function changedCalculationDiagnostics(
  document: Obj,
  loadBaseline: () => Obj,
  options: { expressionTypes?: Map<Obj, CalculationValueType>; graph?: PrepRequirementGraph } = {},
): { count: number; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  let count = 0;
  let baselineDocument: Obj | undefined;
  const originalDocument = (): Obj => (baselineDocument ??= loadBaseline());
  let originals: Map<string, Calculation> | undefined;
  let baselineGraph: PrepRequirementGraph | undefined;
  const { expressionTypes, graph } = options;
  const fieldGraph = graph?.hasStepType('KeepOnlyColumns') ? graph : undefined;
  const typeGraph = graph?.hasStepType('ChangeColumnType') ? graph : undefined;
  const flow = object(document.flow);
  for (const {
    path,
    record,
    key,
    expectedType,
    parameters,
    singleValueMovingAverage,
  } of calculations(flow.nodes, '/flow/nodes', prepParameterScope(flow))) {
    const expression = record[key];
    const formula = typeof expression === 'string' ? expression : '';
    const unchanged = (): Calculation | undefined => {
      // Load the original only when preview has a possible issue to report.
      if (!originals) {
        const baseline = object(originalDocument().flow);
        originals = new Map(
          [...calculations(baseline.nodes, '/flow/nodes', prepParameterScope(baseline))].map(
            (calculation) => [calculation.path, calculation],
          ),
        );
      }
      const original = originals.get(path);
      return original?.expectedType === expectedType &&
        original?.record[original.key] === expression
        ? original
        : undefined;
    };
    const fields = fieldGraph?.explicitInputColumns(record)?.names;
    let usedKnownFieldType = false;
    let issues = validatePrepCalculation(formula, expectedType, {
      singleValueMovingAverage,
      fieldType: typeGraph
        ? (name) => {
            const type = typeGraph.explicitInputType(record, name);
            if (type) usedKnownFieldType = true;
            return type;
          }
        : undefined,
      reportMissingParameter: (id) => {
        if (parameters(id)) return false;
        const original = unchanged();
        return !original || original.parameters(id);
      },
      reportMissingField: fields?.size
        ? (name) => {
            if (fields.has(name)) return false;
            const original = unchanged();
            if (!original) return true;
            baselineGraph ??= new PrepRequirementGraph(originalDocument(), new Map());
            const previousFields = baselineGraph.explicitInputColumns(original.record)?.names;
            return !previousFields?.size || previousFields.has(name);
          }
        : undefined,
      reportResultType:
        expressionTypes && key === 'expression'
          ? (type) => expressionTypes.set(record, type)
          : undefined,
    });
    if (!issues.length) continue;
    const original = unchanged();
    if (original) {
      let introducedTypeError = false;
      if (usedKnownFieldType && issues.some(({ code }) => code === 'PREP_CALC_TYPE')) {
        const previous = (baselineGraph ??= new PrepRequirementGraph(
          originalDocument(),
          new Map(),
        ));
        introducedTypeError = !validatePrepCalculation(formula, expectedType, {
          fieldType: (name) => previous.explicitInputType(original.record, name),
        }).length;
      }
      issues = issues.filter(
        ({ code }) =>
          code === 'PREP_CALC_PARAMETER' ||
          code === 'PREP_CALC_FIELD' ||
          (code === 'PREP_CALC_MOVING_AVERAGE' && !original.singleValueMovingAverage) ||
          (introducedTypeError && code === 'PREP_CALC_TYPE'),
      );
    }
    count += issues.length;
    for (const issue of issues) {
      if (diagnostics.length >= MAX_PREP_CALCULATION_DIAGNOSTICS) break;
      diagnostics.push({ ...issue, path: path.slice(0, 4096) });
    }
  }
  return { count, diagnostics };
}
