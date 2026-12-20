import { z } from 'zod';

import { calculations, isPrepCalculationType } from './flowCalculationDiagnostics.js';
import { isObject, type Json, type Obj, object } from './jsonRuntime.js';
import { scanPrepCalculation } from './prepCalculationLanguage.js';
import { prepParameterScope } from './prepParameterBindings.js';
import { expressionFindings } from './prepPerformanceExpressions.js';
import { topologyFindings } from './prepPerformanceTopology.js';
import { type PrepRequirementGraph, type PrepStep, shortType } from './prepRequirementGraph.js';
import { createPreviewPathAliasResolver } from './previewDiagnostics.js';

export const MAX_PREP_PERFORMANCE_FINDINGS = 8;
export const MAX_PREP_PERFORMANCE_VERTICES = 250;
const MAX_FINDING_PATHS = 4;
const MAX_FINDING_TEXT = 160;
const MAX_UPSTREAM_STEPS = 8;

export const prepPerformanceFindingSchema = z.object({
  source: z.literal('performance'),
  code: z.enum([
    'PREP_PERF_DUPLICATE_BRANCH',
    'PREP_PERF_ROW_EXPANSION',
    'PREP_PERF_JOIN_CARDINALITY',
    'PREP_PERF_COSTLY_EXPRESSION',
    'PREP_PERF_REPEATED_TRIM',
    'PREP_PERF_LATE_FILTER',
    'PREP_PERF_INPUT_DISCOVERY',
    'PREP_PERF_SCRIPT_STEP',
    'PREP_PERF_SHARED_OUTPUTS',
    'PREP_PERF_REUNION',
    'PREP_PERF_MULTIPLE_CONNECTIONS',
    'PREP_PERF_LATE_PROJECTION',
    'PREP_PERF_REDUNDANT_GROUPING',
    'PREP_PERF_STATEFUL_AGGREGATE',
  ]),
  path: z.string().max(1024),
  message: z.string().max(MAX_FINDING_TEXT),
  action: z.string().max(MAX_FINDING_TEXT),
  relatedPaths: z.array(z.string().max(1024)).max(MAX_FINDING_PATHS).optional(),
});
export type PrepPerformanceFinding = z.infer<typeof prepPerformanceFindingSchema>;

export const prepPerformanceReportSchema = z.object({
  status: z.enum(['completed', 'unavailable']),
  findingCount: z.number().int().min(0).max(100_000),
  truncated: z.boolean(),
  findings: z.array(prepPerformanceFindingSchema).max(MAX_PREP_PERFORMANCE_FINDINGS),
  unavailableReason: z.string().max(160).optional(),
});
export type PrepPerformanceReport = z.infer<typeof prepPerformanceReportSchema>;

type FindingDraft = Omit<PrepPerformanceFinding, 'source'>;
type Operation = { record: Obj; path: string; type: string };

const duplicateOperationTypes = new Set([
  'FilterOperation',
  'KeepOnlyColumns',
  'RemoveColumns',
  'RenameColumn',
  'BulkRenameColumns',
  'MergeColumns',
  'ChangeColumnType',
]);
const rowExpansionTypes = new Set(['NewRows', 'Unpivot', 'UnpivotExtended']);
const upstreamResourceTypes = new Set([
  'Aggregate',
  'Pivot',
  'Unpivot',
  'UnpivotExtended',
  'NewRows',
  'SimpleJoin',
]);
const identityKeys = new Set(['id', 'name', 'nextNodes']);

function operation(step: PrepStep): Operation {
  const wrapper = shortType(step.record);
  const inner = step.record.actionNode;
  if (
    wrapper.startsWith('Super') &&
    isObject(inner) &&
    shortType(inner).replace(/^Simple/u, '') === wrapper.slice('Super'.length)
  ) {
    const record = inner;
    return { record, path: step.path + '/actionNode', type: shortType(record) };
  }
  return { record: step.record, path: step.path, type: shortType(step.record) };
}

function canonical(value: Json | undefined, operationRecord = false): string {
  if (value === undefined) return 'null';
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.entries(value)
      .filter(([key, item]) => item !== undefined && (!operationRecord || !identityKeys.has(key)))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function ancestors(reverse: number[][], start: number): Set<number> {
  const found = new Set<number>();
  const queue = [...reverse[start]];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    if (found.has(current)) continue;
    found.add(current);
    queue.push(...reverse[current]);
  }
  return found;
}

function parallelBranches(first: number, second: number, lineage: Array<Set<number>>): boolean {
  if (lineage[first].has(second) || lineage[second].has(first)) return false;
  return [...lineage[first]].some((ancestor) => lineage[second].has(ancestor));
}

type CalculationTokens = NonNullable<ReturnType<typeof scanPrepCalculation>>;
type CalculationToken = CalculationTokens[number] | undefined;

