import { z } from 'zod';

import type { flowCalculationDiagnosticSchema } from './flowCalculationDiagnostics.js';
import { prepCalculationDiagnosticSchema } from './prepCalculationLanguage.js';
import type { PrepRequirementDiagnostic } from './prepRequirementSchema.js';
import { AuthoringError } from './projectIo.js';

export const MAX_PREVIEW_DIAGNOSTICS = 8;
const MAX_PATH_LENGTH = 1024;
const MAX_MESSAGE_LENGTH = 160;
const MAX_ROUTE_STEPS = 8;

export const previewDiagnosticSchema = z.object({
  source: z.enum(['schema', 'expression', 'requirement']),
  code: z.string().min(1).max(80),
  path: z.string().max(MAX_PATH_LENGTH),
  message: z.string().max(MAX_MESSAGE_LENGTH),
  range: prepCalculationDiagnosticSchema.shape.range.optional(),
  requirementId: z.string().max(256).optional(),
  counterexample: z
    .object({
      steps: z.array(z.string().max(80)).max(MAX_ROUTE_STEPS),
      length: z.number().int().positive(),
    })
    .optional(),
});
export type PreviewDiagnostic = z.infer<typeof previewDiagnosticSchema>;
export type SchemaDiagnostic = Pick<PreviewDiagnostic, 'code' | 'path' | 'message' | 'range'>;

export const pointerSegment = (value: string): string =>
  value.replaceAll('~', '~0').replaceAll('/', '~1');
export const pointer = (parts: Array<string | number>): string =>
  parts.map((part) => '/' + pointerSegment(String(part))).join('');

/** Create the per-report resolver that restores authoring aliases in compiled-document JSON Pointers. */
export function createPreviewPathAliasResolver(
  aliases: ReadonlyMap<string, string>,
): (path: string) => string {
  const ids = new Map([...aliases].map(([label, id]) => [id, label]));
  return (path) =>
    path.replace(
      /\/(nodes|connections|dataConnections|flowNodeDisplaySettings)\/([^/]+)/gu,
      (match, field: string, id: string) =>
        ids.has(id) ? `/${field}/${pointerSegment(ids.get(id)!)}` : match,
    );
}

export class PreviewInputError extends AuthoringError {
  constructor(readonly diagnostic: SchemaDiagnostic) {
    super('UNSAFE_PROJECT');
  }
}

function summarizeSchema(diagnostics: SchemaDiagnostic[]): SchemaDiagnostic[] {
  const unique = new Map<string, SchemaDiagnostic>();
  for (const issue of diagnostics) {
    const key = JSON.stringify([issue.code, issue.path, issue.message]);
    if (!unique.has(key)) unique.set(key, issue);
  }
  const issues = [...unique.values()];
  const covered = new Set<string>();
  for (const issue of issues) {
    if (issue.code === 'SCHEMA_CHOICE') continue;
    let path = issue.path;
    while (!covered.has(path)) {
      covered.add(path);
      if (!path) break;
      path = path.slice(0, path.lastIndexOf('/'));
    }
  }
  const typed = new Map<string, Set<string>>();
  for (const issue of issues) {
    if (issue.code !== 'SCHEMA_TYPE') continue;
    const expected = typed.get(issue.path) ?? new Set();
    expected.add(issue.message);
    typed.set(issue.path, expected);
  }
  const emittedTypes = new Set<string>();
  return issues.flatMap((issue) => {
    if (issue.code === 'SCHEMA_CHOICE' && covered.has(issue.path)) return [];
    if (issue.code === 'SCHEMA_TYPE') {
      if (emittedTypes.has(issue.path)) return [];
      emittedTypes.add(issue.path);
      const variants = typed.get(issue.path)!;
      if (variants.size > 1) {
        return [
          {
            ...issue,
            message:
              'Expected one of ' +
              [...variants].map((message) => message.slice(9, -1)).join(', ') +
              '.',
          },
        ];
      }
    }
    return [issue];
  });
}

export function compactPreviewDiagnostics(
  schema: SchemaDiagnostic[],
  calculations: { count: number; diagnostics: z.infer<typeof flowCalculationDiagnosticSchema>[] },
  requirements: { count: number; diagnostics: PrepRequirementDiagnostic[] },
  aliases: ReadonlyMap<string, string>,
): { errorCount: number; diagnostics: PreviewDiagnostic[] } {
  const schemaIssues = summarizeSchema(schema);
  const coveredPaths = new Set(calculations.diagnostics.map(({ path }) => path));
  for (const { code, path } of schemaIssues)
    if (
      code === 'DUPLICATE_FIELD_NAME' ||
      code === 'EMPTY_FIELD_NAME' ||
      code === 'MERGE_SOURCES_REQUIRED' ||
      code === 'MERGE_SOURCE_MISSING' ||
      code === 'MERGE_SPATIAL_TYPE_MISMATCH' ||
      code === 'JOIN_CONDITION_REQUIRED'
    )
      coveredPaths.add(path);
  const requirementIssues = requirements.diagnostics.filter(
    ({ path, status }) => status !== 'fail' || !coveredPaths.has(path),
  );
  const redundantRequirements = requirements.diagnostics.length - requirementIssues.length;
  const sources: PreviewDiagnostic[][] = [
    schemaIssues.map((issue) => ({ ...issue, source: 'schema' })),
    calculations.diagnostics.map(({ code, path, message, range }) => ({
      source: 'expression',
      code,
      path,
      message,
      range,
    })),
    requirementIssues.map(({ id, status, path, message, counterexample }) => {
      const steps = counterexample?.steps;
      const briefRoute =
        steps && steps.length > MAX_ROUTE_STEPS
          ? [...steps.slice(0, MAX_ROUTE_STEPS / 2), ...steps.slice(-MAX_ROUTE_STEPS / 2)]
          : steps;
      return {
        source: 'requirement',
        code: status === 'pending' ? 'REQUIREMENT_PENDING' : 'REQUIREMENT_FAILED',
        path,
        message,
        requirementId: id,
        ...(counterexample && briefRoute
          ? {
              counterexample: {
                length: counterexample.length,
                steps: briefRoute.map((step) => step.slice(0, 80)),
              },
            }
          : {}),
      };
    }),
  ];
  const resolveAliasedPath = createPreviewPathAliasResolver(aliases);
  const diagnostics: PreviewDiagnostic[] = [];
  for (let index = 0; index < MAX_PREVIEW_DIAGNOSTICS; index++) {
    for (const issues of sources) {
      const issue = issues[index];
      if (!issue || diagnostics.length === MAX_PREVIEW_DIAGNOSTICS) continue;
      const path = resolveAliasedPath(issue.path);
      diagnostics.push({
        ...issue,
        path: path.slice(0, MAX_PATH_LENGTH),
        message: issue.message.slice(0, MAX_MESSAGE_LENGTH),
      });
    }
  }
  return {
    errorCount:
      schemaIssues.length + calculations.count + requirements.count - redundantRequirements,
    diagnostics,
  };
}
