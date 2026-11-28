import { isAbsolute, relative, sep } from 'node:path';

import { isPrepCalculationType } from './flowCalculationDiagnostics.js';
import { isFloatField, isObject, Json, Obj } from './jsonRuntime.js';
import { samePrepExpression } from './prepCalculationLanguage.js';
import { pointerKey, PrepRequirementGraph, PrepStep, shortType } from './prepRequirementGraph.js';
import {
  MAX_PREP_REQUIREMENT_DIAGNOSTICS,
  PrepRequirement,
  PrepRequirementDiagnostic,
  PrepRequirementRule,
  PrepRequirementSummary,
  PrepSettingCheck,
} from './prepRequirementSchema.js';

type Problem = Omit<PrepRequirementDiagnostic, 'id' | 'source'>;
type Rule<K extends PrepRequirement['assert']> = Extract<PrepRequirement, { assert: K }>;
type Setting = { record: Obj; path: string };

const fail = (path: string, message: string): Problem => ({ status: 'fail', path, message });
const pending = (path: string, message: string): Problem => ({ status: 'pending', path, message });

function readPointer(root: Json, path: string): { value: Json; floating: boolean } | undefined {
  let current = root;
  let floating = false;
  for (const part of path ? path.slice(1).split('/') : []) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!isObject(current) && !Array.isArray(current)) return undefined;
    if ((Array.isArray(current) && !/^(0|[1-9]\d*)$/u.test(key)) || !Object.hasOwn(current, key))
      return undefined;
    floating = isFloatField(current, key);
    current = Array.isArray(current) ? current[Number(key)] : current[key];
  }
  return { value: current, floating };
}

function matches(actual: Json | undefined, expected: Json, partial = false): boolean {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((value, index) => matches(actual[index], value, partial))
    );
  }
  if (isObject(expected)) {
    return (
      isObject(actual) &&
      (partial || Object.keys(actual).length === Object.keys(expected).length) &&
      Object.entries(expected).every(
        ([key, value]) => Object.hasOwn(actual, key) && matches(actual[key], value, partial),
      )
    );
  }
  return Object.is(actual, expected);
}

function expressionProblem(
  actual: Json | undefined,
  expected: string,
  path: string,
): Problem | undefined {
  if (typeof actual !== 'string') return pending(path, 'The saved expression cannot be read.');
  const same = samePrepExpression(actual, expected);
  if (same === undefined)
    return pending(path, 'The expressions cannot be compared as Tableau tokens.');
  if (!same) return fail(path, 'The saved expression differs from the required expression.');
}

function checkSettings(
  setting: Setting,
  checks: PrepSettingCheck[],
  project: string,
): Problem | undefined {
  let firstPending: Problem | undefined;
  for (const check of checks) {
    const saved = readPointer(setting.record, check.path);
    const actual = saved?.value;
    const path = setting.path + check.path;
    if (check.op === 'expression') {
      const problem = expressionProblem(actual, check.value, path);
      if (problem?.status === 'fail') return problem;
      firstPending ??= problem;
      continue;
    }
    if (check.op === 'integer_range') {
      const { min, max } = check.value;
      if (
        typeof actual !== 'number' ||
        saved?.floating ||
        !Number.isSafeInteger(actual) ||
        actual < min ||
        actual > max
      )
        return fail(path, `Use a saved integer from ${min} to ${max}.`);
      continue;
    }
    const matched = (() => {
      switch (check.op) {
        case 'exists':
          return actual !== undefined;
        case 'absent':
          return actual === undefined;
        case 'equals':
          return matches(actual, check.value);
        case 'contains':
          return Array.isArray(actual)
            ? actual.some((item) => matches(item, check.value, true))
            : isObject(actual) && isObject(check.value) && matches(actual, check.value, true);
        case 'resource':
          return (
            typeof actual === 'string' &&
            isAbsolute(actual) &&
            relative(project, actual).split(sep).join('/') === check.value &&
            !check.value.split('/').some((part) => part === '..' || !part)
          );
      }
    })();
    if (!matched)
      return fail(
        path,
        {
          exists: 'Add the required setting.',
          absent: 'Remove this setting.',
          equals: 'Match the required value.',
          contains: 'Include the required value.',
          resource: 'Use the required project resource.',
        }[check.op],
      );
  }
  return firstPending;
}

