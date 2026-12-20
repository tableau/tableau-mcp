/**
 * Pure worksheet-XML planners for the `refine-worksheet` desktop tool (refine fast lane).
 *
 * These functions are the ONLY place the tool decides WHAT to change. They take a single
 * fetched worksheet fragment (as returned by the External Client API sheet document
 * slice returns it), plan a MINIMAL patch, and either return the patched XML or a precise
 * refusal. They do NO I/O — the tool wraps them with fetch -> preflight -> apply-once ->
 * readback.
 *
 * Two operations only:
 *   - top_n: insert a native `function="end"` top/bottom filter on the sheet's single
 *     unambiguous categorical dimension CI, keyed by its single measure CI, then
 *     create/extend <slices>.
 *   - sort_direction: flip `direction` on an existing single self-closing <computed-sort>.
 *     The nested <sort class="computed-sort"> form crashes Desktop and is refused. When
 *     NO sort node exists yet, INSERT a safe self-closing <computed-sort> — but only under
 *     the confirmed simple-bar shape (exactly one categorical dimension + one measure, both
 *     on a shelf, single pane): the exact shape magnitude-simple-bar.xml ships (its sort
 *     node at :24). Any richer shape keeps the no-sort refusal.
 *
 * Refusal, not repair: anything outside this tiny envelope (ambiguous dims/measures, n
 * outside 1..50, sets/params/rollups, an existing Top-N, a nested/multiple
 * computed-sort, or an absent computed-sort on a shape richer than a simple bar) returns
 * `{ ok: false, reason }` so the caller can hand back to the standard authoring path
 * instead of entering whole-workbook XML surgery.
 *
 * Repo-agnostic by construction: this module imports only third-party XML libraries
 * (@xmldom/xmldom, xpath) — no tableau-mcp modules — so it is a byte-adoption candidate
 * for cross-repo lockstep. Derived values (field/CI names read out of the live, untrusted
 * worksheet XML) are XML-escaped before insertion; only closed enums and an integer count
 * ever reach an attribute unescaped.
 */
import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';
import * as xpath from 'xpath';

import { escapeXml } from '../binder/escape.js';
import { decodeXmlEntities } from '../xmlElement.js';

export type TopNEnd = 'top' | 'bottom';
export type SortDirection = 'ASC' | 'DESC';
export const TABLEAU_MARK_TYPES = [
  'automatic',
  'bar',
  'line',
  'area',
  'square',
  'circle',
  'shape',
  'text',
  'pie',
  'gantt_bar',
  'polygon',
] as const;
export type TableauMarkType = (typeof TABLEAU_MARK_TYPES)[number];

const MARK_CLASS_BY_TYPE = {
  automatic: 'Automatic',
  bar: 'Bar',
  line: 'Line',
  area: 'Area',
  square: 'Square',
  circle: 'Circle',
  shape: 'Shape',
  text: 'Text',
  pie: 'Pie',
  gantt_bar: 'GanttBar',
  polygon: 'Polygon',
} as const satisfies Record<TableauMarkType, string>;

export type TableauMarkClass = (typeof MARK_CLASS_BY_TYPE)[TableauMarkType];

export interface TopNPlan {
  ok: true;
  xml: string;
  /** DS-qualified CI of the filtered dimension — the readback confirmation target. */
  filterColumn: string;
}
export interface SortPlan {
  ok: true;
  xml: string;
  /** The computed-sort `column` (may be "") — the readback confirmation target. */
  column: string;
  direction: SortDirection;
}
export interface SortByFieldPlan extends SortPlan {
  /** The computed-sort `using` field — the readback confirmation target. */
  using: string;
}
export interface MarkTypePlan {
  ok: true;
  xml: string;
  markClass: TableauMarkClass;
}
export interface RefineRefusal {
  ok: false;
  reason: string;
}

/** Canonical measure-aggregation derivation -> the aggregation function used in the Top-N `expression`. */
const AGG_DERIVATIONS: Record<string, string> = {
  Sum: 'SUM',
  Avg: 'AVG',
  Count: 'COUNT',
  CountD: 'COUNTD',
  Median: 'MEDIAN',
  Min: 'MIN',
  Max: 'MAX',
  Stdev: 'STDEV',
  StdevP: 'STDEVP',
  Var: 'VAR',
  VarP: 'VARP',
  Attribute: 'ATTR',
};

/** Pill and summary-data labels that name an aggregation differently from the Top-N expression. */
const PILL_AGGREGATIONS: Record<string, string> = { CNT: 'COUNT', CNTD: 'COUNTD' };

interface ColumnInstance {
  name: string;
  column: string;
  derivation: string;
  type: string;
  tableCalc: boolean;
}

interface ColumnDefinition {
  name: string;
  caption: string;
}

interface ComputedSortTarget {
  /** XML slice to replace: the whole computed-sort pair, or the child inside a safe wrapper. */
  tag: string;
  column: string;
}

const refuse = (reason: string): RefineRefusal => ({ ok: false, reason });

export function planMarkType(
  xml: string,
  opts: { markType: TableauMarkType },
): MarkTypePlan | RefineRefusal {
  const markClass = (MARK_CLASS_BY_TYPE as Record<string, TableauMarkClass | undefined>)[
    opts.markType
  ];
  if (!markClass) {
    return refuse(`unsupported mark type ${JSON.stringify(opts.markType)}.`);
  }

  const panes = [...xml.matchAll(/<pane(?=[\s/>])/g)];
  if (panes.length !== 1) {
    return refuse(`mark_type requires exactly one pane (found ${panes.length}).`);
  }

  const marks = [...xml.matchAll(/<mark(?=[\s/>])[^>]*>/g)];
  if (marks.length !== 1) {
    return refuse(`mark_type requires exactly one mark (found ${marks.length}).`);
  }
  const markTag = marks[0][0];
  if (!/\sclass=(?:'[^']*'|"[^"]*")/.test(markTag)) {
    return refuse('the worksheet mark has no class attribute to change safely.');
  }

  const patchedMark = markTag.replace(
    /(\s)class=(?:'[^']*'|"[^"]*")/,
    (_m, space: string) => `${space}class='${markClass}'`,
  );
  return { ok: true, xml: xml.replace(markTag, () => patchedMark), markClass };
}

// Readback tolerates recoverable errors, but a repaired tree could hide a sort key's dependencies.
function parseXml(xml: string, strict = false): Document | null {
  try {
    const parser = new DOMParser({ onError: strict ? onErrorStopParsing : () => {} });
    const doc = parser.parseFromString(String(xml ?? '').trim(), 'text/xml') as unknown as Document;
    return doc ?? null;
  } catch {
    return null;
  }
}

