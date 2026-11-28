import { readJsonReference } from './authoringJson.js';
import { isObject, type Json, type Obj, object } from './jsonRuntime.js';

export type AuthoringNodeSummary = {
  key: string;
  path: string;
  name?: string;
  nodeType?: string;
  nextNodes: string[];
  incomingNodes: string[];
};
export type AuthoringEdge = { from: string; to: string };
export type AuthoringGraph = {
  nodes: AuthoringNodeSummary[];
  edges: AuthoringEdge[];
  connectionCount: number;
  fileCount: number;
};

export const escapePointer = (value: string): string =>
  value.replaceAll('~', '~0').replaceAll('/', '~1');
export const unescapePointer = (value: string): string =>
  value.replaceAll('~1', '/').replaceAll('~0', '~');

function referenceName(value: Json | undefined): string | undefined {
  const reference = readJsonReference(value);
  if (reference?.kind === 'id') return reference.value;
  return typeof value === 'string' ? value : undefined;
}

function targetKey(target: string, keys: Set<string>, ids: Obj | undefined): string {
  if (keys.has(target)) return target;
  if (ids)
    for (const [alias, id] of Object.entries(ids))
      if (id === target && keys.has(alias)) return alias;
  return target;
}

/** Build a small navigation graph from the authoring JSON without expanding include resources. */
export function authoringGraph(document: Obj): AuthoringGraph {
  const flow = isObject(document.flow) ? document.flow : {},
    nodeRecords = isObject(flow.nodes) ? flow.nodes : {},
    ids = isObject(document.ids) ? document.ids : undefined,
    keys = new Set(Object.keys(nodeRecords)),
    outgoing = new Map<string, string[]>(),
    incoming = new Map<string, string[]>(),
    edges: AuthoringEdge[] = [];
  for (const key of keys) {
    outgoing.set(key, []);
    incoming.set(key, []);
  }
  for (const [key, value] of Object.entries(nodeRecords)) {
    if (!isObject(value) || !Array.isArray(value.nextNodes)) continue;
    for (const edge of value.nextNodes) {
      if (!isObject(edge)) continue;
      const rawTarget = referenceName(edge.nextNodeId);
      if (!rawTarget) continue;
      const target = targetKey(rawTarget, keys, ids);
      if (!outgoing.get(key)!.includes(target)) outgoing.get(key)!.push(target);
      if (!incoming.has(target)) incoming.set(target, []);
      if (!incoming.get(target)!.includes(key)) incoming.get(target)!.push(key);
      if (!edges.some((item) => item.from === key && item.to === target))
        edges.push({ from: key, to: target });
    }
  }
  const nodes = Object.entries(nodeRecords).map(([key, value]) => {
    const node = isObject(value) ? value : {};
    return {
      key,
      path: '/flow/nodes/' + escapePointer(key),
      ...(typeof node.name === 'string' ? { name: node.name } : {}),
      ...(typeof node.nodeType === 'string' ? { nodeType: node.nodeType } : {}),
      nextNodes: outgoing.get(key) ?? [],
      incomingNodes: incoming.get(key) ?? [],
    };
  });
  return {
    nodes,
    edges,
    connectionCount: isObject(flow.connections) ? Object.keys(flow.connections).length : 0,
    fileCount: Array.isArray(document.files) ? document.files.length : 0,
  };
}

export function impactGraph(
  graph: AuthoringGraph,
  start: string,
  direction: 'upstream' | 'downstream' | 'both',
  maxDepth: number,
): { nodes: AuthoringNodeSummary[]; edges: AuthoringEdge[]; truncated: boolean } {
  const summaries = new Map(graph.nodes.map((node) => [node.key, node]));
  if (!summaries.has(start)) return { nodes: [], edges: [], truncated: false };
  const seen = new Set([start]),
    queue: { key: string; depth: number }[] = [{ key: start, depth: 0 }];
  let truncated = false;
  for (let index = 0; index < queue.length; index++) {
    const { key, depth } = queue[index];
    const node = summaries.get(key);
    if (!node) continue;
    const next = new Set<string>();
    if (direction !== 'upstream') node.nextNodes.forEach((target) => next.add(target));
    if (direction !== 'downstream') node.incomingNodes.forEach((source) => next.add(source));
    for (const target of next) {
      if (seen.has(target) || !summaries.has(target)) continue;
      if (depth >= maxDepth) {
        truncated = true;
        continue;
      }
      seen.add(target);
      queue.push({ key: target, depth: depth + 1 });
    }
  }
  return {
    nodes: graph.nodes.filter((node) => seen.has(node.key)),
    edges: graph.edges.filter((edge) => seen.has(edge.from) && seen.has(edge.to)),
    truncated,
  };
}

export function nodeRecord(document: Obj, key: string): Json | undefined {
  const flow = isObject(document.flow) ? document.flow : {};
  return isObject(flow.nodes) ? flow.nodes[key] : undefined;
}

export function countIncludes(value: Json): number {
  let count = readJsonReference(value)?.kind === 'include' ? 1 : 0;
  if (Array.isArray(value)) for (const item of value) count += countIncludes(item);
  else if (isObject(value)) for (const item of Object.values(value)) count += countIncludes(item);
  return count;
}

export function documentOverview(document: Obj): Record<string, Json> {
  const graph = authoringGraph(document);
  return {
    format: document.format ?? null,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    connectionCount: graph.connectionCount,
    fileCount: graph.fileCount,
    includeCount: countIncludes(document),
    displaySettingsExternalized: readJsonReference(document.displaySettings)?.kind === 'include',
  };
}

export function requireObject(value: Json | undefined): Obj {
  return object(value);
}
