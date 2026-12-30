import { capRows, rowsToRequest, toolRowLimit } from './rowCap.js';

describe('toolRowLimit', () => {
  it.each([
    [undefined, 200],
    [50, 50],
    [1000, 1000],
    [5000, 1000],
  ])('limits %s to %i rows', (maxRows, limit) => {
    expect(toolRowLimit(maxRows)).toBe(limit);
  });
});

describe('rowsToRequest', () => {
  it.each([
    [21, 22],
    [9999, 10000],
    [10000, 10000],
    [15000, 15000],
  ])('for a limit of %i requests %i rows', (limit, requested) => {
    expect(rowsToRequest(limit)).toBe(requested);
  });
});

describe('capRows', () => {
  it.each([
    { maxRows: 9999, count: 9999, truncated: false },
    { maxRows: 9999, count: 10000, truncated: true },
    { maxRows: 10000, count: 9999, truncated: false },
    { maxRows: 10000, count: 10000, truncated: null },
    { maxRows: 15000, count: 10000, truncated: null },
  ])(
    'reports $truncated for $count rows with a limit of $maxRows',
    ({ maxRows, count, truncated }) => {
      const rows = Array.from({ length: count }, (_, index) => [index]);
      const result = capRows({ rows }, maxRows);
      expect(result.truncated).toBe(truncated);
      expect(result.rows).toHaveLength(Math.min(count, maxRows));
    },
  );

  it('distinguishes an empty table from an unreadable first column', () => {
    expect(capRows({ columns: [], rows: [] }, 1).truncated).toBe(false);
    expect(capRows({ columns: [{ dataType: 'time' }], rows: [] }, 1).truncated).toBeNull();
  });
});