/** The index of the `>` that ends an open tag, scanning from `from`; -1 if it never ends. */
function openTagEnd(xml: string, from: number): number {
  let quote = '';
  for (let i = from; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

interface OpenTag {
  attrs: string;
  end: number;
  selfClosing: boolean;
}

/** Each `<tag …>` open tag in order, in one pass. The scan stops at an open tag that never ends. */
function openTags(xml: string, tag: string): OpenTag[] {
  const out: OpenTag[] = [];
  const start = new RegExp(`<${tag}(?=[\\s/>])`, 'g');
  while (start.test(xml)) {
    const end = openTagEnd(xml, start.lastIndex);
    if (end < 0) break;
    const attrs = xml.slice(start.lastIndex, end);
    out.push({ attrs, end: end + 1, selfClosing: attrs.endsWith('/') });
    start.lastIndex = end + 1;
  }
  return out;
}

const ATTRIBUTE = /\s*(?:([^\s='"<>/]+)\s*=\s*(?:'([^']*)'|"([^"]*)")|\S)/gy;

/** An attribute value from an open tag or its attribute text. Text inside a value is never an attribute. */
function attrVal(attrs: string, key: string): string {
  const tagName = attrs.match(/^\s*<[^\s/>]+/);
  for (const m of attrs.slice(tagName ? tagName[0].length : 0).matchAll(ATTRIBUTE)) {
    if (m[1] === undefined) break;
    if (m[1] === key) return m[2] ?? m[3] ?? '';
  }
  return '';
}

/** Every attribute of an open tag's attribute text, or null when any of it isn't one `key='…'`/`key="…"`. */
function readAttributes(attrs: string): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const m of (attrs.endsWith('/') ? attrs.slice(0, -1) : attrs).matchAll(ATTRIBUTE)) {
    if (m[1] === undefined || out.has(m[1])) return null;
    out.set(m[1], m[2] ?? m[3] ?? '');
  }
  return out;
}

/** A worksheet cut out of its workbook loses the root's `xmlns:user` declaration, so declare it on the root. */
function declareUserNamespace(xml: string): string {
  const prolog = xml.match(
    /^(?:\s|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE(?:[^[\]>'"]|'[^']*'|"[^"]*"|\[(?:[^\]'"]|'[^']*'|"[^"]*")*\])*>)*/,
  );
  const rootName = /<[^\s/>!?]+/y;
  rootName.lastIndex = prolog ? prolog[0].length : 0;
  const root = xml.match(rootName);
  if (!root) return xml;
  const from = rootName.lastIndex;
  const end = openTagEnd(xml, from);
  if (end < 0 || attrVal(xml.slice(from, end), 'xmlns:user')) return xml;
  return `${xml.slice(0, from)} xmlns:user='http://www.tableausoftware.com/xml/user'${xml.slice(from)}`;
}

const UNREADABLE_DECLARATION =
  "this sheet has a field declaration (<column-instance>) this tool can't read, so it won't change the sheet.";

/**
 * All `<column-instance>` declarations, or null when any one can't be read (an open tag that
 * never ends, swallows the next one, has no name, repeats an attribute, or holds text that
 * isn't an attribute).
 * `tableCalc` marks a name with a `<table-calc>` child in any declaration.
 */
function parseColumnInstances(xml: string): ColumnInstance[] | null {
  const starts = (re: RegExp): number[] => Array.from(xml.matchAll(re), (m) => m.index ?? 0);
  const closes = starts(/<\/column-instance\s*>/g);
  const tableCalcs = starts(/<table-calc\b/g);
  const tags = openTags(xml, 'column-instance');
  if (tags.length !== starts(/<column-instance(?=[\s/>])/g).length) return null;
  let close = 0;
  let calc = 0;
  const out: ColumnInstance[] = [];
  for (const { attrs, end, selfClosing } of tags) {
    while (close < closes.length && closes[close] < end) close++;
    while (calc < tableCalcs.length && tableCalcs[calc] < end) calc++;
    const read = readAttributes(attrs);
    const name = read?.get('name');
    if (!read || !name) return null;
    out.push({
      name,
      column: read.get('column') ?? '',
      derivation: read.get('derivation') ?? '',
      type: read.get('type') ?? '',
      // The body runs from the open tag to the next closing tag.
      tableCalc:
        !selfClosing &&
        close < closes.length &&
        calc < tableCalcs.length &&
        tableCalcs[calc] < closes[close],
    });
  }
  const tableCalcNames = new Set(out.filter((ci) => ci.tableCalc).map((ci) => ci.name));
  return out.map((ci) => ({ ...ci, tableCalc: tableCalcNames.has(ci.name) }));
}

/** All field `<column>` declarations keyed by their internal field name. */
function parseColumns(xml: string): Map<string, ColumnDefinition> {
  const out = new Map<string, ColumnDefinition>();
  for (const { attrs } of openTags(xml, 'column')) {
    const name = attrVal(attrs, 'name');
    if (!name) continue;
    out.set(name, { name, caption: attrVal(attrs, 'caption') });
  }
  return out;
}

/** The datasource name — from the dependencies block, else the first <datasource>. */
function datasourceName(xml: string): string {
  const dep = xml.match(/<datasource-dependencies\b[^>]*\bdatasource=(?:'([^']*)'|"([^"]*)")/);
  if (dep) return dep[1] ?? dep[2] ?? '';
  const ds = xml.match(/<datasource\b[^>]*\bname=(?:'([^']*)'|"([^"]*)")/);
  return ds ? (ds[1] ?? ds[2] ?? '') : '';
}

/**
 * Internal pseudo-fields (Measure Names / Measure Values and any `[:...]` internal
 * column) match the nominal/quantitative derivation patterns but are NOT real dims or
 * measures — never treat them as the sheet's single dimension/measure.
 */
function isPseudoFieldCi(ci: ColumnInstance): boolean {
  return /^\[:/.test(ci.column) || ci.column === '[Multiple Values]';
}

/** A plain categorical dimension CI: nominal + None derivation (e.g. [none:Region:nk]). */
function isDimensionCi(ci: ColumnInstance): boolean {
  return !isPseudoFieldCi(ci) && ci.type === 'nominal' && ci.derivation === 'None';
}

/**
 * Discrete shelf sort target — Tableau Field::IsDiscrete() (Nominal|Ordinal), minus
 * measure aggregations (a discrete SUM is ordinal but is a key, not an axis) and
 * pseudo-fields. YEAR/MONTH date parts are ordinal + Year/Month, so they count.
 */
function isDiscreteSortCi(ci: ColumnInstance): boolean {
  return (
    !isPseudoFieldCi(ci) &&
    (ci.type === 'nominal' || ci.type === 'ordinal') &&
    !Object.prototype.hasOwnProperty.call(AGG_DERIVATIONS, ci.derivation)
  );
}

/** A measure CI: quantitative with a canonical aggregation derivation (e.g. [sum:Sales:qk]). */
function isMeasureCi(ci: ColumnInstance): boolean {
  return (
    !isPseudoFieldCi(ci) &&
    ci.type === 'quantitative' &&
    Object.prototype.hasOwnProperty.call(AGG_DERIVATIONS, ci.derivation)
  );
}

function isUserMeasure(ci: ColumnInstance): boolean {
  return !isPseudoFieldCi(ci) && ci.type === 'quantitative' && ci.derivation === 'User';
}

const TABLE_CALC_CALL =
  /\b(?:(?:RUNNING_|WINDOW_|RANK|SCRIPT_|MODEL_)\w*|LOOKUP|PREVIOUS_VALUE|INDEX|FIRST|LAST|SIZE|TOTAL)\s*\(/i;

const CALC_KEYWORD =
  /^(?:IF|THEN|ELSE|ELSEIF|END|CASE|WHEN|AND|OR|NOT|IN|TRUE|FALSE|NULL|FIXED|INCLUDE|EXCLUDE)$/i;

type CalcVerdict = 'ok' | 'table-calc' | 'unknown';

// Tableau escapes a quote by doubling it; a backslash is a literal character.
const FORMULA_TOKEN =
  /"(?:[^"]|"")*"|'(?:[^']|'')*'|(\[(?:\]\]|[^\]])*\])(?:\s*\.\s*(\[(?:\]\]|[^\]])*\]))?|\/\/[^\r\n\v\f\u0085\u2028\u2029]*|\/\*[\s\S]*?\*\//g;

/** Unqualified `[field]` references in a calculation formula, outside strings and comments. */
export function formulaFieldReferences(formula: string): string[] {
  return Array.from(formula.matchAll(FORMULA_TOKEN))
    .filter(([, field, qualified]) => field && !qualified)
    .map(([, field]) => field);
}

function aggregateCalcPredicate(block: Element | null): (ci: ColumnInstance) => CalcVerdict {
  if (!block) return () => 'unknown';
  const instances = xpath.select('./column-instance', block) as Element[];
  const columns = xpath.select('./column', block) as Element[];
  const users = instances.filter((ci) => ci.getAttribute('derivation') === 'User');
  const userColumns = new Set(users.map((ci) => ci.getAttribute('column')));
  const tableCalcColumns = new Set(
    users.filter((ci) => xpath.select1('.//table-calc', ci)).map((ci) => ci.getAttribute('column')),
  );
  const proven = new Map<string, CalcVerdict>();

  function checkColumn(name: string, seen: Set<string>): CalcVerdict {
    if (tableCalcColumns.has(name)) return 'table-calc';
    const cached = proven.get(name);
    if (cached) return cached;
    if (seen.has(name)) return 'unknown';
    seen.add(name);
    const verdict = inspectColumn(name, seen);
    // A cycle can hide evidence that another traversal will find.
    if (verdict !== 'unknown') proven.set(name, verdict);
    return verdict;
  }

  function inspectColumn(name: string, seen: Set<string>): CalcVerdict {
    const matches = columns.filter((col) => col.getAttribute('name') === name);
    const verdicts = matches.map((col) => inspectDeclaration(col, name, seen));
    if (verdicts.includes('table-calc')) return 'table-calc';
    // Two declarations of one name can't show which one Tableau reads.
    return verdicts.length === 1 ? verdicts[0] : 'unknown';
  }

  function inspectDeclaration(col: Element, name: string, seen: Set<string>): CalcVerdict {
    if (xpath.select1('.//table-calc', col)) return 'table-calc';
    const calculations = xpath.select('./calculation', col) as Element[];
    if (!calculations.length) return userColumns.has(name) ? 'unknown' : 'ok';

    let verdict: CalcVerdict = calculations.length === 1 ? 'ok' : 'unknown';
    const refs = new Set<string>();
    for (const calc of calculations) {
      const formula = calc.getAttribute('formula') ?? '';
      const expression = formula.replace(
        FORMULA_TOKEN,
        (token, field?: string, qualified?: string) => {
          if (token.startsWith('/')) return ' ';
          if (qualified) {
            verdict = 'unknown';
          } else if (field) {
            refs.add(field);
          }
          return ' 0 ';
        },
      );
      if (TABLE_CALC_CALL.test(expression)) return 'table-calc';
      for (const [word] of expression.matchAll(/\b[A-Za-z_]\w*\b(?!\s*\()/g)) {
        if (!CALC_KEYWORD.test(word)) verdict = 'unknown';
      }
      if (
        calc.getAttribute('class') !== 'tableau' ||
        !expression.trim() ||
        /["'[\]]|\/\*|[^\t\n\r -~]/.test(expression) ||
        /\./.test(expression.replace(/\d*\.\d+|\d+\.?/g, ' '))
      ) {
        verdict = 'unknown';
      }
    }
    for (const ref of refs) {
      const dependency = checkColumn(ref, seen);
      if (dependency === 'table-calc') return 'table-calc';
      if (dependency === 'unknown') verdict = 'unknown';
    }
    return verdict;
  }

  return (ci) => {
    if (!isUserMeasure(ci)) return 'unknown';
    const name = decodeXmlEntities(ci.name);
    const column = decodeXmlEntities(ci.column);
    const matches = instances.filter((instance) => instance.getAttribute('name') === name);
    if (matches.some((instance) => xpath.select1('.//table-calc', instance))) return 'table-calc';
    const exact =
      matches.length === 1 &&
      matches[0].getAttribute('column') === column &&
      matches[0].getAttribute('derivation') === ci.derivation &&
      matches[0].getAttribute('type') === ci.type;
    // A quick table calc on another instance of this field leaves this instance plain.
    if (exact) return inspectColumn(column, new Set([column]));
    // Declarations that disagree prove nothing, but a table calc in any of them still counts.
    const named = new Set([column, ...matches.map((instance) => instance.getAttribute('column'))]);
    for (const col of named) {
      if (col && inspectColumn(col, new Set([col])) === 'table-calc') return 'table-calc';
    }
    return 'unknown';
  };
}

function sortAggregation(ci: ColumnInstance): string {
  return ci.derivation === 'User' ? 'AGG' : AGG_DERIVATIONS[ci.derivation];
}

function unbracket(value: string): string {
  const m = value.match(/^\[(.*)\]$/);
  return m ? m[1] : value;
}

function normalizeCaption(value: string | undefined): string {
  return decodeXmlEntities((value ?? '').trim()).toLocaleLowerCase();
}

/** Logical `[ds].[ci]` from regex-captured XML (which may still contain `&amp;`). */
function qualifiedCiRef(ds: string, ciName: string): string {
  return `[${decodeXmlEntities(ds)}].${decodeXmlEntities(ciName)}`;
}

function fieldCaptionCandidates(
  ci: ColumnInstance,
  columns: Map<string, ColumnDefinition>,
): string[] {
  const col = columns.get(ci.column);
  return [
    ...new Set(
      [col?.caption, col?.name && unbracket(col.name), unbracket(ci.column)].filter(
        Boolean,
      ) as string[],
    ),
  ];
}

function matchesCaption(value: string, columns: Map<string, ColumnDefinition>, ds: string) {
  const wanted = normalizeCaption(value);
  return (ci: ColumnInstance): boolean =>
    [...fieldCaptionCandidates(ci, columns), ci.name, ds ? `[${ds}].${ci.name}` : ''].some(
      (name) => name && normalizeCaption(name) === wanted,
    );
}

const UNKNOWN_CALC =
  "This tool can't confirm this calculated field isn't a table calculation, so it can't sort by it.";

function availableCaptions(
  candidates: ColumnInstance[],
  columns: Map<string, ColumnDefinition>,
): string {
  return (
    candidates
      .flatMap((ci) => fieldCaptionCandidates(ci, columns))
      .sort()
      .join(', ') || '(none)'
  );
}

function resolveCiByCaption(
  cis: ColumnInstance[],
  columns: Map<string, ColumnDefinition>,
  caption: string | undefined,
  kind: 'target field' | 'sort-by field',
  ds: string,
  aggregateCalcXml?: () => Element | null,
): ColumnInstance | RefineRefusal {
  if (!caption?.trim()) return refuse(`${kind} caption is required.`);

  const calcVerdict =
    aggregateCalcXml && cis.some(isUserMeasure)
      ? aggregateCalcPredicate(aggregateCalcXml())
      : undefined;
  const candidates = cis.filter((ci) =>
    kind === 'target field'
      ? isDiscreteSortCi(ci)
      : (isMeasureCi(ci) && !ci.tableCalc) || calcVerdict?.(ci) === 'ok',
  );
  function refuseWithCaptions(reason: string): RefineRefusal {
    return refuse(
      `${reason} Available ${kind} captions: ${availableCaptions(candidates, columns)}.`,
    );
  }

  const matchesValue = (value: string): ((ci: ColumnInstance) => boolean) =>
    matchesCaption(value, columns, ds);

  function resolveExact(value: string): ColumnInstance | RefineRefusal | undefined {
    const eligible = candidates.filter(matchesValue(value));
    if (eligible.length === 1) return eligible[0];
    if (eligible.length > 1) {
      return refuse(`ambiguous ${kind} caption "${value}" matched ${eligible.length} fields.`);
    }

    const onSheet = cis.filter(matchesValue(value));
    if (!onSheet.length) return undefined;
    const prefix = `"${value}" is on this sheet.`;
    if (kind === 'target field') {
      return refuseWithCaptions(`${prefix} This tool can't use this field as the sort target.`);
    }
    if (calcVerdict && onSheet.every(isUserMeasure)) {
      const reason = onSheet.every((ci) => calcVerdict(ci) === 'table-calc')
        ? "This tool can't sort by a table calculation."
        : UNKNOWN_CALC;
      return refuseWithCaptions(`${prefix} ${reason}`);
    }
    if (aggregateCalcXml === undefined && onSheet.every((ci) => ci.derivation === 'User')) {
      return refuseWithCaptions(
        `${prefix} This tool can't sort by a calculated field with derivation="User".`,
      );
    }
    if (onSheet.every((ci) => ci.tableCalc)) {
      return refuseWithCaptions(`${prefix} This tool can't sort by a table calculation.`);
    }
    return refuseWithCaptions(`${prefix} Pick a sort-by field from the available captions.`);
  }

  const exact = resolveExact(caption);
  if (exact) return exact;
  const unknown = refuseWithCaptions(`unknown ${kind} caption "${caption}".`);
  if (kind !== 'sort-by field') return unknown;

  // A wrapper or brackets can suggest a retry, but stripping them could silently select another field.
  const trimmed = caption.trim();
  const wrapper = trimmed.match(/^([a-z]+)\(([^()]+)\)$/i);
  const aggregation = wrapper
    ? (PILL_AGGREGATIONS[wrapper[1].toUpperCase()] ?? wrapper[1].toUpperCase())
    : undefined;
  if (
    aggregation &&
    aggregation !== 'AGG' &&
    !Object.values(AGG_DERIVATIONS).includes(aggregation)
  ) {
    return unknown;
  }

  const inner = (wrapper ? wrapper[2] : trimmed).trim();
  for (const value of new Set([inner, unbracket(inner).trim()])) {
    if (!value || value === trimmed) continue;
    // Hint only when retrying it selects this same instance.
    const suggest = (
      sortByField: string,
      intended: ColumnInstance,
      otherwise: RefineRefusal,
    ): RefineRefusal =>
      (intended.derivation === 'User' || !intended.tableCalc) &&
      resolveExact(sortByField) === intended
        ? refuseWithCaptions(`For ${caption}, use sortByField=${JSON.stringify(sortByField)}.`)
        : otherwise;
    if (aggregation) {
      const sameAggregation = candidates
        .filter(matchesValue(value))
        .filter((ci) => sortAggregation(ci) === aggregation);
      if (sameAggregation.length > 1) {
        return refuse(
          `ambiguous ${kind} caption "${caption}" matched ${sameAggregation.length} fields.`,
        );
      }
      const shared = candidates.filter(matchesValue(value)).length;
      if (sameAggregation.length === 1 && shared > 1) {
        return suggest(
          decodeXmlEntities(sameAggregation[0].name),
          sameAggregation[0],
          refuse(`ambiguous ${kind} caption "${caption}" matched ${shared} fields.`),
        );
      }
    }
    const match = resolveExact(value);
    if (!match) continue;
    if (!('name' in match)) return match;
    if (aggregation && sortAggregation(match) !== aggregation) {
      const used = `${sortAggregation(match)}(${fieldCaptionCandidates(match, columns)[0] ?? value})`;
      return refuseWithCaptions(
        `"${caption}" doesn't match the aggregation on this sheet, which uses ${used}.`,
      );
    }
    return suggest(value, match, unknown);
  }
  return unknown;
}

/**
 * Detect a construct that puts the sheet OUTSIDE the envelope. Returns a short kind
 * ("calc"|"set"|"param") or null. Order matters only for the message; all three refuse.
 */
function unsupportedConstruct(xml: string, cis: ColumnInstance[]): 'calc' | 'set' | 'param' | null {
  if (cis.some((c) => c.derivation === 'User')) return 'calc';
  // `<group ` / `<group>` is a set/group; `<groupfilter` (no boundary) is NOT matched.
  if (/<group(\s|>)/.test(xml)) return 'set';
  if (/\[Parameters\]/.test(xml) || /\bparam-domain-type=/.test(xml)) return 'param';
  return null;
}

/** A Top-N filter is already present iff any groupfilter carries `function="end"`. */
function hasExistingTopN(xml: string): boolean {
  return /function=(?:'end'|"end")/.test(xml);
}

function buildTopNFilter(p: {
  filterColumn: string;
  count: number;
  end: TopNEnd;
  direction: SortDirection;
  expression: string;
  level: string;
}): string {
  return (
    `<filter class='categorical' column='${p.filterColumn}'>` +
    `<groupfilter function='end' end='${p.end}' count='${p.count}' user:ui-top-by-field='true' units='records' user:ui-marker='end'>` +
    `<groupfilter function='order' direction='${p.direction}' expression='${p.expression}' user:ui-marker='order'>` +
    `<groupfilter function='level-members' level='${p.level}' user:ui-enumeration='all' user:ui-marker='enumerate' />` +
    '</groupfilter>' +
    '</groupfilter>' +
    '</filter>'
  );
}

function maskXmlMarkup(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g, (m) =>
    ' '.repeat(m.length),
  );
}

export function sheetViewScan(xml: string): string {
  const scan = maskXmlMarkup(xml);
  const end = scan.search(/<\/view\s*>|<panes[\s/>]/);
  return end < 0 ? scan : scan.slice(0, end);
}

export function insertFilterAndSlices(
  xml: string,
  filterXml: string,
  sliceEntryText: string,
): string | null {
  const scan = sheetViewScan(xml);
  const close = Array.from(scan.matchAll(/<\/datasource-dependencies\s*>/g)).at(-1);
  if (!close) return null;
  const at = close.index + close[0].length;
  const entry = `<column>${sliceEntryText}</column>`;
  const slices = `<slices>${entry}</slices>`;
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const empty = /<slices\b[^>]*\/>/.exec(scan);
  const full = /<slices\b[^>]*>[\s\S]*?(<\/slices\s*>)/.exec(scan);
  const aggregation = scan.search(/<aggregation\b/);

  if (empty) {
    edits.push({ start: empty.index, end: empty.index + empty[0].length, text: slices });
  } else if (full) {
    const end = full.index + full[0].length;
    const block = declareUserNamespace(xml.slice(full.index, end));
    const columns = parseXml(block, true)?.getElementsByTagName('column');
    const value = parseXml(entry, true)?.documentElement.textContent;
    if (!Array.from(columns ?? []).some((column) => column.textContent === value)) {
      const start = end - full[1].length;
      edits.push({ start, end: start, text: entry });
    }
  } else if (aggregation >= 0) {
    const indent = xml.slice(0, aggregation).match(/\s*$/)?.[0] ?? '';
    edits.push({ start: aggregation, end: aggregation, text: slices + indent });
  } else {
    filterXml += `\n      ${slices}`;
  }

  // At equal offsets, insert slices first so the filter lands before them.
  edits.push({ start: at, end: at, text: `\n      ${filterXml}` });
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    xml = xml.slice(0, start) + text + xml.slice(end);
  }
  return xml;
}

/**
 * Plan a Top-N filter on the worksheet's single categorical dimension by its single
 * measure. Refuses per the kill criteria. Pure: returns patched XML or a refusal.
 */
export function planTopN(
  xml: string,
  opts: { n: number; end?: TopNEnd },
): TopNPlan | RefineRefusal {
  const n = opts.n;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 50) {
    return refuse(`top_n.n must be an integer between 1 and 50 (got ${JSON.stringify(opts.n)}).`);
  }
  const end: TopNEnd = opts.end ?? 'top';
  if (end !== 'top' && end !== 'bottom') {
    return refuse(`top_n.end must be "top" or "bottom" (got ${JSON.stringify(opts.end)}).`);
  }

  const cis = parseColumnInstances(xml);
  if (!cis) return refuse(UNREADABLE_DECLARATION);
  const unsupported = unsupportedConstruct(xml, cis);
  if (unsupported === 'calc') {
    return refuse(
      'the worksheet uses a calculated field (derivation="User"); Top-N over calcs is out of scope for this refinement.',
    );
  }
  if (unsupported === 'set') {
    return refuse(
      'the worksheet uses a set/group; set-based Top-N is out of scope for this refinement.',
    );
  }
  if (unsupported === 'param') {
    return refuse(
      'the worksheet references a parameter; parameterized Top-N is out of scope for this refinement.',
    );
  }

  const dims = cis.filter(isDimensionCi);
  if (dims.length === 0)
    return refuse('could not identify a single categorical dimension to rank.');
  if (dims.length > 1) {
    return refuse('more than one categorical dimension is present; the Top-N target is ambiguous.');
  }

  const measures = cis.filter(isMeasureCi);
  if (measures.length === 0) return refuse('could not identify a single measure to rank by.');
  if (measures.length > 1) {
    return refuse('more than one measure is present; the ranking measure is ambiguous.');
  }

  if (hasExistingTopN(xml)) {
    return refuse(
      'a Top-N (function="end") filter already exists; refusing to patch an existing filter without risking <slices>/<aggregation> ordering.',
    );
  }
  const sources = openTags(sheetViewScan(xml), 'datasource-dependencies')
    .map(({ attrs }) => decodeXmlEntities(attrVal(attrs, 'datasource')))
    .filter((name) => name !== 'Parameters');
  if (sources.length > 1) {
    return refuse(
      "this sheet uses fields from more than one data source, so this tool can't add a Top-N filter.",
    );
  }
  const ds = sources[0];
  if (!ds) return refuse('could not determine the worksheet datasource name.');

  const dim = { ...dims[0], name: decodeXmlEntities(dims[0].name) };
  const measure = measures[0];
  const func = AGG_DERIVATIONS[measure.derivation];
  const expression = `${func}(${decodeXmlEntities(measure.column)})`;
  const direction: SortDirection = end === 'top' ? 'DESC' : 'ASC';
  // Returned raw (used for the readback xpath + tool label); escaped only at insertion.
  const filterColumn = `[${ds}].${dim.name}`;

  const filterXml = buildTopNFilter({
    filterColumn: escapeXml(filterColumn),
    count: n,
    // Desktop keeps the ordered-list head; ASC vs DESC selects bottom vs top members.
    end: 'top',
    direction,
    expression: escapeXml(expression),
    level: escapeXml(dim.name),
  });
  const out = insertFilterAndSlices(xml, filterXml, escapeXml(filterColumn));
  if (out === null) {
    return refuse(
      'the worksheet <view> has no <datasource-dependencies> anchor; cannot place the filter safely before <slices>/<aggregation>.',
    );
  }
  return { ok: true, xml: out, filterColumn };
}

/** The text of a single shelf (`rows`/`cols`) — where placed (bound) pills appear DS-qualified. */
function shelfText(xml: string, shelf: 'rows' | 'cols'): string {
  return xml.match(new RegExp(`<${shelf}\\b[^>]*>([\\s\\S]*?)</${shelf}>`))?.[1] ?? '';
}

function orderedShelfDims(shelf: string, ds: string, dims: ColumnInstance[]): ColumnInstance[] {
  return dims
    .map((ci) => ({ ci, idx: shelf.indexOf(`[${ds}].${ci.name}`) }))
    .filter((entry) => entry.idx >= 0)
    .sort((a, b) => a.idx - b.idx)
    .map((entry) => entry.ci);
}

/** True if a value carries any XML-special char that would break a single-quoted attribute. */
function hasXmlSpecialChars(value: string): boolean {
  return /['"<>&]/.test(value);
}

/**
 * Plan the INSERTION of a safe self-closing <computed-sort> on an UNSORTED sheet, but
 * ONLY when the sheet is the confirmed simple-bar shape magnitude-simple-bar.xml ships:
 * exactly one categorical dimension + one measure (and no other CIs), both bound to a
 * shelf, a single pane, and none of the out-of-envelope constructs (calc/set/param/
 * table-calc). Attributes/placement mirror that template's sort node (:24):
 *   <computed-sort column='[ds].[dimCI]' direction='…' using='[ds].[measureCI]' />
 * placed right after </datasource-dependencies>. The node is the self-closing form the
 * lossy-apply detector explicitly recommends (it round-trips as <computed-sort>, never a
 * dropped <shelf-sort-v2>), so it cannot trip shelf-sort-v2 loss. Returns a SortPlan when
 * the shape is safe, else null so the caller keeps the standard no-sort refusal — we never
 * guess a sort for a richer shape.
 */
function planSortInsertion(xml: string, direction: SortDirection): SortPlan | null {
  const cis = parseColumnInstances(xml);
  // Out-of-envelope constructs (calc/set/param) or a table calc → do not guess.
  if (!cis || unsupportedConstruct(xml, cis) !== null) return null;
  if (/<table-calc\b/.test(xml)) return null;
  // Dual-axis / layered marks show up as multiple panes; the simple bar has exactly one.
  if ((xml.match(/<pane\b/g) ?? []).length !== 1) return null;
  // Exactly ONE dependency block, or the insertion anchor (its </…>) is ambiguous and the
  // node could land between blocks. The simple bar has a single dependency block.
  if ((xml.match(/<datasource-dependencies\b/g) ?? []).length !== 1) return null;
  // Exactly the template's two CIs: one categorical dimension + one measure, nothing else.
  if (cis.length !== 2) return null;
  const dims = cis.filter(isDimensionCi);
  const measures = cis.filter(isMeasureCi);
  if (dims.length !== 1 || measures.length !== 1) return null;

  const ds = datasourceName(xml);
  if (!ds) return null;
  if (!/<\/datasource-dependencies>/.test(xml)) return null;

  const column = `[${ds}].${dims[0].name}`;
  const using = `[${ds}].${measures[0].name}`;
  // The attribute values are string-built into single-quoted attributes; a datasource name
  // or CI carrying a quote/angle-bracket/ampersand would emit malformed XML. Refuse rather
  // than guess an escaping — refusal falls back to the always-safe standard path.
  if (hasXmlSpecialChars(column) || hasXmlSpecialChars(using)) return null;
  // The simple bar binds the dimension to exactly one shelf and the measure to the other.
  // A dimension present on BOTH shelves (or the two sharing a shelf) is not that shape —
  // check each shelf separately rather than the concatenation (manifest hazard
  // "computed-sort-pill-coupling": the dimension is what we order, the measure is the key).
  const rows = shelfText(xml, 'rows');
  const cols = shelfText(xml, 'cols');
  const dimOnRows = rows.includes(column);
  const dimOnCols = cols.includes(column);
  const measOnRows = rows.includes(using);
  const measOnCols = cols.includes(using);
  const boundLikeSimpleBar =
    (dimOnRows && !dimOnCols && measOnCols && !measOnRows) ||
    (dimOnCols && !dimOnRows && measOnRows && !measOnCols);
  if (!boundLikeSimpleBar) return null;

  const node = `<computed-sort column='${column}' direction='${direction}' using='${using}' />`;
  const out = xml.replace(/<\/datasource-dependencies>/, (m) => `${m}\n      ${node}`);
  return { ok: true, xml: out, column, direction };
}

function plainNestedComputedSortTargets(
  xml: string,
): Array<ComputedSortTarget & { childStart: number }> {
  const out: Array<ComputedSortTarget & { childStart: number }> = [];
  const re =
    /<sort\b([^>]*\bclass=(?:'computed-sort'|"computed-sort")[^>]*)>\s*(<computed-sort\b([^>]*?)\/>)\s*<\/sort>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const tag = m[2];
    const childOffset = m[0].indexOf(tag);
    out.push({
      tag,
      column: attrVal(m[3], 'column'),
      childStart: (m.index ?? 0) + childOffset,
    });
  }
  return out;
}

function isInsidePlainNestedComputedSortChild(
  index: number,
  plainNested: Array<{ tag: string; childStart: number }>,
): boolean {
  return plainNested.some(
    ({ tag, childStart }) => index >= childStart && index < childStart + tag.length,
  );
}

function computedSortTargets(xml: string): ComputedSortTarget[] {
  const plainNested = plainNestedComputedSortTargets(xml);
  const out: ComputedSortTarget[] = plainNested.map(({ tag, column }) => ({ tag, column }));

  for (const m of xml.matchAll(/<computed-sort\b([^>]*?)\/>/g)) {
    if (isInsidePlainNestedComputedSortChild(m.index ?? 0, plainNested)) continue;
    out.push({ tag: m[0], column: attrVal(m[1], 'column') });
  }

  for (const m of xml.matchAll(/<computed-sort\b([^>]*?)>\s*<\/computed-sort>/g)) {
    out.push({ tag: m[0], column: attrVal(m[1], 'column') });
  }

  return out;
}

function stripSafeComputedSortForms(xml: string): string {
  return xml
    .replace(
      /<sort\b[^>]*\bclass=(?:'computed-sort'|"computed-sort")[^>]*>\s*<computed-sort\b[^>]*?\/>\s*<\/sort>/g,
      '',
    )
    .replace(/<computed-sort\b[^>]*?\/>/g, '')
    .replace(/<computed-sort\b[^>]*?>\s*<\/computed-sort>/g, '');
}

interface SortDependencies {
  ok: true;
  ds: string;
  xml: string;
  index: number;
  insertAt: number;
}

function sortDependencies(
  xml: string,
  opts: { allowAggregateCalc?: boolean; sortByField: string },
): SortDependencies | RefineRefusal {
  const invalid = refuse(
    'expected exactly one datasource-dependencies block to resolve field captions.',
  );
  const data: Array<{ ds: string; xml: string; index: number }> = [];
  let hasParameters = false;
  let first = -1;
  let insertAt = 0;
  const close = '</datasource-dependencies>';
  // Comments, CDATA and processing instructions hold no elements; blanking them keeps offsets valid.
  const scan = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g, (m) =>
    ' '.repeat(m.length),
  );
  const starts = scan.matchAll(/<datasource-dependencies\b[^>]*>/g);
  for (const [index, match] of Array.from(starts).entries()) {
    const start = match.index;
    if (start < insertAt) return invalid;
    if (first < 0) first = start;
    const tag = match[0];
    insertAt = start + tag.length;
    if (!tag.endsWith('/>')) {
      const closing = scan.indexOf(close, insertAt);
      if (closing < 0)
        return refuse('the worksheet <view> has no <datasource-dependencies> anchor.');
      insertAt = closing + close.length;
    }
    const block = scan.slice(start, insertAt);
    const ds = attrVal(tag, 'datasource');
    if (decodeXmlEntities(ds) === 'Parameters') {
      if (hasParameters || /<column-instance\b/.test(block)) return invalid;
      hasParameters = true;
    } else {
      data.push({ ds, xml: block, index });
    }
  }
  if (first >= 0 && /<\/?view\b/.test(scan.slice(first, insertAt))) return invalid;

  if (data.length !== 1) {
    const sources = new Set(data.map(({ ds }) => ds).filter(Boolean));
    if (opts.allowAggregateCalc && sources.size > 1) {
      const matches = data.flatMap(({ ds, xml }) =>
        (parseColumnInstances(xml) ?? []).filter(
          matchesCaption(opts.sortByField, parseColumns(xml), ds),
        ),
      );
      if (matches.length && matches.every(isUserMeasure)) {
        return refuse(
          `"${opts.sortByField}" is on this sheet, but this sheet uses fields from more than one data source, so this tool can't sort it.`,
        );
      }
    }
    return invalid;
  }
  // The <datasources> fallback can name Parameters, so use it only on a sheet without one.
  const ds = data[0].ds || (hasParameters ? '' : datasourceName(xml));
  if (!ds) return refuse('could not determine the worksheet datasource name.');
  return { ok: true, ...data[0], ds, insertAt };
}

function validateComputedSortShape(
  xml: string,
  opts: { allowAggregateCalc?: boolean; sortByField: string },
):
  | RefineRefusal
  | {
      ok: true;
      ds: string;
      cis: ColumnInstance[];
      columns: Map<string, ColumnDefinition>;
      aggregateCalcXml?: () => Element | null;
      calcBlock: () => Element | null;
      insertAt: number;
    } {
  const unsafeSortXml = stripSafeComputedSortForms(xml);
  const hasNestedSortEl = /<sort\b[^>]*\bclass=(?:'computed-sort'|"computed-sort")[^>]*>/.test(
    unsafeSortXml,
  );
  const nonPlainComputedSort = /<computed-sort\b[^>]*>/.test(unsafeSortXml);
  if (hasNestedSortEl || nonPlainComputedSort) {
    return refuse(
      'the sort uses the nested <sort class="computed-sort"> form; only the safe self-closing <computed-sort/> can be changed.',
    );
  }

  const deps = sortDependencies(xml, opts);
  if (!deps.ok) return deps;
  const cis = parseColumnInstances(deps.xml);
  if (!cis) return refuse(UNREADABLE_DECLARATION);
  const columns = parseColumns(deps.xml);
  // Validate the full document, but only follow calculations inside the selected block.
  const calcBlock = (): Element | null =>
    parseXml(declareUserNamespace(xml), true)
      ?.getElementsByTagName('datasource-dependencies')
      .item(deps.index) ?? null;
  const aggregateCalcXml = opts.allowAggregateCalc ? calcBlock : undefined;
  return {
    ok: true,
    ds: deps.ds,
    cis,
    columns,
    aggregateCalcXml,
    calcBlock,
    insertAt: deps.insertAt,
  };
}

function planComputedSortByRefs(
  xml: string,
  insertAt: number,
  opts: { targetField: string; column: string; using: string; direction: SortDirection },
): SortByFieldPlan | RefineRefusal {
  const node = `<computed-sort column='${escapeXml(opts.column)}' direction='${opts.direction}' using='${escapeXml(opts.using)}' />`;
  const targetColumn = decodeXmlEntities(opts.column);
  const targetSorts = computedSortTargets(xml).filter(
    (sort) => decodeXmlEntities(sort.column) === targetColumn,
  );
  if (targetSorts.length > 1) {
    return refuse(`more than one <computed-sort> present for target field "${opts.targetField}".`);
  }

  const out =
    targetSorts.length === 1
      ? xml.replace(targetSorts[0].tag, () => node)
      : `${xml.slice(0, insertAt)}\n      ${node}${xml.slice(insertAt)}`;
  return { ok: true, xml: out, column: opts.column, using: opts.using, direction: opts.direction };
}

/**
 * Plan a direction change on the worksheet's single self-closing <computed-sort>: flip an
 * existing one, or INSERT one on an unsorted simple bar (see planSortInsertion). Refuses if
 * more than one sort is present, if the direction is invalid, if the sort uses the nested
 * <sort class="computed-sort"> crash form, or if the sheet is unsorted AND richer than a
 * simple bar. Pure.
 */
export function planSortDirection(
  xml: string,
  opts: { direction: SortDirection },
): SortPlan | RefineRefusal {
  const direction = opts.direction;
  if (direction !== 'ASC' && direction !== 'DESC') {
    return refuse(
      `sort_direction.direction must be "ASC" or "DESC" (got ${JSON.stringify(opts.direction)}).`,
    );
  }

  // The crashing/undefined nested form: a <sort class="computed-sort"> element, or a
  // non-self-closing <computed-sort> open tag (a child follows). Both are refused — only
  // the safe self-closing <computed-sort .../> can be flipped.
  const hasNestedSortEl = /<sort\b[^>]*\bclass=(?:'computed-sort'|"computed-sort")[^>]*>/.test(xml);
  const nonSelfClosingComputedSort = /<computed-sort\b[^>]*[^/]>/.test(xml);
  if (hasNestedSortEl || nonSelfClosingComputedSort) {
    return refuse(
      'the sort uses the nested <sort class="computed-sort"> form; only the safe self-closing <computed-sort/> can be flipped.',
    );
  }

  const selfClosing = [...xml.matchAll(/<computed-sort\b[^>]*\/>/g)];
  if (selfClosing.length === 0) {
    // No sort yet: ADD one iff the sheet is the safe simple-bar shape; otherwise keep the
    // historic refusal so a richer shape falls back to the standard build path.
    const inserted = planSortInsertion(xml, direction);
    if (inserted) return inserted;
    return refuse('no <computed-sort> present to change direction on.');
  }
  if (selfClosing.length > 1) {
    return refuse('more than one <computed-sort> present; the target sort is ambiguous.');
  }

  const tag = selfClosing[0][0];
  const column = attrVal(tag, 'column');
  let newTag: string;
  if (/\bdirection=(?:'[^']*'|"[^"]*")/.test(tag)) {
    newTag = tag.replace(/\bdirection=(?:'[^']*'|"[^"]*")/, () => `direction='${direction}'`);
  } else {
    newTag = tag.replace(/\s*\/>$/, () => ` direction='${direction}' />`);
  }
  const out = xml.replace(tag, () => newTag);
  return { ok: true, xml: out, column, direction };
}

/**
 * Plan a computed sort for one dimension by one measure. Callers may pass captions,
 * CI instance names, or datasource-qualified CI refs. Aggregate calculated keys require opt-in.
 *
 * `targetField` (the dimension whose axis gets sorted) is optional: when omitted, the
 * dimension is taken from planSortByFieldOnCategoricalAxis (innermost pill on one
 * discrete shelf). It refuses (never throws) if the axis is absent or a crosstab.
 */
export function planSortByField(
  xml: string,
  opts: {
    targetField?: string;
    sortByField: string;
    direction?: SortDirection;
    allowAggregateCalc?: boolean;
  },
): SortByFieldPlan | RefineRefusal {
  const direction = opts.direction ?? 'ASC';
  if (direction !== 'ASC' && direction !== 'DESC') {
    return refuse(
      `sort_by_field.direction must be "ASC" or "DESC" (got ${JSON.stringify(opts.direction)}).`,
    );
  }

  if (!opts.targetField || !opts.targetField.trim()) {
    return planSortByFieldOnCategoricalAxis(xml, {
      sortByField: opts.sortByField,
      allowAggregateCalc: opts.allowAggregateCalc,
      direction,
    });
  }

  const shape = validateComputedSortShape(xml, opts);
  if (!shape.ok) return shape;
  const { ds, cis, columns, aggregateCalcXml, insertAt } = shape;
  const target = resolveCiByCaption(cis, columns, opts.targetField, 'target field', ds);
  if (!('name' in target)) return target;
  const sortBy = resolveCiByCaption(
    cis,
    columns,
    opts.sortByField,
    'sort-by field',
    ds,
    aggregateCalcXml,
  );
  if (!('name' in sortBy)) return sortBy;

  const column = qualifiedCiRef(ds, target.name);
  const using = qualifiedCiRef(ds, sortBy.name);
  return planComputedSortByRefs(xml, insertAt, {
    targetField: opts.targetField,
    column,
    using,
    direction,
  });
}

/**
 * Bind-template / omit-targetField sort: nested pills on one discrete shelf sort innermost
 * (Tableau axis-sort default). Dims on both rows and cols still refuse.
 * Aggregate calculated keys require opt-in so they cannot shadow a binder schema column_ref.
 */
export function planSortByFieldOnCategoricalAxis(
  xml: string,
  opts: {
    sortByField: string;
    sortByColumnRef?: string;
    direction?: SortDirection;
    allowAggregateCalc?: boolean;
  },
): SortByFieldPlan | RefineRefusal {
  const direction = opts.direction ?? 'ASC';
  if (direction !== 'ASC' && direction !== 'DESC') {
    return refuse(
      `sort.direction must be "ASC" or "DESC" (got ${JSON.stringify(opts.direction)}).`,
    );
  }

  const shape = validateComputedSortShape(xml, opts);
  if (!shape.ok) return shape;
  const { ds, cis, columns, aggregateCalcXml, insertAt } = shape;
  // The sortable "categorical axis" is a dimension CI placed ON A SHELF (rows/cols) — never a
  // filter-only dimension. A waterfall's anchor_category exclude-filter adds a nominal/None CI
  // that lives only inside <filter>; counting it as a second axis wrongly trips the ambiguity
  // refusal below (the seam that kept anchor+sort from co-existing). Restrict axis candidates
  // to dims whose DS-qualified ref appears on a shelf, mirroring planSortInsertion's proven
  // membership check — a filter-only CI has no axis to order, so it can never be the target.
  // Substring membership is exact for CI refs: `[${ds}].${ci.name}` ends in the CI's closing
  // bracket (e.g. `[none:Region:nk]`), and the `:suffix]` structure means one CI ref is never a
  // substring of a longer one (`[none:Region:nk]` ≠ inside `[none:RegionName:nk]`). `ds` and
  // `ci.name` are read raw from the same document as the shelf text, so any XML escaping in the
  // DS name (e.g. `P&amp;L Data`) is identical on both sides of the comparison.
  const rows = shelfText(xml, 'rows');
  const cols = shelfText(xml, 'cols');
  const dims = cis.filter(isDiscreteSortCi);
  const rowDims = orderedShelfDims(rows, ds, dims);
  const colDims = orderedShelfDims(cols, ds, dims);
  if (rowDims.length === 0 && colDims.length === 0) {
    return refuse('could not identify a single categorical axis to sort.');
  }
  if (rowDims.length > 0 && colDims.length > 0) {
    const names = [...rowDims, ...colDims]
      .map((ci) => fieldCaptionCandidates(ci, columns)[0] ?? unbracket(ci.column))
      .join(', ');
    return refuse(
      `more than one categorical axis is present (${names}); pass targetField to choose one.`,
    );
  }

  const sortBy = resolveCiByCaption(
    cis,
    columns,
    opts.sortByField,
    'sort-by field',
    ds,
    aggregateCalcXml,
  );
  let using: string;
  if ('name' in sortBy) {
    using = qualifiedCiRef(ds, sortBy.name);
  } else {
    // With the opt-in on, this planner judges calculations itself, so its refusal stands.
    const fallback = opts.allowAggregateCalc ? undefined : opts.sortByColumnRef;
    const sameRef = fallback ? cis.filter((c) => qualifiedCiRef(ds, c.name) === fallback) : [];
    const ci = sameRef[0];
    if (!ci || !(isMeasureCi(ci) || isUserMeasure(ci))) return sortBy;
    const block = shape.calcBlock();
    // A sheet the strict parser rejects can't show what any of its declarations is.
    if (!block) return sortBy;
    const calcVerdict = aggregateCalcPredicate(block);
    if (sameRef.some((c) => c.tableCalc || calcVerdict(c) === 'table-calc')) {
      return refuse(
        `${JSON.stringify(opts.sortByField)} is a table calculation. This tool can't sort by a table calculation.`,
      );
    }
    using = fallback!;
  }

  const axisDims = rowDims.length > 0 ? rowDims : colDims;
  const target = axisDims[axisDims.length - 1];
  const targetField = fieldCaptionCandidates(target, columns)[0] ?? target.column;
  return planComputedSortByRefs(xml, insertAt, {
    targetField,
    column: qualifiedCiRef(ds, target.name),
    using,
    direction,
  });
}

/**
 * Confirm on readback that a Top-N filter for `filterColumn` (a groupfilter with
 * `function="end"`) is present. Quote-agnostic (parses the DOM).
 */
export function confirmTopNApplied(readbackXml: string, filterColumn: string): boolean {
  const doc = parseXml(readbackXml);
  if (!doc) return false;
  // Column refs legally contain quotes (e.g. [none:O'Brien:nk]) — never
  // interpolate them into an XPath literal; compare attributes in JS.
  const filters = (xpath.select('//filter', doc as unknown as Node) as Element[]).filter(
    (f) => !filterColumn || f.getAttribute('column') === filterColumn,
  );
  return filters.some(
    (f) =>
      (xpath.select("count(.//groupfilter[@function='end'])", f as unknown as Node) as number) > 0,
  );
}

export function confirmMarkTypeApplied(readbackXml: string, markClass: TableauMarkClass): boolean {
  const doc = parseXml(readbackXml);
  if (!doc) return false;
  const panes = xpath.select('//pane', doc as unknown as Node) as Element[];
  const marks = xpath.select('//mark', doc as unknown as Node) as Element[];
  return panes.length === 1 && marks.length === 1 && marks[0].getAttribute('class') === markClass;
}

/**
 * Confirm on readback that the computed-sort for `column` carries the requested
 * `direction`. Quote-agnostic (parses the DOM).
 */
export function confirmSortDirectionApplied(
  readbackXml: string,
  column: string,
  direction: SortDirection,
): boolean {
  const doc = parseXml(readbackXml);
  if (!doc) return false;
  // Same quote-safety rule as confirmTopNApplied: attribute match in JS.
  const sorts = (xpath.select('//computed-sort', doc as unknown as Node) as Element[]).filter(
    (s) => !column || s.getAttribute('column') === column,
  );
  return sorts.some((s) => (s.getAttribute('direction') ?? '') === direction);
}

/** Confirm that the computed-sort column/using/direction tuple landed on readback. */
export function confirmSortByFieldApplied(
  readbackXml: string,
  column: string,
  using: string,
  direction: SortDirection,
): boolean {
  const doc = parseXml(readbackXml);
  if (!doc) return false;
  const sorts = (xpath.select('//computed-sort', doc as unknown as Node) as Element[]).filter(
    (s) => s.getAttribute('column') === column && s.getAttribute('using') === using,
  );
  return sorts.some((s) => (s.getAttribute('direction') ?? '') === direction);
}

/**
 * Report the `direction` of the readback computed-sort whose column+using match the plan,
 * or null if no such node landed at all. Lets the tool tell "applied but the direction is
 * wrong" (a precise, actionable refusal — e.g. Desktop silently reverted DESC to ASC) apart
 * from "never landed" (an async-settle miss), so a wrong-direction apply can NEVER be
 * reported as a success. Quote-agnostic (parses the DOM), same rule as the confirm helpers.
 */
export function appliedSortByFieldDirection(
  readbackXml: string,
  column: string,
  using: string,
): string | null {
  const doc = parseXml(readbackXml);
  if (!doc) return null;
  const sorts = (xpath.select('//computed-sort', doc as unknown as Node) as Element[]).filter(
    (s) => s.getAttribute('column') === column && s.getAttribute('using') === using,
  );
  if (sorts.length === 0) return null;
  return sorts[0].getAttribute('direction') ?? '';
}
