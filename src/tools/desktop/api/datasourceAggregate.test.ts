import { aggregateColumnName, aggregateRows, neumaierSum } from './datasourceAggregate.js';

const rowsOf = (result: ReturnType<typeof aggregateRows>): unknown[] => {
  if (!result.ok) throw new Error(result.reason);
  return result.rows;
};

const data = [
  ['East', 10],
  ['West', 5],
  ['East', 20],
  ['West', 5],
  ['West', null],
  ['East', 30],
];

describe('aggregateRows', () => {
  it.each([
    [
      'SUM',
      [
        ['East', 60],
        ['West', 10],
      ],
    ],
    [
      'COUNT',
      [
        ['East', 3],
        ['West', 2],
      ],
    ],
    [
      'COUNTD',
      [
        ['East', 3],
        ['West', 1],
      ],
    ],
    [
      'AVG',
      [
        ['East', 20],
        ['West', 5],
      ],
    ],
    [
      'MIN',
      [
        ['East', 10],
        ['West', 5],
      ],
    ],
    [
      'MAX',
      [
        ['East', 30],
        ['West', 5],
      ],
    ],
  ] as const)('%s over the null-bearing fixture', (agg, expected) => {
    expect(rowsOf(aggregateRows(data, agg))).toEqual(expected);
  });

  it('keeps a null dimension null, separate from the text "Null"', () => {
    const result = rowsOf(
      aggregateRows(
        [
          [null, 1],
          ['Null', 2],
          [null, 4],
        ],
        'SUM',
      ),
    );
    expect(result).toEqual([
      [null, 5],
      ['Null', 2],
    ]);
  });

  it('gives null for SUM/AVG/MIN/MAX and 0 for COUNT/COUNTD on an all-null group', () => {
    const allNull = [
      ['A', null],
      ['A', null],
      ['B', 3],
    ];
    expect(rowsOf(aggregateRows(allNull, 'SUM'))).toEqual([
      ['B', 3],
      ['A', null],
    ]);
    expect(rowsOf(aggregateRows(allNull, 'AVG'))).toEqual([
      ['B', 3],
      ['A', null],
    ]);
    expect(rowsOf(aggregateRows(allNull, 'MIN'))).toEqual([
      ['B', 3],
      ['A', null],
    ]);
    expect(rowsOf(aggregateRows(allNull, 'MAX'))).toEqual([
      ['B', 3],
      ['A', null],
    ]);
    expect(rowsOf(aggregateRows(allNull, 'COUNT'))).toEqual([
      ['B', 1],
      ['A', 0],
    ]);
    expect(rowsOf(aggregateRows(allNull, 'COUNTD'))).toEqual([
      ['B', 1],
      ['A', 0],
    ]);
  });

  it('treats a zero as a value, not a null', () => {
    const mix = [
      ['A', 0],
      ['A', null],
    ];
    expect(rowsOf(aggregateRows(mix, 'SUM'))).toEqual([['A', 0]]);
    expect(rowsOf(aggregateRows(mix, 'COUNT'))).toEqual([['A', 1]]);
    expect(rowsOf(aggregateRows(mix, 'AVG'))).toEqual([['A', 0]]);
  });

  it('handles negatives', () => {
    const negatives = [
      ['A', -4],
      ['A', 1],
      ['B', -10],
    ];
    expect(rowsOf(aggregateRows(negatives, 'SUM'))).toEqual([
      ['A', -3],
      ['B', -10],
    ]);
    expect(rowsOf(aggregateRows(negatives, 'MIN'))).toEqual([
      ['A', -4],
      ['B', -10],
    ]);
    expect(rowsOf(aggregateRows(negatives, 'MAX'))).toEqual([
      ['A', 1],
      ['B', -10],
    ]);
  });

  it('sums a mix of integers and reals', () => {
    expect(
      rowsOf(
        aggregateRows(
          [
            ['A', 1],
            ['A', 0.5],
            ['A', 2.25],
          ],
          'SUM',
        ),
      ),
    ).toEqual([['A', 3.75]]);
  });

  it('compensates the sum so 0.1 ten times is exactly 1', () => {
    const tenths = Array.from({ length: 10 }, () => ['A', 0.1]);
    expect(rowsOf(aggregateRows(tenths, 'SUM'))).toEqual([['A', 1]]);
    expect(neumaierSum([1e16, 1, -1e16])).toBe(1);
  });

  it('breaks value ties by label, nulls last', () => {
    const ties = [
      ['b', 1],
      [null, 1],
      ['a', 1],
      ['c', 2],
    ];
    expect(rowsOf(aggregateRows(ties, 'SUM'))).toEqual([
      ['c', 2],
      ['a', 1],
      ['b', 1],
      [null, 1],
    ]);
  });

  it('returns no rows for no input', () => {
    expect(rowsOf(aggregateRows([], 'SUM'))).toEqual([]);
  });

  it('refuses a non-numeric or non-finite measure value for numeric aggregates', () => {
    expect(aggregateRows([['A', 'x']], 'SUM')).toMatchObject({ ok: false });
    expect(aggregateRows([['A', Number.NaN]], 'AVG')).toMatchObject({ ok: false });
    expect(aggregateRows([['A', Infinity]], 'MAX')).toMatchObject({ ok: false });
  });

  it('refuses a sum that overflows instead of emitting Infinity', () => {
    expect(
      aggregateRows(
        [
          ['A', Number.MAX_VALUE],
          ['A', Number.MAX_VALUE],
        ],
        'SUM',
      ),
    ).toMatchObject({ ok: false });
  });

  it('counts text measure values for COUNT and COUNTD', () => {
    const text = [
      ['A', 'x'],
      ['A', 'x'],
      ['A', 'y'],
      ['A', null],
    ];
    expect(rowsOf(aggregateRows(text, 'COUNT'))).toEqual([['A', 3]]);
    expect(rowsOf(aggregateRows(text, 'COUNTD'))).toEqual([['A', 2]]);
  });
});

describe('aggregateColumnName', () => {
  it.each([
    ['SUM', 'SUM(Sales)'],
    ['COUNT', 'CNT(Sales)'],
    ['COUNTD', 'CNTD(Sales)'],
    ['AVG', 'AVG(Sales)'],
    ['MIN', 'MIN(Sales)'],
    ['MAX', 'MAX(Sales)'],
  ] as const)('names %s like Tableau', (agg, expected) => {
    expect(aggregateColumnName(agg, 'Sales')).toBe(expected);
  });
});
