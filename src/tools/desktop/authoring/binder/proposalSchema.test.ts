import { describe, expect, it } from 'vitest';

import { bindingSchema, proposalSchema } from './proposalSchema.js';

// The shared proposal contract is `.strict()`: the advertised JSON schema
// declares `additionalProperties: false`, so runtime must REJECT an unknown key rather
// than silently strip it (fail-closed, matching the promise). One test per schema.

describe('proposalSchema — strict object contract', () => {
  const valid = {
    template: 'ranking-ordered-bar',
    title: 'Sales by Region',
    bindings: [{ slotId: 'cat', field: 'Region' }],
    confidence: 0.9,
  };

  it('points callers to the returned proposal contract and exact field names', () => {
    expect(proposalSchema.description).toBe('Use call2Contract.');
    expect(bindingSchema.shape.field.description).toMatch(/exact llmInput\.fields\[\]\.name/i);
  });

  it('accepts a well-formed proposal', () => {
    expect(proposalSchema.safeParse(valid).success).toBe(true);
  });

  it('accepts only a positive finite histogram binSize', () => {
    expect(proposalSchema.safeParse({ ...valid, binSize: 25 }).success).toBe(true);
    expect(proposalSchema.safeParse({ ...valid, binSize: 0 }).success).toBe(false);
    expect(proposalSchema.safeParse({ ...valid, binSize: -1 }).success).toBe(false);
    expect(proposalSchema.safeParse({ ...valid, binSize: Number.POSITIVE_INFINITY }).success).toBe(
      false,
    );
  });

  it('accepts optional sort and topN vocabulary', () => {
    expect(
      proposalSchema.safeParse({
        ...valid,
        sort: { by: 'Sales', direction: 'desc' },
        topN: 10,
      }).success,
    ).toBe(true);
  });

  it('REJECTS an unknown top-level key instead of stripping it', () => {
    const result = proposalSchema.safeParse({ ...valid, sneaky: 'value' });
    expect(result.success).toBe(false);
  });

  it('rejects malformed sort and topN vocabulary', () => {
    expect(
      proposalSchema.safeParse({ ...valid, sort: { by: 'Sales', direction: 'down' } }).success,
    ).toBe(false);
    expect(proposalSchema.safeParse({ ...valid, topN: 0 }).success).toBe(false);
  });

  it('accepts declarative filters — values optional, context optional', () => {
    // A context filter with no member list (interactive enumerate-all control).
    expect(
      proposalSchema.safeParse({ ...valid, filters: [{ field: 'Region', context: true }] }).success,
    ).toBe(true);
    // A fully-specified filter (explicit members) also parses.
    expect(
      proposalSchema.safeParse({
        ...valid,
        filters: [{ field: 'Region', values: ['East'], context: true }],
      }).success,
    ).toBe(true);
  });

  it('REJECTS an unknown key inside a filter instead of stripping it', () => {
    const result = proposalSchema.safeParse({
      ...valid,
      filters: [{ field: 'Region', sneaky: 'x' }],
    });
    expect(result.success).toBe(false);
  });
});

describe('proposalSchema — title control-char rejection', () => {
  const base = {
    template: 'ranking-ordered-bar',
    bindings: [{ slotId: 'cat', field: 'Region' }],
    confidence: 0.9,
  };

  it.each([
    ['NUL', 'ab\u0000cd'],
    ['ESC', 'ab\u001Bcd'],
    ['newline', 'line1\nline2'],
    ['DEL', 'ab\u007Fcd'],
  ])('rejects a title containing %s, naming the control-char rule', (_label, title) => {
    const result = proposalSchema.safeParse({ ...base, title });
    expect(result.success).toBe(false);
    if (!result.success) {
      const msg = result.error.issues.map((i) => i.message).join(' ');
      expect(msg).toMatch(/control characters/i);
    }
  });

  it('accepts a normal accented / emoji title (only C0 + DEL are illegal)', () => {
    expect(proposalSchema.safeParse({ ...base, title: 'Café Ventas €' }).success).toBe(true);
    expect(proposalSchema.safeParse({ ...base, title: 'Sales 📊 by Region' }).success).toBe(true);
  });
});

describe('bindingSchema — strict object contract', () => {
  const valid = { slotId: 'cat', field: 'Region' };

  it('accepts a well-formed binding (with optional derivation)', () => {
    expect(bindingSchema.safeParse(valid).success).toBe(true);
    expect(bindingSchema.safeParse({ ...valid, derivation: 'sum' }).success).toBe(true);
  });

  it('REJECTS an unknown key inside a binding instead of stripping it', () => {
    const result = bindingSchema.safeParse({ ...valid, extra: true });
    expect(result.success).toBe(false);
  });
});
