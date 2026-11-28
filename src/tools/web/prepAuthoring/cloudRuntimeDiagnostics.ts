import { calculations } from './flowCalculationDiagnostics.js';
import { isObject, type Obj, object } from './jsonRuntime.js';
import { type PrepCalculationToken, scanPrepCalculation } from './prepCalculationLanguage.js';
import { calculationParameterId } from './prepParameterBindings.js';
import { pointer, type SchemaDiagnostic } from './previewDiagnostics.js';

const loadCsvType = /^\.v\d+(?:_\d+)*\.LoadCsv$/u;
const unsupportedCloudConverter = 'ibm-1388_p103-2001';

function distinctFieldReferences(expression: string): Set<string> | undefined {
  const tokens = scanPrepCalculation(expression);
  if (!tokens) return undefined;
  const fields = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'field' || calculationParameterId(token.text)) continue;
    fields.add(token.text.slice(1, -1).replaceAll(']]', ']'));
  }
  return fields;
}

function stripOuterParentheses(tokens: PrepCalculationToken[]): PrepCalculationToken[] {
  for (;;) {
    if (tokens.length < 3 || tokens[0]?.text !== '(' || tokens.at(-1)?.text !== ')') return tokens;
    let depth = 0;
    let encloses = true;
    for (const [index, token] of tokens.entries()) {
      if (token.text === '(') depth++;
      else if (token.text === ')') depth--;
      if (depth === 0 && index < tokens.length - 1) {
        encloses = false;
        break;
      }
    }
    if (!encloses) return tokens;
    tokens = tokens.slice(1, -1);
  }
}

function literalNumber(tokens: PrepCalculationToken[]): number | undefined {
  const unwrapped = stripOuterParentheses(tokens);
  if (unwrapped.length !== 1 || unwrapped[0]?.kind !== 'number') return undefined;
  return Number(unwrapped[0].text);
}

function hasMakepoint4326(expression: string): boolean {
  const tokens = scanPrepCalculation(expression);
  if (!tokens) return false;
  for (const [index, token] of tokens.entries()) {
    if (
      token.kind !== 'word' ||
      token.text.toUpperCase() !== 'MAKEPOINT' ||
      tokens[index + 1]?.text !== '('
    )
      continue;
    const args: PrepCalculationToken[][] = [[]];
    let depth = 0;
    let closed = false;
    for (const part of tokens.slice(index + 1)) {
      if (part.text === '(') {
        depth++;
        if (depth > 1) args.at(-1)!.push(part);
        continue;
      }
      if (part.text === ')') {
        depth--;
        if (depth === 0) {
          closed = true;
          break;
        }
        args.at(-1)!.push(part);
        continue;
      }
      if (depth === 1 && part.text === ',') {
        args.push([]);
        continue;
      }
      if (depth >= 1) args.at(-1)!.push(part);
    }
    if (closed && args.length >= 3 && literalNumber(args[2]) === 4326) return true;
  }
  return false;
}

export function cloudRuntimeIssues(document: Obj): SchemaDiagnostic[] {
  const issues: SchemaDiagnostic[] = [];
  const flow = object(document.flow);
  for (const { path, record, key } of calculations(flow.nodes, '/flow/nodes')) {
    const expression = record[key];
    if (typeof expression !== 'string') continue;
    if (
      (key === 'leftExpression' || key === 'rightExpression') &&
      (distinctFieldReferences(expression)?.size ?? 0) > 1
    )
      issues.push({
        code: 'CLOUD_JOIN_MULTIPLE_FIELDS',
        path,
        message:
          'Calculate this join key on its input step. Cloud could not resolve a direct join expression that references several fields.',
      });
    if (hasMakepoint4326(expression))
      issues.push({
        code: 'CLOUD_MAKEPOINT_SRID',
        path,
        message:
          'Cloud could not initialize EPSG:4326 in the verified environment. Omit the SRID argument.',
      });
  }
  if (isObject(flow.nodes))
    for (const [id, value] of Object.entries(flow.nodes)) {
      if (
        !isObject(value) ||
        typeof value.nodeType !== 'string' ||
        !loadCsvType.test(value.nodeType)
      )
        continue;
      if (
        typeof value.charSet === 'string' &&
        value.charSet.toLowerCase() === unsupportedCloudConverter
      )
        issues.push({
          code: 'CLOUD_CSV_ENCODING',
          path: pointer(['flow', 'nodes', id, 'charSet']),
          message: 'Cloud cannot open this CSV text converter. Use a supported encoding.',
        });
    }
  return issues;
}
