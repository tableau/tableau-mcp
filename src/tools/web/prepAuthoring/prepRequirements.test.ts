import { join, resolve } from 'node:path';

import { Json, Obj, object, parseJson } from './jsonRuntime.js';
import { evaluatePrepRequirements } from './prepRequirements.js';
import { parsePrepRequirements } from './prepRequirementSchema.js';

const project = resolve('tmp', 'requirement-test');
const link = (target: string, to = 'Default', from = 'Default'): Obj => ({
  nextNodeId: target,
  namespace: from,
  nextNamespace: to,
});
const node = (name: string, type: string, nextNodes: Obj[] = [], fields: Obj = {}): Obj => ({
  name,
  nodeType: '.v1.' + type,
  nextNodes,
  ...fields,
});
const step = (name: string, type: string, next: Obj[], action: Obj): Obj =>
  node(name, type, next, { actionNode: action });

function document(): Obj {
  return {
    flow: {
      nodes: {
        sales: node('Sales', 'LoadCsv', [link('clean')], {
          connectionId: 'input-connection',
          fields: [{ name: 'Sales', type: 'real', nullable: false }],
        }),
        clean: node('Clean', 'Container', [link('union', 'U1')], {
          loomContainer: {
            nodes: {
              filter: node('Keep paid', 'FilterOperation', [link('calc')], {
                filterExpression: '[Status] = "Paid"',
              }),
              calc: node('Net', 'AddColumn', [], {
                columnName: 'Net',
                expression: 'ROUND( [Sales] - [Discount], 2 )',
              }),
            },
          },
          namespacesToInput: { Default: { nodeId: 'filter', namespace: 'Default' } },
          namespacesToOutput: { Default: { nodeId: 'calc', namespace: 'Default' } },
        }),
        returns: node('Returns', 'LoadCsv', [link('union', 'U2')]),
        union: step(
          'Combine',
          'SuperUnion',
          [link('pivot')],
          node('Union', 'SimpleUnion', [], {
            namespaceFieldMappings: [
              { namespaceName: 'U1', fieldMappings: {} },
              { namespaceName: 'U2', fieldMappings: { 'Return Amount': 'Net' } },
            ],
          }),
        ),
        pivot: step(
          'Years',
          'SuperUnpivot',
          [link('join', 'Left')],
          node('Unpivot', 'Unpivot', [], {
            unpivotGroups: [
              {
                expressions: ['2025', '2026'].map((year): Obj => {
                  const bindings: Obj[] = [
                    { bindingType: 'literal', newColumnName: 'Year', groupName: year },
                    { bindingType: 'column', newColumnName: 'Amount', columnName: year },
                  ];
                  return { bindings };
                }),
              },
            ],
          }),
        ),
        customers: node('Customers', 'LoadCsv', [link('join', 'Right')]),
        join: step(
          'Lookup',
          'SuperJoin',
          [link('aggregate')],
          node('Join', 'SimpleJoin', [], {
            joinType: 'left',
            conditions: [
              { leftExpression: '[ID]', rightExpression: '[Customer ID]', comparator: '==' },
            ],
          }),
        ),
        aggregate: step(
          'Roll up',
          'SuperAggregate',
          [link('cleanup')],
          node('Aggregate', 'Aggregate', [], {
            groupByFields: [
              { columnName: 'Region', function: null },
              { columnName: 'Year', function: 'GroupBy' },
            ],
            aggregateFields: [
              { columnName: 'Net', function: 'SUM', newColumnName: null },
              { columnName: 'Net', function: 'AVG', newColumnName: 'Avg Net' },
            ],
          }),
        ),
        cleanup: node('Rename', 'NewOperation', [link('output')], {
          changes: [{ from: 'Avg Net', to: 'Average', type: 'real' }],
        }),
        output: node('Output', 'WriteToHyper', [], { hyperOutputFile: 'report.hyper' }),
      },
      connections: {
        'input-connection': {
          connectionAttributes: { filename: join(project, 'project.resources', 'sales.csv') },
        },
      },
      parameters: { 'primary/name~code': { value: null } },
    },
  };
}

