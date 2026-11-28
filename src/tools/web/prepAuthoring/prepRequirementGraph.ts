import { isObject, Obj } from './jsonRuntime.js';
import type { CalculationValueType } from './prepCalculationFunctions.js';
import type { PrepStepSelector } from './prepRequirementSchema.js';

export const pointerKey = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');
export const shortType = (record: Obj): string =>
  typeof record.nodeType === 'string' ? (record.nodeType.split('.').at(-1) ?? '') : '';

export type PrepStep = {
  id: string;
  name: string;
  path: string;
  record: Obj;
  children?: Map<string, PrepStep>;
  annotations?: Record<keyof Ports, Map<string, PrepStep[]>>;
};
type Edge = { source: PrepStep; target: PrepStep; fromPort?: string; toPort?: string };
type StepLookup =
  | { step: PrepStep }
  | { status: 'fail' | 'pending'; path: string; message: string };
type Ports = { entry: Map<string, number>; exit: Map<string, number> };
type Routing = {
  ports: Map<PrepStep, Ports>;
  vertices: PrepStep[];
  edges: number[][];
  reverse: number[][];
  cyclic: boolean;
  unresolved: boolean;
};
type ExplicitInputColumns = { columns: string[]; names: ReadonlySet<string>; path: string };
const standardConversionTypes = new Map<string, CalculationValueType>([
  ['integer', 'number'],
  ['real', 'number'],
  ['string', 'string'],
  ['date', 'date'],
  ['datetime', 'date'],
]);

function reachable(edges: number[][], roots: Iterable<number>): Set<number> {
  const queue = [...roots];
  const found = new Set(queue);
  for (let head = 0; head < queue.length; head++)
    for (const successor of edges[queue[head]]) {
      if (found.has(successor)) continue;
      found.add(successor);
      queue.push(successor);
    }
  return found;
}

function cycle(edges: number[][], reverse: number[][], within?: Set<number>): boolean {
  const vertices = within ? [...within] : edges.map((_, index) => index);
  const incoming = new Map(
    vertices.map((vertex) => [
      vertex,
      within
        ? reverse[vertex].filter((source) => within.has(source)).length
        : reverse[vertex].length,
    ]),
  );
  const queue = vertices.filter((vertex) => incoming.get(vertex) === 0);
  for (let head = 0; head < queue.length; head++)
    for (const target of edges[queue[head]]) {
      const remaining = incoming.get(target);
      if (remaining === undefined) continue;
      incoming.set(target, remaining - 1);
      if (remaining === 1) queue.push(target);
    }
  return queue.length !== vertices.length;
}

export class PrepRequirementGraph {
  private readonly byId = new Map<string, PrepStep[]>();
  private readonly byName = new Map<string, PrepStep[]>();
  private readonly byRecord = new WeakMap<Obj, PrepStep>();
  private readonly graphIds = new Set<string>();
  private readonly steps: PrepStep[] = [];
  private readonly roots: Map<string, PrepStep>;
  private readonly edges: Edge[] = [];
  private readonly incoming = new Map<PrepStep, Edge[]>();
  private readonly explicitColumnsAfter = new Map<number, ExplicitInputColumns | undefined>();
  private readonly fieldTypesAfter = new Map<
    number,
    Map<string, CalculationValueType | undefined>
  >();
  private unresolvedEdges = false;
  private routing?: Routing;

  constructor(
    document: Obj,
    private readonly aliases: ReadonlyMap<string, string>,
  ) {
    const flow = isObject(document.flow) ? document.flow : {};
    this.roots = this.collect(flow, '/flow');
  }

  private register(id: string, record: Obj, path: string, scopedId = false): PrepStep {
    const name = typeof record.name === 'string' && record.name ? record.name : id;
    const step: PrepStep = { id, name, path, record };
    if (!scopedId) {
      if (this.graphIds.has(id)) this.unresolvedEdges = true;
      this.graphIds.add(id);
    }
    this.steps.push(step);
    this.byRecord.set(record, step);
    if (isObject(record.actionNode)) this.byRecord.set(record.actionNode, step);
    const sameId = this.byId.get(id) ?? [];
    sameId.push(step);
    this.byId.set(id, sameId);
    const matches = this.byName.get(name) ?? [];
    matches.push(step);
    this.byName.set(name, matches);
    this.incoming.set(step, []);
    return step;
  }

