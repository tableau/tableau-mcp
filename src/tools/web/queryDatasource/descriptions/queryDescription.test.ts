import { queryDatasourceToolDescription20253 } from './queryDescription.2025.3.js';
import { queryDatasourceToolDescription20261 } from './queryDescription.2026.1.js';
import { queryDatasourceToolDescription20263 } from './queryDescription.2026.3.js';
import { queryDatasourceToolDescription } from './queryDescription.js';

const variants = [
  ['2025.3', queryDatasourceToolDescription20253],
  ['2026.1', queryDatasourceToolDescription20261],
  ['2026.3', queryDatasourceToolDescription20263],
  ['default', queryDatasourceToolDescription],
] as const;

const versioned = variants.filter(([name]) => name !== 'default');

// Every gotcha the model cannot learn from the input schema alone. No eval covers
// query-datasource, so a trim that drops one of these would otherwise pass green.
const EVERY_VARIANT = [
  '`context: true`',
  '`context: false`',
  // 2026.1+ also names CONDITION filters here.
  'Set `context: false` on TOP',
  'filters to rank/limit results within the established context',
  '"filterType": "TOP"',
  '"fieldToMeasure": { "fieldCaption": "Sales", "function": "SUM" }',
  '"filterType": "QUANTITATIVE_NUMERICAL"',
  '"quantitativeFilterType": "RANGE"',
  '"filterType": "DATE"',
  '"periodType": "MONTHS"',
  '"dateRangeType": "LAST"',
  'QUANTITATIVE_NUMERICAL min/max operators are inclusive',
  'Calculated Fields created as part of a query cannot be referenced in other calculations or filters',
  '10,000 records',
  '"maxDecimalPlaces": 2',
];

const VERSIONED = [
  'Cannot override existing bin fields',
  'binSize must be positive',
  'Measure fields only',
  'A **bin field** with the same fieldCaption and a binSize property',
  '"binSize": 1000',
  // The query schema names a parameter by parameterCaption; `name` fails validation.
  '"parameters": [{ "parameterCaption":',
  // Metadata returns the caption as `name`; `parameterName` is the internal name.
  'pass the `name` as `parameterCaption`',
  'Parameters affect entire query; filters restrict returned data',
  '**QUANTITATIVE_DATE**',
];

const AD_HOC_CALC_LIMIT = [
  'SET, MATCH, and DATE filters cannot apply functions to a field',
  'SET, MATCH, and DATE filters cannot use ad hoc calculations',
  'filter with QUANTITATIVE_NUMERICAL',
  'IF [Order Date] > #2021-05-05# AND [Order Date] < #2023-07-07# THEN 1 ELSE 0 END',
];

const MATCH_ONLY_FUNCTION_LIMIT =
  'MATCH filters cannot apply functions to a field** - Unlike all other filters';

const EMBEDDED_DATASOURCE = [
  "`datasourceType: 'embedded'`",
  'prefer the embedded copy when both exist',
  '`queryability.isQueryable`',
  '`queryability.reason`',
  'also pass `workbookLuid`',
];

const QUERY_RULES_HEADING = '## Query rules (follow these to avoid tool errors)';

// One distinctive phrase per 2026.3 query rule. Each rule targets a tool error models made.
const QUERY_RULES = [
  QUERY_RULES_HEADING,
  'Pass "query" as a JSON object, never as a string.',
  'every "fields" entry with "calculation" needs "fieldCaption" set to a NEW name',
  'SQL "IS NULL" / "IS NOT NULL" is a syntax error.',
  'SUM([Sales]) / MIN({FIXED [Region] : SUM([Sales])})',
  'need "tableCalculation" with "tableCalcType": "CUSTOM".',
  '{"field": {"calculation": "NOT ISNULL([Customer ID])"}, "filterType": "SET", "values": [true]}',
  'Use a CONDITION filter with comparison and value INSIDE "condition"',
  'To exclude nulls use "values": [null], "exclude": true',
  'sortDirection and sortPriority go on a field, not on "query".',
  'binSize works only on measure fields.',
];