function operation(step: PrepStep): Setting {
  const wrapper = shortType(step.record);
  const inner = step.record.actionNode;
  if (
    wrapper.startsWith('Super') &&
    isObject(inner) &&
    shortType(inner).replace(/^Simple/u, '') === wrapper.slice('Super'.length)
  )
    return { record: inner, path: step.path + '/actionNode' };
  return step;
}

function operationType(step: PrepStep, setting: Setting, expected: string): Problem {
  const path = setting.path + '/nodeType';
  return shortType(step.record).toLowerCase().includes(expected.toLowerCase())
    ? pending(path, `This ${expected} operation format cannot be interpreted.`)
    : fail(path, `The selected step is not a ${expected} operation.`);
}

function sameColumns(actual: string[], expected: string[]): boolean {
  const values = new Set(actual);
  return values.size === expected.length && expected.every((value) => values.has(value));
}

function joinRule(
  index: PrepRequirementGraph,
  step: PrepStep,
  rule: Rule<'join'>,
): Problem | undefined {
  const setting = operation(step);
  if (shortType(setting.record) !== 'SimpleJoin') return operationType(step, setting, 'join');
  let incomplete: Problem | undefined;
  if (rule.join_type !== undefined) {
    const type = setting.record.joinType;
    const path = setting.path + '/joinType';
    if (typeof type !== 'string' || !type)
      incomplete = pending(path, 'The join type cannot be read.');
    else if (type.toLowerCase() !== rule.join_type.toLowerCase())
      return fail(path, 'The saved join type differs from the required join type.');
  }
  if (rule.keys) {
    const keys = setting.record.conditions;
    const path = setting.path + '/conditions';
    const field = /^\[([^\][\r\n]+)\]$/u;
    const actual = Array.isArray(keys)
      ? keys.map((entry) => {
          if (
            !isObject(entry) ||
            typeof entry.leftExpression !== 'string' ||
            typeof entry.rightExpression !== 'string' ||
            typeof entry.comparator !== 'string'
          )
            return;
          const left = field.exec(entry.leftExpression.trim())?.[1];
          const right = field.exec(entry.rightExpression.trim())?.[1];
          if (left && right) return JSON.stringify([left, right, entry.comparator]);
        })
      : undefined;
    if (!actual || actual.some((key) => key === undefined))
      incomplete ??= pending(path, 'The join keys are not readable as direct field comparisons.');
    else if (
      !sameColumns(
        actual as string[],
        rule.keys.map((key) => JSON.stringify(key)),
      )
    )
      return fail(
        path,
        'The saved join field pairs or comparison operators differ from the requirements.',
      );
  }
  const inputs = index.inputs(step);
  for (const [side, selector] of [
    ['left', rule.left_input],
    ['right', rule.right_input],
  ] as const) {
    if (selector === undefined) continue;
    const parents = inputs.filter(({ toPort }) => toPort?.toLowerCase() === side);
    if (
      parents.length !== 1 ||
      inputs.some(({ toPort }) => !['left', 'right'].includes(toPort?.toLowerCase() ?? ''))
    ) {
      incomplete ??= pending(step.path, 'The saved join input ports cannot be resolved.');
      continue;
    }
    const selected = index.lookup(selector);
    if (!('step' in selected)) {
      if (selected.status === 'fail') return { ...selected, path: step.path };
      incomplete ??= selected;
    } else if (selected.step !== parents[0].source)
      return fail(step.path, `The saved ${side} input differs from the required step.`);
  }
  return incomplete;
}