  private collectAnnotations(step: PrepStep): void {
    const annotations: NonNullable<PrepStep['annotations']> = { entry: new Map(), exit: new Map() };
    for (const [side, key] of [
      ['entry', 'beforeActionAnnotations'],
      ['exit', 'afterActionAnnotations'],
    ] as const) {
      const records = step.record[key];
      if (!Array.isArray(records)) continue;
      for (const [index, annotation] of records.entries()) {
        const record =
          isObject(annotation) && isObject(annotation.annotationNode)
            ? annotation.annotationNode
            : undefined;
        if (
          !record ||
          typeof record.id !== 'string' ||
          !isObject(annotation) ||
          typeof annotation.namespace !== 'string' ||
          this.graphIds.has(record.id)
        ) {
          this.unresolvedEdges = true;
          continue;
        }
        const child = this.register(
          record.id,
          record,
          `${step.path}/${key}/${index}/annotationNode`,
        );
        const group = annotations[side].get(annotation.namespace) ?? [];
        group.push(child);
        annotations[side].set(annotation.namespace, group);
      }
    }
    if (step.record.baseType === 'input' && Array.isArray(step.record.actions)) {
      const inputActions = new Map<string, PrepStep>();
      for (const [index, action] of step.record.actions.entries()) {
        if (!isObject(action) || typeof action.id !== 'string' || !action.id) continue;
        if (inputActions.has(action.id)) {
          this.unresolvedEdges = true;
          continue;
        }
        inputActions.set(
          action.id,
          this.register(action.id, action, `${step.path}/actions/${index}`, true),
        );
      }
      if (inputActions.size) annotations.exit.set('', [...inputActions.values()]);
    }
    if (annotations.entry.size || annotations.exit.size) step.annotations = annotations;
  }

  private collect(graph: Obj, path: string): Map<string, PrepStep> {
    const group = new Map<string, PrepStep>();
    if (!isObject(graph.nodes)) {
      this.unresolvedEdges = true;
      return group;
    }
    for (const [id, record] of Object.entries(graph.nodes)) {
      if (!isObject(record)) {
        this.unresolvedEdges = true;
        continue;
      }
      const nodePath = `${path}/nodes/${pointerKey(id)}`;
      const step = this.register(id, record, nodePath);
      group.set(id, step);
      if (isObject(record.loomContainer))
        step.children = this.collect(record.loomContainer, nodePath + '/loomContainer');
      else this.collectAnnotations(step);
    }
    for (const source of group.values()) {
      const links = source.record.nextNodes ?? [];
      if (!Array.isArray(links)) {
        this.unresolvedEdges = true;
        continue;
      }
      for (const link of links) {
        const target =
          isObject(link) && typeof link.nextNodeId === 'string'
            ? group.get(link.nextNodeId)
            : undefined;
        if (!target || !isObject(link)) {
          this.unresolvedEdges = true;
          continue;
        }
        const edge = {
          source,
          target,
          fromPort: typeof link.namespace === 'string' ? link.namespace : undefined,
          toPort: typeof link.nextNamespace === 'string' ? link.nextNamespace : undefined,
        };
        this.edges.push(edge);
        this.incoming.get(target)!.push(edge);
      }
    }
    return group;
  }

  lookup(selector: PrepStepSelector): StepLookup {
    let matches: PrepStep[];
    if (typeof selector === 'object' && 'path' in selector) {
      let group = this.roots;
      let selected: PrepStep | undefined;
      let path = '/flow/nodes';
      for (const part of selector.path) {
        const candidates =
          typeof part === 'string'
            ? [...group.values()].filter(({ name }) => name === part)
            : [group.get(part.id) ?? group.get(this.aliases.get(part.id) ?? '')].filter(
                (value): value is PrepStep => value !== undefined,
              );
        if (candidates.length !== 1) return this.lookupIssue(candidates, path);
        [selected] = candidates;
        const annotations = selected.annotations;
        group =
          selected.children ??
          new Map(
            annotations
              ? [...annotations.entry.values(), ...annotations.exit.values()]
                  .flat()
                  .map((child) => [child.id, child])
              : [],
          );
        path = selected.children ? selected.path + '/loomContainer/nodes' : selected.path;
      }
      return selected ? { step: selected } : this.lookupIssue([], path);
    }
    if (typeof selector === 'string') matches = this.byName.get(selector) ?? [];
    else
      matches =
        this.byId.get(selector.id) ?? this.byId.get(this.aliases.get(selector.id) ?? '') ?? [];
    return matches.length === 1 ? { step: matches[0] } : this.lookupIssue(matches, '/flow/nodes');
  }

