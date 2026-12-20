import { createHash, randomUUID } from 'node:crypto';

import { z } from 'zod';

import { getConfig } from '../../../config.js';
import { ArgsValidationError, FlowNotAllowedError } from '../../../errors/mcpToolError.js';
import { isFlowReadToolsEnabled } from '../../../features/flowTools.js';
import { useRestApi } from '../../../restApiInstance.js';
import { luidSchema } from '../../../sdks/routeSafety/ids.js';
import { PREP_AUTHORING_READ_API_SCOPES } from '../../../server/oauth/scopes.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';
import {
  authoringGraph,
  documentOverview,
  escapePointer,
  impactGraph,
  nodeRecord,
  unescapePointer,
} from './authoringDocument.js';
import { parseAuthoringJson } from './authoringJson.js';
import { applyAuthoringPatch, parseJsonPointer, PatchInputError } from './authoringPatch.js';
import { prepCompatibility } from './compatibility.js';
import { assertPrepAuthoringConfig, EngineResult, runPrepEngine } from './engineClient.js';
import { isObject, type Json, jsonBytes } from './jsonRuntime.js';
import {
  type PrepPerformanceReport,
  simplifiedRepeatedTrim,
} from './prepPerformanceDiagnostics.js';
import {
  MAX_PREP_REQUIREMENTS_BYTES,
  parsePrepRequirements,
  PrepRequirementsInputError,
} from './prepRequirementSchema.js';
import type { PreviewDiagnostic } from './previewDiagnostics.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const sourceHandle = z
  .string()
  .uuid()
  .describe('Opaque handle returned by prepare-prep-flow-edit in this server session.');

export const prepareParams = {
  requirementsJson: z
    .string()
    .min(1)
    .max(MAX_PREP_REQUIREMENTS_BYTES)
    .optional()
    .describe(
      'Optional JSON object keyed by Prep Alloy requirement ID. Binds the requirements to this source handle and checks them on every preview.',
    ),
  resources: z
    .array(z.string().min(1).max(4096))
    .max(20)
    .default([])
    .describe(
      'Optional file/JSON resources relative to the operator workspace. Snapshotted under user-resources/ for JSON references; row data is not returned.',
    ),
  source: z
    .union([
      z.object({ type: z.literal('new') }),
      z.object({
        type: z.literal('local'),
        path: z
          .string()
          .min(1)
          .max(4096)
          .describe('Relative TFL/TFLX path inside PREP_AUTHORING_WORKSPACE.'),
      }),
      z.object({ type: z.literal('published'), flowId: luidSchema }),
    ])
    .describe('Create starter authoring JSON, or acquire a native local/published flow.'),
  format: z
    .enum(['tfl', 'tflx'])
    .default('tflx')
    .describe(
      'Intended native output format; changing package kind may require JSON/resource edits.',
    ),
};

export const inspectParams = {
  sourceHandle,
  view: z
    .enum(['summary', 'nodes', 'node', 'impact', 'requirements', 'document'])
    .default('summary')
    .describe(
      'Select a small exploration view. Use document only when the complete authoring JSON is really required.',
    ),
  node: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe('Authoring node key required by node and impact views.'),
  direction: z
    .enum(['upstream', 'downstream', 'both'])
    .default('downstream')
    .describe('Graph traversal direction for the impact view.'),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(5)
    .describe('Maximum graph traversal depth for the impact view.'),
};

export const editParams = {
  sourceHandle,
  node: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      'Optional authoring node key. When present, patch paths are relative to that node; omit it for document-level structural edits.',
    ),
  operationsJson: z
    .string()
    .min(2)
    .max(256 * 1024)
    .describe(
      'JSON string containing an RFC 6902-inspired patch array. Supports add, remove, replace, move, copy and test.',
    ),
  expectedRevision: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Optional optimistic concurrency check. Editing fails if the server-side revision differs.',
    ),
};

