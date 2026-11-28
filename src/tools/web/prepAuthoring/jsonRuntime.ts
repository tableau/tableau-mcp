import { randomUUID } from 'node:crypto';

import { AuthoringError, MAX_FILE, MAX_ITEMS } from './projectIo.js';

export type Json = null | boolean | string | number | bigint | Json[] | { [key: string]: Json };
export type Obj = { [key: string]: Json };
const floatFields = new WeakMap<object, Set<string>>();
export function markFloatField(container: object, key: string): void {
  if (!floatFields.has(container)) floatFields.set(container, new Set());
  floatFields.get(container)!.add(key);
}
export const isFloatField = (container: unknown, key: string): boolean =>
  container !== null && typeof container === 'object' && !!floatFields.get(container)?.has(key);
function floatText(value: number): string {
  if (Object.is(value, -0)) return '-0.0';
  const text = String(value);
  return /[.eE]/.test(text) ? text : text + '.0';
}
export const isObject = (value: unknown): value is Obj =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export function object(value: unknown): Obj {
  if (!isObject(value)) throw new AuthoringError();
  return value;
}
export function ensureJson(value: Json): void {
  const stack: [Json, number][] = [[value, 0]];
  let budget = MAX_ITEMS;
  while (stack.length) {
    const [item, depth] = stack.pop()!;
    if (typeof item === 'string' && /\p{Surrogate}/u.test(item)) throw new AuthoringError();
    if (--budget < 0 || depth > 100) throw new AuthoringError();
    if (Array.isArray(item))
      stack.push(...item.map((value) => [value, depth + 1] as [Json, number]));
    else if (isObject(item)) {
      if (Object.keys(item).some((key) => /\p{Surrogate}/u.test(key))) throw new AuthoringError();
      if (![null, Object.prototype].includes(Object.getPrototypeOf(item)))
        throw new AuthoringError();
      stack.push(...Object.values(item).map((value) => [value, depth + 1] as [Json, number]));
    } else if (
      !(
        item === null ||
        ['boolean', 'string', 'bigint'].includes(typeof item) ||
        (typeof item === 'number' && Number.isFinite(item))
      )
    )
      throw new AuthoringError();
  }
}
export function jsonBytes(
  value: Json,
  replaceString?: (record: object, key: string, value: string) => string,
): Buffer {
  ensureJson(value);
  const api = JSON as typeof JSON & { rawJSON(value: string): unknown };
  const text = JSON.stringify(value, function (this: unknown, key, item: unknown) {
    if (replaceString && typeof item === 'string' && typeof this === 'object' && this !== null)
      return replaceString(this, key, item);
    if (typeof item === 'bigint') return api.rawJSON(item.toString());
    return typeof item === 'number' && isFloatField(this, key)
      ? api.rawJSON(floatText(item))
      : item;
  });
  if (text === undefined || Buffer.byteLength(text) + 1 > MAX_FILE) throw new AuthoringError();
  return Buffer.from(text + '\n');
}
function decimal(raw: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(raw);
  if (!match || (!match[2] && !match[3])) throw new AuthoringError('NUMERIC_PRECISION_UNSUPPORTED');
  let digits = (match[2] + (match[3] ?? '')).replace(/^0+/, ''),
    exponent = Number(match[4] ?? 0) - (match[3]?.length ?? 0);
  if (!digits) return '0';
  while (digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    exponent++;
  }
  return (match[1] === '-' ? '-' : '') + digits + 'e' + exponent;
}
export function normalizePythonWhitespace(value: string): string {
  return value.replace(/[\p{Cc}\uFEFF]/gu, (character) => {
    const code = character.charCodeAt(0);
    if ((code >= 28 && code <= 31) || code === 133) return ' ';
    return code === 65279 ? '\0' : character;
  });
}
function numberValue(raw: string, integer: boolean): number | bigint {
  if (integer) {
    const value = BigInt(raw);
    return value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)
      ? value
      : Number(value);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || decimal(raw) !== decimal(String(value)))
    throw new AuthoringError('NUMERIC_PRECISION_UNSUPPORTED');
  return value;
}
/** A bounded JSON reader retains arbitrary integers and rejects duplicate keys/rounded floats. */
export function parseJsonTyped(bytes: Buffer): { value: Json; float: boolean } {
  if (bytes.length > MAX_FILE) throw new AuthoringError();
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(bytes)
    .replace(/^\uFEFF/, '');
  let offset = 0,
    budget = MAX_ITEMS,
    floating = false;
  const whitespace = (): void => {
    while (/[\t\n\r ]/.test(text[offset] ?? 'x')) offset++;
  };
  const string = (): string => {
    const start = offset++;
    while (offset < text.length) {
      const ch = text[offset++];
      if (ch === '\\') offset++;
      else if (ch === '"') return JSON.parse(text.slice(start, offset)) as string;
    }
    throw new AuthoringError();
  };
  const read = (depth: number): Json => {
    floating = false;
    if (depth > 100 || --budget < 0) throw new AuthoringError();
    whitespace();
    const ch = text[offset];
    if (ch === '"') return string();
    if (ch === '{' || ch === '[') {
      offset++;
      whitespace();
      const result: Obj | Json[] = ch === '{' ? (Object.create(null) as Obj) : [];
      const end = ch === '{' ? '}' : ']';
      if (text[offset] === end) {
        offset++;
        return result;
      }
      for (;;) {
        whitespace();
        if (ch === '{') {
          if (text[offset] !== '"') throw new AuthoringError();
          const key = string();
          whitespace();
          if (text[offset++] !== ':' || Object.hasOwn(result, key)) throw new AuthoringError();
          const value = read(depth + 1);
          (result as Obj)[key] = value;
          if (typeof value === 'number' && floating) markFloatField(result, key);
        } else {
          const values = result as Json[],
            value = read(depth + 1);
          if (typeof value === 'number' && floating) markFloatField(values, String(values.length));
          values.push(value);
        }
        whitespace();
        if (text[offset] === end) {
          offset++;
          return result;
        }
        if (text[offset++] !== ',') throw new AuthoringError();
      }
    }
    for (const [token, value] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const)
      if (text.startsWith(token, offset)) {
        offset += token.length;
        return value;
      }
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(offset));
    if (!match) throw new AuthoringError();
    offset += match[0].length;
    floating = /[.eE]/.test(match[0]);
    return numberValue(match[0], !floating);
  };
  const value = read(0);
  whitespace();
  if (offset !== text.length) throw new AuthoringError();
  return { value, float: typeof value === 'number' && floating };
}
export const parseJson = (bytes: Buffer): Json => parseJsonTyped(bytes).value;

type Reference = { kind: 'id' | 'include' | 'path'; value: string };
export class ReferenceCodec {
  private readonly refs = new Map<string, Reference>();
  private readonly names = new Map<string, string>();
  private readonly prefix = '\0' + randomUUID() + ':';
  ref(kind: Reference['kind'], value: string): string {
    const name = kind + ':' + value;
    if (!this.names.has(name)) {
      const marker = this.prefix + this.names.size;
      this.names.set(name, marker);
      this.refs.set(marker, { kind, value });
    }
    return this.names.get(name)!;
  }
  reference(value: Json): Reference | undefined {
    return typeof value === 'string' ? this.refs.get(value) : undefined;
  }
}