  private lookupIssue(matches: PrepStep[], path: string): StepLookup {
    return matches.length
      ? {
          status: 'pending',
          path,
          message: 'The selector matches multiple steps. Select a unique ID or a full step path.',
        }
      : { status: 'fail', path, message: 'The required step is missing.' };
  }

  inputs(step: PrepStep): ReadonlyArray<Edge> {
    return this.incoming.get(step) ?? [];
  }

  hasStepType(...types: string[]): boolean {
    return this.steps.some(({ record }) => types.includes(shortType(record)));
  }

  acyclicDataflow(): Pick<Routing, 'vertices' | 'edges' | 'reverse'> | undefined {
    const route = (this.routing ??= this.buildRouting());
    if (!route.cyclic && !route.unresolved) return route;
  }

  private singleInput(record: Obj, routing: Routing): number | undefined {
    const { ports, reverse, cyclic, unresolved } = routing;
    if (cyclic || unresolved) return undefined;
    const step = this.byRecord.get(record);
    const entry = step && ports.get(step)?.entry.get('');
    if (entry !== undefined && reverse[entry].length === 1) return reverse[entry][0];
  }

  explicitInputColumns(record: Obj): ExplicitInputColumns | undefined {
    const routing = (this.routing ??= this.buildRouting());
    const { vertices, reverse } = routing;
    const input = this.singleInput(record, routing);
    if (input === undefined) return undefined;
    let vertex = input;
    const visited: number[] = [];
    let result: ExplicitInputColumns | undefined;
    for (;;) {
      if (this.explicitColumnsAfter.has(vertex)) {
        result = this.explicitColumnsAfter.get(vertex);
        break;
      }
      visited.push(vertex);
      const previous = vertices[vertex];
      const type = shortType(previous.record);
      if (type === 'KeepOnlyColumns') {
        const columns = previous.record.columnNames;
        if (
          Array.isArray(columns) &&
          columns.every((name): name is string => typeof name === 'string')
        )
          result = { columns, names: new Set(columns), path: previous.path + '/columnNames' };
        break;
      }
      const passesFields =
        previous.children ||
        type === 'FilterOperation' ||
        (type === 'SuperTransform' && previous.record.actionNode == null);
      const sources = reverse[vertex];
      if (!passesFields || sources.length !== 1) break;
      vertex = sources[0];
    }
    for (const index of visited) this.explicitColumnsAfter.set(index, result);
    return result;
  }

  explicitInputType(record: Obj, field: string): CalculationValueType | undefined {
    const routing = (this.routing ??= this.buildRouting());
    const { vertices, reverse } = routing;
    const visited: Array<{ vertex: number; field: string }> = [];
    let vertex = this.singleInput(record, routing);
    let result: CalculationValueType | undefined;
    while (vertex !== undefined) {
      const cached = this.fieldTypesAfter.get(vertex);
      if (cached?.has(field)) {
        result = cached.get(field);
        break;
      }
      visited.push({ vertex, field });
      // Follow one field through steps with a known effect on its name and type.
      const step = vertices[vertex];
      const node = step.record;
      const type = shortType(node);
      if (type === 'ChangeColumnType' && isObject(node.fields)) {
        if (Object.hasOwn(node.fields, field)) {
          const conversion = node.fields[field];
          // A custom conversion derives its result type from its calculation.
          if (
            isObject(conversion) &&
            conversion.calc == null &&
            typeof conversion.type === 'string'
          )
            result = standardConversionTypes.get(conversion.type);
          break;
        }
      } else if (
        type === 'RenameColumn' &&
        typeof node.rename === 'string' &&
        typeof node.columnName === 'string'
      ) {
        if (field === node.rename) field = node.columnName;
        else if (field === node.columnName) break;
      } else if (
        (type === 'KeepOnlyColumns' || type === 'RemoveColumns') &&
        Array.isArray(node.columnNames)
      ) {
        if (node.columnNames.includes(field) !== (type === 'KeepOnlyColumns')) break;
      } else if (
        !(
          step.children ||
          type === 'FilterOperation' ||
          (type === 'AddColumn' &&
            typeof node.columnName === 'string' &&
            node.columnName !== field) ||
          (type === 'SuperTransform' && node.actionNode == null)
        )
      )
        break;
      const sources: number[] = reverse[vertex];
      vertex = sources.length === 1 ? sources[0] : undefined;
    }
    for (const { vertex, field } of visited) {
      const types = this.fieldTypesAfter.get(vertex) ?? new Map();
      types.set(field, result);
      this.fieldTypesAfter.set(vertex, types);
    }
    return result;
  }

