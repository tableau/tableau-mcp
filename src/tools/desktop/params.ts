import { z } from 'zod';

/**
 * Shared zod factories for the parameter shapes that recur across the Desktop surface.
 * A param that points at an existing object is keyed `<kind>Id` and built with
 * objectIdParam; artifactNameParam is for cached-file element names. Descriptions must not
 * name registered tools (paramOriginDescriptions gate), must not say "XML" (Tableau-vocabulary
 * gate), and every added byte counts against the tools/list surface budgets — keep them terse.
 */

export type ArtifactParamKind =
  'workbook' | 'worksheet' | 'dashboard' | 'storyboard' | 'datasource';

export function sessionParam(options: { max?: number } = {}): z.ZodOptional<z.ZodString> {
  const base = options.max === undefined ? z.string() : z.string().max(options.max);
  return base.optional().describe('Session ID; optional if pinned or unique.');
}

export function xmlModeParam(): z.ZodDefault<
  z.ZodOptional<z.ZodEnum<{ file: 'file'; inline: 'inline' }>>
> {
  return z
    .enum(['file', 'inline'])
    .optional()
    .default('file')
    .describe(
      "'file' (default) saves to a cache file and returns its path; " +
        "'inline' returns the content unless it exceeds the inline cap.",
    );
}

export function artifactNameParam(kind: ArtifactParamKind): z.ZodString {
  return z
    .string()
    .describe(`${capitalize(kind)} name. Plain name (A & B), not escaped (A &amp; B).`);
}

export type ObjectIdParamKind = ArtifactParamKind | 'sheet' | 'logical table';

export function objectIdParam(
  kind: ObjectIdParamKind,
  options: { min?: number; max?: number } = {},
): z.ZodString {
  let base = z.string();
  if (options.min !== undefined) {
    base = base.min(options.min);
  }
  if (options.max !== undefined) {
    base = base.max(options.max);
  }
  return base.describe(`${capitalize(kind)} id.`);
}

export function artifactFileParam(
  kind: ArtifactParamKind,
  options: { max?: number } = {},
): z.ZodString {
  const base = options.max === undefined ? z.string() : z.string().max(options.max);
  return base.describe(`Cached ${kind} file path.`);
}

function capitalize(kind: ObjectIdParamKind): string {
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}
