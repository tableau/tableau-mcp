import { readdirSync } from 'node:fs';
import { basename, extname, join, relative, sep } from 'node:path';

import {
  buildFlowPackage,
  compileFlowJson,
  exportFlowJson,
  newFlowJson,
  PackageType,
} from './authoringCompiler.js';
import { parseAuthoringJson } from './authoringJson.js';
import { canvasColorErrors, nativeCanvasColors } from './canvasColors.js';
import { cloudRuntimeIssues } from './cloudRuntimeDiagnostics.js';
import { scopeCheck } from './credentialPolicy.js';
import type { EngineResult } from './engineClient.js';
import { changedCalculationDiagnostics } from './flowCalculationDiagnostics.js';
import { fieldNameIssues } from './flowFieldNameDiagnostics.js';
import { packagedInputUnionIssues } from './inputUnionDiagnostics.js';
import { isObject, type Json, jsonBytes, type Obj, object, parseJson } from './jsonRuntime.js';
import { knownEntries, summary } from './metadata.js';
import { readNativeArchive } from './nativeArchive.js';
import type { CalculationValueType } from './prepCalculationFunctions.js';
import { outputNameParameterIds, prepParameterScope } from './prepParameterBindings.js';
import {
  analyzePrepPerformance,
  type PrepPerformanceReport,
} from './prepPerformanceDiagnostics.js';
import { PrepRequirementGraph } from './prepRequirementGraph.js';
import { evaluatePrepRequirements } from './prepRequirements.js';
import { parsePrepRequirements, PrepRequirementsInputError } from './prepRequirementSchema.js';
import {
  compactPreviewDiagnostics,
  pointer,
  PreviewInputError,
  type SchemaDiagnostic,
} from './previewDiagnostics.js';
import {
  AuthoringError,
  digest,
  identity,
  MAX_AUTHORING_DOCUMENT,
  MAX_FILE,
  ProjectIo,
} from './projectIo.js';

/** Isolated Node worker entry; no network, native execution, scripts or credentials. */
export function runAuthoringEngine(request: Record<string, unknown>): EngineResult {
  try {
    return runOperation(request);
  } catch (error) {
    if (
      request.operation !== 'preview' ||
      request.responseFormat !== 'compact' ||
      !(error instanceof PreviewInputError)
    )
      throw error;
    return {
      ok: true,
      valid: false,
      ...compactPreviewDiagnostics(
        [error.diagnostic],
        { count: 0, diagnostics: [] },
        { count: 0, diagnostics: [] },
        new Map(),
      ),
    };
  }
}

