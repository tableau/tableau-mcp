import { z } from 'zod';

import {
  CalculationLiteralType,
  CalculationValueType,
  prepFunctionByName,
} from './prepCalculationFunctions.js';
import { calculationParameterId } from './prepParameterBindings.js';

export const MAX_PREP_CALCULATION_LENGTH = 32 * 1024;
export const MAX_PREP_CALCULATION_DIAGNOSTICS = 20;
const MAX_NESTING = 64;

const positionSchema = z.object({
  line: z.number().int().min(0),
  character: z.number().int().min(0),
});
export const prepCalculationDiagnosticSchema = z.object({
  range: z.object({ start: positionSchema, end: positionSchema }),
  severity: z.literal(1),
  source: z.literal('tableau-prep'),
  code: z.enum([
    'PREP_CALC_SYNTAX',
    'PREP_CALC_FUNCTION',
    'PREP_CALC_ARITY',
    'PREP_CALC_TYPE',
    'PREP_CALC_AGGREGATE',
    'PREP_CALC_ORDER',
    'PREP_CALC_MOVING_AVERAGE',
    'PREP_CALC_FIELD',
    'PREP_CALC_PARAMETER',
    'PREP_CALC_LIMIT',
  ]),
  message: z.string().max(256),
});
export type PrepCalculationDiagnostic = z.infer<typeof prepCalculationDiagnosticSchema>;

type Span = { start: number; end: number };
type Issue = Span & Pick<PrepCalculationDiagnostic, 'code' | 'message'>;
type Token = Span & {
  kind: 'word' | 'field' | 'number' | 'string' | 'date' | 'symbol' | 'eof';
  text: string;
};
type LiteralValue =
  | { kind: 'number'; value: number; decimalForm: boolean }
  | { kind: 'string'; value: string }
  | { kind: 'null' };
type Value = Span & {
  literalType?: CalculationLiteralType;
  resultType?: CalculationValueType;
  literal?: LiteralValue;
  dateKind?: 'date' | 'datetime';
  field?: true;
  fixed?: Span;
  window?: 'bare' | 'grouped';
};
type FunctionClause = 'FIXED' | 'ORDERBY';

const valueType = (value: Value): CalculationValueType | undefined =>
  value.resultType ?? value.literalType;

function sharedType(values: Value[]): CalculationValueType | undefined {
  const nonNull = values.filter((value) => value.literal?.kind !== 'null');
  const type = nonNull[0] && valueType(nonNull[0]);
  return type && nonNull.every((value) => valueType(value) === type) ? type : undefined;
}

function arithmeticType(
  operator: string,
  left: CalculationValueType,
  right: CalculationValueType,
): CalculationValueType | undefined {
  if (left === 'number' && right === 'number') return 'number';
  if (operator === '+') {
    if (left === 'string' && right === 'string') return 'string';
    if ((left === 'date' && right === 'number') || (left === 'number' && right === 'date'))
      return 'date';
  }
  if (operator === '-' && left === 'date') {
    if (right === 'number') return 'date';
    if (right === 'date') return 'number';
  }
  return undefined;
}

const weekdayNames = new Set([
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
]);

class CalculationError extends Error {
  constructor(readonly issue: Issue) {
    super(issue.message);
  }
}

function syntax(span: Span, message: string): never {
  throw new CalculationError({ ...span, code: 'PREP_CALC_SYNTAX', message });
}