const costlyRegexFunctions = new Set([
  'REGEXP_EXTRACT',
  'REGEXP_EXTRACT_NTH',
  'REGEXP_MATCH',
  'REGEXP_REPLACE',
]);
const groupedCalculationClauses = new Set(['FIXED', 'PARTITION', 'ORDERBY']);

function wordText(token: CalculationToken): string | undefined {
  return token?.kind === 'word' ? token.text.toUpperCase() : undefined;
}

function symbol(token: CalculationToken, text: string): boolean {
  return token?.kind === 'symbol' && token.text === text;
}

function repeatedTrimField(tokens: CalculationTokens, index: number): string | undefined {
  const field = tokens[index + 4];
  return wordText(tokens[index]) === 'TRIM' &&
    symbol(tokens[index + 1], '(') &&
    wordText(tokens[index + 2]) === 'TRIM' &&
    symbol(tokens[index + 3], '(') &&
    field?.kind === 'field' &&
    symbol(tokens[index + 5], ')') &&
    symbol(tokens[index + 6], ')')
    ? field.text
    : undefined;
}

function hasRepeatedTrim(tokens: CalculationTokens): boolean {
  return tokens.some((_, index) => repeatedTrimField(tokens, index) !== undefined);
}

function hasCostlyRegexFunction(tokens: CalculationTokens): boolean {
  return tokens.some(
    (token, index) =>
      costlyRegexFunctions.has(wordText(token) ?? '') && symbol(tokens[index + 1], '('),
  );
}

function hasGroupedCalculation(tokens: CalculationTokens): boolean {
  return tokens.some(
    (token, index) =>
      symbol(token, '{') && groupedCalculationClauses.has(wordText(tokens[index + 1]) ?? ''),
  );
}

const exactRepeatedTrim = /^\s*TRIM\s*\(\s*TRIM\s*\(\s*(\[[^\][\r\n]+\])\s*\)\s*\)\s*$/iu;

/** Return the narrow, semantics-preserving form of a whole-expression duplicate TRIM. */
export function simplifiedRepeatedTrim(expression: string): string | undefined {
  const field = exactRepeatedTrim.exec(expression)?.[1];
  return field === undefined ? undefined : `TRIM(${field})`;
}