function aggregateRule(step: PrepStep, rule: Rule<'aggregate'>): Problem | undefined {
  const setting = operation(step);
  const record = setting.record;
  if (shortType(record) !== 'Aggregate') return operationType(step, setting, 'aggregate');
  let incomplete: Problem | undefined;
  if (rule.group_by || rule.groupings) {
    const path = setting.path + '/groupByFields';
    const actual = record.groupByFields;
    if (
      !Array.isArray(actual) ||
      !actual.every(
        (field): field is Obj =>
          isObject(field) &&
          typeof field.columnName === 'string' &&
          (field.function == null || typeof field.function === 'string') &&
          (field.newColumnName == null || typeof field.newColumnName === 'string'),
      )
    )
      incomplete = pending(path, 'The saved aggregate group-by columns cannot be read.');
    else if (rule.group_by) {
      if (
        actual.some((field) => field.function != null && field.function !== 'GroupBy') ||
        !sameColumns(
          actual.map(({ columnName }) => String(columnName)),
          rule.group_by,
        )
      )
        return fail(
          path,
          'The saved group-by columns or date groupings differ from the requirements.',
        );
    } else if (rule.groupings) {
      const key = (column: Json, grouping: Json, output: Json): string =>
        JSON.stringify([column, grouping, output]);
      const saved = actual.map(({ columnName, function: grouping, newColumnName }) =>
        key(columnName, grouping ?? 'GroupBy', newColumnName ?? columnName),
      );
      const expected = rule.groupings.map(({ column, function: grouping, output }) =>
        key(column, grouping, output ?? column),
      );
      saved.sort();
      expected.sort();
      if (
        saved.length !== expected.length ||
        !saved.every((value, index) => value === expected[index])
      )
        return fail(path, 'The saved date groupings or output names differ from the requirements.');
    }
  }
  if (rule.measures) {
    const path = setting.path + '/aggregateFields';
    const actual = record.aggregateFields;
    if (
      !Array.isArray(actual) ||
      !actual.every(
        (field): field is Obj =>
          isObject(field) &&
          typeof field.columnName === 'string' &&
          typeof field.function === 'string' &&
          (field.newColumnName == null || typeof field.newColumnName === 'string') &&
          (field.specialFieldType == null || typeof field.specialFieldType === 'string'),
      )
    )
      return incomplete ?? pending(path, 'The saved aggregation measures cannot be read.');
    const differs = fail(
      path,
      'The saved measure columns, functions or output names differ from the requirements.',
    );
    if (actual.length !== rule.measures.length) return differs;
    // A measure can omit output or special type. Match the whole multiset even when
    // differently constrained measures can match the same saved measure.
    const candidates = rule.measures.map((measure) =>
      actual.flatMap((field, index) =>
        field.columnName === measure.column &&
        String(field.function).toUpperCase() === measure.function.toUpperCase() &&
        (measure.output === undefined ||
          (field.newColumnName ?? field.columnName) === measure.output) &&
        (measure.special_type === undefined ||
          (field.specialFieldType ?? null) === measure.special_type)
          ? [index]
          : [],
      ),
    );
    const used = new Map<number, number>();
    const assign = (requested: number, seen: Set<number>): boolean => {
      for (const slot of candidates[requested]) {
        if (seen.has(slot)) continue;
        seen.add(slot);
        const previous = used.get(slot);
        if (previous === undefined || assign(previous, seen)) {
          used.set(slot, requested);
          return true;
        }
      }
      return false;
    };
    if (!candidates.every((_, index) => assign(index, new Set()))) return differs;
  }
  return incomplete;
}

function unionRule(
  index: PrepRequirementGraph,
  step: PrepStep,
  rule: Rule<'union'>,
): Problem | undefined {
  const setting = operation(step);
  if (shortType(setting.record) !== 'SimpleUnion') return operationType(step, setting, 'union');
  const incoming = index.inputs(step);
  if (incoming.length !== rule.inputs.length)
    return fail(step.path, 'The number of saved union inputs differs from the required inputs.');
  const seen = new Set<PrepStep>();
  const mappings = setting.record.namespaceFieldMappings;
  const path = setting.path + '/namespaceFieldMappings';
  let incomplete: Problem | undefined;
  for (const input of rule.inputs) {
    const value = index.lookup(input.step);
    if (!('step' in value)) return value;
    const matchesInput = incoming.filter(({ source }) => source === value.step);
    if (seen.has(value.step) || matchesInput.length !== 1)
      return fail(step.path, 'The required union input is missing or duplicated.');
    seen.add(value.step);
    if (input.field_mappings === undefined) continue;
    const namespace = matchesInput[0].toPort;
    const records =
      namespace && Array.isArray(mappings)
        ? mappings.filter((item): item is Obj => isObject(item) && item.namespaceName === namespace)
        : [];
    if (records.length !== 1 || !isObject(records[0].fieldMappings)) {
      incomplete ??= pending(path, 'The field mappings for a required union input cannot be read.');
      continue;
    }
    if (!matches(records[0].fieldMappings, input.field_mappings))
      return fail(path, 'The saved union column mappings differ from the required mappings.');
  }
  return incomplete;
}