const performanceOptions = z.object({
  candidatePatchJson: z
    .string()
    .min(2)
    .max(256 * 1024)
    .optional()
    .describe(
      'Optional JSON Patch to validate on a copy of the current authoring document. The current document is never changed and the copy is not registered for generation.',
    ),
  candidateExpectedRevision: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Required with candidatePatchJson. The candidate is rejected when the server-side revision differs.',
    ),
  suggestFixes: z
    .boolean()
    .default(true)
    .describe(
      'When performance analysis finds a narrow safe rewrite, validate that rewrite on a copy before suggesting it.',
    ),
});

export const generateParams = {
  sourceHandle,
  format: z.enum(['tfl', 'tflx']).describe('The exact target file format to preview/generate.'),
  target: z
    .enum(['builder', 'cloud', 'server'])
    .describe('Target for validation and official compatibility notices.'),
  mode: z
    .enum(['preview', 'generate'])
    .default('preview')
    .describe(
      'Preview validates serialized native output. Generate releases that exact reviewed candidate as a new local file.',
    ),
  responseFormat: z
    .enum(['compact', 'detailed', 'legacy'])
    .default('compact')
    .describe(
      'Compact previews show a one-line success or up to three issue lines. Detailed previews return structured diagnostic details as JSON. Legacy returns the previous JSON response.',
    ),
  performance: z
    .union([z.boolean(), performanceOptions])
    .optional()
    .describe(
      'Opt in to advisory static performance findings in preview mode. Pass an object to validate a candidate patch copy or control revalidated fix suggestions. Findings never affect validity and contain no runtime estimates.',
    ),
  expectedPreviewSha256: hash
    .optional()
    .describe(
      'Required in generate mode; use the successful preview fingerprint for the current server-side document revision, format and target.',
    ),
};

type Prepared = {
  jobId: string;
  projectSha256: string;
  sourceFlowId?: string;
  expires: number;
  requirements?: { json: string; count: number };
  previews: Map<string, string>;
  attempts: number;
  document: string;
  documentSha256: string;
  revision: number;
  resources?: EngineResult['resources'];
  summary?: EngineResult['summary'];
  requirementSummary?: EngineResult['requirementSummary'];
};
const handles = new Map<string, Prepared>();
const documentHash = (document: string): string =>
  createHash('sha256').update(document).digest('hex');

function previewKey(
  previewSha256: string,
  documentSha256: string,
  format: string,
  target: string,
): string {
  return `${previewSha256}:${documentSha256}:${format}:${target}`;
}

type PerformanceCandidateReport = {
  origin: 'provided' | 'automatic';
  revision: number;
  documentSha256: string;
  appliedOperations: number;
  valid: boolean;
  errorCount: number;
  generationRegistered: false;
  after: PrepPerformanceReport;
  blockedDiagnostics: PreviewDiagnostic[];
  requirementSummary?: EngineResult['requirementSummary'];
  message: string;
};

type PerformanceResponse = {
  before: PrepPerformanceReport;
  candidate?: PerformanceCandidateReport;
  suggestionUnavailableReason?: string;
  suggestion?: {
    kind: 'simplify-repeated-trim';
    path: string;
    operationsJson: string;
    candidateDocumentSha256: string;
    message: string;
  };
};

function unavailablePerformance(reason: string): PrepPerformanceReport {
  return {
    status: 'unavailable',
    findingCount: 0,
    truncated: false,
    findings: [],
    unavailableReason: reason,
  };
}

function enginePerformance(result: EngineResult): PrepPerformanceReport {
  return (
    result.performance ??
    unavailablePerformance('The authoring engine did not return static performance analysis.')
  );
}

function completePerformanceAnalysis(report: PrepPerformanceReport): boolean {
  return (
    report.status === 'completed' &&
    !report.truncated &&
    report.findingCount === report.findings.length
  );
}

function repeatedTrimRemains(report: PrepPerformanceReport, path: string): boolean {
  return report.findings.some(
    (finding) => finding.code === 'PREP_PERF_REPEATED_TRIM' && finding.path === path,
  );
}

