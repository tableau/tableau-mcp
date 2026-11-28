import { changedCalculationDiagnostics } from './flowCalculationDiagnostics.js';
import type { Obj } from './jsonRuntime.js';
import { prepCalculationFunctions } from './prepCalculationFunctions.js';
import { MAX_PREP_CALCULATION_LENGTH, validatePrepCalculation } from './prepCalculationLanguage.js';
import { PrepRequirementGraph } from './prepRequirementGraph.js';

describe('Tableau Prep calculation language', () => {
  it('has a unique signature for every function in the Prep reference', () => {
    const names = prepCalculationFunctions.map(({ name }) => name);
    expect(names).toHaveLength(109);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain('DATEPART');
    expect(names).not.toContain('DATEPARTT');
  });

  it('propagates geometry through nested calls and accepts a spatial filter', () => {
    const geometry = 'VALIDATE(PARSE_WKT([WKT]))';
    expect(
      validatePrepCalculation(`INTERSECTS(MAKEPOINT([Lat], [Lon]), ${geometry})`, 'boolean'),
    ).toEqual([]);
    expect(validatePrepCalculation(geometry, 'boolean')).toMatchObject([
      { code: 'PREP_CALC_TYPE', message: 'Expected a boolean expression here.' },
    ]);
  });

  it('points to the non-spatial inner result passed to an intersection', () => {
    const first = 'SHAPETYPE([Geometry])';
    expect(validatePrepCalculation(`INTERSECTS(${first}, [Other])`, 'boolean')).toMatchObject([
      {
        code: 'PREP_CALC_TYPE',
        message: 'INTERSECTS argument 1 expects geometry. Received string.',
        range: {
          start: { line: 0, character: 11 },
          end: { line: 0, character: 11 + first.length },
        },
      },
    ]);
  });

  it('checks both operands for all 36 pairs of known and unknown types', () => {
    const operands = [
      ['[Value]', true],
      ['MAKEPOINT(0, 0)', true],
      ['1', false],
      ['"text"', false],
      ['#2026-11-25#', false],
      ['TRUE', false],
    ] as const;
    for (const [left, leftAllowed] of operands) {
      for (const [right, rightAllowed] of operands) {
        const expression = `INTERSECTS(${left}, ${right})`;
        const errors = Number(!leftAllowed) + Number(!rightAllowed);
        expect(
          validatePrepCalculation(expression, 'boolean').map(({ code }) => code),
          expression,
        ).toEqual(Array.from({ length: errors }, () => 'PREP_CALC_TYPE'));
      }
    }
  });

  it('rechecks an unchanged operand when the join operator now requires geometry', () => {
    const conditions = [
      { leftExpression: 'STR([Value])', rightExpression: '[Other]', comparator: '==' },
    ];
    const original = { flow: { nodes: { join: { nodeType: '.v1.SimpleJoin', conditions } } } };
    const edited = structuredClone(original);
    edited.flow.nodes.join.conditions[0].comparator = 'st_intersects';
    expect(changedCalculationDiagnostics(edited, () => original)).toMatchObject({
      count: 1,
      diagnostics: [
        {
          code: 'PREP_CALC_TYPE',
          path: '/flow/nodes/join/conditions/0/leftExpression',
          message: 'Expected a geometry expression here.',
        },
      ],
    });
  });

  it.each(prepCalculationFunctions)(
    'accepts the documented arities and rejects excess arguments for $name',
    (fn) => {
      const call = (count: number): string => {
        const expression = `${fn.name.toLowerCase()}(${Array.from({ length: count }, () => '[Value]').join(', ')})`;
        if (fn.category === 'Analytic') return `{ORDERBY [Order Date]: ${expression}}`;
        if (
          fn.category === 'Aggregate' ||
          ((fn.name === 'MIN' || fn.name === 'MAX') && count === 1)
        )
          return `{FIXED [Group]: ${expression}}`;
        return expression;
      };
      for (let count = fn.minArgs; count <= fn.maxArgs; count++)
        expect(validatePrepCalculation(call(count))).toEqual([]);
      if (fn.minArgs > 0)
        expect(validatePrepCalculation(call(fn.minArgs - 1))).toMatchObject([
          { code: 'PREP_CALC_ARITY' },
        ]);
      expect(validatePrepCalculation(call(fn.maxArgs + 1))).toMatchObject([
        { code: 'PREP_CALC_ARITY' },
      ]);
    },
  );

  it.each([
    "IF CONTAINS(LOWER([Region]), 'north') AND NOT ISNULL([Sales]) THEN ROUND([Sales], 2) ELSEIF [Sales] = 0 THEN 1.0e-2 ELSE 0 END",
    "CASE [Group] WHEN 'A' THEN 'O''Brien' WHEN 'B' THEN \"say \"\"hi\"\"\" END",
    '{FIXED [Region], [Year]: SUM([Sales])}',
    '{PARTITION [Customer]: {ORDERBY [Day] ASC, [Idx] DESC: LOOKUP([Sales], -1)}}',
    "IF [District] = 'North' OR [District] = 'East' THEN [Markup] ELSE .5 END",
    "DATEPART('year', #2026-11-24#) + 1 // IGNORE(bad)",
    "[IN] = 'IN'",
    'DATEPART("hour", #01:02:03.045#)',
    '#2024-02-29 09:30:00#',
    'IF NULL THEN 1 ELSE 2.5 END',
    'IF [Flag] THEN NULL ELSE #2024-02-29# END',
    'IF [Flag] THEN [SomeField] ELSE 2 END',
    'CASE 1 WHEN NULL THEN 2 WHEN 1 THEN 3 END',
    'MIN(4, 7)',
    'MAX(4, 7)',
    '({FIXED: (SUM([Sales] * 2))})',
    '{FIXED ([Region]): AVG([Sales])}',
    'IF ({PARTITION [Region]: {ORDERBY ([Day]): ROW_NUMBER()}} = 1) THEN TRUE ELSE FALSE END',
    '({ORDERBY [Day]: ROW_NUMBER()} + 1)',
    '{ORDERBY [Day]: LOOKUP(ABS([Sales]), [Offset])}',
    '{ORDERBY [Day]: LOOKUP([Sales], -1)} + {ORDERBY [Day]: LOOKUP([Sales], 0)} + {ORDERBY [Day]: LOOKUP([Sales], 1)}',
    '({ORDERBY [Day]: LOOKUP([Sales], 0)} - {ORDERBY [Day]: LOOKUP([Sales], -1)}) / {ORDERBY [Day]: LOOKUP([Sales], -1)}',
    'UPPER(STR(ABS(1)))',
    'FALSE OR NULL',
    'NOT NULL',
    'NOT [Flag]',
    '1.5 + #2024-02-29#',
    '#2024-02-29# - 1',
    '#2024-02-29# - #2024-02-28#',
    '#2024-02-29# = #2024-02-29 00:00:00#',
    'MIN(#2024-02-29#, #2024-02-29 00:00:00#)',
    'IIF(TRUE, #2024-02-29#, #2024-02-29 00:00:00#)',
    '[Sales] / 0',
  ])('checks formula syntax including documented Tableau constructs', (expression) => {
    expect(validatePrepCalculation(expression)).toEqual([]);
  });

  it('points to the unsupported IN token without including the operand or values', () => {
    expect(validatePrepCalculation('[RowId] IN (1, 7)', 'boolean')).toMatchObject([
      {
        code: 'PREP_CALC_SYNTAX',
        range: { start: { line: 0, character: 8 }, end: { line: 0, character: 10 } },
      },
    ]);
  });

  it.each([
    'LEN([Text])',
    '1 + LEN(TRIM([Text]))',
    'UPPER([Text])',
    'TODAY()',
    'IF [Active] THEN 1 ELSE 0 END',
    "CASE [Group] WHEN 'A' THEN 1 END",
    'IIF([Active], 10, 20, NULL)',
    '{FIXED [Group]: COUNT([RowId])}',
  ])('rejects a filter formula with a known non-Boolean result: %s', (expression) => {
    expect(validatePrepCalculation(expression, 'boolean')).toMatchObject([
      { code: 'PREP_CALC_TYPE', message: 'Expected a boolean expression here.' },
    ]);
  });

  it.each([
    'LEN([Text]) > 0',
    "REGEXP_MATCH([Text], '^A')",
    'IIF([Active], TRUE, FALSE, NULL)',
    'IF [Active] THEN TRUE ELSE NULL END',
    'IFNULL([StoredFlag], FALSE)',
    '[StoredFlag]',
  ])('accepts a Boolean or field-dependent filter formula: %s', (expression) => {
    expect(validatePrepCalculation(expression, 'boolean')).toEqual([]);
  });

  it.each([
    ['', 'PREP_CALC_SYNTAX'],
    ['IF [Sales] > 0 THEN 1', 'PREP_CALC_SYNTAX'],
    ['CASE [Value] END', 'PREP_CALC_SYNTAX'],
    ['ROUND([Sales],)', 'PREP_CALC_SYNTAX'],
    ['[Sales + 1', 'PREP_CALC_SYNTAX'],
    ['[Sales] /* comment */', 'PREP_CALC_SYNTAX'],
    ['[Value] 123', 'PREP_CALC_SYNTAX'],
    ['[RowId] NOT IN (1, 7)', 'PREP_CALC_SYNTAX'],
    ['1 + +2', 'PREP_CALC_SYNTAX'],
    ['1e-2', 'PREP_CALC_SYNTAX'],
    ['[Input].[Value]', 'PREP_CALC_SYNTAX'],
    ['#2026-02-30#', 'PREP_CALC_SYNTAX'],
    ['#1900-02-29#', 'PREP_CALC_SYNTAX'],
    ['#2026-01-01T12:00:00Z#', 'PREP_CALC_SYNTAX'],
    ['#24:01:00#', 'PREP_CALC_SYNTAX'],
    ['#01:02:03.5#', 'PREP_CALC_SYNTAX'],
    ['IF 1 THEN 2 END', 'PREP_CALC_TYPE'],
    ["IF [Flag] THEN 1 ELSEIF 'other' THEN 2 END", 'PREP_CALC_TYPE'],
    ["IF [Flag] THEN 1 ELSE 'two' END", 'PREP_CALC_TYPE'],
    ['IF TRUE THEN #2024-02-29# ELSE #2024-02-29 00:00:00# END', 'PREP_CALC_TYPE'],
    ["CASE 1 WHEN '1' THEN TRUE END", 'PREP_CALC_TYPE'],
    ["CASE [Key] WHEN 1 THEN TRUE ELSE 'other' END", 'PREP_CALC_TYPE'],
    ["DATEPARTT('year', [Date])", 'PREP_CALC_FUNCTION'],
    ['PREVIOUS_VALUE(0)', 'PREP_CALC_FUNCTION'],
    ["RAWSQL_BOOL('TRUE')", 'PREP_CALC_FUNCTION'],
    ['ROUND()', 'PREP_CALC_ARITY'],
    ["DATEPART('year', 'not a date')", 'PREP_CALC_TYPE'],
    ["ABS('unknown text')", 'PREP_CALC_TYPE'],
    ["ABS(LOWER('text'))", 'PREP_CALC_TYPE'],
    ['UPPER(ABS(1))', 'PREP_CALC_TYPE'],
    ['FALSE AND 1', 'PREP_CALC_TYPE'],
    ['NOT ABS(1)', 'PREP_CALC_TYPE'],
    ['1 + TRUE', 'PREP_CALC_TYPE'],
    ['1 - #2024-02-29#', 'PREP_CALC_TYPE'],
    ['#2024-02-29# * 1', 'PREP_CALC_TYPE'],
    ['#2024-02-29# + #2024-02-28#', 'PREP_CALC_TYPE'],
    ['1 = "1"', 'PREP_CALC_TYPE'],
    ['IIF(TRUE, 1, "text")', 'PREP_CALC_TYPE'],
    ['IFNULL(INT(NULL), "text")', 'PREP_CALC_TYPE'],
    ['MIN(1, "text")', 'PREP_CALC_TYPE'],
    ['SUM([Sales])', 'PREP_CALC_AGGREGATE'],
    ['MIN([Sales])', 'PREP_CALC_AGGREGATE'],
    ['{FIXED [Region]: ABS([Sales])}', 'PREP_CALC_AGGREGATE'],
    ['{FIXED [Region]: MAX([Sales], 1)}', 'PREP_CALC_AGGREGATE'],
    ['{FIXED [Region]: SUM(AVG([Sales]))}', 'PREP_CALC_AGGREGATE'],
    ['1 + {FIXED [Region]: SUM([Sales])}', 'PREP_CALC_AGGREGATE'],
    ['{FIXED LOWER([Region]): SUM([Sales])}', 'PREP_CALC_SYNTAX'],
    ['{FIXED [Region]: [Sales]}', 'PREP_CALC_SYNTAX'],
    ['{FIXED [Region]: SUM([Sales]) + COUNT([Sales])}', 'PREP_CALC_SYNTAX'],
    ['RANK()', 'PREP_CALC_ORDER'],
    ['{ORDERBY [Day]: ABS(1)}', 'PREP_CALC_ORDER'],
    ['{ORDERBY [Day]: LOOKUP(ROW_NUMBER(), 1)}', 'PREP_CALC_ORDER'],
    ['{ORDERBY ABS([Sales]): ROW_NUMBER()}', 'PREP_CALC_SYNTAX'],
    ['{ORDERBY [Day]: 1}', 'PREP_CALC_SYNTAX'],
    ['{ORDERBY [Day]: ROW_NUMBER() + 1}', 'PREP_CALC_SYNTAX'],
    ['{ORDERBY [Day]: ROW_NUMBER()} + 1', 'PREP_CALC_SYNTAX'],
    ['{PARTITION [Group]: ROW_NUMBER()}', 'PREP_CALC_SYNTAX'],
    ['{PARTITION [Group]: {ORDERBY [Day]: ROW_NUMBER()} + 1}', 'PREP_CALC_SYNTAX'],
    ['('.repeat(200) + '1' + ')'.repeat(200), 'PREP_CALC_LIMIT'],
    [' '.repeat(MAX_PREP_CALCULATION_LENGTH + 1), 'PREP_CALC_LIMIT'],
  ])('reports the specific error in an invalid or unsupported expression', (expression, code) => {
    expect(validatePrepCalculation(expression)).toMatchObject([{ code, severity: 1 }]);
  });

  it('reports only the invalid inner operand rather than also diagnosing its caller', () => {
    expect(validatePrepCalculation('UPPER(ABS(LOWER("text")))')).toMatchObject([
      { code: 'PREP_CALC_TYPE', message: 'ABS argument 1 expects number. Received string.' },
    ]);
  });

  it.each(['0', '-1', '2.0', '(2.5)', '-(2.0)', 'NULL'])(
    'rejects the invalid literal NTILE(%s) in an otherwise valid ordered window',
    (argument) => {
      const prefix = '{ORDERBY [RowId]: NTILE(';
      expect(validatePrepCalculation(`${prefix}${argument})}`)).toMatchObject([
        {
          code: 'PREP_CALC_TYPE',
          range: {
            start: { line: 0, character: prefix.length },
            end: { line: 0, character: prefix.length + argument.length },
          },
        },
      ]);
    },
  );

  it.each(['mon', ' monday ', '月曜日', '', 'noday'])(
    'rejects %j when passed as an explicit weekday literal',
    (name) => {
      expect(
        validatePrepCalculation(`DATEPART('weekday', [Day], ${JSON.stringify(name)})`),
      ).toMatchObject([{ code: 'PREP_CALC_TYPE' }]);
    },
  );

  it.each([
    'DATEPART("weekday", [Day], "MONDAY")',
    'DATEPART("weekday", [Day], NULL)',
    'DATEPART("weekday", [Day], LOWER("MONDAY"))',
    '{ORDERBY [RowId]: NTILE(1 + 1)}',
    '{ORDERBY [RowId]: NTILE([ConstantTileCount])}',
  ])('allows forms accepted by the Cloud calculation engine', (expression) => {
    expect(validatePrepCalculation(expression)).toEqual([]);
  });

  it('returns expression-relative UTF-16 ranges across CRLF and supplementary Unicode', () => {
    const diagnostics = validatePrepCalculation('// 😀 ignored\r\n[😀] + TYPO(3)');
    expect(diagnostics).toMatchObject([
      {
        code: 'PREP_CALC_FUNCTION',
        source: 'tableau-prep',
        range: { start: { line: 1, character: 7 }, end: { line: 1, character: 11 } },
      },
    ]);
  });

  it('reports one binding issue per UUID and skips mentions of it in strings and comments', () => {
    const id = 'ab123456-1234-1234-1234-123456abcdef';
    const field = `[Parameters.${id}]`;
    const prefix = `LEN('${field}') + `;
    const text = `// ${field}\n${prefix}${field} + [Parameters.${id.toUpperCase()}]`;
    const lookup = vi.fn(() => true);
    const options = { reportMissingParameter: lookup };
    expect(validatePrepCalculation(text, undefined, options)).toMatchObject([
      {
        code: 'PREP_CALC_PARAMETER',
        range: {
          start: { line: 1, character: prefix.length },
          end: { line: 1, character: prefix.length + field.length },
        },
      },
    ]);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(id);
    expect(validatePrepCalculation(text)).toEqual([]);
    expect(validatePrepCalculation('[Parameters.Region]', undefined, options)).toEqual([]);
  });

  it('checks exact field names once and ignores strings, comments, and parameter references', () => {
    const reportMissingField = vi.fn((name: string) => name !== 'A]B');
    const expression = 'IF [A]]B] > 0 THEN [Lost] ELSE Lost END + [Parameters.Region]';
    const start = expression.indexOf('[Lost]');
    expect(
      validatePrepCalculation(`// [Ignored]\r\n${expression}`, undefined, { reportMissingField }),
    ).toMatchObject([
      {
        code: 'PREP_CALC_FIELD',
        range: { start: { line: 1, character: start }, end: { line: 1, character: start + 6 } },
      },
    ]);
    expect(reportMissingField.mock.calls).toEqual([['A]B'], ['Lost']]);
    expect(validatePrepCalculation('"[Lost]"', undefined, { reportMissingField })).toEqual([]);
    expect(reportMissingField).toHaveBeenCalledTimes(2);
  });

  it('only blocks an untouched expression if the field exclusion is introduced by the edit', () => {
    const document = (columnNames: string[] | null, expression = '[Sales] + 1'): Obj => ({
      flow: {
        nodes: {
          ...(columnNames
            ? {
                keep: {
                  nodeType: '.v2019_2_2.KeepOnlyColumns',
                  columnNames,
                  nextNodes: [{ nextNodeId: 'filter' }],
                },
              }
            : {}),
          filter: {
            nodeType: '.v1.FilterOperation',
            filterExpression: 'TRUE',
            nextNodes: [{ nextNodeId: 'calculate' }],
          },
          calculate: { nodeType: '.v1.AddColumn', expression },
        },
      },
    });
    const restricted = document(['Region']);
    const check = (
      candidate: Obj,
      baseline: Obj,
    ): ReturnType<typeof changedCalculationDiagnostics> =>
      changedCalculationDiagnostics(candidate, () => structuredClone(baseline), {
        graph: new PrepRequirementGraph(candidate, new Map()),
      });

    for (const original of [document(['Sales']), document(null), document(['Region'], '[Region]')])
      expect(check(restricted, original)).toMatchObject({
        count: 1,
        diagnostics: [{ code: 'PREP_CALC_FIELD', path: '/flow/nodes/calculate/expression' }],
      });
    expect(check(restricted, restricted)).toEqual({ count: 0, diagnostics: [] });
    expect(check(document(null), restricted)).toEqual({ count: 0, diagnostics: [] });
  });

  it('checks upstream type edits across 34 steps and preserves imported formulas', () => {
    const snapshot = (type: string, calc: string | null = null, extra: Obj[] = []): Obj => {
      const steps: Obj[] = [
        { nodeType: '.v1.ChangeColumnType', fields: { Value: { type, calc } } },
        ...Array.from({ length: 32 }, () => ({
          nodeType: '.v1.FilterOperation',
          filterExpression: 'TRUE',
        })),
        ...extra,
        { nodeType: '.v1.AddColumn', expression: 'ROUND([Value])' },
      ];
      return {
        flow: {
          nodes: Object.fromEntries(
            steps.map((step, index) => [
              `step-${index}`,
              {
                ...step,
                nextNodes: index + 1 === steps.length ? [] : [{ nextNodeId: `step-${index + 1}` }],
              },
            ]),
          ),
        },
      };
    };
    const check = (
      candidate: Obj,
      baseline: Obj,
    ): ReturnType<typeof changedCalculationDiagnostics> =>
      changedCalculationDiagnostics(candidate, () => baseline, {
        graph: new PrepRequirementGraph(candidate, new Map()),
      });
    const numeric = snapshot('real');
    const text = snapshot('string');
    expect(check(text, numeric)).toMatchObject({
      count: 1,
      diagnostics: [{ code: 'PREP_CALC_TYPE', path: '/flow/nodes/step-33/expression' }],
    });
    expect(check(text, text)).toEqual({ count: 0, diagnostics: [] });
    expect(check(numeric, text)).toEqual({ count: 0, diagnostics: [] });
    expect(check(snapshot('string', 'FLOAT([Value])'), numeric)).toEqual({
      count: 0,
      diagnostics: [],
    });

    const restore: Obj = {
      nodeType: '.v1.ChangeColumnType',
      fields: { Value: { type: 'real', calc: null } },
    };
    expect(check(snapshot('string', null, [restore]), numeric)).toEqual({
      count: 0,
      diagnostics: [],
    });
    const replace: Obj = { nodeType: '.v1.AddColumn', columnName: 'Value', expression: '2' };
    expect(check(snapshot('string', null, [replace]), numeric)).toEqual({
      count: 0,
      diagnostics: [],
    });
  });

  it('resolves inherited and local declarations in the containing flow', () => {
    const rootId = 'ab123456-1234-1234-1234-123456abcdef';
    const nestedId = 'cd123456-1234-1234-1234-123456abcdef';
    const calc = {
      nodeType: '.v1.AddColumn',
      expression: `[Parameters.${rootId}] + [Parameters.${nestedId}]`,
    };
    const document = {
      flow: {
        parameters: { parameters: { [rootId]: { name: 'Root' } } },
        nodes: {
          container: {
            loomContainer: {
              parameters: { parameters: { [nestedId]: { name: 'Local' } } },
              nodes: { calc },
            },
          },
          sibling: { loomContainer: { nodes: { calc } } },
        },
      },
    };
    const result = changedCalculationDiagnostics(document, () => ({ flow: { nodes: {} } }));
    expect(result).toMatchObject({
      count: 1,
      diagnostics: [
        {
          code: 'PREP_CALC_PARAMETER',
          path: '/flow/nodes/sibling/loomContainer/nodes/calc/expression',
          message: `Unknown parameter ${nestedId}.`,
        },
      ],
    });
  });

  it('locates changed calculations in nested Prep nodes and leaves non-calculation expressions alone', () => {
    const nested = {
      nodeType: '.v2023_2_3.MultiRowCalc',
      expression: 'LOOOKUP([Sales])',
    };
    const document = {
      flow: {
        nodes: {
          container: { loomContainer: { nodes: { 'nested/id~': nested } } },
          filter: {
            nodeType: '.v1.FilterOperation',
            filterExpression: '[Sales] > 0',
            expression: 'NOT_A_CALCULATED_FIELD()',
          },
        },
      },
    };
    const result = changedCalculationDiagnostics(document, () => ({ flow: { nodes: {} } }));
    expect(result).toMatchObject({
      count: 1,
      diagnostics: [
        {
          code: 'PREP_CALC_FUNCTION',
          path: '/flow/nodes/container/loomContainer/nodes/nested~1id~0/expression',
        },
      ],
    });
  });

  it.each([
    { previousCount: 0, nextCount: 1, includeCurrentValue: false, offset: 1 },
    { previousCount: 1, nextCount: 0, includeCurrentValue: false, offset: -1 },
    { previousCount: 0, nextCount: 0, includeCurrentValue: true, offset: 0 },
  ])(
    'checks the native form of a visual moving average at offset $offset',
    ({ offset, ...range }) => {
      const lookup = `{ORDERBY [Day] ASC: LOOKUP([Sales], ${offset})}`;
      const division = `(${lookup})\n/ 1`;
      const movingAverage = {
        nodeType: '.v2023_3_1.MultiRowCalc',
        expression: division,
        specificRowCalc: {
          calcType: 'movingCalc',
          resultsOptions: { aggregationType: 'AVG', ...range },
        },
      };
      const plainCalculation = { nodeType: '.v1.AddColumn', expression: division };
      const baseline = { flow: { nodes: { converted: plainCalculation, legacy: movingAverage } } };
      const document = {
        flow: {
          nodes: {
            added: movingAverage,
            converted: movingAverage,
            legacy: movingAverage,
            fixed: { ...movingAverage, expression: lookup },
            plainCalculation,
          },
        },
      };
      const result = changedCalculationDiagnostics(document, () => baseline);
      expect(result).toMatchObject({
        count: 2,
        diagnostics: ['added', 'converted'].map((node) => ({
          code: 'PREP_CALC_MOVING_AVERAGE',
          path: `/flow/nodes/${node}/expression`,
          range: {
            start: { line: 1, character: 0 },
            end: { line: 1, character: 3 },
          },
        })),
      });
    },
  );

  it('validates added input filters as Boolean formulas without blocking an unchanged filter', () => {
    const input = {
      nodeType: '.v2022_4_1.LoadCsv',
      baseType: 'input',
      filters: [
        { filterName: 'existing', filterExpression: 'LEGACY([RowId])' },
        { filterName: 'bad', filterExpression: '1' },
        { filterName: 'good', filterExpression: '[RowId] > 0' },
      ],
    };
    const result = changedCalculationDiagnostics({ flow: { nodes: { input } } }, () => ({
      flow: { nodes: { input: { ...input, filters: input.filters.slice(0, 1) } } },
    }));
    expect(result).toMatchObject({
      count: 1,
      diagnostics: [{ path: '/flow/nodes/input/filters/1/filterExpression' }],
    });
  });

  it('validates changed formulas in both operands of a join condition', () => {
    const join = {
      actionNode: {
        nodeType: '.v1.SimpleJoin',
        conditions: [
          { leftExpression: 'LEGACY([OldKey])', rightExpression: '[Key]' },
          { leftExpression: 'NO_SUCH_FUNCTION([Name])', rightExpression: 'TRIM([Code], 1)' },
          { leftExpression: 'INT([Account]) + 1', rightExpression: '[LookupAccount]' },
        ],
      },
    };
    const base = {
      actionNode: { ...join.actionNode, conditions: join.actionNode.conditions.slice(0, 1) },
    };
    const result = changedCalculationDiagnostics({ flow: { nodes: { join } } }, () => ({
      flow: { nodes: { join: base } },
    }));
    expect(result).toMatchObject({
      count: 2,
      diagnostics: [
        {
          code: 'PREP_CALC_FUNCTION',
          path: '/flow/nodes/join/actionNode/conditions/1/leftExpression',
        },
        {
          code: 'PREP_CALC_ARITY',
          path: '/flow/nodes/join/actionNode/conditions/1/rightExpression',
        },
      ],
    });
  });

  it('flags a missing formula on a newly added calculated field', () => {
    const document = { flow: { nodes: { calculation: { nodeType: '.v1.AddColumn' } } } };
    const result = changedCalculationDiagnostics(document, () => ({ flow: { nodes: {} } }));
    expect(result).toMatchObject({
      count: 1,
      diagnostics: [
        {
          code: 'PREP_CALC_SYNTAX',
          path: '/flow/nodes/calculation/expression',
        },
      ],
    });
  });
});
