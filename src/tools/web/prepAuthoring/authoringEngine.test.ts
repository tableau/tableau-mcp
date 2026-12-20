import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, relative, resolve, sep } from 'node:path';

import { compileFlowJson, exportFlowJson, newFlowJson, PackageType } from './authoringCompiler.js';
import { runAuthoringEngine } from './authoringEngine.js';
import { CompactJson, parseFlowJson } from './authoringJson.js';
import { credentialKind, scopeCheck } from './credentialPolicy.js';
import type { EngineResult } from './engineClient.js';
import { Json, jsonBytes, Obj, object, parseJson } from './jsonRuntime.js';
import { metadataErrors } from './metadata.js';
import { readNativeArchive, writeNativeArchive } from './nativeArchive.js';
import { digest, MAX_FILE, ProjectIo } from './projectIo.js';
import schema from './tableau_prep_flow.schema.json';

describe('Node compact Prep authoring parity', () => {
  let workspace: string, io: ProjectIo;
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'prep-node-'));
    io = new ProjectIo(workspace);
  });
  afterEach(() => {
    const rel = relative(resolve(tmpdir()), resolve(workspace));
    if (!rel.startsWith('prep-node-') || rel.includes(sep)) throw new Error('Unowned test root.');
    rmSync(workspace, { recursive: true, force: true });
  });
  const run = (request: Record<string, unknown>): EngineResult => runAuthoringEngine(request);
  function prepare(
    format: PackageType = 'tflx',
    resources: string[] = [],
  ): { request: Record<string, unknown>; prepared: EngineResult } {
    const request = { workspace, jobId: randomUUID(), format };
    const prepared = run({ ...request, operation: 'prepare', source: { type: 'new' }, resources });
    return { request: { ...request, projectSha256: prepared.projectSha256 }, prepared };
  }
  function preview(request: Record<string, unknown>, yaml: string): EngineResult {
    return run({ ...request, operation: 'preview', previewId: randomUUID(), document: yaml });
  }
  function generate(
    request: Record<string, unknown>,
    candidate: EngineResult,
    yaml: string,
  ): EngineResult {
    return run({
      ...request,
      operation: 'generate',
      previewId: candidate.previewId,
      previewSha256: candidate.previewSha256,
      documentSha256: digest(yaml),
    });
  }
  function document(): Obj {
    const project = join(workspace, 'fixture');
    io.mkdir(project, true);
    newFlowJson(io, project, 'tflx');
    return compileFlowJson(
      io,
      project,
      io.read(join(project, 'project.json')).toString('utf8'),
      'tflx',
    ).document;
  }
  function inlineDisplay(authored: Obj, request: Record<string, unknown>): void {
    authored.displaySettings = parseJson(
      io.read(
        join(
          workspace,
          '.tableau-prep-mcp',
          String(request.jobId),
          'base/project.resources/displaySettings.json',
        ),
      ),
    );
  }
  it.each(['tfl', 'tflx'] as const)('ports new/edit/preview/exact generation for %s', (format) => {
    const { request, prepared } = prepare(format);
    const yaml = prepared.document!.replace('[Sales] * 1.1', '[Sales] * 1.2');
    expect(prepared.canvasPalette).toHaveLength(20);
    expect(prepared.canvasPalette).toContain('#86AF6A');
    expect(yaml).toContain('"$id"');
    const candidate = preview(request, yaml);
    expect(candidate.valid).toBe(true);
    const result = generate(request, candidate, yaml),
      bytes = readFileSync(join(workspace, result.path!));
    expect(digest(bytes)).toBe(candidate.previewSha256);
    expect(result.sha256).toBe(candidate.previewSha256);
    expect(result.nativeExecutionVerified).toBe(false);
    const entries = readNativeArchive(bytes),
      flow = object(parseJson(entries.get('flow')!));
    const csv = Object.values(object(flow.nodes))
      .map(object)
      .find((n) => n.nodeType === '.v1.LoadCsv')!;
    expect(csv.fields).toEqual([
      { name: 'Region', type: 'string', collation: null },
      { name: 'Sales', type: 'real', collation: null },
    ]);
    const display = object(parseJson(entries.get('displaySettings')!)),
      positions = object(object(display.flowDisplaySettings).flowNodeDisplaySettings);
    expect(Object.keys(positions).sort()).toEqual(Object.keys(object(flow.nodes)).sort());
    for (const value of Object.values(positions)) {
      const color = object(object(value).color);
      expect(color.hexCss).toMatch(/^#[0-9a-f]{6}$/i);
      const rgba = color.rgba as string[];
      expect(rgba).toHaveLength(4);
      expect(rgba.slice(0, 3).map(Number)).toEqual(
        String(color.hexCss)
          .slice(1)
          .match(/../g)!
          .map((channel) => parseInt(channel, 16)),
      );
      expect(Number(rgba[3])).toBe(1);
    }
    expect(
      Object.values(object(flow.nodes)).some((n) => object(n).expression === '[Sales] * 1.2'),
    ).toBe(true);
    expect(object(parseJson(entries.get('maestroMetadata')!)).isPackagedMaestroDocument).toBe(
      format === 'tflx',
    );
    if (format === 'tflx')
      expect(
        [...entries.values()].some((b) =>
          b.equals(Buffer.from('Region,Sales\nEast,100\nWest,200\n')),
        ),
      ).toBe(true);
  });
  it.each([
    {
      nodeType: '.v1.WriteToCsv',
      properties: { csvOutputFile: 'sales-output.csv', separator: ';' },
    },
    {
      nodeType: '.v2021_1_1.WriteToExcel',
      properties: { excelOutputFile: 'sales-output.xlsx', excelOutputSheetName: 'Results' },
    },
  ] as const)('authors and generates $nodeType output steps', ({ nodeType, properties }) => {
    const codec = new CompactJson();
    for (const format of ['tfl', 'tflx'] as const) {
      const { prepared, request } = prepare(format);
      const authored = codec.load(prepared.document!);
      const outputNode: Obj = {
        nodeType,
        baseType: 'output',
        name: 'Result',
      };
      Object.assign(outputNode, properties);
      object(object(authored.flow).nodes).output = outputNode;
      const documentText = codec.dump(authored);
      const candidate = preview(request, documentText);
      expect(candidate.valid).toBe(true);
      expect(candidate.summary?.hasFileOutputs).toBe(true);
      const generated = generate(request, candidate, documentText);
      const packed = readNativeArchive(io.read(join(workspace, generated.path!)));
      const output = Object.values(object(object(parseJson(packed.get('flow')!)).nodes))
        .map(object)
        .find((node) => node.nodeType === nodeType);
      expect(output).toMatchObject(properties);
    }
  });
  it('rejects a multi-character CSV output separator', () => {
    const { prepared, request } = prepare('tfl');
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    object(object(authored.flow).nodes).output = {
      nodeType: '.v1.WriteToCsv',
      baseType: 'output',
      name: 'Result',
      csvOutputFile: 'sales-output.csv',
      separator: ';;',
    };
    const result = preview({ ...request, responseFormat: 'compact' }, codec.dump(authored));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toMatchObject([
      { code: 'SCHEMA_VALUE', path: '/flow/nodes/output/separator' },
    ]);
  });
  it('returns opt-in static performance findings without changing preview validity', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    object(object(object(authored.flow).nodes).calculate).expression = 'TRIM(TRIM([Region]))';
    const document = codec.dump(authored);
    const baseline = preview(request, document);
    expect(baseline).toMatchObject({ valid: true });
    expect(baseline.performance).toBeUndefined();

    const analyzed = preview({ ...request, includePerformance: true }, document);
    expect(analyzed).toMatchObject({
      valid: true,
      performance: {
        status: 'completed',
        findings: [
          {
            source: 'performance',
            code: 'PREP_PERF_REPEATED_TRIM',
            path: '/flow/nodes/calculate/expression',
          },
        ],
      },
    });
    expect(analyzed.errorCount).toBeUndefined();
    expect(analyzed.previewSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('preserves input-union date criteria in TFL and checks packaged CSV input unions', () => {
    const codec = new CompactJson();
    const filters: Obj[] = [
      {
        filterType: 'Regex',
        filterInclusivity: 'Inclusive',
        attribute: 'FileName',
        pattern: 'sales*',
      },
      {
        filterType: 'Simple',
        filterInclusivity: 'Inclusive',
        attribute: 'DateModified',
        operator: 'GreaterEqual',
        operand: Date.UTC(2026, 10, 18),
        unit: null,
      },
    ];
    for (const format of ['tfl', 'tflx'] as const) {
      const { prepared, request } = prepare(format);
      const authored = codec.load(prepared.document!);
      const input = object(object(object(authored.flow).nodes).input);
      const attributes: Obj = { class: 'textscan', filename: 'sales.csv' };
      Object.assign(input, {
        nodeType: '.v2022_2_1.LoadCsvInputUnion',
        includeSubDirectory: false,
        inputFileFilters: filters,
        generatedInputs: [
          {
            inputUnionInputType: '.FileInputUnionInput',
            filePath: 'sales.csv',
            inputNode: { nodeType: '.v2022_4_1.LoadCsv', connectionAttributes: attributes },
          },
        ],
      });
      const verify = (): EngineResult =>
        preview({ ...request, responseFormat: 'compact' }, codec.dump(authored));
      if (format === 'tfl') {
        const valid = verify();
        expect(valid.valid).toBe(true);
        const generated = generate(request, valid, codec.dump(authored));
        const packed = readNativeArchive(io.read(join(workspace, generated.path!)));
        const compiledInput = Object.values(object(object(parseJson(packed.get('flow')!)).nodes))
          .map(object)
          .find(({ nodeType }) => nodeType === '.v2022_2_1.LoadCsvInputUnion');
        expect(compiledInput?.inputFileFilters).toEqual(filters);
        continue;
      }
      const incompatible = verify();
      expect(incompatible).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [
          {
            code: 'INPUT_UNION_PACKAGE_DATE_FILTER',
            path: '/flow/nodes/input/inputFileFilters/1/attribute',
          },
        ],
      });
      expect(incompatible.previewId).toBeUndefined();
      input.inputFileFilters = filters.slice(0, 1);
      expect(verify().valid).toBe(true);
      input.inputFileFilters = [
        { filterType: 'Simple', attribute: 'Size', operator: 'GreaterEqual', operand: '1024' },
      ];
      expect(verify()).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [
          { code: 'SCHEMA_TYPE', path: '/flow/nodes/input/inputFileFilters/0/operand' },
        ],
      });
      input.inputFileFilters = filters.slice(0, 1);
      attributes.filename = 'missing.csv';
      expect(verify()).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [
          {
            code: 'RESOURCE_UNAVAILABLE',
            path: '/flow/nodes/input/generatedInputs/0/inputNode/connectionAttributes/filename',
          },
        ],
      });
    }
  });
  it('rejects an absent worksheet in a packaged Excel input union', () => {
    // The archive contains xl/workbook.xml with one sheet named North & South.
    const book =
      'UEsDBBQAAAAIAICteV2mKf94dgAAAIkAAAAPAAAAeGwvd29ya2Jvb2sueG1sNI0xDsIwDAC/EmVgrCsGBkjzBBZeYKghqHEc2a7o85EQnU46nXTpI7rcRZawcW02xeLezwD2KMRog3Rq' +
      'G9enKKPbIPoC60o4WyFyrnAcxxMwvlvM6efsz9CQaYpXUS/hgNwv4Sarlwg5wV7Cvs9fAAAA//8DAFBLAQIUABQAAAAIAICteV2mKf94dgAAAIkAAAAPAAAAAAAAAAAAAAAAAAAAAAB4bC' +
      '93b3JrYm9vay54bWxQSwUGAAAAAAEAAQA9AAAAowAAAAAA';
    io.write(join(workspace, 'Book.xlsx'), Buffer.from(book, 'base64'));
    const { prepared, request } = prepare('tflx', ['Book.xlsx']);
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const graph = object(authored.flow);
    const connection = object(object(graph.connections).csv);
    connection.connectionAttributes = { class: 'excel-direct', filename: 'Book.xlsx' };
    authored.files = [
      { entry: ['Data', codec.ref('id', 'csv'), 'Book.xlsx'], source: 'user-resources/Book.xlsx' },
    ];
    const input = object(object(graph.nodes).input);
    const relation: Obj = { type: 'table', table: "['North & South$']" };
    Object.assign(input, {
      nodeType: '.v2022_2_1.LoadExcelInputUnion',
      generatedInputs: [
        {
          inputUnionInputType: '.ExcelInputUnionInput',
          filePath: 'Book.xlsx',
          tableName: 'North & South',
          inputNode: {
            nodeType: '.v2022_4_1.LoadExcel',
            relation,
            connectionAttributes: { class: 'excel-direct', filename: 'Book.xlsx' },
          },
        },
      ],
    });
    const verify = (): EngineResult =>
      preview({ ...request, responseFormat: 'compact' }, codec.dump(authored));
    expect(verify().valid).toBe(true);
    relation.table = "['north & south$']";
    expect(verify().valid).toBe(true);
    relation.table = "['Removed$']";
    const missing = verify();
    expect(missing).toMatchObject({
      valid: false,
      errorCount: 1,
      diagnostics: [
        {
          code: 'EXCEL_UNION_SHEET_MISSING',
          path: '/flow/nodes/input/generatedInputs/0/inputNode/relation/table',
        },
      ],
    });
    expect(missing.previewId).toBeUndefined();
  });
  it('round-trips Cloud CSV fields:null through local prepare, preview and generation', () => {
    const doc = document(),
      nodes = object(object(doc.flow).nodes),
      csv = Object.values(nodes)
        .map(object)
        .find((node) => node.nodeType === '.v1.LoadCsv')!;
    expect(csv).toBeDefined();
    csv.fields = null;
    const entries = new Map(Object.entries(doc).map(([key, value]) => [key, jsonBytes(value)])),
      source = writeNativeArchive(entries);
    writeFileSync(join(workspace, 'cloud.tflx'), source);
    const request = { workspace, jobId: randomUUID(), format: 'tflx' },
      prepared = run({
        ...request,
        operation: 'prepare',
        source: { type: 'local', path: 'cloud.tflx' },
      }),
      bound = { ...request, projectSha256: prepared.projectSha256 },
      yaml = prepared.document!.replace('[Sales] * 1.1', '[Sales] * 1.75'),
      candidate = preview(bound, yaml);
    expect(candidate.valid).toBe(true);
    const result = generate(bound, candidate, yaml),
      generated = readNativeArchive(readFileSync(join(workspace, result.path!))),
      flow = object(parseJson(generated.get('flow')!));
    expect(object(object(flow.nodes)[String(csv.id)]).fields).toBe(null);
    expect(readFileSync(join(workspace, 'cloud.tflx'))).toEqual(source);
    expect(metadataErrors(doc)).toEqual([]);
    for (const invalid of [true, 42, 'unknown', { Sales: 42 }, [42]]) {
      csv.fields = invalid;
      expect(metadataErrors(doc).length).toBeGreaterThan(0);
      expect(csv.fields).toEqual(invalid);
    }
  });
  it('preserves strict models and changes only the edited field', () => {
    const original = document(),
      bytes = jsonBytes(original),
      copied = parseJson(bytes);
    expect(metadataErrors(original)).toEqual([]);
    expect(jsonBytes(copied)).toEqual(bytes);
    const calculation = Object.values(object(object(original.flow).nodes))
      .map(object)
      .find((n) => typeof n.expression === 'string')!;
    calculation.expression = '[Sales] * 1.3';
    expect(metadataErrors(original)).toEqual([]);
    calculation.expression = 123;
    expect(metadataErrors(original).length).toBeGreaterThan(0);
  });
  it('preserves unmodified imported formulas and validates changed formulas at the same location', () => {
    const original = document();
    const node = Object.values(object(object(original.flow).nodes))
      .map(object)
      .find((candidate) => candidate.nodeType === '.v1.AddColumn')!;
    node.expression = 'LEGACY_FUNCTION([Sales])';
    const source = writeNativeArchive(
      new Map(Object.entries(original).map(([key, value]) => [key, jsonBytes(value)])),
    );
    const base = { workspace, jobId: randomUUID(), format: 'tflx' };
    const prepared = run({
      ...base,
      operation: 'prepare',
      source: { type: 'download', base64: source.toString('base64') },
    });
    const request = { ...base, projectSha256: prepared.projectSha256 };
    const originalYaml = prepared.document!;
    expect(preview(request, originalYaml).valid).toBe(true);
    const invalid = preview(
      request,
      originalYaml.replace('LEGACY_FUNCTION([Sales])', 'ROUND([Sales],, 2)'),
    );
    expect(invalid.valid).toBe(false);
    expect(invalid.calculationDiagnostics).toMatchObject([{ code: 'PREP_CALC_SYNTAX' }]);
    expect(
      preview(request, originalYaml.replace('LEGACY_FUNCTION([Sales])', 'ROUND([Sales], 2)')).valid,
    ).toBe(true);
  });
  it('blocks removal of a used parameter in an imported formula and published output name', () => {
    const original = document();
    const flow = object(original.flow);
    const nodes = Object.values(object(flow.nodes)).map(object);
    const calculation = nodes.find((node) => node.nodeType === '.v1.AddColumn')!;
    const output = nodes.find((node) => node.baseType === 'output')!;
    const id = randomUUID();
    const alreadyMissing = randomUUID();
    flow.parameters = { parameters: { [id]: { id, name: 'Threshold' } } };
    calculation.expression = `[Parameters.${id}] + [Parameters.${id}] + [Parameters.${alreadyMissing}]`;
    Object.assign(output, {
      nodeType: '.v1.PublishExtract',
      datasourceName: `Data <Parameters.${id}> <Parameters.${id}> <Parameters.${alreadyMissing}>`,
    });
    const source = writeNativeArchive(
      new Map(Object.entries(original).map(([key, value]) => [key, jsonBytes(value)])),
    );
    const base = { workspace, jobId: randomUUID(), format: 'tflx' };
    const prepared = run({
      ...base,
      operation: 'prepare',
      source: { type: 'download', base64: source.toString('base64') },
    });
    expect(prepared.valid).toBe(true);
    const request = { ...base, projectSha256: prepared.projectSha256, responseFormat: 'compact' };
    expect(preview(request, prepared.document!).valid).toBe(true);
    const codec = new CompactJson();
    const edited = codec.load(prepared.document!);
    const declarations = object(object(object(edited.flow).parameters).parameters);
    const definition = Object.entries(declarations).find(
      ([, value]) => object(value).name === 'Threshold',
    );
    expect(definition).toBeDefined();
    delete declarations[definition![0]];
    const yaml = codec.dump(edited);
    const invalid = preview(request, yaml);
    expect(invalid).toMatchObject({
      valid: false,
      errorCount: 2,
      diagnostics: [
        {
          source: 'schema',
          code: 'PREP_OUTPUT_PARAMETER',
          path: expect.stringMatching(/^\/flow\/nodes\/[^/]+\/datasourceName$/),
          message: `Unknown parameter ${id}.`,
        },
        {
          source: 'expression',
          code: 'PREP_CALC_PARAMETER',
          path: expect.stringMatching(/^\/flow\/nodes\/[^/]+\/expression$/),
          message: `Unknown parameter ${id}.`,
        },
      ],
    });
    expect(invalid.previewId).toBeUndefined();
    expect(invalid.previewSha256).toBeUndefined();
    expect(preview({ ...request, responseFormat: undefined }, yaml).errors).toEqual([
      `PREP_OUTPUT_PARAMETER: Unknown parameter ${id}.`,
      `PREP_CALC_PARAMETER: Unknown parameter ${id}.`,
    ]);
  });

  it('checks calculations saved inside type changes and allows standard conversions', () => {
    const { request, prepared } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const convert = object(object(object(authored.flow).nodes).calculate);
    const localized = { type: 'date', calc: 'DATE(DATEPARSE("dd/MM/yyyy", [Order/Date~Raw]))' };
    convert.nodeType = '.v1.ChangeColumnType';
    delete convert.expression;
    delete convert.columnName;
    convert.fields = { 'Order/Date~Raw': localized, Region: { type: 'string', calc: null } };

    const parameters = { ...request, responseFormat: 'compact' };
    expect(preview(parameters, codec.dump(authored)).valid).toBe(true);

    localized.calc = 'DATE(DATEPARSE("dd/MM/yyyy",, [Order/Date~Raw]))';
    const invalid = preview(parameters, codec.dump(authored));
    expect(invalid.valid).toBe(false);
    expect(invalid.previewId).toBeUndefined();
    expect(invalid.diagnostics).toMatchObject([
      {
        source: 'expression',
        code: 'PREP_CALC_SYNTAX',
        path: '/flow/nodes/calculate/fields/Order~1Date~0Raw/calc',
      },
    ]);
  });
  it.each(['tfl', 'tflx'] as const)(
    'checks the type after an explicit conversion before generating %s',
    (format) => {
      const { prepared, request } = prepare(format);
      const codec = new CompactJson();
      const authored = codec.load(prepared.document!);
      const node = object(object(object(authored.flow).nodes).calculate);
      const actions: Obj[] = [
        { nodeType: '.v1.ChangeColumnType', fields: { Sales: { type: 'string', calc: null } } },
        { nodeType: '.v1.RenameColumn', columnName: 'Sales', rename: 'Amount' },
        { nodeType: '.v1.AddColumn', columnName: 'Result', expression: 'ROUND([Amount], 2)' },
        { nodeType: '.v1.FilterOperation', filterExpression: '[Amount]' },
      ];
      const annotations = actions.map((annotationNode, index) => ({
        namespace: 'Default',
        annotationNode: {
          ...annotationNode,
          name: `Action ${index}`,
          id: codec.ref('id', `action-${index}`),
          baseType: 'transform',
          nextNodes: [],
        },
      }));
      Object.assign(node, {
        nodeType: '.v2018_2_3.SuperTransform',
        baseType: 'superNode',
        actionNode: null,
        beforeActionAnnotations: annotations,
        afterActionAnnotations: [],
      });
      delete node.columnName;
      delete node.expression;
      const options = { ...request, responseFormat: 'compact' };
      const invalid = preview(options, codec.dump(authored));
      expect(invalid).toMatchObject({
        valid: false,
        errorCount: 2,
        diagnostics: [
          {
            code: 'PREP_CALC_TYPE',
            path: '/flow/nodes/calculate/beforeActionAnnotations/2/annotationNode/expression',
            message: 'ROUND argument 1 expects number. Received string.',
          },
          {
            code: 'PREP_CALC_TYPE',
            path: '/flow/nodes/calculate/beforeActionAnnotations/3/annotationNode/filterExpression',
            message: 'Expected a boolean expression here.',
          },
        ],
      });
      expect(invalid.previewId).toBeUndefined();
      object(annotations[2].annotationNode).expression = 'ROUND(FLOAT([Amount]), 2)';
      object(annotations[3].annotationNode).filterExpression = '[Amount] <> "0"';
      const yaml = codec.dump(authored);
      const valid = preview(options, yaml);
      expect(valid.valid).toBe(true);
      const generated = generate(options, valid, yaml);
      expect(digest(io.read(join(workspace, generated.path!)))).toBe(valid.previewSha256);
    },
  );
  it('saves brace calculations in the form Prep expects and previews a reimport without changing it', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const calculate = object(object(object(authored.flow).nodes).calculate);
    const expression = '{ORDERBY [Sales] ASC: RANK()}';
    calculate.expression = expression;
    const yaml = codec.dump(authored);
    const candidate = preview(request, yaml);
    const generated = generate(request, candidate, yaml);
    const bytes = readFileSync(join(workspace, generated.path!));
    const saved = object(parseJson(readNativeArchive(bytes).get('flow')!));
    expect(
      Object.values(object(saved.nodes))
        .map(object)
        .find((node) => node.columnName === calculate.columnName)?.expression,
    ).toBe('{' + expression + '}');

    const imported = {
      ...request,
      jobId: randomUUID(),
      operation: 'prepare',
      source: { type: 'download', base64: bytes.toString('base64') },
    };
    const reimport = run(imported);
    const repreview = preview(
      { ...imported, projectSha256: reimport.projectSha256 },
      reimport.document!,
    );
    expect(repreview.valid).toBe(true);
    expect(repreview.previewSha256).toBe(candidate.previewSha256);
  });
  it('validates Cloud input nodes with a logical connection that references a physical file', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const flow = object(authored.flow);
    const input = object(object(flow.nodes).input);
    const logical = codec.ref('id', 'logical');
    const base = input.connectionId;
    input.nodeType = '.v2022_4_1.LoadCsv';
    input.connectionId = logical;
    const connection = {
      id: logical,
      connectionType: '.QueryDataConnection',
      baseConnectionId: base,
    };
    flow.dataConnections = { logical: connection };
    flow.dataConnectionIds = [logical];
    const requirementsJson = JSON.stringify({
      local: {
        assert: 'connection',
        step: { id: 'input' },
        target: 'base',
        checks: [{ path: '/connectionAttributes/filename', op: 'equals', value: 'sales.csv' }],
      },
    });
    expect(preview({ ...request, requirementsJson }, codec.dump(authored)).valid).toBe(true);
    connection.baseConnectionId = codec.ref('id', 'missing');
    const result = preview({ ...request, responseFormat: 'compact' }, codec.dump(authored));
    expect(result.diagnostics).toMatchObject([
      { code: 'CONNECTION_REFERENCE', path: '/flow/dataConnections/logical/baseConnectionId' },
    ]);
  });
  it('checks input sampling metadata before releasing a preview for generation', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const input = object(object(object(authored.flow).nodes).input);
    const settings = {
      debugModeRowLimit: 90,
      randomSampling: false,
      samplingType: 'StratifiedSampling',
      groupByFields: [{ name: 'Region', type: 'string' }],
    };
    input.nodeType = '.v2022_4_1.LoadCsv';
    Object.assign(input, settings);
    const parameters = { ...request, responseFormat: 'compact' };
    expect(preview(parameters, codec.dump(authored)).valid).toBe(true);

    const invalidSettings = [
      { field: 'debugModeRowLimit', value: '90', path: 'debugModeRowLimit' },
      { field: 'randomSampling', value: 'false', path: 'randomSampling' },
      { field: 'samplingType', value: true, path: 'samplingType' },
      { field: 'groupByFields', value: ['Region'], path: 'groupByFields/0' },
    ];
    for (const { field, value, path } of invalidSettings) {
      Object.assign(input, settings, { [field]: value });
      const result = preview(parameters, codec.dump(authored));
      expect(result).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [{ code: 'SCHEMA_TYPE', path: '/flow/nodes/input/' + path }],
      });
      expect(result.previewId).toBeUndefined();
    }
  });
  it('blocks a mixed CSV graph that silently drops legacy filters on Cloud', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const flow = object(authored.flow);
    const nodes = object(flow.nodes);
    const legacy = object(nodes.input);
    legacy.filters = [{ filterName: 'Keep positive sales', filterExpression: '[Sales] > 0' }];
    expect(preview({ ...request, target: 'cloud' }, codec.dump(authored)).valid).toBe(true);

    inlineDisplay(authored, request);
    const modern = codec.ref('id', 'modern');
    const logical = codec.ref('id', 'logical');
    nodes.modern = {
      ...legacy,
      nodeType: '.v2022_4_1.LoadCsv',
      id: modern,
      connectionId: logical,
      filters: [],
      nextNodes: [],
    };
    const display = object(object(authored.displaySettings).flowDisplaySettings);
    const nodeDisplay = object(display.flowNodeDisplaySettings);
    nodeDisplay.modern = { ...object(nodeDisplay.input) };
    flow.majorVersion = 1;
    flow.minorVersion = 9;
    flow.dataConnections = {
      logical: {
        id: logical,
        connectionType: '.QueryDataConnection',
        baseConnectionId: legacy.connectionId,
      },
    };
    flow.dataConnectionIds = [logical];
    const yaml = codec.dump(authored);
    const mixed = preview({ ...request, target: 'cloud', responseFormat: 'compact' }, yaml);
    expect(mixed).toMatchObject({
      valid: false,
      errorCount: 1,
      diagnostics: [{ code: 'CLOUD_INPUT_FILTER_FORMAT', path: '/flow/nodes/input/filters' }],
    });
    expect(mixed.previewId).toBeUndefined();
    expect(preview({ ...request, target: 'builder' }, yaml).valid).toBe(true);
  });
  it('rejects blank wildcard text in a Cloud cleaning annotation', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const node = object(object(object(authored.flow).nodes).calculate);
    const wildcard: Obj = {
      nodeType: '.v2018_2_1.RichWildcardFilter',
      id: codec.ref('id', 'wildcard'),
      name: 'Match region',
      baseType: 'transform',
      nextNodes: [],
      serialize: false,
      description: null,
      columnName: 'Region',
      fieldId: 'Region',
      excludeMatchingValues: false,
      filterType: 4,
      text: '',
    };
    Object.assign(node, {
      nodeType: '.v2018_2_3.SuperTransform',
      baseType: 'superNode',
      beforeActionAnnotations: [{ namespace: 'Default', annotationNode: wildcard }],
      afterActionAnnotations: [],
      actionNode: null,
    });
    delete node.expression;
    delete node.columnName;
    const options = { ...request, target: 'cloud', responseFormat: 'compact' };
    for (const text of ['', ' ', '   ']) {
      wildcard.text = text;
      const result = preview(options, codec.dump(authored));
      expect(result).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [
          {
            source: 'schema',
            code: 'CLOUD_WILDCARD_BLANK',
            path: '/flow/nodes/calculate/beforeActionAnnotations/0/annotationNode/text',
          },
        ],
      });
      expect(result.previewSha256).toBeUndefined();
    }
    expect(preview({ ...options, target: 'builder' }, codec.dump(authored)).valid).toBe(true);
    wildcard.text = ' East ';
    expect(preview(options, codec.dump(authored)).valid).toBe(true);
  });

  it('rejects Cloud join expressions that reference several fields in one operand', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const node = object(object(object(authored.flow).nodes).calculate);
    delete node.columnName;
    delete node.expression;
    const actionNode: Obj = {
      id: codec.ref('id', 'join-operation'),
      name: 'Join sales',
      baseType: 'transform',
      nodeType: '.v1.SimpleJoin',
      nextNodes: [],
      joinType: 'inner',
      conditions: [
        {
          leftExpression: 'INT([FactorText]) * [Step] + 1',
          rightExpression: '[RightKey]',
          comparator: '<=',
        },
      ],
    };
    Object.assign(node, {
      baseType: 'superNode',
      nodeType: '.v2018_2_3.SuperJoin',
      actionNode,
      beforeActionAnnotations: [],
      afterActionAnnotations: [],
    });
    const options = { ...request, target: 'cloud', responseFormat: 'compact' };
    expect(preview(options, codec.dump(authored))).toMatchObject({
      valid: false,
      errorCount: 1,
      diagnostics: [
        {
          source: 'schema',
          code: 'CLOUD_JOIN_MULTIPLE_FIELDS',
          path: '/flow/nodes/calculate/actionNode/conditions/0/leftExpression',
        },
      ],
    });
    expect(preview({ ...options, target: 'builder' }, codec.dump(authored)).valid).toBe(true);

    actionNode.conditions = [
      {
        leftExpression: '[FactorText] + ABS([FactorText])',
        rightExpression: '[RightKey]',
        comparator: '<=',
      },
    ];
    expect(preview(options, codec.dump(authored)).valid).toBe(true);
  });

  it('rejects the Cloud-verified explicit EPSG:4326 reference in MAKEPOINT', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const node = object(object(object(authored.flow).nodes).calculate);
    const options = { ...request, target: 'cloud', responseFormat: 'compact' };
    node.expression = 'MAKEPOINT(0, 0, 4326)';
    expect(preview(options, codec.dump(authored))).toMatchObject({
      valid: false,
      errorCount: 1,
      diagnostics: [
        {
          source: 'schema',
          code: 'CLOUD_MAKEPOINT_SRID',
          path: '/flow/nodes/calculate/expression',
        },
      ],
    });
    expect(preview({ ...options, target: 'builder' }, codec.dump(authored)).valid).toBe(true);

    node.expression = 'MAKEPOINT(0, 0)';
    expect(preview(options, codec.dump(authored)).valid).toBe(true);
    node.expression = 'MAKEPOINT(0, 0, 4327)';
    expect(preview(options, codec.dump(authored)).valid).toBe(true);
  });

  it('rejects the Cloud-verified unsupported CSV converter encoding', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const input = object(object(object(authored.flow).nodes).input);
    const options = { ...request, target: 'cloud', responseFormat: 'compact' };
    input.charSet = 'ibm-1388_P103-2001';
    expect(preview(options, codec.dump(authored))).toMatchObject({
      valid: false,
      errorCount: 1,
      diagnostics: [
        {
          source: 'schema',
          code: 'CLOUD_CSV_ENCODING',
          path: '/flow/nodes/input/charSet',
        },
      ],
    });
    expect(preview({ ...options, target: 'builder' }, codec.dump(authored)).valid).toBe(true);

    input.charSet = 'UTF-8';
    expect(preview(options, codec.dump(authored)).valid).toBe(true);
  });

  it('writes the published-input node kind first regardless of YAML order', () => {
    const { prepared, request } = prepare('tfl');
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const nodes = object(object(authored.flow).nodes);
    const input = object(nodes.input);
    const trailingType: Obj = { ...input };
    delete trailingType.nodeType;
    trailingType.nodeType = '.v2019_3_1.LoadSqlProxy';
    nodes.input = trailingType;
    const yaml = codec.dump(authored);
    const ready = preview(request, yaml);
    expect(ready.valid).toBe(true);
    const generated = generate(request, ready, yaml);
    const archive = readNativeArchive(readFileSync(join(workspace, generated.path!)));
    const graph = object(parseJson(archive.get('flow')!));
    const source = Object.values(object(graph.nodes))
      .map(object)
      .find((node) => node.nodeType === '.v2019_3_1.LoadSqlProxy')!;
    expect(Object.keys(source)[0]).toBe('nodeType');
    expect(source.fields).toEqual(input.fields);
    expect(source.connectionId).toBeDefined();
  });
  it('validates the saved Excel header and data start order with and without Data Interpreter', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const document = codec.load(prepared.document!);
    const flow = object(document.flow);
    const excel = object(object(flow.nodes).input);
    const logical = codec.ref('id', 'excel-query');
    const physical = object(Object.values(object(flow.connections))[0]);
    const connection = {
      id: logical,
      connectionType: '.QueryDataConnection',
      baseConnectionId: excel.connectionId,
      modifiedConnectionAttributes: { 'row-locator': 'h3d5' },
    };
    excel.nodeType = '.v2022_4_1.LoadExcel';
    excel.connectionId = logical;
    excel.connectionAttributes = { 'row-locator': 'h3d5' };
    flow.dataConnections = { 'excel-query': connection };
    flow.dataConnectionIds = [logical];
    const verify = (): ReturnType<typeof preview> =>
      preview({ ...request, responseFormat: 'compact' }, codec.dump(document));

    expect(verify().valid).toBe(true);
    object(excel.connectionAttributes)['row-locator'] = 'h3d3';
    connection.modifiedConnectionAttributes['row-locator'] = 'h3d3';
    expect(verify()).toMatchObject({
      valid: false,
      diagnostics: [
        {
          source: 'schema',
          code: 'EXCEL_ROW_LOCATOR',
          path: '/flow/nodes/input/connectionAttributes/row-locator',
        },
      ],
    });
    object(excel.connectionAttributes)['row-locator'] = 'h3d5';
    connection.modifiedConnectionAttributes['row-locator'] = 'h3d2';
    expect(verify()).toMatchObject({
      valid: false,
      diagnostics: [
        {
          source: 'schema',
          code: 'EXCEL_ROW_LOCATOR',
          path: '/flow/dataConnections/excel-query/modifiedConnectionAttributes/row-locator',
        },
      ],
    });
    object(physical.connectionAttributes).cleaning = 'yes';
    expect(verify().valid).toBe(true);
  });
  it('rejects an empty native join with one diagnostic at the conditions', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const node = object(object(object(authored.flow).nodes).calculate);
    delete node.columnName;
    delete node.expression;
    const actionNode: Obj = {
      id: codec.ref('id', 'join-operation'),
      name: 'Join sales',
      baseType: 'transform',
      nodeType: '.v1.SimpleJoin',
      nextNodes: [],
      joinType: 'inner',
      conditions: [],
    };
    Object.assign(node, {
      baseType: 'superNode',
      nodeType: '.v2018_2_3.SuperJoin',
      actionNode,
      beforeActionAnnotations: [],
      afterActionAnnotations: [],
    });
    const requirements = JSON.stringify({
      join: { assert: 'join', step: { id: 'calculate' }, keys: [['Customer', 'Buyer']] },
    });
    const verify = (requirementsJson?: string): EngineResult =>
      preview({ ...request, responseFormat: 'compact', requirementsJson }, codec.dump(authored));
    for (const bound of [undefined, requirements]) {
      const result = verify(bound);
      expect(result).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [
          {
            source: 'schema',
            code: 'JOIN_CONDITION_REQUIRED',
            path: '/flow/nodes/calculate/actionNode/conditions',
          },
        ],
      });
      expect(result.previewId).toBeUndefined();
    }

    actionNode.conditions = [
      { leftExpression: '[Customer]', rightExpression: '[Buyer]', comparator: '==' },
    ];
    expect(verify(requirements).valid).toBe(true);
  });

  it('reports a known rename collision once, even when the same name is in a requirement', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const nodes = object(object(authored.flow).nodes);
    const input = object(nodes.input);
    input.fields = [
      { name: 'RawLabel', type: 'string' },
      { name: 'Tail', type: 'string' },
    ];
    const rename = object(nodes.calculate);
    delete rename.expression;
    Object.assign(rename, { nodeType: '.v1.RenameColumn', columnName: 'RawLabel', rename: 'Tail' });

    const next = (target: string): Obj[] => [
      { nextNodeId: codec.ref('id', target), namespace: 'Default', nextNamespace: 'Default' },
    ];
    inlineDisplay(authored, request);
    const settings = object(object(authored.displaySettings).flowDisplaySettings);
    const styles = object(settings.flowNodeDisplaySettings);
    const style = object(styles.calculate);
    input.nextNodes = next('filter-0');
    for (let i = 0; i < 30; i++) {
      const id = `filter-${i}`;
      nodes[id] = {
        id: codec.ref('id', id),
        name: id,
        baseType: 'transform',
        nodeType: '.v1.FilterOperation',
        filterExpression: 'TRUE',
        nextNodes: next(i === 29 ? 'calculate' : `filter-${i + 1}`),
      };
      styles[id] = { ...style };
    }
    const bound = JSON.stringify({
      rename: {
        assert: 'node',
        step: { id: 'calculate' },
        checks: [{ path: '/rename', op: 'equals', value: 'Unique' }],
      },
    });
    const verify = (requirementsJson?: string): EngineResult =>
      preview({ ...request, responseFormat: 'compact', requirementsJson }, codec.dump(authored));

    for (const requirementsJson of [undefined, bound]) {
      const result = verify(requirementsJson);
      expect(result).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [
          { source: 'schema', code: 'DUPLICATE_FIELD_NAME', path: '/flow/nodes/calculate/rename' },
        ],
      });
      expect(result.previewId).toBeUndefined();
    }

    rename.rename = 'tail';
    expect(verify().valid).toBe(true);
    rename.rename = 'Tail';
    const last = object(nodes['filter-29']);
    delete last.filterExpression;
    Object.assign(last, { nodeType: '.v1.RemoveColumns', columnNames: ['Tail'] });
    expect(verify().valid).toBe(true);
  });

  it('checks the resulting column names after applying a native bulk rename', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const nodes = object(object(authored.flow).nodes);
    const input = object(nodes.input);
    input.fields = ['RawLabel', 'Tail', 'Xab', 'aXb', 'Sales', 'Q_Sales'].map((name) => ({
      name,
      type: 'string',
    }));
    const step = object(nodes.calculate);
    delete step.expression;
    delete step.columnName;
    const all = { type: 'containsBasedColumnsSelection', columnNameSubStr: '' };
    const selection: Obj = { selectionRule: all, includedColumns: [], exemptedColumns: [] };
    const rename: Obj = {
      id: codec.ref('id', 'bulk-rename-action'),
      name: 'Rename fields',
      nodeType: '.v2021_2_1.BulkRenameColumns',
      baseType: 'transform',
      nextNodes: [],
      columnsSelection: selection,
    };
    Object.assign(step, {
      nodeType: '.v2018_2_3.SuperTransform',
      baseType: 'superNode',
      actionNode: null,
      beforeActionAnnotations: [{ namespace: 'Default', annotationNode: rename }],
      afterActionAnnotations: [],
    });
    const operationPath = '/beforeActionAnnotations/0/annotationNode/columnsOperation';
    const replace = (existingSubString: string, newSubString: string): Obj => ({
      type: 'replaceColumnAllSubStringOperation',
      existingSubString,
      newSubString,
    });
    const verify = (requirementsJson?: string): EngineResult =>
      preview({ ...request, responseFormat: 'compact', requirementsJson }, codec.dump(authored));
    const expectNameError = (code: string, requirementsJson?: string): void => {
      const result = verify(requirementsJson);
      expect(result).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [{ source: 'schema', code, path: '/flow/nodes/calculate' + operationPath }],
      });
      expect(result.previewId).toBeUndefined();
    };

    rename.columnsOperation = replace('RawLabel', 'Tail');
    const bound = JSON.stringify({
      rename: {
        assert: 'node',
        step: { id: 'calculate' },
        checks: [{ path: operationPath, op: 'equals', value: replace('RawLabel', 'Unique') }],
      },
    });
    expectNameError('DUPLICATE_FIELD_NAME', bound);
    rename.columnsOperation = replace('RawLabel', '　');
    expectNameError('EMPTY_FIELD_NAME', bound);

    rename.columnsOperation = replace('X', '');
    expectNameError('DUPLICATE_FIELD_NAME');
    selection.exemptedColumns = ['aXb'];
    expect(verify().valid).toBe(true);
    selection.exemptedColumns = [];

    rename.columnsOperation = { type: 'addColumnPrefixOperation', columnNamePrefix: 'Q_' };
    selection.includedColumns = ['Sales'];
    expectNameError('DUPLICATE_FIELD_NAME');
    selection.includedColumns = ['Sales', 'Q_Sales'];
    expect(verify().valid).toBe(true);
    selection.includedColumns = [];
    rename.columnsOperation = replace('RawLabel', 'tail');
    expect(verify().valid).toBe(true);
  });

  it('rejects missing merge sources only when the branch excludes them and tracks the result', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const nodes = object(object(authored.flow).nodes);
    const input = object(nodes.input);
    const fields = ['FieldA', 'FieldB', 'Untouched', 'Excluded'].map((name) => ({
      name,
      type: 'string',
    }));
    input.fields = fields;
    const step = object(nodes.calculate);
    delete step.columnName;
    delete step.expression;

    const annotation = (
      id: string,
      type: string,
      options: Obj,
    ): { namespace: string; annotationNode: Obj } => ({
      namespace: 'Default',
      annotationNode: {
        id: codec.ref('id', id),
        name: id,
        nodeType: `.v1.${type}`,
        baseType: 'transform',
        nextNodes: [],
        ...options,
      },
    });
    const keep = annotation('keep-fields', 'KeepOnlyColumns', {
      columnNames: ['FieldA', 'FieldB', 'Untouched'],
    });
    const merge = annotation('merge-fields', 'MergeColumns', {
      mergedColumnName: 'Merged',
      mergeColumnsList: ['FieldA', 'FieldB'],
    });
    Object.assign(step, {
      nodeType: '.v2018_2_3.SuperTransform',
      baseType: 'superNode',
      actionNode: null,
      beforeActionAnnotations: [keep, merge],
      afterActionAnnotations: [],
    });
    const mergePath = '/beforeActionAnnotations/1/annotationNode/mergeColumnsList';
    const bound = JSON.stringify({
      merge: {
        assert: 'node',
        step: { id: 'calculate' },
        checks: [{ path: mergePath, op: 'equals', value: ['FieldA', 'FieldB'] }],
      },
    });
    const verify = (requirementsJson?: string): EngineResult =>
      preview({ ...request, responseFormat: 'compact', requirementsJson }, codec.dump(authored));
    const expectMergeIssue = (code: string): void => {
      for (const requirementsJson of [undefined, bound]) {
        const result = verify(requirementsJson);
        expect(result).toMatchObject({
          valid: false,
          errorCount: 1,
          diagnostics: [{ source: 'schema', code, path: '/flow/nodes/calculate' + mergePath }],
        });
        expect(result.previewId).toBeUndefined();
      }
    };

    merge.annotationNode.mergeColumnsList = [];
    expectMergeIssue('MERGE_SOURCES_REQUIRED');
    merge.annotationNode.mergeColumnsList = ['FieldA', 'Excluded'];
    expectMergeIssue('MERGE_SOURCE_MISSING');
    input.fields = null;
    expectMergeIssue('MERGE_SOURCE_MISSING');

    input.fields = fields;
    merge.annotationNode.mergeColumnsList = ['FieldA', 'FieldB'];
    expect(verify(bound).valid).toBe(true);
    const rename = annotation('rename-field', 'RenameColumn', {
      columnName: 'Untouched',
      rename: 'Merged',
    });
    step.beforeActionAnnotations = [keep, merge, rename];
    expect(verify()).toMatchObject({
      valid: false,
      diagnostics: [{ code: 'DUPLICATE_FIELD_NAME' }],
    });
    rename.annotationNode.rename = 'FieldB';
    expect(verify(bound).valid).toBe(true);

    step.beforeActionAnnotations = [keep, merge];
    for (const name of ['Untouched', ' ']) {
      merge.annotationNode.mergedColumnName = name;
      expect(verify(bound).valid).toBe(true);
    }
    step.beforeActionAnnotations = [merge];
    merge.annotationNode.mergeColumnsList = ['FieldA', 'FutureField'];
    expect(verify().valid).toBe(true);
  });

  it('blocks Cloud merges of known spatial and scalar fields while allowing spatial-only merges', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const nodes = object(object(authored.flow).nodes);
    const input = object(nodes.input);
    input.fields = [
      { name: 'PointWkt', type: 'string' },
      { name: 'AreaWkt', type: 'string' },
    ];
    const step = object(nodes.calculate);
    delete step.columnName;
    delete step.expression;

    const annotation = (
      id: string,
      type: string,
      options: Obj,
    ): { namespace: string; annotationNode: Obj } => ({
      namespace: 'Default',
      annotationNode: {
        id: codec.ref('id', id),
        name: id,
        nodeType: `.v1.${type}`,
        baseType: 'transform',
        nextNodes: [],
        ...options,
      },
    });
    const point = annotation('point', 'AddColumn', {
      columnName: 'Point',
      expression: 'PARSE_WKT([PointWkt])',
    });
    const area = annotation('area', 'AddColumn', {
      columnName: 'Area',
      expression: 'PARSE_WKT([AreaWkt])',
    });
    const rename = annotation('rename-shape', 'RenameColumn', {
      columnName: 'Point',
      rename: 'Shape',
    });
    const filter = annotation('filter-shape', 'FilterOperation', {
      filterExpression: 'NOT ISNULL([Shape])',
    });
    const merge = annotation('merge-shapes', 'MergeColumns', {
      mergedColumnName: 'Combined',
      mergeColumnsList: ['Shape', 'PointWkt'],
    });
    Object.assign(step, {
      nodeType: '.v2018_2_3.SuperTransform',
      baseType: 'superNode',
      actionNode: null,
      beforeActionAnnotations: [point, area, rename, filter, merge],
      afterActionAnnotations: [],
    });
    const path = '/beforeActionAnnotations/4/annotationNode/mergeColumnsList';
    const requirementsJson = JSON.stringify({
      merge: {
        assert: 'node',
        step: { id: 'calculate' },
        checks: [{ path, op: 'equals', value: ['Shape', 'Area'] }],
      },
    });
    const verify = (target: 'cloud' | 'builder', requirementsJson?: string): EngineResult =>
      preview(
        { ...request, responseFormat: 'compact', target, requirementsJson },
        codec.dump(authored),
      );

    for (const sources of [
      ['Shape', 'PointWkt'],
      ['PointWkt', 'Shape'],
    ]) {
      merge.annotationNode.mergeColumnsList = sources;
      for (const bound of [undefined, requirementsJson]) {
        const result = verify('cloud', bound);
        expect(result).toMatchObject({
          valid: false,
          errorCount: 1,
          diagnostics: [
            {
              source: 'schema',
              code: 'MERGE_SPATIAL_TYPE_MISMATCH',
              path: '/flow/nodes/calculate' + path,
            },
          ],
        });
        expect(result.previewId).toBeUndefined();
      }
    }
    expect(verify('builder').valid).toBe(true);
    merge.annotationNode.mergeColumnsList = ['Shape', 'Area'];
    expect(verify('cloud', requirementsJson).valid).toBe(true);

    merge.annotationNode.mergeColumnsList = ['Shape', 'UnseenField'];
    expect(verify('cloud').valid).toBe(true);

    merge.annotationNode.mergeColumnsList = ['Shape', 'PointWkt'];
    point.annotationNode.expression = 'SHAPETYPE(PARSE_WKT([PointWkt]))';
    expect(verify('cloud').valid).toBe(true);
  });

  it('rejects new-row names that collide with known fields', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const nodes = object(object(authored.flow).nodes);
    const input = object(nodes.input);
    input.fields = [
      { name: 'Seq', type: 'integer' },
      { name: 'Amount', type: 'integer' },
      { name: 'StartDate', type: 'date' },
      { name: 'EndDate', type: 'date' },
    ];
    const node = object(nodes.calculate);
    delete node.columnName;
    delete node.expression;
    const action: Obj = {
      name: 'Generate rows',
      id: codec.ref('id', 'new-rows-action'),
      baseType: 'transform',
      nodeType: '.v2021_3_1.NewRows',
      nextNodes: [],
      step: { stepType: 'newRowsIntStep', step: 1 },
      globalDefaultValue: 'ZERO',
    };
    Object.assign(node, {
      baseType: 'superNode',
      nodeType: '.v2021_3_1.SuperNewRows',
      actionNode: action,
      beforeActionAnnotations: [],
      afterActionAnnotations: [],
    });
    const verify = (): EngineResult =>
      preview({ ...request, responseFormat: 'compact' }, codec.dump(authored));
    const expectCollision = (): void => {
      const result = verify();
      expect(result).toMatchObject({
        valid: false,
        errorCount: 1,
        diagnostics: [
          {
            source: 'schema',
            code: 'DUPLICATE_FIELD_NAME',
            path: '/flow/nodes/calculate/actionNode/newRowsGenerator/newColumnName',
          },
        ],
      });
      expect(result.previewId).toBeUndefined();
    };

    const integer = {
      generatorType: 'newRowsOneColumnGenerator',
      columnName: 'Seq',
      newColumnName: 'Amount',
      start: null,
      end: null,
    };
    action.newRowsGenerator = integer;
    expectCollision();
    action.newRowsGenerator = { ...integer, newColumnName: 'amount' };
    expect(verify().valid).toBe(true);
    action.newRowsGenerator = { ...integer, newColumnName: null };
    expect(verify().valid).toBe(true);

    action.step = { stepType: 'newRowsDateStep', step: 1, period: 'DAY' };
    action.newRowsGenerator = {
      generatorType: 'newRowsTwoColumnGenerator',
      startColumn: 'StartDate',
      endColumn: 'EndDate',
      newColumnName: 'StartDate',
    };
    expectCollision();
    input.fields = null;
    expect(verify().valid).toBe(true);
  });

  it('rejects out-of-range row increments and unequal manually assigned pivot groups in preview', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const node = object(object(object(authored.flow).nodes).calculate);
    delete node.columnName;
    delete node.expression;
    const action: Obj = {
      name: 'Operation',
      id: codec.ref('id', 'test-action'),
      baseType: 'transform',
      nextNodes: [],
      serialize: false,
    };
    Object.assign(node, {
      baseType: 'superNode',
      actionNode: action,
      beforeActionAnnotations: [],
      afterActionAnnotations: [],
    });
    const verify = (): EngineResult =>
      preview({ ...request, responseFormat: 'compact' }, codec.dump(authored));
    node.nodeType = '.v2021_3_1.SuperNewRows';
    action.nodeType = '.v2021_3_1.NewRows';
    for (const step of [1, 10_000, 0, 10_001, 1.5, '2']) {
      action.step = { stepType: 'newRowsIntStep', step };
      const result = verify();
      if (step === 1 || step === 10_000) {
        expect(result.valid).toBe(true);
      } else {
        expect(result).toMatchObject({
          valid: false,
          diagnostics: [
            {
              source: 'schema',
              code: 'NEW_ROWS_INCREMENT',
              path: '/flow/nodes/calculate/actionNode/step/step',
            },
          ],
        });
        expect(result.previewId).toBeUndefined();
      }
    }
    node.nodeType = '.v2018_3_4.SuperUnpivotExtended';
    action.nodeType = '.v2018_3_4.UnpivotExtended';
    delete action.step;
    const binding = (columnName: string, manualBindings: string[]): Obj => ({
      unpivotColumnName: columnName,
      columnInformation: { bindingsType: 'manual', manualBindings },
    });
    const secondBindings = ['Sales', 'Region'];
    const columns = [binding('Value', ['Sales', 'Region']), binding('Second', secondBindings)];
    const names = ['Sales', 'Region'];
    action.unpivotGroup = {
      literalColumn: { literalColumnName: 'Name', names },
      unpivotColumns: columns,
    };
    action.usesSmartDefaults = false;
    expect(verify().valid).toBe(true);
    names.pop();
    expect(verify()).toMatchObject({
      valid: false,
      diagnostics: [
        {
          source: 'schema',
          code: 'PIVOT_LABEL_COUNT',
          path: '/flow/nodes/calculate/actionNode/unpivotGroup/literalColumn/names',
        },
      ],
    });
    names.push('Region');
    secondBindings.pop();
    expect(verify()).toMatchObject({
      valid: false,
      diagnostics: [
        {
          source: 'schema',
          code: 'PIVOT_GROUP_SIZE',
          path: '/flow/nodes/calculate/actionNode/unpivotGroup/unpivotColumns/1/columnInformation/manualBindings',
        },
      ],
    });
  });
  it('validates new filter expressions in the same preview as calculated fields', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const filter = object(object(object(authored.flow).nodes).calculate);
    filter.nodeType = '.v1.FilterOperation';
    filter.filterExpression = '42';
    delete filter.expression;
    delete filter.columnName;
    const invalid = preview(request, codec.dump(authored));
    expect(invalid.calculationDiagnostics).toMatchObject([
      { code: 'PREP_CALC_TYPE', path: expect.stringMatching(/\/filterExpression$/) },
    ]);
    expect(invalid.previewSha256).toBeUndefined();
    filter.filterExpression = '[Sales] > 0';
    expect(preview(request, codec.dump(authored)).valid).toBe(true);
  });
  it.each(['tfl', 'tflx'] as const)(
    'checks fields in calculations and filters after an explicit Keep Only for %s',
    (format) => {
      const { prepared, request } = prepare(format);
      const codec = new CompactJson();
      const authored = codec.load(prepared.document!);
      const node = object(object(object(authored.flow).nodes).calculate);
      const keep: Obj = {
        id: codec.ref('id', 'keep-fields'),
        name: 'Keep fields',
        nodeType: '.v2019_2_2.KeepOnlyColumns',
        baseType: 'transform',
        nextNodes: [],
        columnNames: ['Region'],
      };
      const formula: Obj = {
        id: codec.ref('id', 'formula'),
        name: 'Tax included',
        nodeType: '.v1.AddColumn',
        baseType: 'transform',
        nextNodes: [],
        columnName: 'SalesWithTax',
        expression: '[Sales] + [Sales]',
      };
      Object.assign(node, {
        nodeType: '.v2018_2_3.SuperTransform',
        baseType: 'superNode',
        actionNode: null,
        beforeActionAnnotations: [keep, formula].map((annotationNode) => ({
          namespace: 'Default',
          annotationNode,
        })),
        afterActionAnnotations: [],
      });
      delete node.columnName;
      delete node.expression;
      const verify = (): EngineResult =>
        preview({ ...request, responseFormat: 'compact' }, codec.dump(authored));
      const path = '/flow/nodes/calculate/beforeActionAnnotations/1/annotationNode/';
      const expectIssue = (property: string): void => {
        const invalid = verify();
        expect(invalid).toMatchObject({
          valid: false,
          errorCount: 1,
          diagnostics: [{ source: 'expression', code: 'PREP_CALC_FIELD', path: path + property }],
        });
        expect(invalid.previewId).toBeUndefined();
      };

      expectIssue('expression');
      keep.columnNames = ['Sales'];
      expect(verify().valid).toBe(true);
      Object.assign(formula, { nodeType: '.v1.FilterOperation', filterExpression: 'sales > 0' });
      delete formula.columnName;
      delete formula.expression;
      expectIssue('filterExpression');
      formula.filterExpression = '[Sales] > 0';
      const valid = verify();
      expect(valid.valid).toBe(true);
      const generated = generate(request, valid, codec.dump(authored));
      expect(digest(io.read(join(workspace, generated.path!)))).toBe(valid.previewSha256);
    },
  );
  it.each([
    ['.v2024_2_0.QuickCalcColumn', 'Region', 'UPPER([Region])'],
    ['.v2020_1_4.QuickDateCalcColumn', 'Day', "DATEPART('day', [Day])"],
    ['.v2021_1_4.QuickDateNameCalcColumn', 'Day', "DATENAME('month', [Day])"],
    ['.v2020_3_3.CustomFiscalYearCalcColumn', 'Day', "YEAR(DATEADD('month', 9, [Day]))"],
  ])('checks the saved expression and requirement for %s', (type, column, expression) => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const node = object(object(object(authored.flow).nodes).calculate);
    Object.assign(node, { nodeType: type, columnName: column, expression });
    const requirementsJson = JSON.stringify({
      required_calculation: {
        assert: 'calculation',
        step: { id: 'calculate' },
        column,
        expression,
      },
    });
    const parameters = { ...request, requirementsJson, responseFormat: 'compact' };
    const ready = preview(parameters, codec.dump(authored));
    expect(ready).toMatchObject({ valid: true, requirementSummary: { passed: 1 } });
    node.expression = 'BAD_CALC([Day])';
    const bad = preview(parameters, codec.dump(authored));
    expect(bad.valid).toBe(false);
    expect(bad.previewSha256).toBeUndefined();
    expect(bad.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'PREP_CALC_FUNCTION',
        path: '/flow/nodes/calculate/expression',
      }),
    );
  });
  it('returns one compact list with authored aliases for schema, expression, and requirement errors', () => {
    const { prepared, request } = prepare();
    const codec = new CompactJson();
    const authored = codec.load(prepared.document!);
    const node = object(object(object(authored.flow).nodes).calculate);
    node.serialize = 'false';
    node.expression = 'ROUNDD([Sales], 2)';
    const requirementsJson = JSON.stringify({
      output_name: {
        assert: 'node',
        step: { id: 'output' },
        checks: [{ path: '/hyperOutputFile', op: 'equals', value: 'report.hyper' }],
      },
    });
    const yaml = codec.dump(authored);
    const legacy = preview({ ...request, requirementsJson }, yaml);
    const compact = preview({ ...request, responseFormat: 'compact', requirementsJson }, yaml);
    expect(compact).toMatchObject({
      valid: false,
      errorCount: 3,
      diagnostics: [
        {
          source: 'schema',
          code: 'SCHEMA_TYPE',
          path: '/flow/nodes/calculate/serialize',
          message: 'Expected boolean.',
        },
        {
          source: 'expression',
          code: 'PREP_CALC_FUNCTION',
          path: '/flow/nodes/calculate/expression',
        },
        {
          source: 'requirement',
          code: 'REQUIREMENT_FAILED',
          path: '/flow/nodes/output/hyperOutputFile',
          requirementId: 'output_name',
        },
      ],
    });
    for (const key of [
      'previewSha256',
      'errors',
      'calculationDiagnostics',
      'requirementDiagnostics',
      'canvasPalette',
    ])
      expect(compact).not.toHaveProperty(key);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(legacy).length);
  });
  it('keeps the total error count and reports the first eight diagnostics', () => {
    const { prepared, request } = prepare();
    const checks = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        'req_' + i,
        {
          assert: 'node',
          step: 'Result',
          checks: [{ path: '/hyperOutputFile', op: 'equals', value: 'report.hyper' }],
        },
      ]),
    );
    const invalid = preview(
      {
        ...request,
        responseFormat: 'compact',
        requirementsJson: JSON.stringify(checks),
      },
      prepared.document!,
    );
    expect(invalid).toMatchObject({ valid: false, errorCount: 12 });
    expect(invalid.diagnostics).toHaveLength(8);
    expect(invalid.previewSha256).toBeUndefined();
  });
  it('reports a JSON structure error without echoing the submitted text', () => {
    const { request } = prepare();
    const badYaml = 'PRIVATE_EXAMPLE:\n  records: [';
    const invalid = preview({ ...request, responseFormat: 'compact' }, badYaml);
    expect(invalid).toMatchObject({
      valid: false,
      errorCount: 1,
      diagnostics: [{ source: 'schema', code: 'JSON_STRUCTURE', path: '' }],
    });
    expect(JSON.stringify(invalid)).not.toContain('PRIVATE_EXAMPLE');
  });
  it('reports the JSON path of a missing resource without returning its location on disk', () => {
    const { prepared, request } = prepare();
    const yaml = prepared.document!.replace(
      'project.resources/sales.csv',
      'project.resources/missing.csv',
    );
    const invalid = preview({ ...request, responseFormat: 'compact' }, yaml);
    expect(invalid).toMatchObject({
      valid: false,
      errorCount: 1,
      diagnostics: [{ source: 'schema', code: 'RESOURCE_UNAVAILABLE', path: '/files/0/source' }],
    });
    expect(JSON.stringify(invalid)).not.toContain(workspace);
  });
  it('stops release when edited canvas colors are outside the native palette', () => {
    const { request, prepared } = prepare(),
      codec = new CompactJson(),
      authored = codec.load(prepared.document!);
    inlineDisplay(authored, request);
    const layout = object(
        object(object(authored.displaySettings).flowDisplaySettings).flowNodeDisplaySettings,
      ),
      node = object(Object.values(layout)[0]);
    node.color = { hexCss: '#000000', rgba: [0, 0, 0, 1] };
    const candidate = preview(request, codec.dump(authored));
    expect(candidate.valid).toBe(false);
    expect(candidate.errors!.some((error) => error.includes('CANVAS_COLOR_OUTSIDE_PALETTE'))).toBe(
      true,
    );
    expect(candidate.previewId).toBeUndefined();
    expect(candidate.previewSha256).toBeUndefined();
    expect(candidate.canvasPalette).toEqual(prepared.canvasPalette);
  });
  it('preserves unsupported imported colors for inspection but blocks strict generation', () => {
    const doc = document(),
      layout = object(
        object(object(doc.displaySettings).flowDisplaySettings).flowNodeDisplaySettings,
      ),
      node = object(Object.values(layout)[0]);
    node.color = { hexCss: '#123456', rgba: ['18', '52', '86', '1'] };
    expect(metadataErrors(doc)).toEqual([]);
    const source = writeNativeArchive(
        new Map(Object.entries(doc).map(([key, value]) => [key, jsonBytes(value)])),
      ),
      request = { workspace, jobId: randomUUID(), format: 'tflx' },
      prepared = run({
        ...request,
        operation: 'prepare',
        source: { type: 'download', base64: source.toString('base64') },
      });
    expect(prepared.valid).toBe(false);
    expect(prepared.errors!.some((error) => error.includes('CANVAS_COLOR_OUTSIDE_PALETTE'))).toBe(
      true,
    );
    expect(
      readFileSync(join(workspace, '.tableau-prep-mcp', request.jobId, 'original.tflx')),
    ).toEqual(source);
    const candidate = preview(
      { ...request, projectSha256: prepared.projectSha256 },
      prepared.document!,
    );
    expect(candidate.valid).toBe(false);
    expect(candidate.previewSha256).toBeUndefined();
  });
  it.each([
    ['id', 'bad-id'],
    ['nodeType', 'AddColumn'],
    ['baseType', 123],
    ['serialize', 'false'],
  ] as const)('rejects wrong typed %s without coercion', (field, value) => {
    const doc = document(),
      node = object(Object.values(object(object(doc.flow).nodes))[0]);
    node[field] = value;
    expect(metadataErrors(doc).length).toBeGreaterThan(0);
    expect(node[field]).toBe(value);
  });
  it('preserves absent/null/future fields and arbitrary integer values exactly', () => {
    const doc = document(),
      node = object(Object.values(object(object(doc.flow).nodes))[0]);
    delete node.name;
    node.description = null;
    node.nodeType = '.v12_3.FutureOperation';
    node.baseType = 'futureCategory';
    node.privateExtension = { future: [true, false, null, 'on', 1, 9007199254740993n] };
    const bytes = jsonBytes(doc);
    expect(metadataErrors(doc)).toEqual([]);
    const after = object(Object.values(object(object(object(parseJson(bytes)).flow).nodes))[0]);
    expect(Object.hasOwn(after, 'name')).toBe(false);
    expect(after.description).toBe(null);
    expect(after.privateExtension).toEqual(node.privateExtension);
    const codec = new CompactJson();
    expect(codec.load(codec.dump({ value: 9007199254740993n })).value).toBe(9007199254740993n);
  });
  it('validates recursive graphs, child bindings, references and cycles', () => {
    const doc = document(),
      flow = object(doc.flow),
      nodes = object(flow.nodes),
      parent = object(Object.values(nodes)[0]),
      childId = randomUUID();
    parent.loomContainer = {
      nodes: {
        [childId]: { id: childId, nodeType: '.v1.AddColumn', baseType: 'transform', fields: null },
      },
    };
    expect(metadataErrors(doc)).toEqual([]);
    parent.namespacesToInput = { input: { nodeId: randomUUID() } };
    expect(metadataErrors(doc).some((e) => e.includes('namespacesToInput'))).toBe(true);
    delete parent.namespacesToInput;
    parent.nextNodes = [{ nextNodeId: parent.id }];
    expect(metadataErrors(doc).some((e) => e.includes('cycle'))).toBe(true);
  });
  it('externalizes large values and preserves every unknown property and opaque attachment', () => {
    const doc = document(),
      node = object(Object.values(object(object(doc.flow).nodes))[0]);
    node.values = {
      group: Array.from({ length: 1000 }, (_, i) => 'item-' + i),
      owner: node.id,
    };
    node.futureExtension = object(
      parseJson(
        Buffer.from(
          '{"settings":[1,false,null,"on"],"__proto__":{"kept":true},"constructor":[1,2]}',
        ),
      ),
    );
    const flow = object(doc.flow),
      physicalId = Object.keys(object(flow.connections))[0],
      queryId = randomUUID();
    flow.dataConnections = {
      [queryId]: {
        id: queryId,
        connectionType: '.QueryDataConnection',
        baseConnectionId: physicalId,
      },
    };
    flow.dataConnectionIds = [queryId];
    const entries = new Map(Object.entries(doc).map(([k, v]) => [k, jsonBytes(v)]));
    entries.set('opaque.bin', Buffer.from([0, 255, 9]));
    const project = join(workspace, 'exported');
    io.mkdir(project, true);
    exportFlowJson(io, project, entries);
    const yaml = io.read(join(project, 'project.json')).toString('utf8');
    expect(yaml).toContain('"$id"');
    expect(yaml).toContain('"$include"');
    expect(yaml).not.toContain('item-999');
    const publicDocument = object(parseJson(Buffer.from(yaml))),
      publicFlow = object(publicDocument.flow);
    for (const key of ['nodes', 'connections', 'dataConnections'])
      expect(Object.keys(object(publicFlow[key])).every((name) => /^n\d+$/.test(name))).toBe(true);
    const publicDisplay = object(
      parseJson(io.read(join(project, 'project.resources/displaySettings.json'))),
    );
    expect(
      Object.keys(object(object(publicDisplay.flowDisplaySettings).flowNodeDisplaySettings)).every(
        (name) => /^n\d+$/.test(name),
      ),
    ).toBe(true);
    const compiled = compileFlowJson(io, project, yaml, 'tflx');
    expect(compiled.errors).toEqual([]);
    expect(jsonBytes(compiled.document)).toEqual(jsonBytes(doc));
    expect(compiled.files.get('opaque.bin')).toEqual(Buffer.from([0, 255, 9]));
  });
  it('rejects malformed strict JSON reference objects and key prefixes', () => {
    for (const text of [
      '{"x":{"$id":1}}',
      '{"x":{"$id":"csv","extra":true}}',
      '{"x":{"$include":1}}',
      '{"$id:":{"x":1}}',
      '{"$id:input":{"x":1}}',
    ])
      expect(() => parseFlowJson(text)).toThrow();
    expect(
      parseFlowJson(
        '{"x":{"$id":"csv"},"y":{"$include":"project.resources/ids.json"},"z":{"$path":"project.resources/sales.csv"},"input":{"name":"Input"}}',
      ),
    ).toBeDefined();
  });
  it('preserves YAML-like words as ordinary JSON strings, rejects invalid JSON and preserves precision', () => {
    const parsed = parseJson(Buffer.from('{"on":"off","date":"2026-01-01","yes":"yes"}'));
    expect(parsed).toEqual({ on: 'off', date: '2026-01-01', yes: 'yes' });
    for (const text of ['{"x":1,"x":2}', '{"x":NaN}', '{"x":1} trailing', '[1,]', '{"x":01}'])
      expect(() => parseJson(Buffer.from(text))).toThrow();
    expect(parseJson(Buffer.from('{"x":9007199254740993}'))).toEqual({ x: 9007199254740993n });
    expect(() => parseJson(Buffer.from('{"x":0.1234567890123456789012345}'))).toThrow(
      'NUMERIC_PRECISION_UNSUPPORTED',
    );
    const { request, prepared } = prepare();
    expect(() =>
      preview(
        request,
        prepared.document!.replace(
          '"flow":{',
          '"flow":{"preciseExtension":0.1234567890123456789012345,',
        ),
      ),
    ).toThrow('NUMERIC_PRECISION_UNSUPPORTED');
  });
  it('preserves integral float tokens and rejects them in strict integer version fields', () => {
    const native = parseJson(Buffer.from('{"x":1.0,"values":[1.0,2.5],"large":9007199254740993}'));
    expect(jsonBytes(native).toString('utf8')).toContain('"x":1.0');
    const codec = new CompactJson();
    expect(jsonBytes(codec.load(codec.dump(object(native))))).toEqual(jsonBytes(native));
    const { request, prepared } = prepare();
    const yaml = prepared.document!.replace('"flow":{', '"flow":{"majorVersion":1.0,');
    expect(preview(request, yaml).valid).toBe(false);
  });

  it('enforces item/depth limits after combining external JSON includes', () => {
    writeFileSync(join(workspace, 'many.json'), JSON.stringify(Array(60000).fill('x')));
    const { request, prepared } = prepare('tflx', ['many.json']);
    const yaml = prepared.document!.replace(
      '"flow":{',
      '"flow":{"first":{"$include":"user-resources/many.json"},"second":{"$include":"user-resources/many.json"},',
    );
    expect(() => preview(request, yaml)).toThrow();
  });
  it('blocks preview after a base resource changes', () => {
    const { request, prepared } = prepare();
    writeFileSync(
      join(
        workspace,
        '.tableau-prep-mcp',
        String(request.jobId),
        'base/project.resources/sales.csv',
      ),
      'changed',
    );
    expect(() => preview(request, prepared.document!)).toThrow('SOURCE_CHANGED');
  });
  it.each(['project', 'archive'] as const)('blocks generation after %s changes', (changed) => {
    const { request, prepared } = prepare(),
      candidate = preview(request, prepared.document!);
    const attempt = join(
      workspace,
      '.tableau-prep-mcp',
      String(request.jobId),
      candidate.previewId!,
    );
    writeFileSync(
      join(attempt, changed === 'project' ? 'project/project.resources/sales.csv' : 'preview.tflx'),
      'changed',
    );
    expect(() => generate(request, candidate, prepared.document!)).toThrow('STALE_PREVIEW');
    expect(existsSync(join(attempt, 'generated.tflx'))).toBe(false);
  });
  it('preserves an existing output and rejects hardlinked source files', () => {
    const { request, prepared } = prepare(),
      candidate = preview(request, prepared.document!),
      target = join(
        workspace,
        '.tableau-prep-mcp',
        String(request.jobId),
        candidate.previewId!,
        'generated.tflx',
      );
    writeFileSync(target, 'KEEP');
    expect(() => generate(request, candidate, prepared.document!)).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('KEEP');
    const next = preview(request, prepared.document!);
    const generated = generate(request, next, prepared.document!);
    const alias = join(workspace, 'alias.tflx');
    linkSync(join(workspace, generated.path!), alias);
    expect(() => io.read(alias)).toThrow();
    expect(() =>
      run({
        workspace,
        jobId: randomUUID(),
        format: 'tflx',
        operation: 'prepare',
        source: { type: 'local', path: 'alias.tflx' },
      }),
    ).toThrow();
  });
  it.each([
    '../outside.csv',
    '/outside.csv',
    'C:/outside.csv',
    'CON/file.csv',
    'folder/../outside.csv',
  ])('blocks escaping/unsupported resource path %s', (path) => {
    const { request, prepared } = prepare();
    expect(() =>
      preview(request, prepared.document!.replaceAll('project.resources/sales.csv', path)),
    ).toThrow();
  });
  it('imports a replacement JSON values resource into a snapshot', () => {
    writeFileSync(join(workspace, 'choices.json'), '["A", "B"]');
    const { request, prepared } = prepare('tflx', ['choices.json']);
    const yaml = prepared.document!.replace(
      '"flow":{',
      '"flow":{"selectedValues":{"$include":"user-resources/choices.json"},',
    );
    expect(preview(request, yaml).valid).toBe(true);
  });
  it.each([
    ['class', 'postgres', 'DATABASE_PROVIDER_UNSUPPORTED'],
    ['password', 'FAKE_SECRET', 'CREDENTIAL_METADATA_UNSUPPORTED'],
  ] as const)(
    'rejects %s before disclosing/writing original metadata',
    (attribute, value, code) => {
      const doc = document();
      object(doc.flow).connections = { x: { connectionAttributes: { [attribute]: value } } };
      const entries = new Map(Object.entries(doc).map(([k, v]) => [k, jsonBytes(v)]));
      expect(() =>
        run({
          workspace,
          jobId: randomUUID(),
          format: 'tflx',
          operation: 'prepare',
          source: { type: 'download', base64: writeNativeArchive(entries).toString('base64') },
        }),
      ).toThrow(code);
    },
  );
  it('keeps owner context distinct from authentication and classifies the original policy', () => {
    expect(() =>
      scopeCheck({ ownerUserId: 'owner', server: 'https://tableau.invalid' }),
    ).not.toThrow();
    for (const input of [
      { connectionAttributes: { username: 'someone' } },
      { server: 'https://user:FAKE_PASSWORD@tableau.invalid' },
      { headers: { Authorization: 'Bearer FAKE' } },
    ] as Json[])
      expect(() => scopeCheck(input)).toThrow('CREDENTIAL_METADATA_UNSUPPORTED');
    expect(credentialKind('ssl-client-key-file')).toBe('locator');
    expect(credentialKind('authentication-mode')).toBe('metadata');
    expect(credentialKind('accessKeyId')).toBe('principal');
  });
  it('rejects graph aliases that collide, missing connections and invalid IDs', () => {
    const { request, prepared } = prepare();
    const missing = prepared.document!.replace(
      '"connectionId":{"$id":"csv"}',
      '"connectionId":{"$id":"missing"}',
    );
    expect(missing).not.toBe(prepared.document);
    expect(preview(request, missing).valid).toBe(false);
    expect(() =>
      preview(request, prepared.document!.replace('"$id":"csv"', '"$id":"1bad"')),
    ).toThrow();
    const unsupported =
      prepared.document!.trimEnd().slice(0, -1) + ',"unsupportedProjectKey":true}';
    expect(() => preview(request, unsupported)).toThrow();
  });
  it('checks CRC/length/path/size archive boundaries using actual packages', () => {
    const doc = document(),
      entries = new Map(Object.entries(doc).map(([k, v]) => [k, jsonBytes(v)]));
    const archive = writeNativeArchive(entries),
      corrupted = Buffer.from(archive);
    corrupted[40] ^= 255;
    expect(() => readNativeArchive(corrupted)).toThrow();
    expect(() => readNativeArchive(Buffer.alloc(MAX_FILE + 1))).toThrow();
    expect(() =>
      writeNativeArchive(new Map([...entries, ['../evil', Buffer.from('bad')]])),
    ).toThrow();
    expect(() => writeNativeArchive(new Map([...entries, ['FLOW', Buffer.from('bad')]]))).toThrow();
  });
  it('preserves the byte-identical matching JSON schema', () => {
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(
      digest(readFileSync(resolve('src/tools/web/prepAuthoring/tableau_prep_flow.schema.json'))),
    ).toBe('4c80f7961b812a26a10875123697acc878faa30da6e933fdb28524b669c9095a');
  });
  const corpus = process.env.PREP_REFERENCE_CORPUS;
  const packages = corpus
    ? readdirSync(corpus).filter((name) => ['.tfl', '.tflx'].includes(extname(name).toLowerCase()))
    : [];
  it.skipIf(!corpus).each(packages.length ? packages : ['unconfigured'])(
    'round-trips every native metadata/attachment entry: %s',
    (name) => {
      const bytes = readFileSync(join(corpus!, name)),
        before = readNativeArchive(bytes),
        project = join(workspace, 'corpus');
      io.mkdir(project, true);
      exportFlowJson(io, project, before);
      const compiled = compileFlowJson(
        io,
        project,
        io.read(join(project, 'project.json')).toString('utf8'),
        extname(name).slice(1) as PackageType,
      );
      expect(compiled.errors).toEqual([]);
      for (const [entry, value] of before) {
        if (Object.hasOwn(compiled.document, entry))
          expect(jsonBytes(compiled.document[entry])).toEqual(jsonBytes(parseJson(value)));
        else expect(compiled.files.get(entry)).toEqual(value);
      }
      expect(Object.keys(compiled.document).length + compiled.files.size).toBe(before.size);
    },
  );
});