function blockedPreviewDiagnostics(result: EngineResult): PreviewDiagnostic[] {
  if (result.diagnostics) return result.diagnostics;
  return (result.errors ?? []).slice(0, 8).map((message) => ({
    source: 'schema' as const,
    code: 'PREVIEW_VALIDATION',
    path: '',
    message: message.slice(0, 160),
  }));
}

function readAuthoringValue(root: Json, path: string): Json | undefined {
  let current = root;
  for (const key of parseJsonPointer(path)) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/u.test(key)) return undefined;
      current = current[Number(key)];
    } else if (isObject(current) && Object.hasOwn(current, key)) {
      current = current[key];
    } else {
      return undefined;
    }
  }
  return current;
}

const MAX_FINDING_PATH_LENGTH = 1024;

function automaticTrimCandidate(
  state: Prepared,
  before: PrepPerformanceReport,
): { document: string; operationCount: number; path: string; operationsJson: string } | undefined {
  if (!completePerformanceAnalysis(before)) return undefined;
  const root = parseStateDocument(state);
  for (const finding of before.findings) {
    if (finding.code !== 'PREP_PERF_REPEATED_TRIM') continue;
    // A maximum-length finding may have been truncated; never turn it into a patch path.
    if (finding.path.length >= MAX_FINDING_PATH_LENGTH) continue;
    try {
      const expression = readAuthoringValue(root, finding.path);
      if (typeof expression !== 'string') continue;
      const replacement = simplifiedRepeatedTrim(expression);
      if (replacement === undefined) continue;
      const operations = [
        { op: 'test', path: finding.path, value: expression },
        { op: 'replace', path: finding.path, value: replacement },
      ];
      const operationsJson = JSON.stringify(operations);
      const patched = applyAuthoringPatch(state.document, operationsJson);
      return {
        document: patched.document,
        operationCount: patched.operationCount,
        path: finding.path,
        operationsJson,
      };
    } catch (error) {
      if (!(error instanceof PatchInputError)) throw error;
    }
  }
}

async function authorize(flowId: string, extra: TableauWebRequestHandlerExtra): Promise<void> {
  if (!(await isFlowReadToolsEnabled(getConfig())))
    throw new ArgsValidationError('Prep read tools are disabled.');
  const allowed = await resourceAccessChecker.isFlowAllowed({ flowId, extra });
  if (!allowed.allowed) throw new FlowNotAllowedError(allowed.message);
}

function stateFor(sourceHandleValue: string): Prepared {
  const state = handles.get(sourceHandleValue);
  if (!state || state.expires <= Date.now())
    throw new ArgsValidationError(
      'The source handle is unavailable or expired. Prepare a fresh project.',
    );
  return state;
}

async function authorizeState(
  state: Prepared,
  extra: TableauWebRequestHandlerExtra,
): Promise<void> {
  if (state.sourceFlowId) await authorize(state.sourceFlowId, extra);
}

async function prepare(
  args: z.infer<z.ZodObject<typeof prepareParams>>,
  extra: TableauWebRequestHandlerExtra,
): Promise<
  Omit<EngineResult, 'document'> & {
    sourceHandle: string;
    expiresInSeconds: number;
    requirementCount?: number;
    documentSha256: string;
    revision: number;
  }
