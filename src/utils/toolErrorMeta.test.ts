import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';

import {
  extractToolError,
  TOOL_ERROR_CODE_META_KEY,
  TOOL_ERROR_SUBTYPE_META_KEY,
  TOOL_ERROR_TYPE_META_KEY,
} from './toolErrorMeta.js';

const resultWithMeta = (meta: Record<string, unknown> | undefined): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: 'requestId: 1, error: Field "Sales" was not found.' }],
  ...(meta ? { _meta: meta } : {}),
});

describe('extractToolError', () => {
  describe('slug', () => {
    it('returns the bare type slug when no subtype is present', () => {
      expect(
        extractToolError(resultWithMeta({ [TOOL_ERROR_TYPE_META_KEY]: 'workbook-not-found' })).slug,
      ).toBe('workbook-not-found');
    });

    it('joins type and subtype when both are present', () => {
      expect(
        extractToolError(
          resultWithMeta({
            [TOOL_ERROR_TYPE_META_KEY]: 'query-validation',
            [TOOL_ERROR_SUBTYPE_META_KEY]: 'filter-value-invalid',
          }),
        ).slug,
      ).toBe('query-validation/filter-value-invalid');
    });

    it('returns undefined when there is no _meta', () => {
      expect(extractToolError(resultWithMeta(undefined)).slug).toBeUndefined();
    });

    it('returns undefined when the type slug is missing or empty', () => {
      expect(
        extractToolError(resultWithMeta({ [TOOL_ERROR_SUBTYPE_META_KEY]: 'x' })).slug,
      ).toBeUndefined();
      expect(
        extractToolError(resultWithMeta({ [TOOL_ERROR_TYPE_META_KEY]: '' })).slug,
      ).toBeUndefined();
    });

    it('never returns the raw error message as the slug', () => {
      const { slug } = extractToolError(
        resultWithMeta({ [TOOL_ERROR_TYPE_META_KEY]: 'query-validation' }),
      );
      expect(slug).not.toContain('Sales');
    });

    it('ignores a non-string subtype', () => {
      expect(
        extractToolError(
          resultWithMeta({
            [TOOL_ERROR_TYPE_META_KEY]: 'unknown',
            [TOOL_ERROR_SUBTYPE_META_KEY]: 42,
          }),
        ).slug,
      ).toBe('unknown');
    });

    it('folds the HTTP status into the untyped bucket (unknown/500)', () => {
      expect(
        extractToolError(
          resultWithMeta({
            [TOOL_ERROR_TYPE_META_KEY]: 'unknown',
            [TOOL_ERROR_CODE_META_KEY]: '500',
          }),
        ).slug,
      ).toBe('unknown/500');
    });

    it('returns bare unknown when the untyped bucket carries no code', () => {
      expect(extractToolError(resultWithMeta({ [TOOL_ERROR_TYPE_META_KEY]: 'unknown' })).slug).toBe(
        'unknown',
      );
    });

    it('does not fold the code into a typed slug', () => {
      expect(
        extractToolError(
          resultWithMeta({
            [TOOL_ERROR_TYPE_META_KEY]: 'workbook-not-found',
            [TOOL_ERROR_CODE_META_KEY]: '404',
          }),
        ).slug,
      ).toBe('workbook-not-found');
    });

    it('prefers a real subtype over the code for an untyped-but-subtyped result', () => {
      expect(
        extractToolError(
          resultWithMeta({
            [TOOL_ERROR_TYPE_META_KEY]: 'unknown',
            [TOOL_ERROR_SUBTYPE_META_KEY]: 'some-subtype',
            [TOOL_ERROR_CODE_META_KEY]: '500',
          }),
        ).slug,
      ).toBe('unknown/some-subtype');
    });
  });

  describe('cause', () => {
    it('returns the text of a single text content block', () => {
      const result: CallToolResult = {
        isError: true,
        content: [{ type: 'text', text: 'Request failed with status code 404' }],
      };

      expect(extractToolError(result).cause).toBe('Request failed with status code 404');
    });

    it('joins multiple text blocks with a space', () => {
      const result: CallToolResult = {
        isError: true,
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
      };

      expect(extractToolError(result).cause).toBe('first second');
    });

    it('ignores non-text content blocks', () => {
      const result = {
        isError: true,
        content: [
          { type: 'image', data: 'abc', mimeType: 'image/png' },
          { type: 'text', text: 'only this' },
        ],
      } as unknown as CallToolResult;

      expect(extractToolError(result).cause).toBe('only this');
    });

    it('returns undefined when there are no text blocks', () => {
      const result = {
        isError: true,
        content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
      } as unknown as CallToolResult;

      expect(extractToolError(result).cause).toBeUndefined();
    });

    it('returns undefined when the text is empty or whitespace only', () => {
      const result: CallToolResult = {
        isError: true,
        content: [{ type: 'text', text: '   ' }],
      };

      expect(extractToolError(result).cause).toBeUndefined();
    });

    it('returns undefined when content is not an array', () => {
      const result = { isError: true, content: undefined } as unknown as CallToolResult;

      expect(extractToolError(result).cause).toBeUndefined();
    });
  });

  it('returns both cause (UI text) and slug (telemetry) from one result', () => {
    const result: CallToolResult = {
      isError: true,
      content: [{ type: 'text', text: 'requestId: 1, error: Field "Sales" was not found.' }],
      _meta: {
        [TOOL_ERROR_TYPE_META_KEY]: 'query-validation',
        [TOOL_ERROR_SUBTYPE_META_KEY]: 'field-not-found',
      },
    };

    expect(extractToolError(result)).toEqual({
      cause: 'requestId: 1, error: Field "Sales" was not found.',
      slug: 'query-validation/field-not-found',
    });
  });

  it('returns both undefined for a null or undefined result', () => {
    expect(extractToolError(null)).toEqual({ cause: undefined, slug: undefined });
    expect(extractToolError(undefined)).toEqual({ cause: undefined, slug: undefined });
  });
});
