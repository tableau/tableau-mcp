import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { copyJson, jsonReference, parseFlowJson } from './authoringJson.js';
import { defaultCanvasColor } from './canvasColors.js';
import { calculations } from './flowCalculationDiagnostics.js';
import {
  ensureJson,
  isFloatField,
  isObject,
  Json,
  jsonBytes,
  markFloatField,
  Obj,
  object,
  parseJson,
  parseJsonTyped,
  ReferenceCodec,
} from './jsonRuntime.js';
import { alias, knownEntries, metadataErrors, SchemaValues, uuid } from './metadata.js';
import { readNativeArchive, writeNativeArchive } from './nativeArchive.js';
import { packPrepExpression } from './prepCalculationLanguage.js';
import { pointer, PreviewInputError, type SchemaDiagnostic } from './previewDiagnostics.js';
import {
  AuthoringError,
  entryName,
  MAX_ENTRIES,
  MAX_FILE,
  MAX_TOTAL,
  ProjectIo,
} from './projectIo.js';

export type PackageType = 'tfl' | 'tflx';
export type CompiledFlow = {
  document: Obj;
  files: Map<string, Buffer>;
  errors: string[];
  diagnostics: SchemaDiagnostic[];
  aliases: ReadonlyMap<string, string>;
};
const values = new SchemaValues();
function uuid5(name: string, namespace: string): string {
  const bytes = createHash('sha1')
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(name, 'utf8')
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function setDefault(target: Obj, key: string, value: Json): void {
  if (!Object.hasOwn(target, key)) target[key] = value;
}

export function compileFlowJson(
  io: ProjectIo,
  project: string,
  text: string,
  format: PackageType,
): CompiledFlow {
  const { authored, codec } = parseFlowJson(text);
  return compileAuthoredFlow(io, project, text, format, authored, codec);
}

function compileAuthoredFlow(
  io: ProjectIo,
  project: string,
  text: string,
  format: PackageType,
  authored: Obj,
  codec: ReferenceCodec,
): CompiledFlow {
  const properties = object(values.definition('authoringProject').properties);
  const invalid = (path: string, code: string, message: string): never => {
    throw new PreviewInputError({ path, code, message });
  };
  if (authored.format !== object(properties.format).const)
    invalid('/format', 'SCHEMA_FORMAT', 'Use tableau-prep-flow/v1.');
  if (typeof authored.namespace !== 'string' || !uuid.test(authored.namespace))
    return invalid('/namespace', 'SCHEMA_NAMESPACE', 'Use a valid UUID namespace.');
  const unknownField = Object.keys(authored).find((key) => !Object.hasOwn(properties, key));
  if (unknownField !== undefined)
    invalid(pointer([unknownField]), 'SCHEMA_FIELD', 'Remove the unsupported field.');
  const namespace = authored.namespace;
  const defaults =
    authored.defaults === undefined ? object(properties.defaults).default : authored.defaults;
  if (typeof defaults !== 'boolean') invalid('/defaults', 'SCHEMA_TYPE', 'Expected boolean.');
  let remaining = MAX_TOTAL - Buffer.byteLength(text);
  const floatIncludes = new Set<Json>();
  const resource = (name: string): string => io.path(entryName(name), project);
  const readResource = (
    name: string,
    limit: number,
    documentPath: string,
  ): { path: string; data: Buffer } => {
    try {
      const path = resource(name);
      return { path, data: io.read(path, limit) };
    } catch (error) {
      const unavailable =
        error instanceof Error &&
        'code' in error &&
        ['UNSAFE_PROJECT', 'ENOENT', 'ENOTDIR'].includes(String(error.code));
      if (!unavailable) throw error;
      return invalid(
        documentPath,
        'RESOURCE_UNAVAILABLE',
        'Use an available, allowed project resource.',
      );
    }
  };
  const include = (name: string, path: string): Json => {
    const { data: raw } = readResource(name, Math.min(MAX_FILE, Math.max(0, remaining)), path);
    remaining -= raw.length;
    const parsed = parseJsonTyped(raw);
    if (parsed.float) floatIncludes.add(name);
    return parsed.value;
  };
  const idsRef = authored.ids === undefined ? undefined : codec.reference(authored.ids);
  const ids = object(
    idsRef?.kind === 'include'
      ? include(idsRef.value, '/ids')
      : authored.ids === undefined
        ? {}
        : authored.ids,
  );
  if (
    Object.entries(ids).some(
      ([key, value]) => !alias.test(key) || typeof value !== 'string' || !uuid.test(value),
    ) ||
    new Set(Object.values(ids)).size !== Object.keys(ids).length
  )
    throw new AuthoringError();
  const claimed = new Map(Object.entries(ids).map(([name, id]) => [String(id), name]));
  const idFor = (name: string): string => {
    if (!alias.test(name)) throw new AuthoringError();
    const id = Object.hasOwn(ids, name) ? String(ids[name]) : uuid5(name, namespace);
    if (claimed.has(id) && claimed.get(id) !== name) throw new AuthoringError();
    claimed.set(id, name);
    return id;
  };
  const expand = (value: Json, documentPath: string): Json => {
    const reference = codec.reference(value);
    if (reference?.kind === 'id') return idFor(reference.value);
    if (reference?.kind === 'include') {
      const result = include(reference.value, documentPath);
      if (floatIncludes.has(reference.value)) floatIncludes.add(value);
      return result;
    }
    if (reference?.kind === 'path')
      return readResource(reference.value, MAX_TOTAL, documentPath).path;
    if (Array.isArray(value)) {
      const result = value.map((item, i) => expand(item, documentPath + '/' + i));
      value.forEach((item, i) => {
        if (isFloatField(value, String(i)) || floatIncludes.has(item))
          markFloatField(result, String(i));
      });
      return result;
    }
    if (isObject(value)) {
      const result: Obj = Object.create(null);
      for (const [key, item] of Object.entries(value)) {
        const itemPath = documentPath + pointer([key]);
        if (Object.hasOwn(result, key)) throw new AuthoringError();
        result[key] = expand(item, itemPath);
        if (isFloatField(value, key) || floatIncludes.has(item)) markFloatField(result, key);
      }
      return result;
    }
    return value;
  };
  const document: Obj = Object.fromEntries(
    knownEntries
      .filter((key) => Object.hasOwn(authored, key))
      .map((key) => [key, expand(authored[key], '/' + key)]),
  );
  ensureJson(document);
  if (!isObject(document.flow)) return invalid('/flow', 'SCHEMA_TYPE', 'Expected a flow object.');
  const flow = document.flow;
  const prepare = (graph: Obj, path: string): void => {
    if (!isObject(graph.nodes))
      return invalid(path + '/nodes', 'SCHEMA_TYPE', 'Expected a node mapping.');
    const normalized: Obj = Object.create(null);
    for (const [key, value] of Object.entries(graph.nodes)) {
      const nodePath = path + pointer(['nodes', claimed.get(key) ?? key]);
      if (!isObject(value)) return invalid(nodePath, 'SCHEMA_TYPE', 'Expected a node object.');
      const id = uuid.test(key) ? key : idFor(key),
        node = value;
      if (Object.hasOwn(normalized, id)) throw new AuthoringError();
      setDefault(node, 'id', id);
      if (defaults) {
        setDefault(node, 'name', key);
        values.defaults(node, 'commonNode');
        const variant = values.variant(node.nodeType);
        if (variant) values.defaults(node, variant);
        if (Array.isArray(node.nextNodes))
          for (const edge of node.nextNodes) if (isObject(edge)) values.defaults(edge, 'edge');
      }
      if (node.loomContainer !== undefined && node.loomContainer !== null) {
        const containerPath = nodePath + '/loomContainer';
        if (!isObject(node.loomContainer))
          return invalid(containerPath, 'SCHEMA_TYPE', 'Expected a container object.');
        prepare(node.loomContainer, containerPath);
      }
      if (node.nodeType === '.v2019_3_1.LoadSqlProxy' && Object.keys(node)[0] !== 'nodeType') {
        // The Cloud importer needs the published-source node kind before its other properties.
        const ordered: Obj = Object.assign(Object.create(null), { nodeType: node.nodeType }, node);
        for (const key of Object.keys(node))
          if (isFloatField(node, key)) markFloatField(ordered, key);
        normalized[id] = ordered;
      } else {
        normalized[id] = node;
      }
    }
    graph.nodes = normalized;
    if (defaults) {
      const targets = new Set(
        Object.values(normalized).flatMap((n) =>
          Array.isArray(object(n).nextNodes)
            ? (object(n).nextNodes as Json[]).filter(isObject).map((e) => e.nextNodeId)
            : [],
        ),
      );
      setDefault(
        graph,
        'initialNodes',
        Object.keys(normalized).filter((key) => !targets.has(key)),
      );
      const template = values.template('flow');
      for (const key of ['majorVersion', 'minorVersion']) setDefault(graph, key, template[key]);
    }
  };
  prepare(flow, '/flow');
  const connections: Obj = Object.create(null);
  for (const [key, value] of Object.entries(object(flow.connections ?? {}))) {
    const id = uuid.test(key) ? key : idFor(key);
    if (Object.hasOwn(connections, id)) throw new AuthoringError();
    connections[id] = object(value);
  }
  if (isObject(flow.connections)) flow.connections = connections;
  const dataConnections: Obj = Object.create(null);
  for (const [key, value] of Object.entries(object(flow.dataConnections ?? {}))) {
    const id = uuid.test(key) ? key : idFor(key);
    if (Object.hasOwn(dataConnections, id)) throw new AuthoringError();
    dataConnections[id] = object(value);
  }
  if (isObject(flow.dataConnections)) flow.dataConnections = dataConnections;
  if (defaults) {
    values.defaults(flow, 'flow');
    setDefault(flow, 'connectionIds', Object.keys(connections));
    for (const key of ['documentId', 'obfuscatorId']) {
      const strategy = object(object(values.definition('flow').properties)[key])[
        'x-authoring-generated'
      ];
      if (typeof strategy !== 'string' || !strategy.startsWith('uuid5:'))
        throw new AuthoringError();
      setDefault(flow, key, uuid5(strategy.slice(6), namespace));
    }
  }
  if (!Object.hasOwn(document, 'displaySettings')) {
    const display = values.template('displaySettings');
    const spacing = Number(values.definition('nodeDisplaySettings')['x-authoring-node-spacing']);
    const nodes = object(object(display.flowDisplaySettings).flowNodeDisplaySettings);
    Object.keys(object(flow.nodes)).forEach((key, index) => {
      const node = values.template('nodeDisplaySettings'),
        position = object(node.position);
      position.x = Number(position.x) + index * spacing;
      nodes[key] = node;
    });
    document.displaySettings = display;
  }
  const displaySettings = object(document.displaySettings),
    flowDisplay = isObject(displaySettings.flowDisplaySettings)
      ? displaySettings.flowDisplaySettings
      : undefined,
    displayNodes =
      flowDisplay && isObject(flowDisplay.flowNodeDisplaySettings)
        ? flowDisplay.flowNodeDisplaySettings
        : undefined;
  if (flowDisplay && displayNodes) {
    const normalized: Obj = Object.create(null);
    for (const [key, value] of Object.entries(displayNodes)) {
      const id = uuid.test(key) ? key : idFor(key);
      if (Object.hasOwn(normalized, id)) throw new AuthoringError();
      normalized[id] = value;
    }
    flowDisplay.flowNodeDisplaySettings = normalized;
  }
  setDefault(document, 'maestroMetadata', values.template('maestroMetadata'));
  const manifest = object(document.maestroMetadata);
  for (const key of ['flowEntryName', 'displaySettingsEntryName']) {
    const expected = object(object(values.definition('maestroMetadata').properties)[key]).const;
    if (Object.hasOwn(manifest, key) && manifest[key] !== expected) throw new AuthoringError();
    setDefault(manifest, key, expected);
  }
  manifest.isPackagedMaestroDocument = format === 'tflx';
  const records = expand(authored.files === undefined ? [] : authored.files, '/files'),
    files = new Map<string, Buffer>();
  if (!Array.isArray(records) || records.length > MAX_ENTRIES - 3) throw new AuthoringError();
  const occupied = new Set<string>(knownEntries.map((name) => name.toUpperCase().toLowerCase()));
  let total = Object.values(document).reduce(
    (size: number, value) => size + jsonBytes(value).length,
    0,
  );
  for (const [index, record] of records.entries()) {
    const item = object(record);
    if (Object.keys(item).sort().join(',') !== 'entry,source') throw new AuthoringError();
    let name = item.entry;
    if (Array.isArray(name) && name.every((v) => typeof v === 'string')) name = name.join('/');
    if (typeof name !== 'string' || typeof item.source !== 'string') throw new AuthoringError();
    entryName(name);
    const key = name.toUpperCase().toLowerCase();
    if (occupied.has(key) || (format === 'tfl' && name.split('/')[0].toLowerCase() === 'data'))
      throw new AuthoringError();
    occupied.add(key);
    const { data } = readResource(item.source, MAX_TOTAL - total, '/files/' + index + '/source');
    files.set(name, data);
    total += data.length;
  }
  if (total > MAX_TOTAL) throw new AuthoringError();
  const aliases = new Map([...claimed].map(([id, name]) => [name, id]));
  const diagnostics: SchemaDiagnostic[] = [];
  const errors = metadataErrors(document, diagnostics);
  return { document, files, errors, diagnostics, aliases };
}

function writeProjectJson(
  io: ProjectIo,
  project: string,
  authored: Obj,
  resources: Map<string, Buffer>,
): void {
  if (io.exists(join(project, 'project.json')) || io.exists(join(project, 'project.resources')))
    throw new AuthoringError();
  io.mkdir(join(project, 'project.resources'), true);
  for (const [name, data] of resources)
    io.write(io.path(name, join(project, 'project.resources')), data);
  io.write(join(project, 'project.json'), jsonBytes(authored));
}

const EXTERNALIZED_VALUES_BYTES = 256;

/** Export native entries to the strict JSON authoring document used by the MCP tools. */
export function exportFlowJson(io: ProjectIo, project: string, entries: Map<string, Buffer>): void {
  const document: Obj = {};
  for (const name of knownEntries) {
    const raw = entries.get(name);
    if (raw) document[name] = parseJson(raw);
  }
  if (!Object.hasOwn(document, 'flow')) throw new AuthoringError();
  const resources = new Map<string, Buffer>(),
    ids: Obj = {},
    labels = new Map<string, string>();
  const labelFor = (value: string): string => {
    if (!labels.has(value)) {
      const label = 'n' + (labels.size + 1);
      labels.set(value, label);
      ids[label] = value;
    }
    return labels.get(value)!;
  };
  const shorten = (value: Json, key?: string): Json => {
    if (typeof value === 'string' && uuid.test(value)) return jsonReference('id', labelFor(value));
    if (
      key === 'values' &&
      (isObject(value) || Array.isArray(value)) &&
      jsonBytes(value).length >= EXTERNALIZED_VALUES_BYTES
    ) {
      const name = 'values-' + (resources.size + 1) + '.json';
      resources.set(name, jsonBytes(value));
      return jsonReference('include', 'project.resources/' + name);
    }
    if (Array.isArray(value)) {
      const result = value.map((item) => shorten(item));
      value.forEach((_, index) => {
        if (isFloatField(value, String(index))) markFloatField(result, String(index));
      });
      return result;
    }
    if (isObject(value)) {
      const result: Obj = Object.create(null);
      for (const [name, item] of Object.entries(value)) {
        result[name] = shorten(item, name);
        if (isFloatField(value, name)) markFloatField(result, name);
      }
      return result;
    }
    return value;
  };
  const flow = object(shorten(document.flow));
  for (const key of ['nodes', 'connections', 'dataConnections']) {
    if (!isObject(flow[key])) continue;
    const normalized: Obj = Object.create(null);
    for (const [name, value] of Object.entries(object(flow[key])))
      normalized[uuid.test(name) ? labelFor(name) : name] = value;
    flow[key] = normalized;
  }
  const authored: Obj = {
    ...values.template('authoringProject'),
    namespace: randomUUID(),
    defaults: false,
    ids: jsonReference('include', 'project.resources/ids.json'),
    flow,
  };
  resources.set('ids.json', jsonBytes(ids));
  for (const name of ['displaySettings', 'maestroMetadata']) {
    if (!Object.hasOwn(document, name)) continue;
    const resourceDocument = object(copyJson(document[name]));
    if (name === 'displaySettings') {
      const flowDisplay = isObject(resourceDocument.flowDisplaySettings)
        ? resourceDocument.flowDisplaySettings
        : undefined;
      const displayNodes =
        flowDisplay && isObject(flowDisplay.flowNodeDisplaySettings)
          ? flowDisplay.flowNodeDisplaySettings
          : undefined;
      if (flowDisplay && displayNodes) {
        const normalized: Obj = Object.create(null);
        for (const [key, value] of Object.entries(displayNodes))
          normalized[uuid.test(key) ? labelFor(key) : key] = value;
        flowDisplay.flowNodeDisplaySettings = normalized;
      }
    }
    resources.set(name + '.json', jsonBytes(resourceDocument));
    authored[name] = jsonReference('include', 'project.resources/' + name + '.json');
  }
  authored.files = [];
  for (const [entry, data] of [...entries]
    .filter(([name]) => !(knownEntries as readonly string[]).includes(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const name = 'attachment-' + (authored.files.length + 1) + '.bin';
    resources.set(name, data);
    authored.files.push({ entry, source: 'project.resources/' + name });
  }
  writeProjectJson(io, project, authored, resources);
}

export function newFlowJson(io: ProjectIo, project: string, format: PackageType): void {
  const packaged = format === 'tflx';
  const csv = values.template('nodeVariants/loadCsv');
  const authored: Obj = {
    ...values.template('authoringProject'),
    namespace: randomUUID(),
    flow: {
      nodes: {
        input: {
          ...csv,
          name: 'Sales',
          connectionId: jsonReference('id', 'csv'),
          connectionAttributes: {},
          fields: [
            { name: 'Region', type: 'string', collation: null },
            { name: 'Sales', type: 'real', collation: null },
          ],
          nextNodes: [{ ...values.template('edge'), nextNodeId: jsonReference('id', 'calculate') }],
        },
        calculate: {
          ...values.template('nodeVariants/addColumn'),
          name: 'Tax included',
          columnName: 'SalesWithTax',
          expression: '[Sales] * 1.1',
          nextNodes: [{ ...values.template('edge'), nextNodeId: jsonReference('id', 'output') }],
        },
        output: {
          ...values.template('nodeVariants/writeToHyper'),
          name: 'Result',
          hyperOutputFile: 'sales-output.hyper',
          tdsOutput: 'sales-output.tds',
        },
      },
      connections: {
        csv: {
          ...values.template('authoringCsvConnection'),
          id: jsonReference('id', 'csv'),
          name: 'sales.csv',
          isPackaged: packaged,
          connectionAttributes: {
            ...object(values.template('authoringCsvConnection').connectionAttributes),
            filename: packaged ? 'sales.csv' : jsonReference('path', 'project.resources/sales.csv'),
          },
        },
      },
    },
    files: packaged
      ? [
          {
            entry: ['Data', jsonReference('id', 'csv'), 'sales.csv'],
            source: 'project.resources/sales.csv',
          },
        ]
      : [],
  };
  const separator = csv.separator === '\\t' ? '\t' : csv.separator;
  if (
    typeof separator !== 'string' ||
    separator.length !== 1 ||
    !/^utf-?8$/i.test(String(csv.charSet))
  )
    throw new AuthoringError();
  const rows = [
    ...(csv.containsHeaders ? [['Region', 'Sales']] : []),
    ['East', '100'],
    ['West', '200'],
  ];
  const bytes = Buffer.from(rows.map((row) => row.join(separator)).join('\n') + '\n');
  const display = values.template('displaySettings'),
    positions = object(object(display.flowDisplaySettings).flowNodeDisplaySettings);
  ['input', 'calculate', 'output'].forEach((name, index) => {
    const node = values.template('nodeDisplaySettings');
    node.position = { x: index * 2, y: 0 };
    node.size = { width: 1, height: 1 };
    node.color = defaultCanvasColor();
    positions[name] = node;
  });
  authored.displaySettings = jsonReference('include', 'project.resources/displaySettings.json');
  writeProjectJson(
    io,
    project,
    authored,
    new Map([
      ['sales.csv', bytes],
      ['displaySettings.json', jsonBytes(display)],
    ]),
  );
}

export function buildFlowPackage(compiled: CompiledFlow): Buffer {
  if (compiled.errors.length) throw new AuthoringError();
  const formulaKeys = new Map<object, string>();
  for (const { record, key } of calculations(object(compiled.document.flow).nodes, '/flow/nodes'))
    formulaKeys.set(record, key);
  const expected = new Map(compiled.files);
  for (const [name, value] of Object.entries(compiled.document))
    expected.set(
      name,
      jsonBytes(value, (record, key, text) =>
        formulaKeys.get(record) === key ? packPrepExpression(text) : text,
      ),
    );
  const bytes = writeNativeArchive(expected),
    actual = readNativeArchive(bytes);
  for (const name of Object.keys(compiled.document))
    if (!jsonBytes(parseJson(actual.get(name)!)).equals(expected.get(name)!))
      throw new AuthoringError('SOURCE_CHANGED');
  return bytes;
}
