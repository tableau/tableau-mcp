import type { ErrorObject } from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import { z } from 'zod';

import { inputUnionFilters } from './inputUnionDiagnostics.js';
import { isFloatField, isObject, Json, Obj, object } from './jsonRuntime.js';
import { pointer, pointerSegment, type SchemaDiagnostic } from './previewDiagnostics.js';
import { AuthoringError, MAX_ITEMS } from './projectIo.js';
import schemaDocument from './tableau_prep_flow.schema.json';

export const knownEntries = ['flow', 'displaySettings', 'maestroMetadata'] as const;
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const alias = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;
export class SchemaValues {
  readonly schema = schemaDocument as unknown as Obj;
  definition(name: string): Obj {
    let shape: Json = this.schema.$defs;
    for (const part of name.split('/')) shape = object(shape)[part];
    return object(shape);
  }
  expand(shape: Obj): Obj {
    if (shape.$ref === undefined) return shape;
    if (typeof shape.$ref !== 'string' || !shape.$ref.startsWith('#/$defs/'))
      throw new AuthoringError();
    const target = this.definition(shape.$ref.slice(8));
    if (target.$ref) throw new AuthoringError();
    const { $ref: _, ...remaining } = shape;
    return { ...target, ...remaining };
  }
  template(name: string): Obj {
    const read = (source: Obj): Json | undefined => {
      const referenced = source.$ref !== undefined,
        shape = this.expand(source);
      if (Object.hasOwn(shape, 'const')) return structuredClone(shape.const);
      if (Object.hasOwn(shape, 'default')) return structuredClone(shape.default);
      if (referenced) return undefined;
      const value: Obj = {};
      for (const [key, child] of Object.entries(object(shape.properties ?? {}))) {
        const item = read(object(child));
        if (item !== undefined) value[key] = item;
      }
      return Object.keys(value).length ? value : undefined;
    };
    return object(read(this.definition(name)) ?? {});
  }
  defaults(target: Obj, name: string): void {
    for (const [key, value] of Object.entries(this.template(name)))
      if (!Object.hasOwn(target, key)) target[key] = value;
  }
  variant(type: Json): string | undefined {
    if (typeof type !== 'string') return;
    for (const [name, shape] of Object.entries(this.definition('nodeVariants'))) {
      const discriminator = object(object(object(shape).properties).nodeType);
      if (
        discriminator.const === type ||
        (typeof discriminator.pattern === 'string' && new RegExp(discriminator.pattern).test(type))
      )
        return 'nodeVariants/' + name;
    }
  }
  describe(name?: string): Obj {
    const start = name ? this.definition(name) : this.schema,
      records: Json[] = [];
    const constraints = [
      'type',
      'const',
      'enum',
      'pattern',
      'format',
      'items',
      'additionalProperties',
      'required',
      'minimum',
      'maximum',
      'minItems',
      'maxItems',
      'minLength',
      'maxLength',
      'default',
      'examples',
      'x-value-evidence',
      'x-native-known-values',
      'x-authoring-generated',
    ];
    const select = (shape: Obj): Obj =>
      Object.fromEntries(
        constraints
          .filter((k) => Object.hasOwn(shape, k))
          .map((k) => [k, structuredClone(shape[k])]),
      );
    const visit = (value: Json, path: string, inherited: Json = null): void => {
      if (isObject(value)) {
        const evidence = value['x-value-evidence'] ?? inherited;
        for (const [key, shape] of Object.entries(object(value.properties ?? {}))) {
          const expanded = this.expand(object(shape)),
            record: Obj = { key, schemaPath: path + '/properties/' + key, ...select(expanded) };
          if (!Object.hasOwn(record, 'x-value-evidence'))
            record['x-value-evidence'] = evidence
              ? structuredClone(evidence)
              : { kind: 'unverified-value-domain' };
          if (Array.isArray(expanded.anyOf))
            record.alternatives = expanded.anyOf.map((shape) =>
              structuredClone(this.expand(object(shape))),
            );
          records.push(record);
        }
        for (const [key, child] of Object.entries(value))
          if (!['default', 'examples', 'x-value-evidence', 'x-native-known-values'].includes(key))
            visit(child, path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'), evidence);
      } else if (Array.isArray(value))
        value.forEach((child, index) => visit(child, path + '/' + index, inherited));
    };
    visit(start, name ? '#/$defs/' + name : '#');
    return {
      format: 'tableau-prep-values/v1',
      definition: name ?? null,
      contract: select(start),
      properties: records,
      notes: [
        'Static generation values use const/default; IDs and references use declared generation strategies.',
        'Native XML value domains are distinct from flow JSON domains.',
        'Known native values and examples are not exhaustive enums unless enum is explicit.',
      ],
    };
  }
}

const id = z.string().regex(uuid),
  text = z.string().nullable().optional();
const integer = z.union([z.number().int(), z.bigint()]).nullable().optional();
const attributes = z.object({ class: text, filename: text }).passthrough();
const connection = z
  .object({
    id: id.nullable().optional(),
    connectionType: text,
    name: text,
    isPackaged: z.boolean().nullable().optional(),
    connectionAttributes: attributes.nullable().optional(),
  })
  .passthrough();
const dataConnection = z
  .object({
    id: text,
    connectionType: text,
    name: text,
    baseConnectionId: text,
    connectionAttributes: attributes.nullable().optional(),
  })
  .passthrough();
const edge = z.object({ nextNodeId: id, namespace: text, nextNamespace: text }).passthrough();
const binding = z.object({ nodeId: id.nullable().optional(), namespace: text }).passthrough();
const field = z.object({ name: text, dataType: text }).passthrough();
const nodeBase = z
  .object({
    id,
    nodeType: z.string().regex(/^\.v[0-9]+(_[0-9]+)*\.[A-Za-z0-9_]+$/),
    baseType: z.string(),
    name: text,
    description: text,
    serialize: z.boolean().nullable().optional(),
    nextNodes: z.array(edge).nullable().optional(),
    connectionId: text,
    connectionAttributes: attributes.nullable().optional(),
    namespacesToInput: z.record(binding).nullable().optional(),
    namespacesToOutput: z.record(binding).nullable().optional(),
    columnName: text,
    expression: text,
    hyperOutputFile: text,
    tdsOutput: text,
    fields: z
      .union([z.record(field), z.array(field)])
      .nullable()
      .optional(),
  })
  .passthrough();
const graphBase = z
  .object({
    nodes: z.record(id, z.unknown()),
    initialNodes: z.array(id).nullable().optional(),
    connections: z.record(id, connection).nullable().optional(),
    connectionIds: z.array(id).nullable().optional(),
    dataConnections: z.record(dataConnection).nullable().optional(),
    dataConnectionIds: z.array(z.string()).nullable().optional(),
    majorVersion: integer,
    minorVersion: integer,
    documentId: text,
    obfuscatorId: text,
    parameters: z.record(z.unknown()).nullable().optional(),
    extensibility: z.record(z.unknown()).nullable().optional(),
  })
  .passthrough();
const number = z.union([z.number(), z.bigint()]);
const nodeDisplay = z
  .object({
    position: z.object({ x: number, y: number }).passthrough().nullable().optional(),
    size: z.object({ width: number, height: number }).passthrough().nullable().optional(),
  })
  .passthrough();
const documentModel = z
  .object({
    flow: graphBase,
    displaySettings: z
      .object({
        majorVersion: integer,
        minorVersion: integer,
        flowDisplaySettings: z
          .object({
            flowNodeDisplaySettings: z.record(id, nodeDisplay).nullable().optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough(),
    maestroMetadata: z
      .object({
        majorVersion: integer,
        minorVersion: integer,
        flowEntryName: z.literal('flow'),
        displaySettingsEntryName: z.literal('displaySettings'),
        isPackagedMaestroDocument: z.boolean(),
      })
      .passthrough(),
  })
  .passthrough();
const ajv = new Ajv2020({
  strict: false,
  allErrors: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  ownProperties: true,
  messages: false,
  validateFormats: false,
});
const {
  nodeType: excelInputType,
  debugModeRowLimit,
  randomSampling,
  samplingType,
  groupByFields,
} = schemaDocument.$defs.nodeVariants.loadExcel.properties;
// Cloud downloads can contain fields:null, as already allowed by the strict model.
// Keep the reference schema/defaults unchanged and extend only runtime validation.
const runtimeSchema = {
  ...schemaDocument,
  $defs: {
    ...schemaDocument.$defs,
    node: {
      ...schemaDocument.$defs.node,
      allOf: [
        ...schemaDocument.$defs.node.allOf,
        {
          // LoadExcel already validates these fields in its node variant.
          if: {
            required: ['baseType', 'nodeType'],
            properties: { baseType: { const: 'input' }, nodeType: { not: excelInputType } },
          },
          then: { properties: { debugModeRowLimit, randomSampling, samplingType, groupByFields } },
        },
        {
          if: {
            required: ['nodeType'],
            properties: {
              nodeType: {
                enum: ['.v2022_2_1.LoadCsvInputUnion', '.v2022_2_1.LoadExcelInputUnion'],
              },
            },
          },
          then: {
            properties: {
              inputFileFilters: inputUnionFilters,
              inputSheetFilters: inputUnionFilters,
            },
          },
        },
      ],
    },
    commonNode: {
      ...schemaDocument.$defs.commonNode,
      properties: {
        ...schemaDocument.$defs.commonNode.properties,
        fields: {
          anyOf: [...schemaDocument.$defs.commonNode.properties.fields.anyOf, { type: 'null' }],
        },
      },
    },
  },
};
const validateDocument = ajv.compile(runtimeSchema);
const validateGraph = ajv.compile({ $defs: runtimeSchema.$defs, $ref: '#/$defs/flow' });

/** Validation uses a numeric projection; the original arbitrary integers remain untouched. */
function schemaProjection(value: Json): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(schemaProjection);
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, schemaProjection(v)]));
  return value;
}
export function metadataErrors(document: Obj, diagnostics?: SchemaDiagnostic[]): string[] {
  const errors: string[] = [];
  const add = (original: string, path: string, code: string, message: string): void => {
    errors.push(original);
    diagnostics?.push({ path, code, message });
  };
  const checkAjv = (issues: ErrorObject[], prefix: string, path: string): void => {
    for (const e of issues) {
      const original = prefix + e.instancePath || '$';
      const field = path + e.instancePath;
      switch (e.keyword) {
        case 'required':
          add(
            original,
            field + pointer([String(e.params.missingProperty)]),
            'SCHEMA_REQUIRED',
            'Add the required field.',
          );
          break;
        case 'type':
          add(original, field, 'SCHEMA_TYPE', `Expected ${String(e.params.type)}.`);
          break;
        case 'additionalProperties':
          add(
            original,
            field + pointer([String(e.params.additionalProperty)]),
            'SCHEMA_FIELD',
            'Remove the unsupported field.',
          );
          break;
        case 'if':
        case 'anyOf':
        case 'oneOf':
          add(original, field, 'SCHEMA_CHOICE', 'Value does not match a supported shape.');
          break;
        default:
          add(original, field, 'SCHEMA_VALUE', 'Value does not match the Prep schema.');
      }
    }
  };
  const checkModel = (shape: z.ZodTypeAny, value: Json, prefix: string, path: string): void => {
    const result = shape.safeParse(value);
    if (result.success) return;
    for (const e of result.error.issues) {
      const original = prefix + '.' + e.path.join('.');
      const field = path + pointer(e.path);
      if (e.code === 'invalid_type' && e.received === 'undefined')
        add(original, field, 'SCHEMA_REQUIRED', 'Add the required field.');
      else if (e.code === 'invalid_type')
        add(original, field, 'SCHEMA_TYPE', `Expected ${e.expected}.`);
      else if (e.code === 'invalid_union')
        add(original, field, 'SCHEMA_CHOICE', 'Value does not match a supported shape.');
      else add(original, field, 'SCHEMA_VALUE', 'Value does not match the Prep schema.');
    }
  };
  if (!validateDocument(schemaProjection(document)))
    checkAjv(validateDocument.errors ?? [], '', '');
  checkModel(documentModel, document, '$', '');
  const integerVersions = (value: Obj, prefix: string, path: string): void => {
    for (const key of ['majorVersion', 'minorVersion'])
      if (isFloatField(value, key))
        add(prefix + '.' + key, path + '/' + key, 'SCHEMA_TYPE', 'Expected integer.');
  };
  if (isObject(document.displaySettings))
    integerVersions(document.displaySettings, 'displaySettings', '/displaySettings');
  if (isObject(document.maestroMetadata))
    integerVersions(document.maestroMetadata, 'maestroMetadata', '/maestroMetadata');
  const visit = (graph: Obj, prefix: string, path: string): void => {
    integerVersions(graph, prefix, path);
    if (path !== '/flow' && !validateGraph(schemaProjection(graph)))
      checkAjv(validateGraph.errors ?? [], prefix, path);
    if (path !== '/flow') checkModel(graphBase, graph, prefix, path);
    for (const [key, value] of Object.entries(object(graph.nodes))) {
      const node = object(value);
      const original = prefix + '.nodes.' + key;
      const nodePath = path + '/nodes/' + pointerSegment(key);
      checkModel(nodeBase, node, original, nodePath);
      if (node.loomContainer !== undefined && node.loomContainer !== null)
        visit(object(node.loomContainer), original + '.loomContainer', nodePath + '/loomContainer');
    }
  };
  visit(object(document.flow), 'flow', '/flow');
  if (errors.length) return errors;
  const flow = object(document.flow),
    connections = object(flow.connections ?? {}),
    dataConnections = object(flow.dataConnections ?? {}),
    seen = new Set<string>();
  const graphErrors = (graph: Obj, prefix: string, path: string): void => {
    const nodes = object(graph.nodes),
      incoming = new Map(Object.keys(nodes).map((k) => [k, 0]));
    for (const [i, id] of ((graph.initialNodes ?? []) as string[]).entries())
      if (!Object.hasOwn(nodes, id))
        add(
          prefix + '.initialNodes',
          path + '/initialNodes/' + i,
          'NODE_REFERENCE',
          'The starting node is missing.',
        );
    for (const [key, value] of Object.entries(nodes)) {
      const node = object(value),
        original = prefix + '.nodes.' + key,
        nodePath = path + '/nodes/' + pointerSegment(key);
      if (seen.has(key.toLowerCase()))
        add(
          original + '.duplicateId',
          nodePath,
          'DUPLICATE_NODE',
          'Node ID is used more than once.',
        );
      seen.add(key.toLowerCase());
      if (node.id !== key)
        add(original + '.id', nodePath + '/id', 'NODE_ID', 'Match the ID to the node key.');
      const connection = node.connectionId;
      if (
        connection &&
        typeof connection === 'string' &&
        !Object.hasOwn(connections, connection) &&
        !Object.hasOwn(dataConnections, connection) &&
        !(String(node.nodeType).endsWith('.WriteToDataCloud') && !uuid.test(connection))
      )
        add(
          original + '.connectionId',
          nodePath + '/connectionId',
          'CONNECTION_REFERENCE',
          'The referenced connection is missing.',
        );
      if (node.nodeType === '.v2022_4_1.LoadExcel') {
        const query = object(dataConnections[String(connection)]);
        const physical = object(connections[String(query.baseConnectionId ?? connection)]);
        if (object(physical.connectionAttributes).cleaning !== 'yes') {
          const locators = [
            [
              object(node.connectionAttributes)['row-locator'],
              nodePath + '/connectionAttributes/row-locator',
            ],
            [
              object(query.modifiedConnectionAttributes)['row-locator'],
              pointer([
                'flow',
                'dataConnections',
                String(connection),
                'modifiedConnectionAttributes',
                'row-locator',
              ]),
            ],
          ] as const;
          for (const [locator, field] of locators) {
            if (typeof locator !== 'string') continue;
            const rows = /^h([1-9]\d*)d([1-9]\d*)$/u.exec(locator);
            if (!rows || Number(rows[2]) > Number(rows[1])) continue;
            add(field, field, 'EXCEL_ROW_LOCATOR', 'Set the data start row after the header row.');
            break;
          }
        }
      }
      const action = isObject(node.actionNode) ? node.actionNode : {};
      const join = action.nodeType === '.v1.SimpleJoin' ? action : node;
      if (
        join.nodeType === '.v1.SimpleJoin' &&
        Array.isArray(join.conditions) &&
        join.conditions.length === 0
      ) {
        const nested = join === action;
        add(
          original + (nested ? '.actionNode.conditions' : '.conditions'),
          nodePath + (nested ? '/actionNode/conditions' : '/conditions'),
          'JOIN_CONDITION_REQUIRED',
          'Add at least one join condition.',
        );
      }
      if (
        typeof action.nodeType === 'string' &&
        action.nodeType.endsWith('.NewRows') &&
        isObject(action.step)
      ) {
        const increment = action.step;
        if (increment.stepType === 'newRowsIntStep' || increment.stepType === 'newRowsDateStep') {
          const value = increment.step;
          const whole =
            typeof value === 'number' || typeof value === 'bigint' ? Number(value) : NaN;
          if (!Number.isInteger(whole) || whole < 1 || whole > 10_000)
            add(
              original + '.actionNode.step.step',
              nodePath + '/actionNode/step/step',
              'NEW_ROWS_INCREMENT',
              'Set an integer increment from 1 to 10,000.',
            );
        }
      }
      if (
        typeof action.nodeType === 'string' &&
        action.nodeType.endsWith('.UnpivotExtended') &&
        isObject(action.unpivotGroup)
      ) {
        const columns = action.unpivotGroup.unpivotColumns;
        if (Array.isArray(columns)) {
          const counts = columns.map((column) => {
            if (!isObject(column) || !isObject(column.columnInformation)) return;
            const { bindingsType, manualBindings } = column.columnInformation;
            if (
              bindingsType === 'manual' &&
              Array.isArray(manualBindings) &&
              manualBindings.every((binding) => typeof binding === 'string')
            )
              return manualBindings.length;
          });
          if (counts.every((count) => count !== undefined)) {
            const mismatch = counts.findIndex((count) => count !== counts[0]);
            const literal = action.unpivotGroup.literalColumn;
            if (mismatch >= 0) {
              add(
                original + '.actionNode.unpivotGroup.unpivotColumns.' + mismatch,
                nodePath +
                  pointer([
                    'actionNode',
                    'unpivotGroup',
                    'unpivotColumns',
                    mismatch,
                    'columnInformation',
                    'manualBindings',
                  ]),
                'PIVOT_GROUP_SIZE',
                'Select the same number of fields in each pivot group.',
              );
            } else if (
              counts[0] &&
              action.usesSmartDefaults === false &&
              isObject(literal) &&
              Array.isArray(literal.names) &&
              literal.names.length !== counts[0]
            ) {
              add(
                original + '.actionNode.unpivotGroup.literalColumn.names',
                nodePath + '/actionNode/unpivotGroup/literalColumn/names',
                'PIVOT_LABEL_COUNT',
                'Set one label for each field in the pivot group.',
              );
            }
          }
        }
      }
      for (const [i, item] of ((node.nextNodes ?? []) as Obj[]).entries()) {
        const target = String(item.nextNodeId);
        if (!incoming.has(target))
          add(
            original + '.nextNodes',
            nodePath + '/nextNodes/' + i + '/nextNodeId',
            'NODE_REFERENCE',
            'The next node is missing.',
          );
        else incoming.set(target, incoming.get(target)! + 1);
      }
      if (isObject(node.loomContainer)) {
        graphErrors(node.loomContainer, original + '.loomContainer', nodePath + '/loomContainer');
        for (const direction of ['namespacesToInput', 'namespacesToOutput'])
          for (const [name, binding] of Object.entries(object(node[direction] ?? {})))
            if (!Object.hasOwn(object(node.loomContainer.nodes), String(object(binding).nodeId)))
              add(
                original + '.' + direction,
                nodePath + pointer([direction, name, 'nodeId']),
                'NODE_REFERENCE',
                'The linked container node is missing.',
              );
      }
    }
    const queue = [...incoming].filter(([, degree]) => !degree).map(([id]) => id);
    let visited = 0;
    while (queue.length) {
      const current = queue.pop()!;
      visited++;
      for (const item of (object(nodes[current]).nextNodes ?? []) as Obj[]) {
        const target = String(item.nextNodeId);
        if (incoming.has(target)) {
          incoming.set(target, incoming.get(target)! - 1);
          if (!incoming.get(target)) queue.push(target);
        }
      }
    }
    if (visited !== Object.keys(nodes).length)
      add(
        prefix + '.nodes.cycle',
        path + '/nodes',
        'FLOW_CYCLE',
        'Remove the cycle in the node connections.',
      );
  };
  graphErrors(object(document.flow), 'flow', '/flow');
  for (const [key, value] of Object.entries(connections))
    if (object(value).id !== undefined && object(value).id !== null && object(value).id !== key)
      add(
        'flow.connections.id',
        pointer(['flow', 'connections', key, 'id']),
        'CONNECTION_ID',
        'Match the ID to the connection key.',
      );
  for (const [key, value] of Object.entries(dataConnections)) {
    const base = object(value).baseConnectionId;
    if (typeof base === 'string' && base && !Object.hasOwn(connections, base))
      add(
        'flow.dataConnections.baseConnectionId',
        pointer(['flow', 'dataConnections', key, 'baseConnectionId']),
        'CONNECTION_REFERENCE',
        'The base connection is missing.',
      );
  }
  for (const [i, key] of ((flow.connectionIds ?? []) as string[]).entries())
    if (!Object.hasOwn(connections, key))
      add(
        'flow.connectionIds',
        '/flow/connectionIds/' + i,
        'CONNECTION_REFERENCE',
        'The referenced connection is missing.',
      );
  for (const [i, key] of ((flow.dataConnectionIds ?? []) as string[]).entries())
    if (!Object.hasOwn(dataConnections, key))
      add(
        'flow.dataConnectionIds',
        '/flow/dataConnectionIds/' + i,
        'CONNECTION_REFERENCE',
        'The referenced data connection is missing.',
      );
  return errors;
}

export function summary(document: Json): {
  hasScriptSteps: boolean;
  hasInputUnion: boolean;
  hasFileInputs: boolean;
  hasFileOutputs: boolean;
} {
  const types = new Set<string>(),
    stack: Json[] = [document];
  let budget = MAX_ITEMS;
  while (stack.length) {
    if (--budget < 0) throw new AuthoringError();
    const value = stack.pop()!;
    if (Array.isArray(value)) stack.push(...value);
    else if (isObject(value)) {
      if (typeof value.nodeType === 'string') types.add(value.nodeType);
      stack.push(...Object.values(value));
    }
  }
  return {
    hasScriptSteps: [...types].some((t) => t.includes('Extensibility') || t.endsWith('.Script')),
    hasInputUnion: [...types].some((t) => t.includes('InputUnion')),
    hasFileInputs: [...types].some((t) => /\.Load(Csv|Excel|Json|Hyper|Statistical)/.test(t)),
    hasFileOutputs: [...types].some((t) => /\.WriteTo(Csv|Excel)$/.test(t)),
  };
}
