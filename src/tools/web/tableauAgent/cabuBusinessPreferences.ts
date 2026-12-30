import { Err, Ok, Result } from 'ts-results-es';

import { ArgsValidationError } from '../../../errors/mcpToolError.js';

// Supra's limits on caller-supplied preferences (`check_business_preferences`). Total length is
// in UTF-16 code units, which is what JavaScript's `length` counts.
export const MAX_BUSINESS_PREFERENCES = 50;
export const MAX_BUSINESS_PREFERENCES_LENGTH = 8000;

/**
 * Checks caller-supplied preferences and returns them trimmed, or `undefined` when there are none.
 * Both tools run this: `tableau-agent-start-conversation` on its argument, and the token decoder on
 * the list the (unsigned) token carries, so `tableau-agent-ask` never sends CES a list that
 * `start` would have rejected. The limits count the rules' own text, not the `# ` headings that
 * `formatBusinessPreferences` adds.
 */
export function validateBusinessPreferences(
  preferences: readonly string[] | undefined,
): Result<string[] | undefined, ArgsValidationError> {
  if (!preferences?.length) {
    return new Ok(undefined);
  }
  if (preferences.length > MAX_BUSINESS_PREFERENCES) {
    return new Err(
      new ArgsValidationError(
        `businessPreferences has ${preferences.length} entries; pass at most ${MAX_BUSINESS_PREFERENCES}.`,
      ),
    );
  }
  const trimmed = preferences.map((preference) => preference.trim());
  if (trimmed.some((preference) => !preference)) {
    return new Err(new ArgsValidationError('businessPreferences entries must not be empty.'));
  }
  // Each entry becomes an H1 heading, so a line break could start a stray block.
  if (trimmed.some((preference) => /[\r\n]/.test(preference))) {
    return new Err(
      new ArgsValidationError(
        'Each businessPreferences entry must be a single line. Split a multi-line preference into separate entries, or join its lines with spaces.',
      ),
    );
  }
  const length = trimmed.reduce((total, preference) => total + preference.length, 0);
  if (length > MAX_BUSINESS_PREFERENCES_LENGTH) {
    return new Err(
      new ArgsValidationError(
        `businessPreferences totals ${length} characters; pass at most ${MAX_BUSINESS_PREFERENCES_LENGTH}.`,
      ),
    );
  }
  return new Ok(trimmed);
}

/**
 * Formats validated preferences as a workbook's BusinessPreferences.md, which CES parses: each
 * preference is a block that starts with an H1 heading, and text before the first heading is
 * dropped.
 */
export function formatBusinessPreferences(
  preferences: readonly string[] | undefined,
): string | undefined {
  if (!preferences?.length) {
    return undefined;
  }
  return preferences.map((preference) => `# ${preference}`).join('\n\n');
}
