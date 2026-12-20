import type { Obj } from './jsonRuntime.js';
import {
  analyzePrepPerformance,
  MAX_PREP_PERFORMANCE_FINDINGS,
  prepPerformanceReportSchema,
  simplifiedRepeatedTrim,
} from './prepPerformanceDiagnostics.js';
import { PrepRequirementGraph } from './prepRequirementGraph.js';

const link = (target: string): Obj => ({ nextNodeId: target });
const node = (name: string, type: string, nextNodes: Obj[] = [], fields: Obj = {}): Obj => ({
  name,
  nodeType: '.v1.' + type,
  nextNodes,
  ...fields,
});
const output = (name: string): Obj => node(name, 'WriteToHyper');
const parallelFilterDocument = (leftFields: Obj, rightFields: Obj): Obj => {
  const branch = (name: string, target: string, fields: Obj): Obj =>
    node(name, 'FilterOperation', [link(target)], {
      filterExpression: '[Sales] > 0',
      ...fields,
    });
  return {
    flow: {
      nodes: {
        input: node('Sales', 'LoadCsv', [link('left'), link('right')]),
        left: branch('Left filter', 'leftOutput', leftFields),
        right: branch('Right filter', 'rightOutput', rightFields),
        leftOutput: output('Left output'),
        rightOutput: output('Right output'),
      },
    },
  };
};
const hasDuplicateBranch = (document: Obj): boolean =>
  analyze(document).findings.some(({ code }) => code === 'PREP_PERF_DUPLICATE_BRANCH');

function analyze(
  document: Obj,
  aliases = new Map<string, string>(),
): ReturnType<typeof analyzePrepPerformance> {
  return analyzePrepPerformance(document, new PrepRequirementGraph(document, aliases), aliases);
}

