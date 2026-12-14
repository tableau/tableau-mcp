import { ExpectedAnswer } from './cases/dataQuestions.js';

export type GradeMethod = 'numeric' | 'judge' | 'none';

const SUFFIX_MULTIPLIER: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

/** Pulls every number out of an answer, expanding "739.8K" / "$0.74M" style suffixes. */
export function extractNumbers(text: string): Array<number> {
  const decoded = text.replace(/&amp;/g, '&').replace(/&#36;/g, '$');
  const numbers: Array<number> = [];
  // The sign may come before a currency symbol: "-$19.17M".
  for (const match of decoded.matchAll(/(-?)\$?(\d[\d,]*(?:\.\d+)?)\s*([kKmMbB])?\b/g)) {
    const value = Number(`${match[1]}${match[2].replace(/,/g, '')}`);
    if (Number.isNaN(value)) {
      continue;
    }
    const suffix = match[3]?.toLowerCase();
    numbers.push(suffix ? value * SUFFIX_MULTIPLIER[suffix] : value);
  }
  return numbers;
}

/** True when every expected number appears in the answer within the relative tolerance. */
export function checkNumbers(
  answer: string,
  expected: ExpectedAnswer,
): { pass: boolean; missing: Array<number> } {
  const tolerance = expected.tolerance ?? 0.005;
  const found = extractNumbers(answer);
  const missing = (expected.numbers ?? []).filter(
    (want) =>
      !found.some((got) => Math.abs(got - want) <= Math.abs(want) * tolerance + Number.EPSILON),
  );
  return { pass: missing.length === 0, missing };
}
