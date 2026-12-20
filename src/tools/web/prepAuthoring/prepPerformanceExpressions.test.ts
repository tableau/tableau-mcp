import type { Obj } from './jsonRuntime.js';
import { expressionFindings } from './prepPerformanceExpressions.js';
import { PrepRequirementGraph } from './prepRequirementGraph.js';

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
const input = (name: string, nextNodes: Obj[]): Obj =>
  node(name, 'LoadCsv', nextNodes, { baseType: 'input' });
const output = (name: string): Obj => node(name, 'WriteToHyper', [], { baseType: 'output' });
const aggregateAction = (groupByFields: Obj[], aggregateFields: Obj[] = []): Obj =>
  node('Aggregate action', 'Aggregate', [], {
    baseType: 'transform',
    groupByFields,
    aggregateFields,
  });
const superStep = (name: string, type: string, nextNodes: Obj[], action: Obj): Obj =>
  node(name, type, nextNodes, { baseType: 'superNode', actionNode: action });
const superAggregate = (
  name: string,
  nextNodes: Obj[],
  groupByFields: Obj[],
  aggregateFields: Obj[] = [],
): Obj =>
  superStep(name, 'SuperAggregate', nextNodes, aggregateAction(groupByFields, aggregateFields));

function findings(document: Obj): ReturnType<typeof expressionFindings> {
  const routing = new PrepRequirementGraph(document, new Map()).acyclicDataflow();
  expect(routing).toBeDefined();
  return expressionFindings(routing!);
}

