import type { CallToolResult } from '@modelcontextprotocol/server';

/**
 * `_meta` keys that carry the stable `McpToolError` slug on an error tool result.
 * Set server-side (src/tools/web/tool.ts) from `McpToolError.type`/`.subtype` — the same
 * values sent as the `tool_call` telemetry `error_message`/`error_subtype` — so the slug an
 * app-only consumer forwards can never diverge from what the server records.
 */
export const TOOL_ERROR_TYPE_META_KEY = 'tableau/errorType';
export const TOOL_ERROR_SUBTYPE_META_KEY = 'tableau/errorSubtype';

/**
 * Splits a failed (or missing) tool result into its two destinations, so a caller can never
 * send the wrong one to the wire:
 * - `cause`: the human-readable text from the result's content, for the error UI only. May
 *   carry customer data (field/parameter names, values, file paths), so it must never be
 *   forwarded to telemetry. `undefined` when the result carries no usable text.
 * - `slug`: the stable, PII-free `McpToolError` slug from `_meta` — the bare type
 *   (e.g. `query-validation`) or `type/subtype` (e.g. `query-validation/filter-value-invalid`).
 *   This is the only part safe for telemetry. `undefined` when the result carries no slug.
 */
export function extractToolError(result: CallToolResult | null | undefined): {
  cause: string | undefined;
  slug: string | undefined;
} {
  if (!result) {
    return { cause: undefined, slug: undefined };
  }
  return { cause: extractCause(result), slug: extractSlug(result) };
}

function extractCause(result: CallToolResult): string | undefined {
  const content = result.content;
  if (!Array.isArray(content)) {
    return undefined;
  }

  const text = content
    .filter((item): item is { type: 'text'; text: string } => item?.type === 'text')
    .map((item) => item.text)
    .join(' ')
    .trim();
  return text === '' ? undefined : text;
}

function extractSlug(result: CallToolResult): string | undefined {
  const meta = result._meta;
  const type = meta?.[TOOL_ERROR_TYPE_META_KEY];
  if (typeof type !== 'string' || type === '') {
    return undefined;
  }

  const subtype = meta?.[TOOL_ERROR_SUBTYPE_META_KEY];
  return typeof subtype === 'string' && subtype !== '' ? `${type}/${subtype}` : type;
}