  private buildRouting(): Routing {
    const vertices: PrepStep[] = [];
    const edges: number[][] = [];
    const ports = new Map<PrepStep, Ports>();
    let unresolved = this.unresolvedEdges;
    const vertex = (step: PrepStep): number => {
      edges.push([]);
      return vertices.push(step) - 1;
    };
    for (const step of this.steps) {
      if (!step.children) {
        const core = vertex(step);
        ports.set(step, { entry: new Map([['', core]]), exit: new Map([['', core]]) });
        continue;
      }
      const namespacePorts = (value: unknown): Map<string, number> =>
        new Map(isObject(value) ? Object.keys(value).map((key) => [key, vertex(step)]) : []);
      ports.set(step, {
        entry: namespacePorts(step.record.namespacesToInput),
        exit: namespacePorts(step.record.namespacesToOutput),
      });
    }
    const port = (step: PrepStep, side: keyof Ports, namespace?: string): number | undefined => {
      const candidates = ports.get(step)![side];
      if (!step.children) return candidates.get(namespace ?? 'Default') ?? candidates.get('');
      if (namespace === undefined && candidates.size === 1) return candidates.values().next().value;
      return namespace === undefined ? undefined : candidates.get(namespace);
    };
    const link = (from?: number, to?: number): void => {
      if (from === undefined || to === undefined) unresolved = true;
      else edges[from].push(to);
    };
    for (const step of this.steps) {
      if (!step.annotations) continue;
      const wrapper = ports.get(step)!;
      const core = wrapper.entry.get('')!;
      for (const side of ['entry', 'exit'] as const)
        for (const [namespace, children] of step.annotations[side]) {
          const chain = children.map((child) => port(child, 'entry')!);
          wrapper[side].set(namespace, side === 'entry' ? chain[0] : chain.at(-1)!);
          if (side === 'entry') link(chain.at(-1), core);
          else link(core, chain[0]);
          for (let i = 1; i < chain.length; i++) link(chain[i - 1], chain[i]);
        }
    }
    for (const edge of this.edges)
      link(port(edge.source, 'exit', edge.fromPort), port(edge.target, 'entry', edge.toPort));
    for (const step of this.steps) {
      if (!step.children) continue;
      for (const [side, key] of [
        ['entry', 'namespacesToInput'],
        ['exit', 'namespacesToOutput'],
      ] as const) {
        const bindings = step.record[key];
        if (!isObject(bindings)) continue;
        for (const [external, value] of Object.entries(bindings)) {
          const child =
            isObject(value) && typeof value.nodeId === 'string'
              ? step.children.get(value.nodeId)
              : undefined;
          if (!child) {
            unresolved = true;
            continue;
          }
          const outside = port(step, side, external);
          const inside = port(
            child,
            side,
            isObject(value) && typeof value.namespace === 'string' ? value.namespace : undefined,
          );
          if (side === 'entry') link(outside, inside);
          else link(inside, outside);
        }
      }
    }
    const reverse: number[][] = edges.map(() => []);
    edges.forEach((targets, source) => {
      for (const target of targets) reverse[target].push(source);
    });
    return { ports, vertices, edges, reverse, cyclic: cycle(edges, reverse), unresolved };
  }

  route(from: PrepStep, to: PrepStep, without?: PrepStep): PrepStep[] | undefined {
    const { ports, vertices, edges, reverse, cyclic, unresolved } = (this.routing ??=
      this.buildRouting());
    const startSide = from.record.baseType === 'input' ? 'entry' : 'exit';
    const start = [...ports.get(from)![startSide].values()];
    const end = new Set(ports.get(to)!.entry.values());
    if (unresolved || !start.length || !end.size) return undefined;
    if (cyclic) {
      const fromStart = reachable(edges, start);
      const toEnd = reachable(reverse, end);
      const routeVertices = new Set([...fromStart].filter((vertex) => toEnd.has(vertex)));
      if (cycle(edges, reverse, routeVertices)) return undefined;
    }
    const queue = start.filter((id) => vertices[id] !== without);
    const parents = new Map<number, number | null>(queue.map((id) => [id, null]));
    for (let head = 0; head < queue.length; head++) {
      const current = queue[head];
      if (end.has(current)) {
        const path: PrepStep[] = [];
        for (let cursor: number | null = current; cursor !== null; cursor = parents.get(cursor)!)
          if (path.at(-1) !== vertices[cursor]) path.push(vertices[cursor]);
        return path.reverse();
      }
      for (const next of edges[current]) {
        if (vertices[next] === without || parents.has(next)) continue;
        parents.set(next, current);
        queue.push(next);
      }
    }
    return [];
  }
}