function unpivotColumns(groups: Json | undefined): string[] | undefined {
  if (!Array.isArray(groups)) return;
  const columns: string[] = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.expressions)) return;
    for (const expression of group.expressions) {
      if (!isObject(expression) || !Array.isArray(expression.bindings)) return;
      for (const binding of expression.bindings) {
        if (!isObject(binding)) return;
        if (binding.bindingType === 'literal') continue;
        if (binding.bindingType !== 'column' || typeof binding.columnName !== 'string') return;
        columns.push(binding.columnName);
      }
    }
  }
  return columns;
}

function extendedUnpivotColumns(group: Json | undefined): string[] | undefined {
  if (!isObject(group) || !Array.isArray(group.unpivotColumns)) return;
  const columns: string[] = [];
  for (const column of group.unpivotColumns) {
    if (!isObject(column) || !isObject(column.columnInformation)) return;
    const { bindingsType, manualBindings } = column.columnInformation;
    if (
      bindingsType !== 'manual' ||
      !Array.isArray(manualBindings) ||
      !manualBindings.every((binding): binding is string => typeof binding === 'string')
    )
      return;
    columns.push(...manualBindings);
  }
  return columns;
}

function pivotRule(
  index: PrepRequirementGraph,
  step: PrepStep,
  rule: Rule<'pivot'>,
  project: string,
): Problem | undefined {
  const setting = operation(step);
  const kind = shortType(setting.record);
  if (!['Pivot', 'Unpivot', 'UnpivotExtended'].includes(kind))
    return operationType(step, setting, 'pivot');
  if ((kind !== 'Pivot') !== (rule.direction === 'columns-to-rows'))
    return fail(
      setting.path + '/nodeType',
      'The saved pivot direction differs from the required direction.',
    );
  let incomplete: Problem | undefined;
  if (rule.columns) {
    const extended = kind === 'UnpivotExtended';
    const columns = extended
      ? extendedUnpivotColumns(setting.record.unpivotGroup)
      : unpivotColumns(setting.record.unpivotGroups);
    const path = setting.path + (extended ? '/unpivotGroup' : '/unpivotGroups');
    if (!columns) incomplete = pending(path, 'The saved pivot source columns cannot be read.');
    else if (!sameColumns(columns, rule.columns))
      return fail(path, 'The saved pivot source columns differ from the required columns.');
  }
  if (rule.group_by) {
    const { pivotColumnName, aggregateColumnName } = setting.record;
    const selected = index.explicitInputColumns(step.record);
    if (!selected || typeof pivotColumnName !== 'string' || typeof aggregateColumnName !== 'string')
      incomplete = pending(
        step.path,
        'Keep only the grouping fields, pivot field, and measure before the pivot.',
      );
    else if (
      !selected.columns.includes(pivotColumnName) ||
      !selected.columns.includes(aggregateColumnName)
    )
      return fail(selected.path, 'Keep both the pivot field and the measure.');
    else if (
      !sameColumns(
        selected.columns.filter((name) => name !== pivotColumnName && name !== aggregateColumnName),
        rule.group_by,
      )
    )
      return fail(
        selected.path,
        'Keep only the required grouping fields, pivot field, and measure.',
      );
  }
  const problem = rule.checks && checkSettings(setting, rule.checks, project);
  return problem?.status === 'fail' ? problem : (incomplete ?? problem);
}

function throughRule(index: PrepRequirementGraph, rule: Rule<'through'>): Problem | undefined {
  const from = index.lookup(rule.from),
    to = index.lookup(rule.to),
    via = index.lookup(rule.via);
  if (!('step' in from)) return from;
  if (!('step' in to)) return to;
  if (!('step' in via)) return via;
  if (from.step === to.step)
    return fail(from.step.path, 'A route must have different start and end steps.');
  const route = index.route(from.step, to.step);
  if (!route)
    return pending(
      from.step.path,
      'The route cannot be verified because its wiring is incomplete or cyclic.',
    );
  if (!route.length)
    return fail(to.step.path, 'There is no route from the required start to the required end.');
  const bypass = index.route(from.step, to.step, via.step);
  if (bypass?.length) {
    const steps = bypass.length <= 64 ? bypass : [...bypass.slice(0, 32), ...bypass.slice(-32)];
    return {
      ...fail(via.step.path, 'A route to the end bypasses the required step.'),
      counterexample: {
        length: bypass.length,
        steps: steps.map((step) => step.name.slice(0, 256)),
      },
    };
  }
}

