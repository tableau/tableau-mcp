import type { Obj } from './jsonRuntime.js';
import type { PrepPerformanceFinding } from './prepPerformanceDiagnostics.js';
import type { PrepRequirementGraph, PrepStep } from './prepRequirementGraph.js';

type FindingDraft = Omit<PrepPerformanceFinding, 'source'>;
type Operation = { step: PrepStep; record: Obj; type: string };

const MAX_RELATED_PATHS = 4;
const projectionTypes = new Set(['KeepOnlyColumns', 'RemoveColumns']);
const resourceIntensiveTypes = new Set([
  'Aggregate',
  'Pivot',
  'Unpivot',
  'UnpivotExtended',
  'NewRows',
  'SimpleJoin',
]);
const statefulAggregateFunctions = new Set(['COUNTD', 'MEDIAN']);

function isObject(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shortType(record: Obj): string {
  return typeof record.nodeType === 'string' ? (record.nodeType.split('.').at(-1) ?? '') : '';
}

function operation(step: PrepStep): Operation {
  const wrapper = shortType(step.record);
  const inner = step.record.actionNode;
  if (
    wrapper.startsWith('Super') &&
    isObject(inner) &&
    shortType(inner).replace(/^Simple/u, '') === wrapper.slice('Super'.length)
  )
    return { step, record: inner, type: shortType(inner) };
  return { step, record: step.record, type: wrapper };
}

function validIndices(indices: number[][], size: number): boolean {
  return indices.every((targets) =>
    targets.every((target) => Number.isInteger(target) && target >= 0 && target < size),
  );
}

function boundedPaths(paths: Iterable<string>): string[] | undefined {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    result.push(path);
    if (result.length === MAX_RELATED_PATHS) break;
  }
  return result.length ? result : undefined;
}

/** Find the nearest resource-intensive ancestors without looking through them. */
function projectionEvidence(start: number, reverse: number[][], operations: Operation[]): string[] {
  const paths: string[] = [];
  const seenPaths = new Set<string>();
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const source of reverse[start]) {
    if (visited.has(source)) continue;
    visited.add(source);
    queue.push(source);
  }
  for (let head = 0; head < queue.length && paths.length < MAX_RELATED_PATHS; head++) {
    const current = queue[head];
    if (resourceIntensiveTypes.has(operations[current].type)) {
      const path = operations[current].step.path;
      if (!seenPaths.has(path)) {
        seenPaths.add(path);
        paths.push(path);
      }
      continue;
    }
    for (const source of reverse[current]) {
      if (visited.has(source)) continue;
      visited.add(source);
      queue.push(source);
    }
  }
  return paths;
}

/** A saved empty SuperTransform routes rows but does not change their semantics. */
function isPassThrough(stepOperation: Operation): boolean {
  return stepOperation.type === 'SuperTransform' && stepOperation.step.record.actionNode == null;
}

/** Return the nearest semantic inputs, looking only through empty SuperTransform wrappers. */
function semanticSources(start: number, reverse: number[][], operations: Operation[]): number[] {
  const sources = new Set<number>();
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const source of reverse[start]) {
    if (visited.has(source)) continue;
    visited.add(source);
    queue.push(source);
  }
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    if (isPassThrough(operations[current])) {
      for (const source of reverse[current]) {
        if (visited.has(source)) continue;
        visited.add(source);
        queue.push(source);
      }
    } else sources.add(current);
  }
  return [...sources];
}

/**
 * Encode grouping cardinality as multisets. Upstream groups are referenced by their
 * output alias downstream; null and GroupBy are the two saved spellings of a plain group.
 */
function groupingKeys(record: Obj, downstream: boolean): Map<string, number> | undefined {
  const fields = record.groupByFields;
  if (!Array.isArray(fields)) return undefined;
  const keys = new Map<string, number>();
  for (const field of fields) {
    if (
      !isObject(field) ||
      typeof field.columnName !== 'string' ||
      (field.function != null && typeof field.function !== 'string') ||
      (field.newColumnName != null && typeof field.newColumnName !== 'string')
    )
      return undefined;
    const grouping = field.function ?? 'GroupBy';
    const output = field.newColumnName ?? field.columnName;
    if (!grouping || !output) return undefined;
    const key = JSON.stringify([downstream ? field.columnName : output, grouping]);
    keys.set(key, (keys.get(key) ?? 0) + 1);
  }
  return keys;
}

function sameGrouping(upstream: Obj, downstream: Obj): boolean {
  const upstreamKeys = groupingKeys(upstream, false);
  const downstreamKeys = groupingKeys(downstream, true);
  if (!upstreamKeys || !downstreamKeys || upstreamKeys.size !== downstreamKeys.size) return false;
  for (const [key, count] of upstreamKeys) if (downstreamKeys.get(key) !== count) return false;
  return true;
}

function statefulFunctions(record: Obj): string[] {
  const fields = record.aggregateFields;
  if (!Array.isArray(fields)) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const field of fields) {
    if (!isObject(field) || typeof field.function !== 'string') continue;
    if (!statefulAggregateFunctions.has(field.function) || seen.has(field.function)) continue;
    seen.add(field.function);
    found.push(field.function);
  }
  return found;
}

/** Return static expression- and aggregation-shape advisories without inspecting row data. */
export function expressionFindings(
  routing: NonNullable<ReturnType<PrepRequirementGraph['acyclicDataflow']>>,
): Omit<PrepPerformanceFinding, 'source'>[] {
  const { vertices, edges, reverse } = routing;
  const size = vertices.length;
  if (!size || edges.length !== size || reverse.length !== size) return [];
  if (!validIndices(edges, size) || !validIndices(reverse, size)) return [];

  const operations = vertices.map(operation);
  const findings: FindingDraft[] = [];
  const emitted = new Set<string>();
  const add = (finding: FindingDraft): void => {
    const key = JSON.stringify([finding.code, finding.path, finding.relatedPaths ?? []]);
    if (emitted.has(key)) return;
    emitted.add(key);
    findings.push(finding);
  };

  operations.forEach((stepOperation, index) => {
    if (projectionTypes.has(stepOperation.type)) {
      const relatedPaths = boundedPaths(projectionEvidence(index, reverse, operations));
      if (relatedPaths)
        add({
          code: 'PREP_PERF_LATE_PROJECTION',
          path: stepOperation.step.path,
          message: 'Fields removed here may have passed through resource-intensive processing.',
          action:
            'Check whether unused fields can be projected before that processing without changing the flow.',
          relatedPaths,
        });
    }

    if (stepOperation.type !== 'Aggregate') return;

    const functions = statefulFunctions(stepOperation.record);
    if (functions.length)
      add({
        code: 'PREP_PERF_STATEFUL_AGGREGATE',
        path: stepOperation.step.path,
        message: `This aggregate uses ${functions.join(' and ')}, which can retain per-group state.`,
        action:
          'Confirm the measure semantics are required; test a simpler aggregate in a candidate when one is equivalent.',
      });

    const sources = semanticSources(index, reverse, operations);
    if (sources.length !== 1) return;
    const upstream = operations[sources[0]];
    if (upstream.type !== 'Aggregate' || !sameGrouping(upstream.record, stepOperation.record))
      return;
    add({
      code: 'PREP_PERF_REDUNDANT_GROUPING',
      path: stepOperation.step.path,
      message: 'These consecutive aggregates use the same grouping fields and functions.',
      action:
        'Check whether one aggregate is redundant, and validate any consolidation because measure semantics can differ.',
      relatedPaths: boundedPaths([upstream.step.path]),
    });
  });

  return findings;
}