> {
  const config = getConfig();
  assertPrepAuthoringConfig(config);
  extra.signal.throwIfAborted();
  for (const [id, state] of handles) if (state.expires <= Date.now()) handles.delete(id);
  if (handles.size >= 20)
    throw new ArgsValidationError(
      'This session has reached its prepared-project limit. Retain wanted files and start a new session.',
    );
  let requirements: Prepared['requirements'];
  if (args.requirementsJson !== undefined) {
    try {
      requirements = {
        json: args.requirementsJson,
        count: parsePrepRequirements(args.requirementsJson).length,
      };
    } catch (error) {
      if (!(error instanceof PrepRequirementsInputError)) throw error;
      throw new ArgsValidationError(error.message);
    }
  }
  let source: Record<string, unknown> = args.source;
  if (args.source.type === 'published') {
    const { flowId } = args.source;
    await authorize(flowId, extra);
    const content = await useRestApi({
      ...extra,
      jwtScopes: PREP_AUTHORING_READ_API_SCOPES,
      callback: async (api) =>
        await api.flowsMethods.downloadFlowContent({
          siteId: api.siteId,
          flowId,
          signal: extra.signal,
        }),
    });
    source = { type: 'download', base64: content.toString('base64') };
  }
  const handle = randomUUID();
  const result = await runPrepEngine(
    config.prepAuthoring,
    { operation: 'prepare', jobId: handle, source, format: args.format, resources: args.resources },
    extra.signal,
  );
  if (!result.projectSha256 || result.document === undefined)
    throw new ArgsValidationError(
      'The authoring engine did not return a complete prepared project.',
    );
  const { document, ...publicResult } = result;
  handles.set(handle, {
    jobId: handle,
    projectSha256: result.projectSha256,
    sourceFlowId: args.source.type === 'published' ? args.source.flowId : undefined,
    expires: Date.now() + 30 * 60 * 1000,
    requirements,
    previews: new Map(),
    attempts: 0,
    document,
    documentSha256: documentHash(document),
    revision: 0,
    resources: result.resources,
    summary: result.summary,
  });
  return {
    ...publicResult,
    sourceHandle: handle,
    expiresInSeconds: 1800,
    documentSha256: documentHash(document),
    revision: 0,
    ...(requirements ? { requirementCount: requirements.count } : {}),
  };
}

function parseStateDocument(state: Prepared): ReturnType<typeof parseAuthoringJson> {
  try {
    return parseAuthoringJson(state.document);
  } catch {
    throw new ArgsValidationError(
      'The server-side authoring JSON is no longer readable. Prepare a fresh project.',
    );
  }
}

async function inspect(
  args: z.infer<z.ZodObject<typeof inspectParams>>,
  extra: TableauWebRequestHandlerExtra,
): Promise<Record<string, unknown>> {
  const config = getConfig();
  assertPrepAuthoringConfig(config);
  extra.signal.throwIfAborted();
  const state = stateFor(args.sourceHandle);
  await authorizeState(state, extra);
  const document = parseStateDocument(state),
    graph = authoringGraph(document),
    base = {
      sourceHandle: args.sourceHandle,
      revision: state.revision,
      documentSha256: state.documentSha256,
      view: args.view,
    };
  if (args.view === 'document') return { ...base, document: state.document };
  if (args.view === 'summary')
    return {
      ...base,
      overview: documentOverview(document),
      summary: state.summary,
      resources: state.resources ?? [],
      requirementSummary: state.requirementSummary,
    };
  if (args.view === 'nodes') return { ...base, nodes: graph.nodes, edges: graph.edges };
  if (args.view === 'requirements') {
    const requirements = state.requirements
      ? parsePrepRequirements(state.requirements.json).map(({ id, rule }) => ({
          id,
          assert: rule.assert,
        }))
      : [];
    return {
      ...base,
      requirementCount: requirements.length,
      requirements,
      requirementSummary: state.requirementSummary,
    };
  }
  if (!args.node) throw new ArgsValidationError(`The ${args.view} view requires a node key.`);
  if (args.view === 'node') {
    const node = nodeRecord(document, args.node);
    if (node === undefined)
      throw new ArgsValidationError(`Node ${args.node} does not exist in the authoring JSON.`);
    return {
      ...base,
      node: args.node,
      path: '/flow/nodes/' + escapePointer(args.node),
      nodeJson: jsonBytes(node).toString('utf8').trimEnd(),
    };
  }
  const impact = impactGraph(graph, args.node, args.direction, args.maxDepth);
  if (!impact.nodes.length)
    throw new ArgsValidationError(`Node ${args.node} does not exist in the authoring JSON.`);
  return { ...base, node: args.node, direction: args.direction, ...impact };
}

function affectedNodes(paths: string[]): string[] {
  const nodes = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/').slice(1).map(unescapePointer);
    if (parts[0] === 'flow' && parts[1] === 'nodes' && parts[2]) nodes.add(parts[2]);
  }
  return [...nodes];
}

