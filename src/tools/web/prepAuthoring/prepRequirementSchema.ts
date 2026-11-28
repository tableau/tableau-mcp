import { z } from 'zod';

import { ensureJson, isObject, Json, parseJson } from './jsonRuntime.js';
import { MAX_PREP_CALCULATION_LENGTH } from './prepCalculationLanguage.js';

export const MAX_PREP_REQUIREMENTS_BYTES = 128 * 1024;
const MAX_CHECKS = 128;
export const MAX_PREP_REQUIREMENT_DIAGNOSTICS = 20;

const label = z
  .string()
  .max(256)
  .refine((value) => value.trim().length > 0);
const localStep = z.union([label, z.object({ id: label }).strict()]);
const step = z.union([localStep, z.object({ path: z.array(localStep).min(1).max(32) }).strict()]);
const columns = z
  .array(label)
  .max(MAX_CHECKS)
  .refine((items) => new Set(items).size === items.length, 'Column names must be unique.');
const expression = z.string().min(1).max(MAX_PREP_CALCULATION_LENGTH);
const joinComparator = z.enum(['==', '!=', '<', '<=', '>', '>=', 'st_intersects']);
const joinKey = z
  .union([z.tuple([label, label]), z.tuple([label, label, joinComparator])])
  .transform(([left, right, comparator = '==']) => [left, right, comparator] as const);
const pointer = z
  .string()
  .max(2048)
  .regex(/^(?:\/(?:[^~/]|~[01])*)*$/u, 'Use an RFC 6901 JSON Pointer.');
const json = z.custom<Json>((value) => value !== undefined, 'A JSON value is required.');
const safeInteger = z.number().int().safe();
const integerRange = z
  .object({ min: safeInteger, max: safeInteger })
  .strict()
  .refine(({ min, max }) => min <= max, { path: ['max'], message: 'Use max >= min.' });
const checks = z
  .array(
    z.discriminatedUnion('op', [
      z.object({ path: pointer, op: z.literal('equals'), value: json }).strict(),
      z.object({ path: pointer, op: z.literal('contains'), value: json }).strict(),
      z.object({ path: pointer, op: z.literal('exists') }).strict(),
      z.object({ path: pointer, op: z.literal('absent') }).strict(),
      z.object({ path: pointer, op: z.literal('expression'), value: expression }).strict(),
      z.object({ path: pointer, op: z.literal('resource'), value: label }).strict(),
      z.object({ path: pointer, op: z.literal('integer_range'), value: integerRange }).strict(),
    ]),
  )
  .min(1)
  .max(MAX_CHECKS);

const requirement = z.discriminatedUnion('assert', [
  z
    .object({
      assert: z.literal('join'),
      step,
      join_type: label.optional(),
      keys: z.array(joinKey).min(1).max(MAX_CHECKS).optional(),
      left_input: step.optional(),
      right_input: step.optional(),
    })
    .strict(),
  z
    .object({
      assert: z.literal('aggregate'),
      step,
      group_by: columns.optional(),
      groupings: z
        .array(z.object({ column: label, function: label, output: label.optional() }).strict())
        .max(MAX_CHECKS)
        .optional(),
      measures: z
        .array(
          z
            .object({
              column: label,
              function: label,
              output: label.optional(),
              special_type: label.nullable().optional(),
            })
            .strict(),
        )
        .max(MAX_CHECKS)
        .optional(),
    })
    .strict(),
  z.object({ assert: z.literal('through'), from: step, to: step, via: step }).strict(),
  z
    .object({
      assert: z.literal('union'),
      step,
      inputs: z
        .array(
          z
            .object({
              step,
              field_mappings: json
                .refine(isObject, 'Use an object of native field mappings.')
                .optional(),
            })
            .strict(),
        )
        .min(1)
        .max(MAX_CHECKS),
    })
    .strict(),
  z
    .object({
      assert: z.literal('pivot'),
      step,
      direction: z.enum(['columns-to-rows', 'rows-to-columns']),
      columns: columns.optional(),
      group_by: columns.optional(),
      checks: checks.optional(),
    })
    .strict(),
  z
    .object({
      assert: z.literal('filter'),
      step,
      expression: expression.optional(),
      checks: checks.optional(),
    })
    .strict(),
  z
    .object({ assert: z.literal('calculation'), step, column: label.optional(), expression })
    .strict(),
  z.object({ assert: z.literal('node'), step, checks }).strict(),
  z
    .object({
      assert: z.literal('connection'),
      step,
      checks,
      target: z.enum(['saved', 'base']).optional(),
    })
    .strict(),
  z.object({ assert: z.literal('document'), checks }).strict(),
]);