function dateLiteralKind(text: string): Value['dateKind'] {
  const [dateOrTime, time, extra] = text.split(' ');
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{3})?$/;
  if (time === undefined && clock.test(dateOrTime)) return 'datetime';
  if (extra !== undefined || (time !== undefined && !clock.test(time))) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOrTime)) return undefined;
  const date = new Date(`${dateOrTime}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dateOrTime)
    return undefined;
  return time === undefined ? 'date' : 'datetime';
}

function delimitedEnd(
  source: string,
  start: number,
  delimiter: string,
  escapeByDoubling: boolean,
): number {
  let cursor = start + 1;
  while (cursor < source.length) {
    const end = source.indexOf(delimiter, cursor);
    if (end < 0) break;
    if (!escapeByDoubling || source[end + 1] !== delimiter) return end + 1;
    cursor = end + 2;
  }
  return syntax({ start, end: source.length }, 'Close the field reference or literal.');
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const number = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
  const word = /[\p{L}_][\p{L}\p{M}\p{N}_]*/uy;
  for (let index = 0; index < source.length; ) {
    const start = index;
    const character = source[index];
    if (/\s/u.test(character)) {
      index++;
      continue;
    }
    if (source.startsWith('//', index)) {
      index += 2;
      while (index < source.length && !'\r\n'.includes(source[index])) index++;
      continue;
    }
    if (source.startsWith('/*', index))
      syntax({ start, end: start + 2 }, 'Use // for comments in Prep calculations.');
    if (character === '[' || character === "'" || character === '"' || character === '#') {
      const kind = character === '[' ? 'field' : character === '#' ? 'date' : 'string';
      index = delimitedEnd(source, start, character === '[' ? ']' : character, character !== '#');
      if (kind !== 'string' && !source.slice(start + 1, index - 1).trim())
        syntax({ start, end: index }, 'Enter a field name or a date inside the delimiters.');
      tokens.push({
        kind,
        text: kind === 'field' ? '' : source.slice(start, index),
        start,
        end: index,
      });
      continue;
    }
    number.lastIndex = word.lastIndex = index;
    const numeric = number.exec(source)?.[0];
    const identifier = numeric === undefined ? word.exec(source)?.[0] : undefined;
    if (numeric !== undefined || identifier !== undefined) {
      const text = numeric ?? identifier!;
      index += text.length;
      if (numeric !== undefined && /^\d+[eE][+-]/.test(numeric))
        syntax(
          { start, end: index },
          'Use a decimal mantissa with a signed exponent, such as 1.0e-2.',
        );
      tokens.push({ kind: numeric !== undefined ? 'number' : 'word', text, start, end: index });
      continue;
    }
    const pair = source.slice(index, index + 2);
    if (['<=', '>=', '<>', '!=', '=='].includes(pair)) index += 2;
    else if ('()+-*/%^=<>.,{}:'.includes(character)) index++;
    else syntax({ start, end: start + 1 }, 'Unexpected character in calculation.');
    tokens.push({ kind: 'symbol', text: source.slice(start, index), start, end: index });
  }
  tokens.push({ kind: 'eof', text: '', start: source.length, end: source.length });
  return tokens;
}

const precedence = new Map<string, number>([
  ['OR', 1],
  ['AND', 2],
  ['=', 3],
  ['==', 3],
  ['<>', 3],
  ['!=', 3],
  ['<', 3],
  ['<=', 3],
  ['>', 3],
  ['>=', 3],
  ['+', 4],
  ['-', 4],
  ['*', 5],
  ['/', 5],
  ['%', 5],
  ['^', 6],
]);
const reserved = new Set([
  'AND',
  'OR',
  'IN',
  'THEN',
  'ELSEIF',
  'ELSE',
  'WHEN',
  'END',
  'ASC',
  'DESC',
  'FIXED',
  'PARTITION',
  'ORDERBY',
  'INCLUDE',
  'EXCLUDE',
]);

class Parser {
  private index = 0;
  private lastFixed?: Span;

  constructor(
    private readonly tokens: Token[],
    private readonly issues: Issue[],
    private readonly resolveField?: (token: Token) => CalculationValueType | undefined,
  ) {}

  parse(): Value {
    const result = this.expression(0, 0);
    if (this.peek().kind !== 'eof')
      syntax(this.peek(), 'Expected an operator or the end of the calculation.');
    if (this.lastFixed && this.lastFixed !== result.fixed && !this.issues.length)
      this.issue(this.lastFixed, 'PREP_CALC_AGGREGATE', 'Use FIXED as a standalone calculation.');
    return result;
  }

  private peek(): Token {
    return this.tokens[this.index];
  }

  private take(text: string): Token | undefined {
    if (this.peek().text.toUpperCase() === text) return this.tokens[this.index++];
    return undefined;
  }

  private expect(text: string): Token {
    return this.take(text) ?? syntax(this.peek(), `Expected ${text}.`);
  }

  private checkNesting(depth: number): void {
    if (depth > MAX_NESTING) {
      throw new CalculationError({
        ...this.peek(),
        code: 'PREP_CALC_LIMIT',
        message: 'Calculation nesting exceeds the validation limit.',
      });
    }
  }

  private expression(min: number, depth: number, grouped = false): Value {
    this.checkNesting(depth);
    let result = this.primary(depth);
    for (;;) {
      const token = this.peek();
      const operator = token.text.toUpperCase();
      const next = this.tokens[this.index + 1];
      if (operator === 'IN' || (operator === 'NOT' && next?.text.toUpperCase() === 'IN'))
        syntax(
          { start: token.start, end: operator === 'IN' ? token.end : next.end },
          operator === 'IN'
            ? 'Use equality comparisons joined by OR in place of IN.'
            : 'Use NOT around equality comparisons joined by OR in place of NOT IN.',
        );
      const rank = precedence.get(operator);
      if (rank === undefined || rank < min) return result;
      this.index++;
      const right = this.expression(operator === '^' ? rank : rank + 1, depth + 1, grouped);
      if (
        rank > 3 &&
        !grouped &&
        ((result.window === 'bare' && !right.window) || (right.window === 'bare' && !result.window))
      )
        syntax(
          token,
          'Put arithmetic that combines a window calculation and a scalar in parentheses.',
        );
      const resultType = this.binaryType(token, operator, result, right);
      result = {
        start: result.start,
        end: right.end,
        resultType,
        window: rank > 3 ? (result.window ?? right.window) : undefined,
      };
    }
  }

  private binaryType(
    token: Token,
    operator: string,
    left: Value,
    right: Value,
  ): CalculationValueType | undefined {
    const leftType = valueType(left);
    const rightType = valueType(right);
    if (operator === 'AND' || operator === 'OR') {
      const invalid = [left, right].find((operand) => {
        const type = valueType(operand);
        return type && type !== 'boolean';
      });
      if (!invalid) return 'boolean';
      this.issue(invalid, 'PREP_CALC_TYPE', `Use Boolean operands with ${operator}.`);
      return undefined;
    }
    if (precedence.get(operator) === 3) {
      if (!leftType || !rightType || leftType === rightType) return 'boolean';
    } else {
      if (!leftType || !rightType) return undefined;
      const type = arithmeticType(operator, leftType, rightType);
      if (type) return type;
    }
    this.issue(
      token,
      'PREP_CALC_TYPE',
      `Cannot use ${operator} with ${leftType} and ${rightType}.`,
    );
    return undefined;
  }

  private primary(depth: number): Value {
    const token = this.peek();
    if (token.kind === 'eof') return syntax(token, 'Expected a calculation expression.');
    this.index++;
    const word = token.text.toUpperCase();
    const next = depth + 1;
    if (word === '+') return syntax(token, 'Remove the leading + from the operand.');
    if (word === '-' || word === 'NOT') {
      const value = this.expression(word === 'NOT' ? 3 : 6, next);
      const numeric =
        word !== 'NOT' && value.literal?.kind === 'number' ? value.literal : undefined;
      const resultType = word === 'NOT' ? 'boolean' : 'number';
      const actual = valueType(value);
      if (actual && actual !== resultType) {
        this.issue(value, 'PREP_CALC_TYPE', `Use a ${resultType} operand with ${word}.`);
        return { start: token.start, end: value.end };
      }
      return {
        start: token.start,
        end: value.end,
        literalType:
          word === 'NOT' ? undefined : value.literalType === 'number' ? 'number' : undefined,
        resultType: word === 'NOT' || valueType(value) === 'number' ? resultType : undefined,
        literal: numeric ? { ...numeric, value: -numeric.value } : undefined,
      };
    }
    if (word === '(') {
      const value = this.expression(0, next, true);
      return {
        ...value,
        start: token.start,
        end: this.expect(')').end,
        window: value.window ? 'grouped' : undefined,
      };
    }
    if (word === '{') return this.clause(token, next);
    if (word === 'IF' || word === 'CASE') return this.conditional(token, word, next);
    if (token.kind === 'number')
      return {
        ...token,
        literalType: 'number',
        literal: {
          kind: 'number',
          value: Number(token.text),
          decimalForm: token.text.includes('.'),
        },
      };
    if (token.kind === 'string') {
      const quote = token.text[0];
      return {
        ...token,
        literalType: 'string',
        literal: {
          kind: 'string',
          value: token.text.slice(1, -1).replaceAll(quote + quote, () => quote),
        },
      };
    }
    if (token.kind === 'date') {
      const dateKind = dateLiteralKind(token.text.slice(1, -1));
      if (!dateKind)
        return syntax(
          token,
          'Use a valid date or time in #yyyy-MM-dd#, #yyyy-MM-dd HH:mm:ss#, or #HH:mm:ss# format, with optional milliseconds.',
        );
      return { ...token, literalType: 'date', dateKind };
    }
    if (word === 'TRUE' || word === 'FALSE') return { ...token, literalType: 'boolean' };
    if (word === 'NULL') return { ...token, literal: { kind: 'null' } };
    if (token.kind === 'word' && !reserved.has(word) && this.take('('))
      return this.call(token, next);
    if (token.kind !== 'field' && (token.kind !== 'word' || reserved.has(word)))
      return syntax(token, 'Expected a literal, field, function call, or calculation expression.');
    if (this.peek().text === '.')
      return syntax(this.peek(), 'Use one bracketed field or parameter reference.');
    return {
      start: token.start,
      end: token.end,
      field: true,
      resultType: this.resolveField?.(token),
    };
  }

  private conditional(token: Token, kind: 'IF' | 'CASE', depth: number): Value {
    const matchValues: Value[] = [];
    if (kind === 'CASE') {
      matchValues.push(this.expression(0, depth));
      this.expect('WHEN');
    }
    const branches: Value[] = [];
    do {
      const condition = this.expression(0, depth);
      if (kind === 'CASE') matchValues.push(condition);
      else {
        const type = valueType(condition);
        if (type && type !== 'boolean')
          this.issue(condition, 'PREP_CALC_TYPE', 'Use a Boolean condition in IF or ELSEIF.');
      }
      this.expect('THEN');
      branches.push(this.expression(0, depth));
    } while (this.take(kind === 'CASE' ? 'WHEN' : 'ELSEIF'));
    if (this.take('ELSE')) branches.push(this.expression(0, depth));
    const end = this.expect('END').end;
    this.requireCompatibleTypes(matchValues, 'CASE and WHEN values', true);
    this.requireCompatibleTypes(branches, `${kind} results`, true);
    return { start: token.start, end, resultType: sharedType(branches) };
  }

  private requireCompatibleTypes(values: Value[], context: string, checkExactDates = false): void {
    let expected: CalculationValueType | undefined;
    let dateKind: Value['dateKind'];
    for (const value of values) {
      const actual = valueType(value);
      if (!actual) continue;
      if (
        expected &&
        (expected !== actual ||
          (checkExactDates && dateKind && value.dateKind && dateKind !== value.dateKind))
      ) {
        this.issue(
          value,
          'PREP_CALC_TYPE',
          `${context} must have compatible types. Expected ${dateKind ?? expected}, received ${value.dateKind ?? actual}.`,
        );
        return;
      }
      expected = actual;
      dateKind ??= value.dateKind;
    }
  }

  private clause(token: Token, depth: number): Value {
    const keyword = this.peek().text.toUpperCase();
    if (keyword !== 'FIXED' && keyword !== 'PARTITION' && keyword !== 'ORDERBY')
      return syntax(this.peek(), 'Expected FIXED, PARTITION, or ORDERBY inside the braces.');
    this.index++;
    if (keyword === 'FIXED') this.lastFixed = token;
    if (keyword !== 'FIXED' || this.peek().text !== ':') {
      do {
        const key = this.expression(0, depth);
        if (!key.field) syntax(key, `Use field references as ${keyword} keys.`);
        if (keyword === 'ORDERBY' && !this.take('ASC')) this.take('DESC');
      } while (this.take(','));
    }
    this.expect(':');
    let body: Value;
    if (keyword === 'PARTITION') {
      if (this.peek().text !== '{' || this.tokens[this.index + 1]?.text.toUpperCase() !== 'ORDERBY')
        syntax(this.peek(), 'A PARTITION clause requires an ORDERBY clause after the colon.');
      body = this.clause(this.expect('{'), depth + 1);
    } else {
      body = this.clauseFunction(keyword, depth);
    }
    return {
      start: token.start,
      end: this.expect('}').end,
      resultType: valueType(body),
      fixed: keyword === 'FIXED' ? token : undefined,
      window: keyword === 'FIXED' ? undefined : 'bare',
    };
  }

  private clauseFunction(clause: FunctionClause, depth: number): Value {
    let parentheses = 0;
    while (this.take('(')) this.checkNesting(depth + ++parentheses);
    const token = this.peek();
    const functionKind = clause === 'FIXED' ? 'aggregate' : 'analytic';
    if (token.kind !== 'word' || reserved.has(token.text.toUpperCase()))
      syntax(token, `Use one ${functionKind} function after ${clause}.`);
    this.index++;
    if (!this.take('(')) syntax(token, `Use one ${functionKind} function after ${clause}.`);
    const result = this.call(token, depth + parentheses + 1, clause);
    while (parentheses-- > 0) this.expect(')');
    return result;
  }

  private call(token: Token, depth: number, clause?: FunctionClause): Value {
    const initialIssues = this.issues.length;
    const args: Value[] = [];
    if (this.peek().text !== ')') {
      do {
        args.push(this.expression(0, depth));
      } while (this.take(','));
    }
    const close = this.expect(')');
    const fn = prepFunctionByName.get(token.text.toUpperCase());
    let resultType: CalculationValueType | undefined;
    if (!fn) {
      this.issue(token, 'PREP_CALC_FUNCTION', `Unknown Prep function ${token.text.slice(0, 80)}.`);
    } else if (args.length < fn.minArgs || args.length > fn.maxArgs) {
      const required =
        fn.minArgs === fn.maxArgs ? String(fn.minArgs) : `${fn.minArgs} to ${fn.maxArgs}`;
      this.issue(
        token,
        'PREP_CALC_ARITY',
        `${fn.name} expects ${required} argument(s). Received ${args.length}.`,
      );
    } else {
      const minOrMax = fn.name === 'MIN' || fn.name === 'MAX';
      const aggregate = fn.category === 'Aggregate' || (minOrMax && args.length === 1);
      const analytic = fn.category === 'Analytic';
      if (clause === 'FIXED' && !aggregate)
        this.issue(token, 'PREP_CALC_AGGREGATE', 'Use one aggregate function directly in FIXED.');
      else if (clause === 'ORDERBY' && !analytic)
        this.issue(token, 'PREP_CALC_ORDER', 'Use an analytic function directly in ORDERBY.');
      else if (aggregate && clause !== 'FIXED')
        this.issue(token, 'PREP_CALC_AGGREGATE', `Use ${fn.name} inside FIXED.`);
      else if (analytic && clause !== 'ORDERBY')
        this.issue(token, 'PREP_CALC_ORDER', `Use ${fn.name} directly in ORDERBY.`);
      if (this.issues.length > initialIssues) return { start: token.start, end: close.end };
      args.forEach((value, index) => {
        const parameter = fn.parameters[index];
        const type = parameter.type;
        const actual = valueType(value);
        const literal = value.literal;
        if (type && actual && actual !== type)
          this.issue(
            value,
            'PREP_CALC_TYPE',
            value.literalType
              ? `${fn.name} argument ${index + 1} expects ${type}. Received a ${actual} literal.`
              : `${fn.name} argument ${index + 1} expects ${type}. Received ${actual}.`,
          );
        else if (
          fn.name === 'NTILE' &&
          (literal?.kind === 'null' ||
            (literal?.kind === 'number' && (literal.decimalForm || literal.value <= 0)))
        )
          this.issue(value, 'PREP_CALC_TYPE', 'NTILE needs a positive integer.');
        else if (
          parameter.name === 'weekStart' &&
          literal?.kind === 'string' &&
          !weekdayNames.has(literal.value.toLowerCase())
        )
          this.issue(value, 'PREP_CALC_TYPE', `${fn.name} needs a full weekday name in English.`);
      });
      resultType = fn.resultType;
      if (!resultType) {
        const values =
          fn.name === 'IIF' ? args.slice(1) : fn.category === 'Analytic' ? args.slice(0, 1) : args;
        if (fn.name === 'IIF' || fn.name === 'IFNULL' || minOrMax)
          this.requireCompatibleTypes(values, `${fn.name} values`);
        resultType = sharedType(values);
      }
    }
    return {
      start: token.start,
      end: close.end,
      resultType: this.issues.length === initialIssues ? resultType : undefined,
    };
  }

  private issue(span: Span, code: Issue['code'], message: string): void {
    if (this.issues.length < MAX_PREP_CALCULATION_DIAGNOSTICS)
      this.issues.push({ ...span, code, message });
  }
}

const braceCalculation = /^\{\s*(?:FIXED|ORDERBY|PARTITION)\b[\s\S]*\}$/i;

export function packPrepExpression(expression: string): string {
  // Prep reserves an outer brace pair in saved expressions for legacy parameter references.
  return braceCalculation.test(expression) ? '{' + expression + '}' : expression;
}

function unpackPrepExpression(expression: string): string {
  if (expression.startsWith('{{') && expression.endsWith('}}')) {
    const inner = expression.slice(1, -1);
    if (braceCalculation.test(inner)) return inner;
  }
  return expression;
}

export type PrepCalculationToken = Span & {
  kind: Token['kind'];
  text: string;
};

export function scanPrepCalculation(expression: string): PrepCalculationToken[] | undefined {
  const calculation = unpackPrepExpression(expression);
  if (calculation.length > MAX_PREP_CALCULATION_LENGTH) return undefined;
  try {
    return tokenize(calculation).map(({ kind, start, end }) => ({
      kind,
      text: calculation.slice(start, end),
      start,
      end,
    }));
  } catch (error) {
    if (!(error instanceof CalculationError)) throw error;
    return undefined;
  }
}

export function samePrepExpression(actual: string, expected: string): boolean | undefined {
  actual = unpackPrepExpression(actual);
  expected = unpackPrepExpression(expected);
  if (actual === expected) return true;
  if ([actual, expected].some((expression) => expression.length > MAX_PREP_CALCULATION_LENGTH))
    return undefined;
  try {
    const tokenText = (expression: string): string[] =>
      tokenize(expression).map(({ start, end }) => expression.slice(start, end));
    const left = tokenText(actual);
    const right = tokenText(expected);
    return left.length === right.length && left.every((text, index) => text === right[index]);
  } catch (error) {
    if (!(error instanceof CalculationError)) throw error;
    return undefined;
  }
}

export function validatePrepCalculation(
  expression: string,
  expectedType?: CalculationValueType,
  {
    reportMissingParameter,
    reportMissingField,
    reportResultType,
    fieldType,
    singleValueMovingAverage,
  }: {
    reportMissingParameter?: (id: string) => boolean;
    reportMissingField?: (name: string) => boolean;
    reportResultType?: (type: CalculationValueType) => void;
    fieldType?: (name: string) => CalculationValueType | undefined;
    singleValueMovingAverage?: boolean;
  } = {},
): PrepCalculationDiagnostic[] {
  const issues: Issue[] = [];
  const calculation = unpackPrepExpression(expression);
  const offset = calculation === expression ? 0 : 1;
  try {
    if (calculation.length > MAX_PREP_CALCULATION_LENGTH)
      throw new CalculationError({
        start: 0,
        end: 0,
        code: 'PREP_CALC_LIMIT',
        message: 'Calculation exceeds the validation size limit.',
      });
    const tokens = tokenize(calculation);
    if (reportMissingParameter) {
      const checked = new Set<string>();
      for (const { kind, start, end } of tokens) {
        if (issues.length >= MAX_PREP_CALCULATION_DIAGNOSTICS) break;
        if (kind !== 'field') continue;
        const id = calculationParameterId(calculation.slice(start, end));
        if (!id || checked.has(id)) continue;
        checked.add(id);
        if (!reportMissingParameter(id)) continue;
        issues.push({
          start,
          end,
          code: 'PREP_CALC_PARAMETER',
          message: `Unknown parameter ${id}.`,
        });
      }
    }
    const checkedFields = reportMissingField && new Set<string>();
    const resolveField =
      fieldType || reportMissingField
        ? ({ start, end, kind }: Token): CalculationValueType | undefined => {
            const text = calculation.slice(start, end);
            const name = kind === 'field' ? text.slice(1, -1).replaceAll(']]', ']') : text;
            // Parameter references have their own scope, including legacy names without UUIDs.
            if (name.startsWith('Parameters.')) return undefined;
            if (checkedFields && !checkedFields.has(name)) {
              checkedFields.add(name);
              if (issues.length < MAX_PREP_CALCULATION_DIAGNOSTICS && reportMissingField?.(name)) {
                const label = JSON.stringify(name);
                issues.push({
                  start,
                  end,
                  code: 'PREP_CALC_FIELD',
                  message:
                    label.length <= 100
                      ? `Field ${label} is absent after Keep Only.`
                      : 'Use a field retained by Keep Only.',
                });
              }
            }
            return fieldType?.(name);
          }
        : undefined;
    const result = new Parser(tokens, issues, resolveField).parse();
    if (!issues.length && singleValueMovingAverage) {
      const [brace, paren, divide, divisor] = tokens.slice(-5, -1);
      if (
        tokens[0]?.text === '(' &&
        tokens[1]?.text === '{' &&
        brace?.text === '}' &&
        paren?.text === ')' &&
        divide?.text === '/' &&
        divisor?.kind === 'number' &&
        divisor.text === '1' &&
        tokens.some(({ kind, text }) => kind === 'word' && text.toUpperCase() === 'LOOKUP')
      )
        issues.push({
          start: divide.start,
          end: divisor.end,
          code: 'PREP_CALC_MOVING_AVERAGE',
          message: 'Use LOOKUP without division when a visual moving average uses one value.',
        });
    }
    const actualType = valueType(result);
    if (!issues.length && expectedType && actualType && actualType !== expectedType)
      issues.push({
        start: result.start,
        end: result.end,
        code: 'PREP_CALC_TYPE',
        message: `Expected a ${expectedType} expression here.`,
      });
    if (!issues.length && actualType) reportResultType?.(actualType);
  } catch (error) {
    if (!(error instanceof CalculationError)) throw error;
    issues.push(error.issue);
  }
  if (!issues.length) return [];

  const lines = [0];
  // The offsets used by JavaScript strings and LSP UTF-16 positions have the same units.
  if (calculation.length <= MAX_PREP_CALCULATION_LENGTH)
    for (const line of expression.matchAll(/\r\n|\r|\n/g)) lines.push(line.index + line[0].length);
  const position = (offset: number): { line: number; character: number } => {
    let line = 0;
    let high = lines.length;
    while (line + 1 < high) {
      const middle = (line + high) >>> 1;
      if (lines[middle] <= offset) line = middle;
      else high = middle;
    }
    return { line, character: offset - lines[line] };
  };
  return issues
    .sort((a, b) => a.start - b.start)
    .slice(0, MAX_PREP_CALCULATION_DIAGNOSTICS)
    .map((issue) => ({
      range: { start: position(issue.start + offset), end: position(issue.end + offset) },
      severity: 1,
      source: 'tableau-prep',
      code: issue.code,
      message: issue.message,
    }));
}
