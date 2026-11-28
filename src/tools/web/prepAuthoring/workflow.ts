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
import { applyAuthoringPatch, PatchInputError } from './authoringPatch.js';
import { prepCompatibility } from './compatibility.js';
import { assertPrepAuthoringConfig, EngineResult, runPrepEngine } from './engineClient.js';
import { jsonBytes } from './jsonRuntime.js';
import {
  MAX_PREP_REQUIREMENTS_BYTES,
  parsePrepRequirements,
  PrepRequirementsInputError,
} from './prepRequirementSchema.js';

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
  EngineResult & {
    compatibility?: ReturnType<typeof prepCompatibility>;
    message?: string;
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
  let request: Record<string, unknown>;
  if (args.mode === 'preview') {
    if (state.attempts >= 10)
      throw new ArgsValidationError(
        'This source has reached its preview limit. Prepare a fresh project.',
      );
    state.attempts++;
    request = {
      operation: 'preview',
      previewId: randomUUID(),
      document: state.document,
      target: args.target,
      responseFormat: args.responseFormat === 'legacy' ? 'legacy' : 'compact',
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
  if (args.mode === 'preview' && result.valid && (!result.previewId || !result.previewSha256))
    throw new ArgsValidationError('The engine did not return a complete validated preview.');
  if (
    args.mode === 'preview' &&
    state.requirements &&
    (result.valid || result.requirementSummary)
  ) {
    const report = result.requirementSummary;
    if (
      report?.total !== state.requirements.count ||
      report.passed + report.failed + report.pending !== report.total ||
      (result.valid && (report.failed || report.pending))
    )
      throw new ArgsValidationError('The engine did not confirm the prepared Prep requirements.');
  }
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
  return {
    ...result,
    revision: state.revision,
    documentSha256: sha,
    ...(result.valid && result.summary
      ? {
          compatibility: prepCompatibility(result.summary, args.target, args.format),
          message:
            'Static native/authoring-JSON validation completed. Native execution and publication have not been verified.',
        }
      : {}),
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