const rules = {
  joined: {
    assert: 'join',
    step: 'Lookup',
    join_type: 'LEFT',
    keys: [['ID', 'Customer ID']],
    left_input: 'Years',
    right_input: 'Customers',
  },
  grouped: {
    assert: 'aggregate',
    step: 'Roll up',
    group_by: ['Year', 'Region'],
    measures: [
      { column: 'Net', function: 'sum' },
      { column: 'Net', function: 'AVG', output: 'Avg Net' },
    ],
  },
  path: { assert: 'through', from: 'Sales', to: 'Output', via: { path: ['Clean', 'Keep paid'] } },
  filter: {
    assert: 'filter',
    step: { path: ['Clean', 'Keep paid'] },
    expression: '[Status]="Paid" // eligible',
  },
  calculated: {
    assert: 'calculation',
    step: { id: 'calc-alias' },
    column: 'Net',
    expression: 'ROUND([Sales]-[Discount],2)',
  },
  combined: {
    assert: 'union',
    step: 'Combine',
    inputs: [
      { step: 'Returns', field_mappings: { 'Return Amount': 'Net' } },
      { step: 'Clean', field_mappings: {} },
    ],
  },
  pivoted: {
    assert: 'pivot',
    step: 'Years',
    direction: 'columns-to-rows',
    columns: ['2026', '2025'],
    checks: [
      {
        path: '/unpivotGroups/0/expressions/0/bindings',
        op: 'contains',
        value: { columnName: '2025', newColumnName: 'Amount' },
      },
    ],
  },
  input: {
    assert: 'connection',
    step: 'Sales',
    checks: [
      {
        path: '/connectionAttributes/filename',
        op: 'resource',
        value: 'project.resources/sales.csv',
      },
    ],
  },
  inputSchema: {
    assert: 'node',
    step: 'Sales',
    checks: [{ path: '/fields', op: 'contains', value: { name: 'Sales', type: 'real' } }],
  },
  rename: {
    assert: 'node',
    step: 'Rename',
    checks: [{ path: '/changes', op: 'contains', value: { from: 'Avg Net', to: 'Average' } }],
  },
  output: {
    assert: 'node',
    step: 'Output',
    checks: [{ path: '/hyperOutputFile', op: 'equals', value: 'report.hyper' }],
  },
  fileProperties: {
    assert: 'document',
    checks: [
      { path: '/flow/parameters/primary~1name~0code/value', op: 'exists' },
      { path: '/flow/parameters/primary~1name~0code/value', op: 'equals', value: null },
      { path: '/flow/parameters/other', op: 'absent' },
    ],
  },
} as const;

function evaluate(
  doc: Obj,
  requested: unknown = rules,
): ReturnType<typeof evaluatePrepRequirements> {
  return evaluatePrepRequirements(
    doc,
    new Map([['calc-alias', 'calc']]),
    project,
    parsePrepRequirements(JSON.stringify(requested)),
  );
}