function evaluate(
  rule: PrepRequirement,
  index: PrepRequirementGraph,
  document: Obj,
  project: string,
): Problem | undefined {
  if (rule.assert === 'document')
    return checkSettings({ record: document, path: '' }, rule.checks, project);
  if (rule.assert === 'through') return throughRule(index, rule);
  const selected = index.lookup(rule.step);
  if (!('step' in selected)) return selected;
  const { step } = selected;
  switch (rule.assert) {
    case 'join':
      return joinRule(index, step, rule);
    case 'aggregate':
      return aggregateRule(step, rule);
    case 'union':
      return unionRule(index, step, rule);
    case 'pivot':
      return pivotRule(index, step, rule, project);
    case 'filter': {
      const setting = operation(step);
      const type = shortType(setting.record);
      if (type !== 'FilterOperation' && !type.endsWith('Filter'))
        return operationType(step, setting, 'filter');
      const formula =
        rule.expression === undefined
          ? undefined
          : expressionProblem(
              setting.record.filterExpression,
              rule.expression,
              setting.path + '/filterExpression',
            );
      if (formula?.status === 'fail') return formula;
      const saved = rule.checks && checkSettings(setting, rule.checks, project);
      return saved?.status === 'fail' ? saved : (formula ?? saved);
    }
    case 'calculation': {
      const setting = operation(step);
      if (!isPrepCalculationType(shortType(setting.record)))
        return operationType(step, setting, 'calculation');
      if (rule.column !== undefined && setting.record.columnName !== rule.column)
        return fail(
          setting.path + '/columnName',
          'The saved calculated column name differs from the required name.',
        );
      return expressionProblem(
        setting.record.expression,
        rule.expression,
        setting.path + '/expression',
      );
    }
    case 'node':
      return checkSettings(step, rule.checks, project);
    case 'connection': {
      const flow = isObject(document.flow) ? document.flow : {};
      const id = step.record.connectionId;
      if (typeof id !== 'string')
        return pending(
          step.path + '/connectionId',
          'The saved connection reference cannot be read.',
        );
      for (const key of ['connections', 'dataConnections'] as const) {
        const connections = flow[key];
        if (!isObject(connections) || !Object.hasOwn(connections, id) || !isObject(connections[id]))
          continue;
        const record = connections[id];
        const path = `/flow/${key}/${pointerKey(id)}`;
        if (key === 'connections' || rule.target !== 'base')
          return checkSettings({ record, path }, rule.checks, project);
        const base = record.baseConnectionId;
        if (
          typeof base !== 'string' ||
          !isObject(flow.connections) ||
          !Object.hasOwn(flow.connections, base) ||
          !isObject(flow.connections[base])
        )
          return pending(path + '/baseConnectionId', 'The base connection cannot be read.');
        return checkSettings(
          { record: flow.connections[base], path: '/flow/connections/' + pointerKey(base) },
          rule.checks,
          project,
        );
      }
      return pending(
        step.path + '/connectionId',
        'The referenced connection is absent from the saved flow.',
      );
    }
  }
}

export function evaluatePrepRequirements(
  document: Obj,
  aliases: ReadonlyMap<string, string>,
  project: string,
  rules: PrepRequirementRule[],
  index = new PrepRequirementGraph(document, aliases),
): { summary: PrepRequirementSummary; diagnostics: PrepRequirementDiagnostic[] } {
  const summary = { total: rules.length, passed: 0, failed: 0, pending: 0 };
  const diagnostics: PrepRequirementDiagnostic[] = [];
  for (const { id, rule } of rules) {
    const problem = evaluate(rule, index, document, project);
    if (!problem) {
      summary.passed++;
      continue;
    }
    if (problem.status === 'fail') summary.failed++;
    else summary.pending++;
    if (diagnostics.length < MAX_PREP_REQUIREMENT_DIAGNOSTICS)
      diagnostics.push({ ...problem, id, source: 'prep-alloy', path: problem.path.slice(0, 4096) });
  }
  return { summary, diagnostics };
}