/** Analyze only static structure and saved expressions; no rows are read and no cost is estimated. */
export function analyzePrepPerformance(
  document: Obj,
  graph: PrepRequirementGraph,
  aliases: ReadonlyMap<string, string>,
): PrepPerformanceReport {
  const routing = graph.acyclicDataflow();
  if (!routing)
    return {
      status: 'unavailable',
      findingCount: 0,
      truncated: false,
      findings: [],
      unavailableReason: 'The dataflow graph is cyclic or has unresolved wiring.',
    };
  const { vertices, reverse } = routing;
  if (vertices.length > MAX_PREP_PERFORMANCE_VERTICES)
    return {
      status: 'unavailable',
      findingCount: 0,
      truncated: false,
      findings: [],
      unavailableReason: `The dataflow graph exceeds the ${MAX_PREP_PERFORMANCE_VERTICES}-step static analysis bound.`,
    };

  const drafts: FindingDraft[] = [];
  const emitted = new Set<string>();
  const add = (finding: FindingDraft): void => {
    const bounded = {
      ...finding,
      message: finding.message.slice(0, MAX_FINDING_TEXT),
      action: finding.action.slice(0, MAX_FINDING_TEXT),
      relatedPaths: finding.relatedPaths?.slice(0, MAX_FINDING_PATHS),
    };
    const key = JSON.stringify([bounded.code, bounded.path, bounded.relatedPaths ?? []]);
    if (emitted.has(key)) return;
    emitted.add(key);
    if (drafts.length < MAX_PREP_PERFORMANCE_FINDINGS) drafts.push(bounded);
  };

  const operations = vertices.map(operation);
  const lineage = vertices.map((_, index) => ancestors(reverse, index));

  const duplicateGroups = new Map<string, Array<{ index: number; operation: Operation }>>();
  operations.forEach((stepOperation, index) => {
    if (
      !isPrepCalculationType(stepOperation.type) &&
      !duplicateOperationTypes.has(stepOperation.type)
    )
      return;
    const fingerprint = `${stepOperation.type}:${canonical(stepOperation.record, true)}`;
    const group = duplicateGroups.get(fingerprint) ?? [];
    group.push({ index, operation: stepOperation });
    duplicateGroups.set(fingerprint, group);
  });
  for (const group of duplicateGroups.values()) {
    if (group.length < 2) continue;
    let reported = false;
    for (let left = 0; left < group.length && !reported; left++)
      for (let right = left + 1; right < group.length && !reported; right++) {
        const first = group[left],
          second = group[right];
        if (!parallelBranches(first.index, second.index, lineage)) continue;
        add({
          code: 'PREP_PERF_DUPLICATE_BRANCH',
          path: first.operation.path,
          message: `Identical ${first.operation.type} settings appear on parallel branches.`,
          action:
            'If both branches process the same rows, do the operation once before the split or consolidate it.',
          relatedPaths: [second.operation.path],
        });
        reported = true;
      }
  }

  operations.forEach((stepOperation) => {
    if (rowExpansionTypes.has(stepOperation.type)) {
      const pivot = stepOperation.type !== 'NewRows';
      add({
        code: 'PREP_PERF_ROW_EXPANSION',
        path: stepOperation.path,
        message: pivot
          ? 'This columns-to-rows pivot can multiply rows across the selected fields.'
          : 'This New Rows step generates additional rows from its range settings.',
        action:
          'Keep only required fields and filter rows before the expansion when that does not change the result.',
      });
    } else if (stepOperation.type === 'SimpleJoin') {
      add({
        code: 'PREP_PERF_JOIN_CARDINALITY',
        path: stepOperation.path,
        message: 'Join output cardinality depends on duplicate matching keys in the inputs.',
        action:
          'Filter and project each input before joining when those rows or fields are not needed downstream.',
      });
    }
  });

  const flow = object(document.flow);
  for (const calculation of calculations(flow.nodes, '/flow/nodes', prepParameterScope(flow))) {
    const expression = calculation.record[calculation.key];
    if (typeof expression !== 'string') continue;
    const tokens = scanPrepCalculation(expression);
    if (!tokens) continue;
    if (hasRepeatedTrim(tokens)) {
      add({
        code: 'PREP_PERF_REPEATED_TRIM',
        path: calculation.path,
        message: 'Nested TRIM calls are redundant in this expression.',
        action:
          'Simplify the expression only in a revalidated candidate; the current document is unchanged.',
      });
      continue;
    }
    if (hasCostlyRegexFunction(tokens)) {
      add({
        code: 'PREP_PERF_COSTLY_EXPRESSION',
        path: calculation.path,
        message: 'This expression evaluates a regular expression for each processed row.',
        action:
          'Use a simpler string function when the pattern is literal, or filter rows earlier when valid.',
      });
    }
    if (hasGroupedCalculation(tokens)) {
      add({
        code: 'PREP_PERF_COSTLY_EXPRESSION',
        path: calculation.path,
        message: 'This calculation uses grouping or ordering semantics across input rows.',
        action:
          'Keep only needed rows and fields before it when doing so does not change the calculation.',
      });
    }
  }

  const resourceBefore = (filterIndex: number): number | undefined => {
    let current = filterIndex;
    for (let depth = 0; depth < MAX_UPSTREAM_STEPS; depth++) {
      const sources = reverse[current];
      if (sources.length !== 1) return undefined;
      current = sources[0];
      const upstream = operations[current];
      if (upstreamResourceTypes.has(upstream.type)) return current;
      if (vertices[current].record.baseType === 'input' || upstream.type.startsWith('Load'))
        return undefined;
    }
  };
  operations.forEach((stepOperation, index) => {
    if (stepOperation.type !== 'FilterOperation' || stepOperation.path.includes('/actions/'))
      return;
    const upstreamIndex = resourceBefore(index);
    if (upstreamIndex === undefined) return;
    add({
      code: 'PREP_PERF_LATE_FILTER',
      path: stepOperation.path,
      message: 'This filter is downstream of a resource-intensive step.',
      action:
        'If the predicate has the same meaning before that step, test moving it there in a candidate.',
      relatedPaths: [operations[upstreamIndex].path],
    });
  });

  operations.forEach((stepOperation) => {
    const { record, type } = stepOperation;
    if (type.includes('InputUnion')) {
      const recursive = record.includeSubDirectory === true;
      const filtered = Array.isArray(record.inputFileFilters) && record.inputFileFilters.length > 0;
      if (recursive || !filtered)
        add({
          code: 'PREP_PERF_INPUT_DISCOVERY',
          path: stepOperation.path,
          message: recursive
            ? 'Recursive input-union discovery can scan nested files.'
            : 'This input union has no saved file filters.',
          action:
            'Narrow the directory and add file filters or explicit selected files where the flow permits them.',
        });
    }
    if (type.includes('Script') || type.includes('Extensibility'))
      add({
        code: 'PREP_PERF_SCRIPT_STEP',
        path: stepOperation.path,
        message: 'This script step exchanges flow data with an external runtime.',
        action:
          'Reduce rows and fields before the script when valid, and verify runtime resource limits separately.',
      });
  });

  for (const finding of topologyFindings(routing)) add(finding);
  for (const finding of expressionFindings(routing)) add(finding);

  const resolveAliasedPath = createPreviewPathAliasResolver(aliases);
  const findings = drafts.map((finding) => ({
    source: 'performance' as const,
    ...finding,
    path: resolveAliasedPath(finding.path).slice(0, 1024),
    relatedPaths: finding.relatedPaths?.map((path) => resolveAliasedPath(path).slice(0, 1024)),
  }));
  return {
    status: 'completed',
    findingCount: emitted.size,
    truncated: emitted.size > MAX_PREP_PERFORMANCE_FINDINGS,
    findings,
  };
}