// 2026.1 text that 2026.3 drops or shortens to make room for its query rules, each because the
// rules or another example in the description already state it.
const TRIMMED_BY_QUERY_RULES: Array<[string, string]> = [
  [
    '- **Group and sort for the question** - Use sortDirection and sortPriority, and pick the date function',
    '- **Group and sort for the question** - Pick the date function',
  ],
  [
    'Group continuous data into discrete ranges:\n```json\n{ "fieldCaption": "Sales", "binSize": 1000, "fieldAlias": "Sales Range" }\n```\n',
    'Group continuous data into discrete ranges. See Bins below.\n',
  ],
  [
    'See Table Calculations below.\n```json\n{\n  "fieldCaption": "Sales",\n  "function": "SUM",\n  "fieldAlias": "Sales Rank",\n  "tableCalculation": { "tableCalcType": "RANK", "dimensions": [{ "fieldCaption": "Category" }] }\n}\n```\n',
    'See Table Calculations below.\n',
  ],
  [
    "Values must match the field's data type. Include `null` to match null values.",
    "Values must match the field's data type.",
  ],
  [
    'Keep dimension values whose aggregate meets a condition, e.g. customers with more than $1,000 in sales. Provide exactly one of `condition` or `calculation`:\n```json\n{\n  "field": { "fieldCaption": "Customer Name" },\n  "filterType": "CONDITION",\n  "condition": { "fieldCaption": "Sales", "function": "SUM", "comparison": ">", "value": 1000 }\n}\n```\n`comparison`',
    'Keep dimension values whose aggregate meets a condition (see Query rules for an example). Provide exactly one of `condition` or `calculation`. `comparison`',
  ],
  [
    '- **CUSTOM** - Use with a `calculation` written with table calculation functions such as RANK, RUNNING_SUM, WINDOW_AVG, or LOOKUP, or to query',
    '- **CUSTOM** - Use with a `calculation`, or to query',
  ],
  [
    'With a `calculation`, set `tableCalcType` to CUSTOM, give the field a new `fieldCaption`, and omit `function`:',
    'With a `calculation`, omit `function`:',
  ],
  ['- **A `calculation` requires CUSTOM** - Other types use `fieldCaption` and `function`\n', ''],
  [
    '- **Cannot override existing bin fields** - If a bin field already exists in the datasource, query it without binSize',
    '- **Cannot override existing bin fields** - Query them without binSize',
  ],
  [
    '- **Measure fields only** - Can only bin numeric/quantitative fields',
    '- **Measure fields only**',
  ],
  [
    'If a bin field already exists in the datasource (e.g., "Profit (bin)"), query it as a regular dimension field:',
    'Query an existing bin field (e.g., "Profit (bin)") as a regular dimension field:',
  ],
];

describe('query-datasource descriptions', () => {
  it.each(variants)('%s keeps the facts every server version needs', (_name, text) => {
    for (const fact of EVERY_VARIANT) expect(text).toContain(fact);
  });

  it.each(versioned)('%s keeps bin and parameter rules', (_name, text) => {
    for (const fact of VERSIONED) expect(text).toContain(fact);
  });

  it.each([
    ['2025.3', queryDatasourceToolDescription20253],
    ['default', queryDatasourceToolDescription],
  ])('%s keeps the ad hoc calculation filter limit and its workaround', (_name, text) => {
    for (const fact of AD_HOC_CALC_LIMIT) expect(text).toContain(fact);
  });

  it.each([
    ['2026.1', queryDatasourceToolDescription20261],
    ['2026.3', queryDatasourceToolDescription20263],
  ])('%s keeps the MATCH-only function limit', (_name, text) => {
    expect(text).toContain(MATCH_ONLY_FUNCTION_LIMIT);
  });

  it.each([
    ['2025.3', queryDatasourceToolDescription20253],
    ['default', queryDatasourceToolDescription],
  ])('%s limits computed-condition filters to QUANTITATIVE and TOP', (_name, text) => {
    expect(text).toContain(
      'computed conditions (only available with QUANTITATIVE and TOP filters)',
    );
  });

  it('2026.3 keeps the embedded datasource guidance', () => {
    for (const fact of EMBEDDED_DATASOURCE) {
      expect(queryDatasourceToolDescription20263).toContain(fact);
    }
  });

  const queryRulesBlock = (): { end: number; text: string } => {
    const start = queryDatasourceToolDescription20263.indexOf(QUERY_RULES_HEADING);
    const end = queryDatasourceToolDescription20263.indexOf('\n\n', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return { end, text: queryDatasourceToolDescription20263.slice(start, end) };
  };

  it('2026.3 keeps every query rule in its rules block', () => {
    const { text } = queryRulesBlock();
    for (const rule of QUERY_RULES) expect(text).toContain(rule);
  });

  // Some clients show the model only the first 2000 characters of a long description.
  it('2026.3 ends its query rules within the first 2000 characters', () => {
    expect(queryRulesBlock().end).toBeLessThanOrEqual(2000);
  });

  it('2026.1 and 2026.3 differ only in the opening, the text the query rules replace, and the withNewSession version note', () => {
    // The opening holds the 2026.3-only query rules and embedded datasource guidance.
    const body = (text: string): string => {
      const start = text.indexOf('\n## Error Prevention\n');
      expect(start).toBeGreaterThan(-1);
      return text.slice(start);
    };
    const expected = TRIMMED_BY_QUERY_RULES.reduce((text, [from, to]) => {
      expect(text).toContain(from);
      return text.replace(from, to);
    }, body(queryDatasourceToolDescription20261)).replace(
      ', and `withNewSession` (Tableau 2026.2 or later).',
      ', `withNewSession`.',
    );
    expect(body(queryDatasourceToolDescription20263)).toBe(expected);
  });

  // Claude Code cuts MCP tool descriptions longer than this when tool search is on.
  const CLAUDE_CODE_DESCRIPTION_LIMIT = 16_384;

  it.each(variants)('%s fits within the Claude Code description limit', (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_DESCRIPTION_LIMIT);
  });

  // Exact sizes: each description is sent on every tools/list. Lower these when you trim;
  // a raise needs a reason in review.
  it.each([
    ['2025.3', queryDatasourceToolDescription20253, 14_493],
    ['2026.1', queryDatasourceToolDescription20261, 14_712],
    // Raised from 15_530 for the query rules block, net of the duplicates it replaced.
    ['2026.3', queryDatasourceToolDescription20263, 16_355],
    ['default', queryDatasourceToolDescription, 8_089],
  ])('%s is pinned to its measured size', (_name, text, length) => {
    expect(text).toHaveLength(length);
  });
});