async function edit(
  args: z.infer<z.ZodObject<typeof editParams>>,
  extra: TableauWebRequestHandlerExtra,
): Promise<Record<string, unknown>> {
  const config = getConfig();
  assertPrepAuthoringConfig(config);
  extra.signal.throwIfAborted();
  const state = stateFor(args.sourceHandle);
  await authorizeState(state, extra);
  if (args.expectedRevision !== undefined && args.expectedRevision !== state.revision)
    throw new ArgsValidationError(
      `The authoring JSON is at revision ${state.revision}, not ${args.expectedRevision}. Inspect it again before editing.`,
    );
  let basePath = '';
  if (args.node !== undefined) {
    if (nodeRecord(parseStateDocument(state), args.node) === undefined)
      throw new ArgsValidationError(`Node ${args.node} does not exist in the authoring JSON.`);
    basePath = '/flow/nodes/' + escapePointer(args.node);
  }
  let patched: ReturnType<typeof applyAuthoringPatch>;
  try {
    patched = applyAuthoringPatch(state.document, args.operationsJson, basePath);
  } catch (error) {
    if (error instanceof PatchInputError) throw new ArgsValidationError(error.message);
    throw error;
  }
  state.document = patched.document;
  state.documentSha256 = documentHash(patched.document);
  state.revision++;
  return {
    sourceHandle: args.sourceHandle,
    applied: patched.operationCount,
    revision: state.revision,
    documentSha256: state.documentSha256,
    affectedPaths: patched.affectedPaths,
    affectedNodes: affectedNodes(patched.affectedPaths),
  };
}

async function generate(
  args: z.infer<z.ZodObject<typeof generateParams>>,
  extra: TableauWebRequestHandlerExtra,
): Promise<
  Omit<EngineResult, 'performance'> & {
    compatibility?: ReturnType<typeof prepCompatibility>;
    message?: string;
    performance?: PerformanceResponse;
    revision: number;
    documentSha256: string;
  }