function runOperation(request: Record<string, unknown>): EngineResult {
  if (typeof request.workspace !== 'string' || !['tfl', 'tflx'].includes(String(request.format)))
    throw new AuthoringError();
  const io = new ProjectIo(request.workspace),
    format = request.format as PackageType;
  const cache = io.path('.tableau-prep-mcp');
  io.mkdir(cache);
  const job = io.path(identity(request.jobId), cache),
    base = join(job, 'base');
  if (request.operation === 'prepare') {
    if (readdirSync(cache).length >= 20) throw new AuthoringError('WORKSPACE_PROJECT_LIMIT');
    io.mkdir(job, true);
    io.mkdir(base, true);
    const source = object(request.source);
    let sourceSha256: string | null = null;
    if (source.type === 'new') newFlowJson(io, base, format);
    else {
      let bytes: Buffer;
      if (
        source.type === 'local' &&
        typeof source.path === 'string' &&
        ['.tfl', '.tflx'].includes(extname(source.path).toLowerCase())
      )
        bytes = io.read(io.path(source.path));
      else if (
        source.type === 'download' &&
        typeof source.base64 === 'string' &&
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(source.base64)
      )
        bytes = Buffer.from(source.base64, 'base64');
      else throw new AuthoringError();
      if (bytes.length > MAX_FILE) throw new AuthoringError();
      const entries = readNativeArchive(bytes);
      const document = Object.fromEntries(
        knownEntries.map((name) => [name, parseJson(entries.get(name) ?? Buffer.alloc(0))]),
      );
      scopeCheck(document);
      sourceSha256 = digest(bytes);
      io.write(join(job, 'original.tflx'), bytes);
      exportFlowJson(io, base, entries);
    }
    const resources: NonNullable<EngineResult['resources']> = [];
    const selected = request.resources ?? [];
    if (!Array.isArray(selected) || selected.length > 20) throw new AuthoringError();
    for (const name of selected) {
      if (
        typeof name !== 'string' ||
        !['.csv', '.tsv', '.xlsx', '.xls', '.json', '.hyper', '.tde', '.txt'].includes(
          extname(name).toLowerCase(),
        )
      )
        throw new AuthoringError();
      const original = io.path(name),
        target = io.path('user-resources/' + basename(original), base),
        data = io.read(original);
      io.write(target, data);
      resources.push({
        path: relative(base, target).split(sep).join('/'),
        bytes: data.length,
        sha256: digest(data),
      });
    }
    const document = io.read(join(base, 'project.json'), MAX_AUTHORING_DOCUMENT).toString('utf8');
    const compiled = compileFlowJson(io, base, document, format);
    scopeCheck(compiled.document);
    const errors = [...compiled.errors, ...canvasColorErrors(compiled.document)];
    return {
      ok: true,
      valid: !errors.length,
      errorCount: errors.length,
      errors: errors.slice(0, 20).map((error) => error.slice(0, 256)),
      canvasPalette: [...nativeCanvasColors],
      document,
      projectSha256: io.manifest(base).sha256,
      nodeCount: Object.keys(object(object(compiled.document.flow).nodes)).length,
      sourceSha256,
      resources,
      summary: summary(compiled.document),
      nativeExecutionVerified: false,
    };
  }
  if (io.manifest(base).sha256 !== request.projectSha256)
    throw new AuthoringError('SOURCE_CHANGED');
  if (request.operation === 'preview') {
    if (
      typeof request.document !== 'string' ||
      Buffer.byteLength(request.document) > MAX_AUTHORING_DOCUMENT
    )
      throw new AuthoringError();
    scopeCheck(parseAuthoringJson(request.document));
    const previewId = identity(request.previewId),
      attempt = io.path(previewId, job),
      project = join(attempt, 'project');
    io.mkdir(attempt, true);
    io.mkdir(project, true);
    io.copy(base, project);
    const candidate = join(project, 'project.json');
    io.replacePrivate(candidate, request.document);
    const compiled = compileFlowJson(io, project, request.document, format);
    scopeCheck(compiled.document);
    let baseline: Obj | undefined;
    const loadBaseline = (): Obj =>
      (baseline ??= compileFlowJson(
        io,
        base,
        io.read(join(base, 'project.json'), MAX_AUTHORING_DOCUMENT).toString('utf8'),
        'tflx',
      ).document);
    const colorErrors = canvasColorErrors(compiled.document);
    let graph: PrepRequirementGraph | undefined;
    const loadGraph = (): PrepRequirementGraph =>
      (graph ??= new PrepRequirementGraph(compiled.document, compiled.aliases));
    const expressionTypes =
      request.target === 'cloud' &&
      !compiled.errors.length &&
      loadGraph().hasStepType('MergeColumns')
        ? new Map<Obj, CalculationValueType>()
        : undefined;
    const calculations = changedCalculationDiagnostics(compiled.document, loadBaseline, {
      expressionTypes,
      graph: compiled.errors.length ? undefined : loadGraph(),
    });
    const additionalSchemaIssues = [
      ...(compiled.errors.length ? [] : fieldNameIssues(loadGraph(), expressionTypes)),
      ...(compiled.errors.length || format !== 'tflx'
        ? []
        : packagedInputUnionIssues(compiled.document, compiled.files)),
      ...(request.target === 'cloud'
        ? [
            ...cloudInputFilterIssues(compiled.document),
            ...cloudWildcardIssues(compiled.document),
            ...cloudRuntimeIssues(compiled.document),
          ]
        : []),
      ...publishedOutputParameterIssues(compiled.document, loadBaseline),
    ];
    const errors = [
      ...compiled.errors,
      ...colorErrors,
      ...additionalSchemaIssues.map(({ code, message }) => `${code}: ${message}`),
    ];
    const performance =
      request.includePerformance === true
        ? advisoryPerformance(compiled.document, loadGraph, compiled.aliases)
        : undefined;
    const performanceResult = performance ? { performance } : {};
    let requirements: ReturnType<typeof evaluatePrepRequirements> | undefined;
    if (request.requirementsJson !== undefined) {
      if (typeof request.requirementsJson !== 'string')
        throw new AuthoringError('INVALID_PREP_REQUIREMENTS');
      try {
        requirements = evaluatePrepRequirements(
          compiled.document,
          compiled.aliases,
          project,
          parsePrepRequirements(request.requirementsJson),
          loadGraph(),
        );
      } catch (error) {
        if (!(error instanceof PrepRequirementsInputError)) throw error;
        throw new AuthoringError('INVALID_PREP_REQUIREMENTS');
      }
    }
    const requirementIssues = requirements
      ? requirements.summary.failed + requirements.summary.pending
      : 0;
    const errorCount = errors.length + calculations.count + requirementIssues;
    const requirementResult = requirements
      ? {
          requirementSummary: requirements.summary,
          ...(request.responseFormat === 'compact'
            ? {}
            : { requirementDiagnostics: requirements.diagnostics }),
        }
      : {};
    if (errorCount && request.responseFormat === 'compact') {
      const schema = [
        ...compiled.diagnostics,
        ...colorErrors.map(canvasDiagnostic),
        ...additionalSchemaIssues,
      ];
      const result = compactPreviewDiagnostics(
        schema,
        calculations,
        { count: requirementIssues, diagnostics: requirements?.diagnostics ?? [] },
        compiled.aliases,
      );
      return {
        ok: true,
        valid: false,
        ...result,
        ...performanceResult,
        ...(result.diagnostics.some(({ code }) => code.startsWith('CANVAS_COLOR_'))
          ? { canvasPalette: [...nativeCanvasColors] }
          : {}),
        ...requirementResult,
      };
    }
    if (errorCount)
      return {
        ok: true,
        valid: false,
        errorCount,
        errors: [
          ...errors,
          ...calculations.diagnostics.map(({ code, message }) => `${code}: ${message}`),
          ...(requirements?.diagnostics.map(({ message }) => message) ?? []),
        ]
          .slice(0, 20)
          .map((error) => error.slice(0, 256)),
        ...(calculations.count ? { calculationDiagnostics: calculations.diagnostics } : {}),
        ...requirementResult,
        ...performanceResult,
        canvasPalette: [...nativeCanvasColors],
        nativeExecutionVerified: false,
      };
    const payload = buildFlowPackage(compiled),
      previewSha256 = digest(payload);
    io.write(join(attempt, 'preview.' + format), payload);
    if (io.read(candidate, MAX_AUTHORING_DOCUMENT).toString('utf8') !== request.document)
      throw new AuthoringError('SOURCE_CHANGED');
    const receipt = {
      format,
      documentSha256: digest(request.document),
      previewSha256,
      projectSha256: io.manifest(project).sha256,
      baseSha256: request.projectSha256 as string,
      summary: summary(compiled.document),
    };
    io.write(join(attempt, 'receipt.json'), jsonBytes(receipt));
    return {
      ok: true,
      valid: true,
      previewId,
      previewSha256,
      bytes: payload.length,
      nodeCount: Object.keys(object(object(compiled.document.flow).nodes)).length,
      attachmentCount: compiled.files.size,
      ...requirementResult,
      ...performanceResult,
      summary: receipt.summary,
      nativeExecutionVerified: false,
    };
  }
  if (request.operation === 'generate') {
    const attempt = io.path(identity(request.previewId), job),
      receipt = object(parseJson(io.read(join(attempt, 'receipt.json'), MAX_AUTHORING_DOCUMENT)));
    if (
      receipt.previewSha256 !== request.previewSha256 ||
      receipt.documentSha256 !== request.documentSha256 ||
      receipt.baseSha256 !== request.projectSha256 ||
      receipt.format !== format ||
      io.manifest(join(attempt, 'project')).sha256 !== receipt.projectSha256
    )
      throw new AuthoringError('STALE_PREVIEW');
    const payload = io.read(join(attempt, 'preview.' + format));
    if (digest(payload) !== request.previewSha256) throw new AuthoringError('STALE_PREVIEW');
    const target = join(attempt, 'generated.' + format);
    io.publish(target, payload);
    if (digest(io.read(target)) !== receipt.previewSha256)
      throw new AuthoringError('STALE_PREVIEW');
    return {
      ok: true,
      valid: true,
      path: relative(io.root, target).split(sep).join('/'),
      bytes: payload.length,
      sha256: String(receipt.previewSha256),
      summary: summaryFromReceipt(receipt.summary),
      nativeExecutionVerified: false,
    };
  }
  throw new AuthoringError();
}

