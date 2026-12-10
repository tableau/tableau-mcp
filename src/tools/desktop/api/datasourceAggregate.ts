export const AGGREGATES = ['SUM', 'COUNT', 'COUNTD', 'AVG', 'MIN', 'MAX'] as const;
export type Aggregate = (typeof AGGREGATES)[number];

export type AggregateRow = [label: unknown, value: number | null];

export type AggregateResult = { ok: true; rows: AggregateRow[] } | { ok: false; reason: string };

const COLUMN_PREFIX: Record<Aggregate, string> = {
  SUM: 'SUM',
  COUNT: 'CNT',
  COUNTD: 'CNTD',
  AVG: 'AVG',
  MIN: 'MIN',
  MAX: 'MAX',
};

export function aggregateColumnName(agg: Aggregate, measure: string): string {
  return `${COLUMN_PREFIX[agg]}(${measure})`;
}

/** Neumaier compensated sum: keeps the low-order bits a plain running sum drops. */
export function neumaierSum(values: readonly number[]): number {
  let sum = 0;
  let compensation = 0;
  for (const value of values) {
    const next = sum + value;
    compensation += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + compensation;
}

type Group = { label: unknown; values: unknown[] };

function compareLabels(a: unknown, b: unknown): number {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const left = String(a);
  const right = String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

type Reduced = { ok: true; value: number | null } | { ok: false; reason: string };

function reduceGroup(agg: Aggregate, values: unknown[]): Reduced {
  const present = values.filter((value) => value !== null && value !== undefined);
  if (agg === 'COUNT') {
    return { ok: true, value: present.length };
  }
  if (agg === 'COUNTD') {
    return { ok: true, value: new Set(present).size };
  }
  const numbers: number[] = [];
  for (const value of present) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return {
        ok: false,
        reason: `the measure holds a value that is not a number (${JSON.stringify(value)}).`,
      };
    }
    numbers.push(value);
  }
  if (numbers.length === 0) {
    return { ok: true, value: null };
  }
  let result: number;
  if (agg === 'SUM') result = neumaierSum(numbers);
  else if (agg === 'AVG') result = neumaierSum(numbers) / numbers.length;
  else if (agg === 'MIN') result = numbers.reduce((a, b) => (b < a ? b : a));
  else result = numbers.reduce((a, b) => (b > a ? b : a));
  if (!Number.isFinite(result)) {
    return { ok: false, reason: 'the result is not a finite number.' };
  }
  return { ok: true, value: result };
}

/**
 * Group `[dimension, measure]` rows by dimension and reduce each group. A null dimension stays
 * null (never merged with the text "Null"). Rows come back sorted by value descending, nulls
 * last, ties by label.
 */
export function aggregateRows(
  rows: readonly (readonly unknown[])[],
  agg: Aggregate,
): AggregateResult {
  const groups = new Map<unknown, Group>();
  for (const row of rows) {
    const label = row[0] === undefined ? null : row[0];
    let group = groups.get(label);
    if (!group) {
      group = { label, values: [] };
      groups.set(label, group);
    }
    group.values.push(row[1]);
  }

  const out: AggregateRow[] = [];
  for (const group of groups.values()) {
    const reduced = reduceGroup(agg, group.values);
    if (!reduced.ok) return reduced;
    out.push([group.label, reduced.value]);
  }

  out.sort((a, b) => {
    if (a[1] === null || b[1] === null) {
      if (a[1] !== b[1]) return a[1] === null ? 1 : -1;
    } else if (a[1] !== b[1]) {
      return b[1] - a[1];
    }
    return compareLabels(a[0], b[0]);
  });
  return { ok: true, rows: out };
}