> {
  const config = getConfig();
  assertPrepAuthoringConfig(config);
  extra.signal.throwIfAborted();
  const state = stateFor(args.sourceHandle);
  await authorizeState(state, extra);
  const sha = state.documentSha256;
  const performance: z.infer<typeof performanceOptions> | undefined =
    args.performance === true
      ? { suggestFixes: true }
      : typeof args.performance === 'object'
        ? args.performance
        : undefined;
  if (args.mode !== 'preview' && performance)
    throw new ArgsValidationError('Static performance analysis is available only in preview mode.');
  let providedCandidate: { document: string; operationCount: number } | undefined;
  if (performance?.candidatePatchJson !== undefined) {
    if (performance.candidateExpectedRevision === undefined)
      throw new ArgsValidationError(
        'A candidate patch requires candidateExpectedRevision for optimistic concurrency.',
      );
    if (performance.candidateExpectedRevision !== state.revision)
      throw new ArgsValidationError(
        `The authoring JSON is at revision ${state.revision}, not ${performance.candidateExpectedRevision}. Inspect it before validating a candidate.`,
      );
    try {
      const patched = applyAuthoringPatch(state.document, performance.candidatePatchJson);
      providedCandidate = {
        document: patched.document,
        operationCount: patched.operationCount,
      };
    } catch (error) {
      if (error instanceof PatchInputError) throw new ArgsValidationError(error.message);
      throw error;
    }
  } else if (performance?.candidateExpectedRevision !== undefined) {
    throw new ArgsValidationError(
      'candidateExpectedRevision is meaningful only with candidatePatchJson.',
    );
  }
  let request: Record<string, unknown>;
  if (args.mode === 'preview') {
    const attemptsNeeded = providedCandidate ? 2 : 1;
    if (state.attempts + attemptsNeeded > 10)
      throw new ArgsValidationError(
        'This source has reached its preview limit. Prepare a fresh project.',
      );
    state.attempts += attemptsNeeded;
    request = {
      operation: 'preview',
      previewId: randomUUID(),
      document: state.document,
      target: args.target,
      responseFormat: args.responseFormat === 'legacy' ? 'legacy' : 'compact',
      ...(performance ? { includePerformance: true } : {}),
      ...(state.requirements ? { requirementsJson: state.requirements.json } : {}),
    };
  } else {
    const previewId = args.expectedPreviewSha256
      ? state.previews.get(previewKey(args.expectedPreviewSha256, sha, args.format, args.target))
      : undefined;
    if (!previewId)
      throw new ArgsValidationError(
        'Generate requires the successful preview fingerprint for the current document, format and target.',
      );
    request = {
      operation: 'generate',
      previewId,
      previewSha256: args.expectedPreviewSha256,
      documentSha256: sha,
    };
  }
  const result = await runPrepEngine(
    config.prepAuthoring,
    { ...request, jobId: state.jobId, projectSha256: state.projectSha256, format: args.format },
    extra.signal,
  );
  const validatePreviewResult = (previewResult: EngineResult, expectedPreviewId: unknown): void => {
    if (previewResult.valid) {
      if (
        !previewResult.previewId ||
        !previewResult.previewSha256 ||
        (previewResult.errorCount ?? 0) !== 0 ||
        (previewResult.errors?.length ?? 0) !== 0 ||
        (previewResult.diagnostics?.length ?? 0) !== 0
      )
        throw new ArgsValidationError('The engine did not return a complete validated preview.');
      if (previewResult.previewId !== expectedPreviewId)
        throw new ArgsValidationError('The engine did not confirm the requested preview.');
    }
    if (state.requirements && (previewResult.valid || previewResult.requirementSummary)) {
      const report = previewResult.requirementSummary;
      if (
        report?.total !== state.requirements.count ||
        report.passed + report.failed + report.pending !== report.total ||
        (previewResult.valid && (report.failed || report.pending))
      )
        throw new ArgsValidationError('The engine did not confirm the prepared Prep requirements.');
    }
  };
  if (args.mode === 'preview') validatePreviewResult(result, request.previewId);
  if (
    args.mode === 'generate' &&
    (!result.valid ||
      result.sha256 !== args.expectedPreviewSha256 ||
      result.path !==
        `.tableau-prep-mcp/${state.jobId}/${request.previewId}/generated.${args.format}`)
  )
    throw new ArgsValidationError('The engine did not return the exact reviewed native artifact.');
  if (args.mode === 'preview' && result.valid && result.previewSha256 && result.previewId)
    state.previews.set(
      previewKey(result.previewSha256, sha, args.format, args.target),
      result.previewId,
    );
  if (result.requirementSummary) state.requirementSummary = result.requirementSummary;
  if (result.summary) state.summary = result.summary;
  let performanceResponse: PerformanceResponse | undefined;
  if (args.mode === 'preview' && performance) {
    const before = enginePerformance(result);
    const response: PerformanceResponse = { before };
    performanceResponse = response;
    let automatic:
      | { document: string; operationCount: number; path: string; operationsJson: string }
      | undefined;
    try {
      automatic =
        !providedCandidate && performance.suggestFixes !== false && result.valid
          ? automaticTrimCandidate(state, before)
          : undefined;
    } catch {
      extra.signal.throwIfAborted();
      response.suggestionUnavailableReason =
        'Automatic rewrite validation could not be completed; the original preview remains usable.';
    }
    const candidate = providedCandidate
      ? { ...providedCandidate, origin: 'provided' as const }
      : automatic
        ? { ...automatic, origin: 'automatic' as const }
        : undefined;
    const validateCandidate = async (
      candidateCopy: NonNullable<typeof candidate>,
    ): Promise<void> => {
      const candidatePreviewId = randomUUID();
      const candidateResult = await runPrepEngine(
        config.prepAuthoring,
        {
          operation: 'preview',
          previewId: candidatePreviewId,
          document: candidateCopy.document,
          target: args.target,
          responseFormat: 'compact',
          includePerformance: true,
          ...(state.requirements ? { requirementsJson: state.requirements.json } : {}),
          jobId: state.jobId,
          projectSha256: state.projectSha256,
          format: args.format,
        },
        extra.signal,
      );
      validatePreviewResult(candidateResult, candidatePreviewId);
      const after = enginePerformance(candidateResult);
      const valid = candidateResult.valid === true;
      const blockedDiagnostics = valid ? [] : blockedPreviewDiagnostics(candidateResult);
      const candidateSha256 = documentHash(candidateCopy.document);
      response.candidate = {
        origin: candidateCopy.origin,
        revision: state.revision,
        documentSha256: candidateSha256,
        appliedOperations: candidateCopy.operationCount,
        valid,
        errorCount: valid ? 0 : (candidateResult.errorCount ?? blockedDiagnostics.length),
        generationRegistered: false,
        after,
        blockedDiagnostics,
        ...(candidateResult.requirementSummary
          ? { requirementSummary: candidateResult.requirementSummary }
          : {}),
        message: valid
          ? 'The candidate copy passed the same static validation and requirement checks; it was not registered for generation.'
          : 'The candidate copy remains blocked by validation or requirement diagnostics; it was not registered for generation.',
      };
      if (candidateCopy.origin === 'automatic' && valid && automatic) {
        if (completePerformanceAnalysis(after) && !repeatedTrimRemains(after, automatic.path)) {
          response.suggestion = {
            kind: 'simplify-repeated-trim',
            path: automatic.path,
            operationsJson: automatic.operationsJson,
            candidateDocumentSha256: candidateSha256,
            message:
              'This narrow rewrite passed revalidation under the same requirements, target and format. Apply it explicitly with edit-prep-flow if wanted.',
          };
        } else {
          response.suggestionUnavailableReason =
            'Automatic rewrite validation did not confirm complete post-change performance analysis, so no patch is suggested.';
        }
      }
    };
    if (candidate && (candidate.origin === 'provided' || state.attempts < 10)) {
      if (candidate.origin === 'automatic') state.attempts++;
      if (candidate.origin === 'provided') {
        await validateCandidate(candidate);
      } else {
        try {
          await validateCandidate(candidate);
        } catch {
          extra.signal.throwIfAborted();
          delete response.candidate;
          delete response.suggestion;
          response.suggestionUnavailableReason =
            'Automatic rewrite validation could not be completed; the original preview remains usable.';
        }
      }
    } else if (automatic) {
      response.suggestionUnavailableReason =
        'The bounded preview limit left no attempt for revalidating the automatic rewrite.';
    }
  }
  const { performance: _enginePerformance, ...publicResult } = result;
  return {
    ...publicResult,
    revision: state.revision,
    documentSha256: sha,
    ...(result.valid && result.summary
      ? {
          compatibility: prepCompatibility(result.summary, args.target, args.format),
          message:
            'Static native/authoring-JSON validation completed. Native execution and publication have not been verified.',
        }
      : {}),
    ...(performanceResponse ? { performance: performanceResponse } : {}),
  };
}

let active = false;
async function exclusive<T>(operation: () => Promise<T>): Promise<T> {
  if (active)
    throw new ArgsValidationError(
      'Another Prep authoring operation is active. Retry after it finishes.',
    );
  active = true;
  try {
    return await operation();
  } finally {
    active = false;
  }
}

export async function preparePrepEdit(
  args: Parameters<typeof prepare>[0],
  extra: TableauWebRequestHandlerExtra,
): ReturnType<typeof prepare> {
  return await exclusive(async () => await prepare(args, extra));
}

export async function inspectPrepFlow(
  args: Parameters<typeof inspect>[0],
  extra: TableauWebRequestHandlerExtra,
): ReturnType<typeof inspect> {
  return await exclusive(async () => await inspect(args, extra));
}

export async function editPrepFlow(
  args: Parameters<typeof edit>[0],
  extra: TableauWebRequestHandlerExtra,
): ReturnType<typeof edit> {
  return await exclusive(async () => await edit(args, extra));
}

export async function generatePrepFlow(
  args: Parameters<typeof generate>[0],
  extra: TableauWebRequestHandlerExtra,
): ReturnType<typeof generate> {
  return await exclusive(async () => await generate(args, extra));
}
