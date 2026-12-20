import type { PrepPerformanceFinding } from './prepPerformanceDiagnostics.js';
import type { PrepRequirementGraph, PrepStep } from './prepRequirementGraph.js';

type FindingDraft = Omit<PrepPerformanceFinding, 'source'>;
type InputEvidence = { id?: string; path: string };

const MAX_RELATED_PATHS = 4;
const outputTypes = new Set(['PublishExtract', 'WriteToHyper']);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shortType(record: Record<string, unknown>): string {
  return typeof record.nodeType === 'string' ? (record.nodeType.split('.').at(-1) ?? '') : '';
}

function operationType(step: PrepStep): string {
  const wrapper = shortType(step.record);
  const inner = step.record.actionNode;
  if (
    wrapper.startsWith('Super') &&
    isObject(inner) &&
    shortType(inner).replace(/^Simple/u, '') === wrapper.slice('Super'.length)
  )
    return shortType(inner);
  return wrapper;
}

function isOutput(step: PrepStep): boolean {
  return step.record.baseType === 'output' || outputTypes.has(shortType(step.record));
}

function referenceId(value: unknown): string | undefined {
  if (typeof value === 'string') return value ? value : undefined;
  if (isObject(value) && typeof value.$id === 'string' && value.$id) return value.$id;
  return undefined;
}

function inputEvidence(step: PrepStep): InputEvidence | undefined {
  const type = shortType(step.record);
  if (step.record.baseType !== 'input' && !type.startsWith('Load')) return undefined;
  return { id: referenceId(step.record.connectionId), path: step.path };
}

function uniqueIndices(indices: number[][], size: number): number[][] | undefined {
  const result: number[][] = [];
  for (const targets of indices) {
    const unique = [...new Set(targets)];
    if (!unique.every((target) => Number.isInteger(target) && target >= 0 && target < size))
      return undefined;
    result.push(unique);
  }
  return result;
}