export type PrepRequirement = z.infer<typeof requirement>;
export type PrepStepSelector = z.infer<typeof step>;
export type PrepSettingCheck = z.infer<typeof checks>[number];
export type PrepRequirementRule = { id: string; rule: PrepRequirement };

export class PrepRequirementsInputError extends Error {}

export function parsePrepRequirements(text: string): PrepRequirementRule[] {
  if (Buffer.byteLength(text) > MAX_PREP_REQUIREMENTS_BYTES)
    throw new PrepRequirementsInputError('Prep requirements JSON exceeds 128 KiB.');
  let raw: Json;
  try {
    raw = parseJson(Buffer.from(text));
    ensureJson(raw);
  } catch {
    throw new PrepRequirementsInputError('Prep requirements must be valid JSON with unique keys.');
  }
  const entries = isObject(raw) ? Object.entries(raw) : [];
  if (!entries.length)
    throw new PrepRequirementsInputError('Provide an object with at least one Prep requirement.');
  return entries.map(([id, value], index) => {
    if (!label.safeParse(id).success)
      throw new PrepRequirementsInputError(
        'Requirement IDs must be nonempty and at most 256 characters.',
      );
    const parsed = requirement.safeParse(value);
    const badRule = (reason: string): never => {
      throw new PrepRequirementsInputError(
        `Invalid Prep requirement at entry ${index + 1}. ${reason}`,
      );
    };
    if (!parsed.success)
      return badRule(
        parsed.error.issues
          .map(({ path }) => path.join('.') || 'assert')
          .join(', ')
          .slice(0, 256),
      );
    const rule = parsed.data;
    if (
      rule.assert === 'join' &&
      !(rule.join_type || rule.keys || rule.left_input || rule.right_input)
    )
      return badRule('Provide join_type, keys, left_input or right_input.');
    if (
      rule.assert === 'join' &&
      rule.keys &&
      new Set(rule.keys.map((key) => JSON.stringify(key))).size !== rule.keys.length
    )
      return badRule('Join keys must be unique.');
    if (rule.assert === 'aggregate') {
      if (!(rule.group_by || rule.groupings || rule.measures))
        return badRule('Provide group_by, groupings or measures.');
      if (rule.group_by && rule.groupings) return badRule('Choose group_by or groupings.');
    }
    if (rule.assert === 'filter' && !(rule.expression || rule.checks))
      return badRule('Provide an expected filter expression or saved-setting checks.');
    if (rule.assert === 'pivot' && rule.direction === 'rows-to-columns' && rule.columns)
      return badRule('Use checks for row-to-column pivot settings.');
    if (rule.assert === 'pivot' && rule.direction === 'columns-to-rows' && rule.group_by)
      return badRule('Use group_by only for row-to-column pivots.');
    return { id, rule };
  });
}

const count = z.number().int().nonnegative();
export const prepRequirementSummarySchema = z.object({
  total: count,
  passed: count,
  failed: count,
  pending: count,
});
export const prepRequirementDiagnosticSchema = z.object({
  id: label,
  status: z.enum(['fail', 'pending']),
  source: z.literal('prep-alloy'),
  path: z.string().max(4096),
  message: z.string().max(256),
  counterexample: z
    .object({
      steps: z.array(z.string().max(256)).max(64),
      length: z.number().int().positive(),
    })
    .optional(),
});
export type PrepRequirementDiagnostic = z.infer<typeof prepRequirementDiagnosticSchema>;
export type PrepRequirementSummary = z.infer<typeof prepRequirementSummarySchema>;