function advisoryPerformance(
  document: Obj,
  loadGraph: () => PrepRequirementGraph,
  aliases: ReadonlyMap<string, string>,
): PrepPerformanceReport {
  // Advisory analysis must not turn an otherwise reviewable preview into a worker failure.
  try {
    return analyzePrepPerformance(document, loadGraph(), aliases);
  } catch {
    return {
      status: 'unavailable',
      findingCount: 0,
      truncated: false,
      findings: [],
      unavailableReason: 'Static performance analysis could not complete for this document.',
    };
  }
}

function cloudInputFilterIssues(document: Obj): SchemaDiagnostic[] {
  const flow = object(document.flow);
  if (flow.majorVersion !== 1 || flow.minorVersion !== 9) return [];
  const nodes = Object.entries(object(flow.nodes)).map(([id, node]) => [id, object(node)] as const);
  if (!nodes.some(([, node]) => node.nodeType === '.v2022_4_1.LoadCsv')) return [];
  return nodes
    .filter(
      ([, node]) =>
        node.nodeType === '.v1.LoadCsv' && Array.isArray(node.filters) && node.filters.length,
    )
    .map(([id]) => ({
      code: 'CLOUD_INPUT_FILTER_FORMAT',
      path: pointer(['flow', 'nodes', id, 'filters']),
      message:
        'Use a modern CSV input with filter actions. Cloud skips legacy CSV filters in this mixed flow.',
    }));
}