describe('static Prep performance findings', () => {
  it('reports identical processing only when it runs on parallel branches', () => {
    const calculation = {
      columnName: 'Net',
      expression: 'ROUND([Sales] - [Discount], 2)',
    };
    const branched = {
      flow: {
        nodes: {
          input: node('Sales', 'LoadCsv', [link('left'), link('right')]),
          left: node('Left calc', 'AddColumn', [link('leftOutput')], calculation),
          right: node('Right calc', 'AddColumn', [link('rightOutput')], calculation),
          leftOutput: output('Left output'),
          rightOutput: output('Right output'),
        },
      },
    };
    expect(analyze(branched).findings).toContainEqual(
      expect.objectContaining({
        code: 'PREP_PERF_DUPLICATE_BRANCH',
        path: '/flow/nodes/left',
        relatedPaths: ['/flow/nodes/right'],
      }),
    );

    const linear = {
      flow: {
        nodes: {
          input: node('Sales', 'LoadCsv', [link('first')]),
          first: node('First calc', 'AddColumn', [link('second')], calculation),
          second: node('Second calc', 'AddColumn', [link('result')], calculation),
          result: output('Result'),
        },
      },
    };
    expect(analyze(linear).findings.some(({ code }) => code === 'PREP_PERF_DUPLICATE_BRANCH')).toBe(
      false,
    );
  });

  it('reports row expansion and a filter downstream of that expansion', () => {
    const action = node('Generate rows', 'NewRows', [], {
      step: { stepType: 'newRowsIntStep', step: 1 },
    });
    const document = {
      flow: {
        nodes: {
          input: node('Sales', 'LoadCsv', [link('rows')]),
          rows: node('Sensitive customer step name', 'SuperNewRows', [link('filter')], {
            actionNode: action,
          }),
          filter: node('Keep positive', 'FilterOperation', [link('result')], {
            filterExpression: '[Sales] > 0',
          }),
          result: output('Result'),
        },
      },
    };
    const report = analyze(document);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'PREP_PERF_ROW_EXPANSION',
        path: '/flow/nodes/rows/actionNode',
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'PREP_PERF_LATE_FILTER',
        path: '/flow/nodes/filter',
        relatedPaths: ['/flow/nodes/rows/actionNode'],
      }),
    );
    const lateFilter = report.findings.find(({ code }) => code === 'PREP_PERF_LATE_FILTER');
    expect(lateFilter?.message).not.toContain('Sensitive customer step name');
  });

  it('reports repeated trim and other statically costly expressions with authoring aliases', () => {
    const calcId = '11111111-1111-4111-8111-111111111111';
    const regexId = '22222222-2222-4222-8222-222222222222';
    const aliases = new Map([
      ['calculate', calcId],
      ['regex', regexId],
    ]);
    const document = {
      flow: {
        nodes: {
          input: node('Sales', 'LoadCsv', [link(calcId), link(regexId)]),
          [calcId]: node('Trim', 'AddColumn', [link('result')], {
            columnName: 'CleanRegion',
            expression: 'TRIM(TRIM([Region]))',
          }),
          [regexId]: node('Pattern', 'AddColumn', [link('result')], {
            columnName: 'Prefix',
            expression: 'REGEXP_REPLACE([Region], "^[A-Z]+", "")',
          }),
          result: output('Result'),
        },
      },
    };
    const report = analyze(document, aliases);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'PREP_PERF_REPEATED_TRIM',
        path: '/flow/nodes/calculate/expression',
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'PREP_PERF_COSTLY_EXPRESSION',
        path: '/flow/nodes/regex/expression',
      }),
    );
    expect(simplifiedRepeatedTrim(' trim( TRIM( [Region] ) ) ')).toBe('TRIM([Region])');
    expect(simplifiedRepeatedTrim('UPPER(TRIM(TRIM([Region])))')).toBeUndefined();
    expect(simplifiedRepeatedTrim('TRIM(TRIM([Region])) // keep this note')).toBeUndefined();
  });

  it('integrates topology findings after existing rules', () => {
    const document = {
      flow: {
        nodes: {
          sharedInput: node('Shared input', 'LoadCsv', [link('split')], { baseType: 'input' }),
          split: node('Split', 'FilterOperation', [link('sharedLeft'), link('sharedRight')], {
            filterExpression: '[Sales] > 0',
          }),
          sharedLeft: node('Shared left', 'FilterOperation', [link('sharedLeftOutput')], {
            filterExpression: '[Sales] > 1',
          }),
          sharedRight: node('Shared right', 'FilterOperation', [link('sharedRightOutput')], {
            filterExpression: '[Sales] > 2',
          }),
          sharedLeftOutput: output('Shared left output'),
          sharedRightOutput: output('Shared right output'),
          reunionInput: node('Reunion input', 'LoadCsv', [
            link('reunionLeft'),
            link('reunionRight'),
          ]),
          reunionLeft: node('Reunion left', 'FilterOperation', [link('reunion')], {
            filterExpression: '[Sales] > 3',
          }),
          reunionRight: node('Reunion right', 'FilterOperation', [link('reunion')], {
            filterExpression: '[Sales] > 4',
          }),
          reunion: node('Reunion', 'SimpleUnion', [link('reunionOutput')]),
          reunionOutput: output('Reunion output'),
          sales: node('Sales input', 'LoadCsv', [link('join')], {
            baseType: 'input',
            connectionId: 'sales-connection',
          }),
          customers: node('Customers input', 'LoadCsv', [link('join')], {
            baseType: 'input',
            connectionId: 'customers-connection',
          }),
          join: node('Join', 'SimpleJoin', [link('joinOutput')]),
          joinOutput: output('Join output'),
        },
      },
    };

    const report = analyze(document);
    const codes = report.findings.map(({ code }) => code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'PREP_PERF_SHARED_OUTPUTS',
        'PREP_PERF_REUNION',
        'PREP_PERF_MULTIPLE_CONNECTIONS',
      ]),
    );
    expect(codes.indexOf('PREP_PERF_JOIN_CARDINALITY')).toBeGreaterThanOrEqual(0);
    expect(codes.indexOf('PREP_PERF_JOIN_CARDINALITY')).toBeLessThan(
      codes.indexOf('PREP_PERF_MULTIPLE_CONNECTIONS'),
    );
    prepPerformanceReportSchema.parse(report);
  });

  it('integrates expression-shape findings into the bounded report', () => {
    const aggregate = (
      name: string,
      nextNodes: Obj[],
      groupByFields: Obj[],
      aggregateFields: Obj[],
    ): Obj =>
      node(name, 'SuperAggregate', nextNodes, {
        baseType: 'superNode',
        actionNode: node('Aggregate action', 'Aggregate', [], {
          baseType: 'transform',
          groupByFields,
          aggregateFields,
        }),
      });
    const firstGrouping: Obj[] = [{ columnName: 'Region', function: null, newColumnName: null }];
    const secondGrouping: Obj[] = [
      { columnName: 'Region', function: 'GroupBy', newColumnName: null },
    ];
    const document = {
      flow: {
        nodes: {
          input: node('Sales', 'LoadCsv', [link('first')], { baseType: 'input' }),
          first: aggregate('First roll up', [link('second')], firstGrouping, [
            { columnName: 'Sales', function: 'SUM', newColumnName: 'Total sales' },
          ]),
          second: aggregate('Second roll up', [link('project')], secondGrouping, [
            { columnName: 'Customer', function: 'COUNTD', newColumnName: 'Customers' },
          ]),
          project: node('Project fields', 'KeepOnlyColumns', [link('result')], {
            columnNames: ['Region'],
          }),
          result: output('Result'),
        },
      },
    };

    const report = analyze(document);
    expect(report.findings.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        'PREP_PERF_LATE_PROJECTION',
        'PREP_PERF_REDUNDANT_GROUPING',
        'PREP_PERF_STATEFUL_AGGREGATE',
      ]),
    );
    prepPerformanceReportSchema.parse(report);
  });

  it.each([
    ['a string literal', "'TRIM(TRIM([Region]))'"],
    ['a comment', '// TRIM(TRIM([Region]))\n// REGEXP_REPLACE([Region])\n[Region]'],
    ['an LTRIM call', 'LTRIM(TRIM([Region]))'],
    ['a look-alike TRIM identifier', 'TRIMMER(TRIM([Region]))'],
    ['a look-alike REGEXP identifier', 'REGEXP_REPLACE_ALL([Region], "x", "")'],
    ['a regex search in a string', '"REGEXP_REPLACE([Region])"'],
    ['a grouping clause in a string', '"{FIXED [Region]: SUM([Sales])}"'],
    ['a look-alike grouping identifier', '{FIXEDLY: 1}'],
  ])('ignores performance-like text in %s', (_label, expression) => {
    const document = {
      flow: {
        nodes: {
          input: node('Sales', 'LoadCsv', [link('calculate')]),
          calculate: node('Calculate', 'AddColumn', [link('result')], {
            columnName: 'Check',
            expression,
          }),
          result: output('Result'),
        },
      },
    };

    const codes = analyze(document).findings.map(({ code }) => code);
    expect(codes).not.toContain('PREP_PERF_REPEATED_TRIM');
    expect(codes).not.toContain('PREP_PERF_COSTLY_EXPRESSION');
  });

  it('reports grouping clauses scanned as calculation tokens', () => {
    const document = {
      flow: {
        nodes: {
          input: node('Sales', 'LoadCsv', [link('calculate')]),
          calculate: node('Calculate', 'AddColumn', [link('result')], {
            columnName: 'Regional sales',
            expression: '{FIXED [Region]: SUM([Sales])}',
          }),
          result: output('Result'),
        },
      },
    };

    expect(analyze(document).findings).toContainEqual(
      expect.objectContaining({
        code: 'PREP_PERF_COSTLY_EXPRESSION',
        path: '/flow/nodes/calculate/expression',
      }),
    );
  });

  it('uses nested identity settings when comparing parallel branches', () => {
    expect(
      hasDuplicateBranch(
        parallelFilterDocument(
          { settings: { id: 'left-settings', name: 'Same settings' } },
          { settings: { id: 'right-settings', name: 'Same settings' } },
        ),
      ),
    ).toBe(false);
    expect(
      hasDuplicateBranch(
        parallelFilterDocument(
          { settings: { id: 'same-settings', name: 'Left settings' } },
          { settings: { id: 'same-settings', name: 'Right settings' } },
        ),
      ),
    ).toBe(false);
  });

  it('compares bigint settings without treating duplicate execution as fact', () => {
    const matching = parallelFilterDocument({ precision: 1n }, { precision: 1n });
    const duplicate = analyze(matching).findings.find(
      ({ code }) => code === 'PREP_PERF_DUPLICATE_BRANCH',
    );
    expect(duplicate).toBeDefined();
    expect(duplicate?.message).toBe(
      'Identical FilterOperation settings appear on parallel branches.',
    );

    const mixed = parallelFilterDocument({ precision: 1n }, { precision: 1 });
    expect(hasDuplicateBranch(mixed)).toBe(false);
  });

  it('reports input discovery and external script resource risks', () => {
    const document = {
      flow: {
        nodes: {
          input: node('Union', 'LoadCsvInputUnion', [link('script')], {
            includeSubDirectory: true,
          }),
          script: node('Python', 'Script', [link('result')]),
          result: output('Result'),
        },
      },
    };
    const report = analyze(document);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ code: 'PREP_PERF_INPUT_DISCOVERY', path: '/flow/nodes/input' }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({ code: 'PREP_PERF_SCRIPT_STEP', path: '/flow/nodes/script' }),
    );
  });

  it('retains aliased findings in report order through truncation', () => {
    const count = 12;
    const aliases = new Map(
      Array.from({ length: count }, (_, index): [string, string] => [
        'rows' + index,
        'row-id-' + index,
      ]),
    );
    const nodes: Obj = {
      input: node(
        'Sales',
        'LoadCsv',
        Array.from({ length: count }, (_, index) => link('row-id-' + index)),
      ),
    };
    for (let index = 0; index < count; index++)
      nodes['row-id-' + index] = node('Rows', 'NewRows', [], {
        step: { stepType: 'newRowsIntStep', step: 1 },
      });

    const report = analyze({ flow: { nodes } }, aliases);

    expect(report).toMatchObject({ findingCount: count, truncated: true });
    expect(report.findings).toHaveLength(MAX_PREP_PERFORMANCE_FINDINGS);
    expect(report.findings.map(({ path }) => path)).toEqual(
      Array.from(
        { length: MAX_PREP_PERFORMANCE_FINDINGS },
        (_, index) => '/flow/nodes/rows' + index,
      ),
    );
  });

  it('bounds findings and declines cyclic or unresolved dataflow', () => {
    const nodes: Obj = {
      input: node(
        'Sales',
        'LoadCsv',
        Array.from({ length: 12 }, (_, index) => link('rows' + index)),
      ),
    };
    for (let index = 0; index < 12; index++)
      nodes['rows' + index] = node('Rows', 'NewRows', [], {
        step: { stepType: 'newRowsIntStep', step: 1 },
      });
    const bounded = analyze({ flow: { nodes } });
    expect(bounded).toMatchObject({
      status: 'completed',
      findingCount: 12,
      truncated: true,
    });
    expect(bounded.findings).toHaveLength(MAX_PREP_PERFORMANCE_FINDINGS);

    const cyclic = {
      flow: {
        nodes: {
          first: node('First', 'FilterOperation', [link('second')]),
          second: node('Second', 'FilterOperation', [link('first')]),
        },
      },
    };
    expect(analyze(cyclic).status).toBe('unavailable');

    const oversizedNodes: Obj = {};
    for (let index = 0; index <= 250; index++)
      oversizedNodes['step' + index] = node(
        'Step ' + index,
        'FilterOperation',
        index < 250 ? [link('step' + (index + 1))] : [],
      );
    expect(analyze({ flow: { nodes: oversizedNodes } }).unavailableReason).toContain(
      '250-step static analysis bound',
    );

    const unresolved = {
      flow: { nodes: { input: node('Sales', 'LoadCsv', [link('missing')]) } },
    };
    expect(analyze(unresolved)).toMatchObject({
      status: 'unavailable',
      findingCount: 0,
      findings: [],
    });
  });
});