function topologicalOrder(edges: number[][]): number[] | undefined {
  const indegree = edges.map(() => 0);
  for (const targets of edges) for (const target of targets) indegree[target]++;
  const queue = indegree.flatMap((count, vertex) => (count === 0 ? [vertex] : []));
  for (let head = 0; head < queue.length; head++)
    for (const target of edges[queue[head]]) {
      indegree[target]--;
      if (indegree[target] === 0) queue.push(target);
    }
  return queue.length === edges.length ? queue : undefined;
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

function* bitPositions(mask: bigint, bits: bigint[]): IterableIterator<number> {
  for (const [index, bit] of bits.entries()) if ((mask & bit) !== 0n) yield index;
}

function inputPathForConnection(
  start: number,
  ordinal: number,
  ancestors: bigint[],
  vertexBits: bigint[],
  evidenceByVertex: ReadonlyArray<InputEvidence | undefined>,
  connectionInputMasks: bigint[],
): string | undefined {
  const matches = ancestors[start] & connectionInputMasks[ordinal];
  for (const vertex of bitPositions(matches, vertexBits)) {
    const path = evidenceByVertex[vertex]?.path;
    if (path) return path;
  }
  return undefined;
}

/** Return topology-only advisories. */
export function topologyFindings(
  routing: NonNullable<ReturnType<PrepRequirementGraph['acyclicDataflow']>>,
): Omit<PrepPerformanceFinding, 'source'>[] {
  const { vertices, edges, reverse } = routing;
  const size = vertices.length;
  if (!size || edges.length !== size || reverse.length !== size) return [];
  const forward = uniqueIndices(edges, size);
  const backward = uniqueIndices(reverse, size);
  if (!forward || !backward) return [];
  const order = topologicalOrder(forward);
  if (!order) return [];

  const findings: FindingDraft[] = [];
  const emitted = new Set<string>();
  const add = (finding: FindingDraft): void => {
    const key = `${finding.code}\0${finding.path}`;
    if (emitted.has(key)) return;
    emitted.add(key);
    findings.push(finding);
  };

  const outputOrdinal = vertices.map(() => -1);
  const outputSteps: PrepStep[] = [];
  let outputCount = 0;
  for (const [vertex, step] of vertices.entries())
    if (isOutput(step)) {
      outputOrdinal[vertex] = outputCount++;
      outputSteps.push(step);
    }
  const outputBits = Array.from({ length: outputCount }, (_, index) => 1n << BigInt(index));
  const downstreamOutputs = Array<bigint>(size).fill(0n);
  for (let position = order.length - 1; position >= 0; position--) {
    const vertex = order[position];
    let mask = outputOrdinal[vertex] >= 0 ? outputBits[outputOrdinal[vertex]] : 0n;
    for (const target of forward[vertex]) mask |= downstreamOutputs[target];
    downstreamOutputs[vertex] = mask;
  }

  for (const [vertex, step] of vertices.entries()) {
    const branches = forward[vertex];
    if (branches.length < 2) continue;
    let seen = 0n;
    let outputBranches = 0;
    let baseline: bigint | undefined;
    let divergent = false;
    const branchOutputs = branches.map((branch) => {
      const mask = downstreamOutputs[branch];
      seen |= mask;
      if (mask !== 0n) {
        outputBranches++;
        if (baseline === undefined) baseline = mask;
        else if (mask !== baseline) divergent = true;
      }
      return mask;
    });
    // Identical downstream output sets mean this fan-out fully reconverges before the outputs.
    if (outputBranches < 2 || !divergent || (seen & (seen - 1n)) === 0n) continue;
    const outputPaths: string[] = [];
    const outputPathSet = new Set<string>();
    let outputPathLimit = false;
    for (const mask of branchOutputs) {
      if (outputPathLimit) break;
      if (mask === 0n) continue;
      for (const position of bitPositions(mask, outputBits)) {
        const path = outputSteps[position].path;
        if (outputPathSet.has(path)) continue;
        outputPathSet.add(path);
        outputPaths.push(path);
        if (outputPaths.length === MAX_RELATED_PATHS) {
          outputPathLimit = true;
          break;
        }
      }
    }
    add({
      code: 'PREP_PERF_SHARED_OUTPUTS',
      path: step.path,
      message: 'This shared step feeds more than one output step.',
      action:
        'Confirm the split is intentional; consolidate output branches or move independent outputs to another flow when valid.',
      relatedPaths: boundedPaths(outputPaths),
    });
  }

  const vertexBits = Array.from({ length: size }, (_, index) => 1n << BigInt(index));
  const ancestors = Array<bigint>(size).fill(0n);
  const rank = Array<number>(size).fill(0);
  order.forEach((vertex, position) => {
    rank[vertex] = position;
    let mask = vertexBits[vertex];
    for (const source of backward[vertex]) mask |= ancestors[source];
    ancestors[vertex] = mask;
  });

  for (const [vertex, step] of vertices.entries()) {
    if (operationType(step) !== 'SimpleUnion') continue;
    const inputs = reverse[vertex];
    if (inputs.length < 2) continue;
    let seen = 0n;
    let overlap = 0n;
    for (const input of inputs) {
      overlap |= seen & ancestors[input];
      seen |= ancestors[input];
    }
    if (overlap === 0n) continue;
    let origin: number | undefined;
    for (const candidate of bitPositions(overlap, vertexBits))
      if (origin === undefined || rank[candidate] > rank[origin]) origin = candidate;
    if (origin === undefined) continue;
    add({
      code: 'PREP_PERF_REUNION',
      path: step.path,
      message: 'Branches from the same upstream step recombine in this union.',
      action:
        'Check whether the branches overlap; filter or reshape rows before the union when appropriate.',
      relatedPaths: boundedPaths([
        vertices[origin].path,
        ...inputs.map((input) => vertices[input].path),
      ]),
    });
  }

  const inputEvidenceByVertex = vertices.map(inputEvidence);
  const connectionOrdinals = new Map<string, number>();
  const connectionBits: bigint[] = [];
  const connectionInputMasks: bigint[] = [];
  const connectionMasks = Array<bigint>(size).fill(0n);
  const incompleteInput = Array<boolean>(size).fill(false);
  for (const vertex of order) {
    let mask = 0n;
    let incomplete = false;
    const evidence = inputEvidenceByVertex[vertex];
    if (evidence) {
      if (evidence.id) {
        let ordinal = connectionOrdinals.get(evidence.id);
        if (ordinal === undefined) {
          ordinal = connectionBits.length;
          connectionOrdinals.set(evidence.id, ordinal);
          connectionBits.push(1n << BigInt(ordinal));
          connectionInputMasks.push(0n);
        }
        mask = connectionBits[ordinal];
        connectionInputMasks[ordinal] |= vertexBits[vertex];
      } else {
        incomplete = true;
      }
    }
    for (const source of backward[vertex]) {
      mask |= connectionMasks[source];
      incomplete ||= incompleteInput[source];
    }
    connectionMasks[vertex] = mask;
    incompleteInput[vertex] = incomplete;
  }
  for (const [vertex, step] of vertices.entries()) {
    if (operationType(step) !== 'SimpleJoin') continue;
    const inputs = backward[vertex];
    if (inputs.length < 2) continue;
    let union = 0n;
    let connectionBranches = 0;
    let baseline: bigint | undefined;
    let divergent = false;
    for (const input of inputs) {
      if (incompleteInput[input]) continue;
      const mask = connectionMasks[input];
      if (mask === 0n) continue;
      union |= mask;
      connectionBranches++;
      if (baseline === undefined) baseline = mask;
      else if (mask !== baseline) divergent = true;
    }
    // Identical input lineage does not show that this join is where distinct connections meet.
    if (connectionBranches < 2 || !divergent || (union & (union - 1n)) === 0n) continue;
    const inputPaths: string[] = [];
    for (const ordinal of bitPositions(union, connectionBits)) {
      for (const input of inputs) {
        if (incompleteInput[input] || (connectionMasks[input] & connectionBits[ordinal]) === 0n)
          continue;
        const path = inputPathForConnection(
          input,
          ordinal,
          ancestors,
          vertexBits,
          inputEvidenceByVertex,
          connectionInputMasks,
        );
        if (path) inputPaths.push(path);
        break;
      }
      if (inputPaths.length === MAX_RELATED_PATHS) break;
    }
    add({
      code: 'PREP_PERF_MULTIPLE_CONNECTIONS',
      path: step.path,
      message: 'This join combines input branches that originate from different connections.',
      action:
        'Confirm the inputs must be joined in this flow, and reduce rows or fields before the join when valid.',
      relatedPaths: boundedPaths(inputPaths),
    });
  }

  return findings;
}