describe('prep performance expression findings', () => {
  it.each(['KeepOnlyColumns', 'RemoveColumns'] as const)(
    'reports a %s projection downstream of resource-intensive processing',
    (type) => {
      const document = {
        flow: {
          nodes: {
            input: input('Sales', [link('roll')]),
            roll: superAggregate(
              'Roll up',
              [link('project')],
              [{ columnName: 'Region', function: null, newColumnName: null }],
              [{ columnName: 'Sales', function: 'SUM', newColumnName: null }],
            ),
            project: node('Project fields', type, [link('result')], {
              baseType: 'transform',
              columnNames: ['Region'],
            }),
            result: output('Result'),
          },
        },
      };

      expect(findings(document)).toContainEqual(
        expect.objectContaining({
          code: 'PREP_PERF_LATE_PROJECTION',
          path: '/flow/nodes/project',
          relatedPaths: ['/flow/nodes/roll'],
        }),
      );
    },
  );

  it('does not report a projection that runs before the resource-intensive step', () => {
    const document = {
      flow: {
        nodes: {
          input: input('Sales', [link('project')]),
          project: node('Project fields', 'KeepOnlyColumns', [link('roll')], {
            baseType: 'transform',
            columnNames: ['Region', 'Sales'],
          }),
          roll: superAggregate(
            'Roll up',
            [link('result')],
            [{ columnName: 'Region', function: null, newColumnName: null }],
          ),
          result: output('Result'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_LATE_PROJECTION')).toBe(false);
  });

  it('bounds late-projection evidence to four nearest resource-intensive paths', () => {
    const nodes: Obj = {};
    for (let index = 0; index < 5; index++) {
      const inputId = 'input' + index;
      const aggregateId = 'aggregate' + index;
      nodes[inputId] = input('Input ' + index, [link(aggregateId)]);
      nodes[aggregateId] = superAggregate(
        'Aggregate ' + index,
        [link('combine', 'U' + index)],
        [],
        [{ columnName: 'Amount', function: 'SUM', newColumnName: null }],
      );
    }
    nodes.combine = superStep(
      'Combine',
      'SuperUnion',
      [link('project')],
      node('Union action', 'SimpleUnion', [], { baseType: 'transform' }),
    );
    nodes.project = node('Project fields', 'RemoveColumns', [link('result')], {
      baseType: 'transform',
      columnNames: ['Unused'],
    });
    nodes.result = output('Result');

    const match = findings({ flow: { nodes } }).find(
      ({ code }) => code === 'PREP_PERF_LATE_PROJECTION',
    );
    expect(match?.relatedPaths).toHaveLength(4);
  });

  it('reports consecutive SuperAggregate steps with matching aliases and grouping functions', () => {
    const document = {
      flow: {
        nodes: {
          input: input('Sales', [link('first')]),
          first: superAggregate(
            'First roll up',
            [link('second')],
            [
              { columnName: 'Region', function: null, newColumnName: 'Region key' },
              { columnName: 'Order Date', function: 'GroupByMonthStart', newColumnName: 'Month' },
            ],
            [{ columnName: 'Sales', function: 'SUM', newColumnName: 'Total sales' }],
          ),
          second: superAggregate(
            'Second roll up',
            [link('result')],
            [
              { columnName: 'Month', function: 'GroupByMonthStart', newColumnName: 'Month out' },
              { columnName: 'Region key', function: 'GroupBy', newColumnName: 'Region out' },
            ],
            [{ columnName: 'Total sales', function: 'SUM', newColumnName: null }],
          ),
          result: output('Result'),
        },
      },
    };

    expect(findings(document)).toContainEqual(
      expect.objectContaining({
        code: 'PREP_PERF_REDUNDANT_GROUPING',
        path: '/flow/nodes/second',
        relatedPaths: ['/flow/nodes/first'],
      }),
    );
  });

  it('does not equate different grouping functions', () => {
    const grouping = [{ columnName: 'Order Date', function: 'GroupByMonthStart' }];
    const changed = [{ columnName: 'Order Date', function: 'GroupByMonth' }];
    const document = {
      flow: {
        nodes: {
          input: input('Sales', [link('first')]),
          first: superAggregate('First roll up', [link('second')], grouping),
          second: superAggregate('Second roll up', [link('result')], changed),
          result: output('Result'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_REDUNDANT_GROUPING')).toBe(
      false,
    );
  });

  it('does not report matching aggregates separated by a semantic transformation', () => {
    const grouping = [{ columnName: 'Region', function: null, newColumnName: null }];
    const document = {
      flow: {
        nodes: {
          input: input('Sales', [link('first')]),
          first: superAggregate('First roll up', [link('filter')], grouping),
          filter: node('Keep positive', 'FilterOperation', [link('second')], {
            baseType: 'transform',
            filterExpression: '[Sales] > 0',
          }),
          second: superAggregate('Second roll up', [link('result')], grouping),
          result: output('Result'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_REDUNDANT_GROUPING')).toBe(
      false,
    );
  });

  it('looks through an empty SuperTransform without treating it as a semantic transformation', () => {
    const grouping = [{ columnName: 'Region', function: null, newColumnName: null }];
    const document = {
      flow: {
        nodes: {
          input: input('Sales', [link('first')]),
          first: superAggregate('First roll up', [link('route')], grouping),
          route: node('Route', 'SuperTransform', [link('second')], {
            baseType: 'superNode',
            actionNode: null,
            beforeActionAnnotations: [],
            afterActionAnnotations: [],
          }),
          second: superAggregate('Second roll up', [link('result')], grouping),
          result: output('Result'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_REDUNDANT_GROUPING')).toBe(
      true,
    );
  });

  it('reports native COUNTD and MEDIAN entries once per aggregate step', () => {
    const document = {
      flow: {
        nodes: {
          input: input('Sales', [link('roll')]),
          roll: superAggregate(
            'Roll up',
            [link('result')],
            [{ columnName: 'Region', function: null, newColumnName: null }],
            [
              { columnName: 'Customer', function: 'COUNTD', newColumnName: 'Customers' },
              { columnName: 'Sales', function: 'MEDIAN', newColumnName: 'Median sales' },
              { columnName: 'Sales', function: 'MEDIAN', newColumnName: 'Median again' },
            ],
          ),
          result: output('Result'),
        },
      },
    };

    const matches = findings(document).filter(
      ({ code }) => code === 'PREP_PERF_STATEFUL_AGGREGATE',
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      path: '/flow/nodes/roll',
      message: 'This aggregate uses COUNTD and MEDIAN, which can retain per-group state.',
    });
    expect(matches[0].path).not.toContain('/actionNode');
  });

  it('does not infer stateful aggregation from other functions, case variants, or calculations', () => {
    const document = {
      flow: {
        nodes: {
          input: input('Sales', [link('roll')]),
          roll: superAggregate(
            'Roll up',
            [link('calculate')],
            [{ columnName: 'Region', function: null, newColumnName: null }],
            [
              { columnName: 'Customer', function: 'COUNT', newColumnName: 'Rows' },
              { columnName: 'Customer', function: 'countd', newColumnName: 'Lowercase' },
            ],
          ),
          calculate: node('Calculated distinct', 'AddColumn', [link('result')], {
            baseType: 'transform',
            columnName: 'Check',
            expression: 'COUNTD([Customer]) + MEDIAN([Sales])',
          }),
          result: output('Result'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_STATEFUL_AGGREGATE')).toBe(
      false,
    );
  });

  it('keeps advisory text and related paths within the finding bounds', () => {
    const grouping = [{ columnName: 'Region', function: null, newColumnName: null }];
    const document = {
      flow: {
        nodes: {
          input: input('Sales', [link('first')]),
          first: superAggregate('First roll up', [link('second')], grouping, [
            { columnName: 'Customer', function: 'COUNTD', newColumnName: null },
          ]),
          second: superAggregate('Second roll up', [link('project')], grouping, [
            { columnName: 'Sales', function: 'MEDIAN', newColumnName: null },
          ]),
          project: node('Project fields', 'KeepOnlyColumns', [link('result')], {
            baseType: 'transform',
            columnNames: ['Region'],
          }),
          result: output('Result'),
        },
      },
    };

    const result = findings(document);
    expect(result.length).toBeGreaterThan(0);
    for (const finding of result) {
      expect(finding.message.length).toBeLessThanOrEqual(160);
      expect(finding.action.length).toBeLessThanOrEqual(160);
      expect(finding.relatedPaths?.length ?? 0).toBeLessThanOrEqual(4);
      expect(finding.path).not.toContain('/actionNode');
    }
  });
});