describe('Prep Alloy requirements on native-shaped flow metadata', () => {
  it('checks native joins, union field mappings, pivot bindings, aggregate methods, filter and calculation expressions', () => {
    expect(evaluate(document())).toEqual({
      summary: { total: 12, passed: 12, failed: 0, pending: 0 },
      diagnostics: [],
    });
  });

  it('requires the stated spatial comparison and defaults a two-field key to equality', () => {
    const doc = document();
    const settings = object(object(object(object(doc.flow).nodes).join).actionNode);
    const spatial = {
      leftExpression: '[LeftShape]',
      rightExpression: '[RightShape]',
      comparator: 'st_intersects',
    };
    settings.conditions = [spatial, ...(settings.conditions as Obj[])];
    const clauses = {
      assert: 'join',
      step: 'Lookup',
      keys: [
        ['ID', 'Customer ID'],
        ['LeftShape', 'RightShape', 'st_intersects'],
      ],
    };
    expect(evaluate(doc, { clauses }).summary.passed).toBe(1);
    spatial.comparator = '==';
    expect(evaluate(doc, { clauses }).diagnostics).toMatchObject([
      { id: 'clauses', status: 'fail', path: '/flow/nodes/join/actionNode/conditions' },
    ]);
  });

  it('returns actionable saved-flow pointers for changes in each requested data transformation', () => {
    const doc = document();
    const nodes = object(object(doc.flow).nodes);
    const inside = object(object(object(nodes.clean).loomContainer).nodes);
    object(inside.filter).filterExpression = '[Status] = "PAID"';
    object(inside.calc).expression = 'ROUND([Sales]+[Discount],2)';
    const mappings = object(object(nodes.union).actionNode).namespaceFieldMappings as Obj[];
    mappings[1].fieldMappings = { 'Return Amount': 'Gross' };
    const measures = object(object(nodes.aggregate).actionNode).aggregateFields as Obj[];
    measures[1].function = 'SUM';
    const group = object(object(nodes.pivot).actionNode).unpivotGroups as Obj[];
    const expressions = group[0].expressions as Obj[];
    object((expressions[1].bindings as Json[])[1]).columnName = '2027';
    object(nodes.output).hyperOutputFile = 'previous.hyper';
    const result = evaluate(doc);
    expect(result.summary).toEqual({ total: 12, passed: 6, failed: 6, pending: 0 });
    expect(result.diagnostics.map(({ id, status, path }) => [id, status, path])).toEqual([
      ['grouped', 'fail', '/flow/nodes/aggregate/actionNode/aggregateFields'],
      ['filter', 'fail', '/flow/nodes/clean/loomContainer/nodes/filter/filterExpression'],
      ['calculated', 'fail', '/flow/nodes/clean/loomContainer/nodes/calc/expression'],
      ['combined', 'fail', '/flow/nodes/union/actionNode/namespaceFieldMappings'],
      ['pivoted', 'fail', '/flow/nodes/pivot/actionNode/unpivotGroups'],
      ['output', 'fail', '/flow/nodes/output/hyperOutputFile'],
    ]);
  });

  it('finds a bypass around a mandatory step inside a container', () => {
    const doc = document();
    const nodes = object(object(doc.flow).nodes);
    object(nodes.sales).nextNodes = [link('clean'), link('union', 'Bypass')];
    expect(evaluate(doc, { path: rules.path }).diagnostics).toMatchObject([
      {
        status: 'fail',
        counterexample: {
          length: 7,
          steps: ['Sales', 'Combine', 'Years', 'Lookup', 'Roll up', 'Rename', 'Output'],
        },
      },
    ]);
  });

  it('uses matching container ports without creating a route between unrelated child branches', () => {
    const doc = {
      flow: {
        nodes: {
          x: node('X', 'LoadCsv', [link('container', 'Input X')]),
          y: node('Y', 'LoadCsv', [link('container', 'Input Y')]),
          container: node(
            'Container',
            'Container',
            [link('ox', 'Default', 'Output X'), link('oy', 'Default', 'Output Y')],
            {
              loomContainer: {
                nodes: { a: node('A', 'FilterOperation'), b: node('B', 'FilterOperation') },
              },
              namespacesToInput: { 'Input X': { nodeId: 'a' }, 'Input Y': { nodeId: 'b' } },
              namespacesToOutput: { 'Output X': { nodeId: 'a' }, 'Output Y': { nodeId: 'b' } },
            },
          ),
          ox: node('OX', 'WriteToHyper'),
          oy: node('OY', 'WriteToHyper'),
        },
      },
    };
    const a = { assert: 'through', from: 'X', to: 'OX', via: 'A' };
    const unreachable = { ...a, to: 'OY' };
    expect(evaluate(doc, { a, unreachable })).toMatchObject({
      summary: { total: 2, passed: 1, failed: 1, pending: 0 },
      diagnostics: [{ id: 'unreachable', status: 'fail' }],
    });
    delete object(object(doc.flow.nodes.container).namespacesToInput)['Input X'];
    expect(evaluate(doc, { a }).diagnostics).toMatchObject([{ id: 'a', status: 'pending' }]);
  });

  it('checks Cloud annotations and follows only their saved input or output namespace', () => {
    const flow = {
      nodes: {
        a: node('Left', 'Input', [link('join', 'Left')]),
        b: node('Right', 'Input', [link('join', 'Right')]),
        join: node('Join', 'SuperJoin', [link('out')], {
          actionNode: node('Join', 'SimpleJoin'),
          beforeActionAnnotations: [
            {
              namespace: 'Left',
              annotationNode: {
                id: 'left-filter',
                ...node('Keep paid', 'FilterOperation', [], {
                  filterExpression: '[Status] = "Paid"',
                }),
              },
            },
          ],
          afterActionAnnotations: [
            {
              namespace: 'Default',
              annotationNode: {
                id: 'output-field',
                ...node('Make total', 'AddColumn', [], {
                  columnName: 'Total',
                  expression: '[Value] + 1',
                }),
              },
            },
          ],
        }),
        out: node('Out', 'WriteToHyper'),
      },
    };
    const requirement = {
      assert: 'through',
      from: 'Left',
      via: { path: ['Join', 'Keep paid'] },
      to: 'Out',
    };
    const result = evaluate(
      { flow },
      {
        applies: requirement,
        bypass: { ...requirement, from: 'Right' },
        after: { ...requirement, from: 'Right', via: { id: 'output-field' } },
        formula: { assert: 'filter', step: { id: 'left-filter' }, expression: '[Status] = "Paid"' },
      },
    );
    expect(result.summary).toEqual({ total: 4, passed: 3, failed: 1, pending: 0 });
    expect(result.diagnostics[0]).toMatchObject({
      id: 'bypass',
      counterexample: { steps: ['Right', 'Join', 'Make total', 'Out'] },
    });
  });

  it('checks native input actions in order and resolves repeated action IDs by their input', () => {
    const expression = "[Keep] = 'Y'";
    const action = node('Filter', 'FilterOperation', [], {
      id: 'keep',
      filterExpression: expression,
    });
    const remove = node('Exclude row number', 'RemoveColumns', [], {
      id: 'RemoveSourceRowNumberNodeTransform',
      columnNames: ['Source Row Number'],
    });
    const flow = {
      nodes: {
        left: node('First CSV', 'LoadCsv', [link('left-out')], {
          baseType: 'input',
          actions: [action, remove],
        }),
        right: node('Second CSV', 'LoadCsv', [link('right-out')], {
          baseType: 'input',
          actions: [remove],
        }),
        'left-out': node('First Output', 'WriteToHyper'),
        'right-out': node('Second Output', 'WriteToHyper'),
      },
    };
    const via = { path: [{ id: 'left' }, { id: 'keep' }] };
    const checks = [{ path: '/columnNames', op: 'equals', value: ['Source Row Number'] }];
    const rules = {
      first: { assert: 'filter', step: via, expression },
      ordered: { assert: 'through', from: 'First CSV', to: 'First Output', via },
      bypass: { assert: 'through', from: 'Second CSV', to: 'Second Output', via },
      excluded: { assert: 'node', step: { path: [{ id: 'right' }, { id: remove.id }] }, checks },
      ambiguous: { assert: 'node', step: { id: remove.id }, checks },
    } as Obj;
    const result = evaluate({ flow }, rules);
    expect(result.summary).toEqual({ total: 5, passed: 3, failed: 1, pending: 1 });
    expect(result.diagnostics).toMatchObject([
      {
        id: 'bypass',
        path: '/flow/nodes/left/actions/0',
        counterexample: { steps: ['Second CSV', 'Exclude row number', 'Second Output'] },
      },
      { id: 'ambiguous', status: 'pending' },
    ]);
    action.filterExpression = "[Keep] = 'N'";
    expect(evaluate({ flow }, { first: rules.first }).diagnostics).toMatchObject([
      { id: 'first', status: 'fail', path: '/flow/nodes/left/actions/0/filterExpression' },
    ]);
  });

  it('does not assume either a mapping or a match when native fields are incomplete', () => {
    const doc = document();
    const nodes = object(object(doc.flow).nodes);
    delete object(object(nodes.union).actionNode).namespaceFieldMappings;
    delete object(object(nodes.aggregate).actionNode).aggregateFields;
    expect(evaluate(doc, { combined: rules.combined, grouped: rules.grouped })).toMatchObject({
      summary: { total: 2, passed: 0, failed: 0, pending: 2 },
      diagnostics: [{ status: 'pending' }, { status: 'pending' }],
    });
  });

  it('requires the saved wrapper to perform the operation being asserted', () => {
    const doc = document();
    const nodes = object(object(doc.flow).nodes);
    object(nodes.aggregate).nodeType = '.v1.OtherOperation';
    expect(evaluate(doc, { grouped: rules.grouped }).diagnostics).toMatchObject([
      { id: 'grouped', status: 'fail', path: '/flow/nodes/aggregate/nodeType' },
    ]);
  });

  it('checks all steps in a 30-node flow without fixing a graph size', () => {
    const nodes = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [
        String(index + 1),
        node(`Step ${index + 1}`, 'AddColumn', index < 29 ? [link(String(index + 2))] : [], {
          expression: '[Sales]',
        }),
      ]),
    );
    const route = { assert: 'through', from: 'Step 1', to: 'Step 30', via: 'Step 15' };
    const settings = Object.fromEntries(
      Object.values(nodes).map((value) => [
        String(value.name),
        {
          assert: 'node',
          step: value.name,
          checks: [{ path: '/expression', op: 'equals', value: '[Sales]' }],
        },
      ]),
    );
    expect(evaluate({ flow: { nodes } }, { route, ...settings }).summary.passed).toBe(31);
    nodes['1'].nextNodes = [link('2'), link('16')];
    const result = evaluate({ flow: { nodes } }, { route, ...settings });
    expect(result.summary).toEqual({ total: 31, passed: 30, failed: 1, pending: 0 });
    expect(result.diagnostics[0].counterexample?.steps).toHaveLength(16);
  });

  it('checks native date grouping operations and the output column names', () => {
    const doc = document();
    const aggregate = object(object(object(doc.flow).nodes).aggregate);
    object(aggregate.actionNode).groupByFields = [
      { columnName: 'Timestamp', function: 'GroupByMonthStart', newColumnName: 'Month' },
      { columnName: 'Region', function: null },
    ];
    const rule = {
      assert: 'aggregate',
      step: 'Roll up',
      groupings: [
        { column: 'Region', function: 'GroupBy' },
        { column: 'Timestamp', function: 'GroupByMonthStart', output: 'Month' },
      ],
    };
    expect(evaluate(doc, { rule }).summary.passed).toBe(1);
    expect(
      evaluate(doc, {
        rule: { assert: 'aggregate', step: 'Roll up', group_by: ['Timestamp', 'Region'] },
      }).summary.failed,
    ).toBe(1);
    rule.groupings[1].function = 'GroupByYearStart';
    expect(evaluate(doc, { rule }).diagnostics[0]).toMatchObject({
      status: 'fail',
      path: '/flow/nodes/aggregate/actionNode/groupByFields',
    });
  });

  it('validates row-to-column pivot settings through native JSON pointers', () => {
    const doc = {
      flow: {
        nodes: {
          pivot: node('Years', 'Pivot', [], { settings: { source: 'Year', value: 'Amount' } }),
        },
      },
    };
    const rule = {
      assert: 'pivot',
      step: 'Years',
      direction: 'rows-to-columns',
      checks: [{ path: '/settings/source', op: 'equals', value: 'Year' }],
    };
    expect(evaluate(doc, { rule }).summary.passed).toBe(1);
    expect(evaluate(doc, { rule: { ...rule, direction: 'columns-to-rows' } }).summary.failed).toBe(
      1,
    );
  });

  it.each([
    ['1', true],
    ['999', true],
    ['1000', true],
    ['0', false],
    ['-1', false],
    ['1001', false],
    ['1.5', false],
    ['1.0', false],
    ['1e0', false],
    ['"3"', false],
    ['null', false],
    ['9223372036854775807', false],
  ])('checks the saved integer count %s against inclusive requirement bounds', (token, valid) => {
    const filter = object(
      parseJson(
        Buffer.from(
          `{"name":"Relative","nodeType":".v1.RichRelativeDateFilter","nextNodes":[],"lastTimeIntervalAmount":${token}}`,
        ),
      ),
    );
    const doc = { flow: { nodes: { relative: filter } } };
    const result = evaluate(doc, {
      count: {
        assert: 'filter',
        step: 'Relative',
        checks: [
          { path: '/lastTimeIntervalAmount', op: 'integer_range', value: { min: 1, max: 1000 } },
        ],
      },
    });
    expect(result.summary.passed).toBe(valid ? 1 : 0);
    if (!valid)
      expect(result.diagnostics).toMatchObject([
        {
          id: 'count',
          status: 'fail',
          path: '/flow/nodes/relative/lastTimeIntervalAmount',
          message: 'Use a saved integer from 1 to 1000.',
        },
      ]);
  });

  it.each([{ min: 5, max: 4 }, { min: 1.5, max: 1000 }, { min: 0, max: '1000' }, { min: 0 }])(
    'rejects invalid integer range requirements %j',
    (value) => {
      const source = {
        range: { assert: 'document', checks: [{ path: '/count', op: 'integer_range', value }] },
      };
      expect(() => parsePrepRequirements(JSON.stringify(source))).toThrow(/checks\.0\.value/);
    },
  );

  it('checks effective row-to-column groups from the projected fields before the pivot', () => {
    const keep = node('Project fields', 'KeepOnlyColumns', [], {
      id: 'project-fields',
      columnNames: ['Measure', 'Year', 'Region'],
    });
    const before = [
      { namespace: 'Default', annotationNode: keep },
      {
        namespace: 'Default',
        annotationNode: node('Filter measure', 'FilterOperation', [], {
          id: 'filter-measure',
          filterExpression: '[Measure] > 0',
        }),
      },
    ];
    const action = node('Pivot fields', 'Pivot', [], {
      pivotColumnName: 'Year',
      aggregateColumnName: 'Measure',
      pivotGroupingColumns: ['Region'],
    });
    const pivot = step('Years', 'SuperPivot', [], action);
    pivot.beforeActionAnnotations = before;
    const doc = { flow: { nodes: { input: node('Sales', 'LoadCsv', [link('pivot')]), pivot } } };
    const rule = {
      assert: 'pivot',
      step: 'Years',
      direction: 'rows-to-columns',
      group_by: ['Region'],
    };
    expect(evaluate(doc, { rule }).summary.passed).toBe(1);

    const path = '/flow/nodes/pivot/beforeActionAnnotations/0/annotationNode/columnNames';
    keep.columnNames = ['Region', 'Other', 'Measure', 'Year'];
    expect(evaluate(doc, { rule }).diagnostics[0]).toMatchObject({ status: 'fail', path });
    keep.columnNames = ['Region', 'Year'];
    expect(evaluate(doc, { rule }).diagnostics[0]).toMatchObject({
      status: 'fail',
      path,
      message: 'Keep both the pivot field and the measure.',
    });
    keep.columnNames = ['Measure', 'Year'];
    expect(evaluate(doc, { rule: { ...rule, group_by: [] } }).summary.passed).toBe(1);

    pivot.beforeActionAnnotations = [before[1]];
    expect(evaluate(doc, { rule }).diagnostics[0]).toMatchObject({
      status: 'pending',
      path: '/flow/nodes/pivot',
    });
  });

  it('checks both renamed outputs and manual fields in an extended columns-to-rows pivot', () => {
    const literalColumn = { literalColumnName: 'Period', names: ['Jan', 'Feb'] };
    const value = {
      unpivotColumnName: 'Net',
      columnInformation: { bindingsType: 'manual', manualBindings: ['Jan Sales', 'Feb Sales'] },
    };
    const group = { literalColumn, unpivotColumns: [value] };
    const doc = {
      flow: { nodes: { pivot: node('Monthly', 'UnpivotExtended', [], { unpivotGroup: group }) } },
    };
    const rule = {
      assert: 'pivot',
      step: 'Monthly',
      direction: 'columns-to-rows',
      columns: ['Jan Sales', 'Feb Sales'],
      checks: [
        { path: '/unpivotGroup/literalColumn/literalColumnName', op: 'equals', value: 'Period' },
        { path: '/unpivotGroup/unpivotColumns/0/unpivotColumnName', op: 'equals', value: 'Net' },
      ],
    };
    expect(evaluate(doc, { rule }).summary.passed).toBe(1);
    value.unpivotColumnName = 'Gross';
    expect(evaluate(doc, { rule }).diagnostics[0]).toMatchObject({
      status: 'fail',
      path: '/flow/nodes/pivot/unpivotGroup/unpivotColumns/0/unpivotColumnName',
    });
  });

  it.each([
    '{}',
    '{"dup":{"assert":"through"},"dup":{"assert":"node"}}',
    '{"a":{"assert":"join","step":"Lookup"}}',
    '{"a":{"assert":"node","step":"Output","checks":[{"path":"/bad~3","op":"exists"}]}}',
    '{"a":{"assert":"aggregate","step":"Roll up","group_by":["Year","Year"]}}',
    '{"a":{"assert":"node","step":"Output","checks":[{"path":"/field","op":"equals"}]}}',
  ])('rejects malformed requirements before a preview can be bound (%s)', (input) => {
    expect(() => parsePrepRequirements(input)).toThrow();
  });
});