function cloudWildcardIssues(document: Obj): SchemaDiagnostic[] {
  const issues: SchemaDiagnostic[] = [];
  const visit = (value: Json | undefined, path: string): void => {
    if (Array.isArray(value)) {
      for (const [index, child] of value.entries()) visit(child, `${path}/${index}`);
    } else if (isObject(value)) {
      if (
        value.nodeType === '.v2018_2_1.RichWildcardFilter' &&
        typeof value.text === 'string' &&
        !/[^ ]/u.test(value.text)
      )
        issues.push({
          code: 'CLOUD_WILDCARD_BLANK',
          path: path + '/text',
          message: 'Cloud skips blank wildcard patterns. Use a calculated filter.',
        });
      for (const [key, child] of Object.entries(value)) visit(child, path + pointer([key]));
    }
  };
  visit(object(document.flow).nodes, '/flow/nodes');
  return issues;
}

const publishExtract = /^\.v\d+(?:_\d+)*\.PublishExtract$/u;

function publishedOutputParameterIssues(
  document: Obj,
  loadBaseline: () => Obj,
): SchemaDiagnostic[] {
  const flow = object(document.flow);
  if (!isObject(flow.nodes)) return [];
  const parameters = prepParameterScope(flow);
  const issues: SchemaDiagnostic[] = [];
  let original: { nodes: Obj; parameters: ReturnType<typeof prepParameterScope> } | undefined;
  for (const [id, node] of Object.entries(flow.nodes)) {
    if (
      !isObject(node) ||
      typeof node.nodeType !== 'string' ||
      !publishExtract.test(node.nodeType) ||
      typeof node.datasourceName !== 'string'
    )
      continue;
    for (const parameter of outputNameParameterIds(node.datasourceName)) {
      if (parameters(parameter)) continue;
      if (!original) {
        const base = object(loadBaseline().flow);
        original = { nodes: object(base.nodes), parameters: prepParameterScope(base) };
      }
      const previous = original.nodes[id];
      if (
        isObject(previous) &&
        typeof previous.nodeType === 'string' &&
        publishExtract.test(previous.nodeType) &&
        previous.datasourceName === node.datasourceName &&
        !original.parameters(parameter)
      )
        continue;
      issues.push({
        code: 'PREP_OUTPUT_PARAMETER',
        path: pointer(['flow', 'nodes', id, 'datasourceName']),
        message: `Unknown parameter ${parameter}.`,
      });
    }
  }
  return issues;
}

function canvasDiagnostic(error: string): SchemaDiagnostic {
  const separator = error.indexOf(':');
  const code = error.slice(0, separator);
  return {
    code,
    path: '/' + error.slice(separator + 1),
    message:
      code === 'CANVAS_COLOR_RGBA_MISMATCH'
        ? 'Match the RGBA values to the palette color.'
        : 'Choose a node color from the canvas palette.',
  };
}
function summaryFromReceipt(value: unknown): NonNullable<EngineResult['summary']> {
  const result = object(value);
  if (
    typeof result.hasScriptSteps !== 'boolean' ||
    typeof result.hasInputUnion !== 'boolean' ||
    typeof result.hasFileInputs !== 'boolean'
  )
    throw new AuthoringError();
  return {
    hasScriptSteps: result.hasScriptSteps,
    hasInputUnion: result.hasInputUnion,
    hasFileInputs: result.hasFileInputs,
    ...(typeof result.hasFileOutputs === 'boolean'
      ? { hasFileOutputs: result.hasFileOutputs }
      : {}),
  };
}
