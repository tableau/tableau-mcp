import type { Obj } from './jsonRuntime.js';
import { topologyFindings } from './prepPerformanceTopology.js';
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
const input = (name: string, connectionId: string | Obj, nextNodes: Obj[]): Obj =>
  node(name, 'LoadCsv', nextNodes, { baseType: 'input', connectionId });
const output = (name: string): Obj => node(name, 'WriteToHyper', [], { baseType: 'output' });
const transform = (name: string, nextNodes: Obj[]): Obj =>
  node(name, 'FilterOperation', nextNodes, {
    baseType: 'transform',
    filterExpression: '[Amount] > 0',
  });
const superStep = (name: string, type: string, nextNodes: Obj[], action: Obj): Obj =>
  node(name, type, nextNodes, { baseType: 'superNode', actionNode: action });

function findings(document: Obj): ReturnType<typeof topologyFindings> {
  const routing = new PrepRequirementGraph(document, new Map()).acyclicDataflow();
  expect(routing).toBeDefined();
  return topologyFindings(routing!);
}

describe('prep performance topology findings', () => {
  it('reports one shared-output finding at the divergence step', () => {
    const document = {
      flow: {
        nodes: {
          input: input('Sales', 'sales', [link('shape')]),
          shape: transform('Prepare', [link('left'), link('right')]),
          left: transform('Left branch', [link('leftOutput')]),
          right: transform('Right branch', [link('rightOutput')]),
          leftOutput: output('Left output'),
          rightOutput: output('Right output'),
        },
      },
    };

    const matches = findings(document).filter(({ code }) => code === 'PREP_PERF_SHARED_OUTPUTS');
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      path: '/flow/nodes/shape',
      relatedPaths: ['/flow/nodes/leftOutput', '/flow/nodes/rightOutput'],
    });
  });

  it('does not report independent inputs or outputs as shared outputs', () => {
    const document = {
      flow: {
        nodes: {
          sales: input('Sales', 'sales', [link('salesOutput')]),
          customers: input('Customers', 'customers', [link('customersOutput')]),
          salesOutput: output('Sales output'),
          customersOutput: output('Customers output'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_SHARED_OUTPUTS')).toBe(false);
  });

  it('does not blame an early fan-out when its branches recombine before the output split', () => {
    const document = {
      flow: {
        nodes: {
          input: input('Sales', 'sales', [link('left'), link('right')]),
          left: transform('Left branch', [link('union', 'U1')]),
          right: transform('Right branch', [link('union', 'U2')]),
          union: superStep('Combine', 'SuperUnion', [link('shared')], node('Union', 'SimpleUnion')),
          shared: transform('Shared preparation', [link('firstOutput'), link('secondOutput')]),
          firstOutput: output('First output'),
          secondOutput: output('Second output'),
        },
      },
    };

    const matches = findings(document).filter(({ code }) => code === 'PREP_PERF_SHARED_OUTPUTS');
    expect(matches).toHaveLength(1);
    expect(matches[0].path).toBe('/flow/nodes/shared');
  });

  it('bounds shared-output evidence paths to four', () => {
    const nodes: Obj = {
      input: input(
        'Sales',
        'sales',
        Array.from({ length: 5 }, (_, index) => link('output' + index)),
      ),
    };
    for (let index = 0; index < 5; index++) nodes['output' + index] = output('Output ' + index);

    const match = findings({ flow: { nodes } }).find(
      ({ code }) => code === 'PREP_PERF_SHARED_OUTPUTS',
    );
    expect(match?.relatedPaths).toHaveLength(4);
  });

  it('reports branches originating together when they recombine in a SuperUnion', () => {
    const document = {
      flow: {
        nodes: {
          input: input('Sales', 'sales', [link('left'), link('right')]),
          left: transform('Left branch', [link('union', 'U1')]),
          right: transform('Right branch', [link('union', 'U2')]),
          union: superStep('Combine', 'SuperUnion', [link('result')], node('Union', 'SimpleUnion')),
          result: output('Result'),
        },
      },
    };

    const matches = findings(document).filter(({ code }) => code === 'PREP_PERF_REUNION');
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      path: '/flow/nodes/union',
      relatedPaths: ['/flow/nodes/input', '/flow/nodes/left', '/flow/nodes/right'],
    });
    expect(matches[0].path).not.toContain('/actionNode');
  });

  it('does not report a reunion for independent union inputs', () => {
    const document = {
      flow: {
        nodes: {
          sales: input('Sales', 'sales', [link('union', 'U1')]),
          returns: input('Returns', 'returns', [link('union', 'U2')]),
          union: node('Combine', 'SimpleUnion', [link('result')], { baseType: 'transform' }),
          result: output('Result'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_REUNION')).toBe(false);
  });

  it('reports parallel edges from one predecessor that recombine in a union', () => {
    const document = {
      flow: {
        nodes: {
          input: input('Sales', 'sales', [link('shape')]),
          shape: transform('Prepare', [link('union', 'U1'), link('union', 'U2')]),
          union: node('Combine', 'SimpleUnion', [link('result')], { baseType: 'transform' }),
          result: output('Result'),
        },
      },
    };

    expect(findings(document)).toContainEqual(
      expect.objectContaining({
        code: 'PREP_PERF_REUNION',
        path: '/flow/nodes/union',
        relatedPaths: ['/flow/nodes/shape'],
      }),
    );
  });

  it('reports a SuperJoin whose branches originate from distinct connection IDs', () => {
    const document = {
      flow: {
        nodes: {
          sales: input('Sales', { $id: 'sales-connection' }, [link('prepareSales')]),
          customers: input('Customers', 'customers-connection', [link('prepareCustomers')]),
          prepareSales: transform('Prepare sales', [link('join', 'Left')]),
          prepareCustomers: transform('Prepare customers', [link('join', 'Right')]),
          join: superStep('Lookup', 'SuperJoin', [link('result')], node('Join', 'SimpleJoin')),
          result: output('Result'),
        },
      },
    };

    const matches = findings(document).filter(
      ({ code }) => code === 'PREP_PERF_MULTIPLE_CONNECTIONS',
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      path: '/flow/nodes/join',
      relatedPaths: ['/flow/nodes/sales', '/flow/nodes/customers'],
    });
    expect(matches[0].path).not.toContain('/actionNode');
  });

  it('does not report a join when both branches normalize to the same connection ID', () => {
    const document = {
      flow: {
        nodes: {
          sales: input('Sales', { $id: 'sales-connection' }, [link('left')]),
          salesAgain: input('Sales again', 'sales-connection', [link('right')]),
          left: transform('Sales left', [link('join', 'Left')]),
          right: transform('Sales right', [link('join', 'Right')]),
          join: node('Lookup', 'SimpleJoin', [link('result')], { baseType: 'transform' }),
          result: output('Result'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_MULTIPLE_CONNECTIONS')).toBe(
      false,
    );
  });

  it('does not infer distinct join connections from branches that each merge multiple inputs', () => {
    const document = {
      flow: {
        nodes: {
          sales: input('Sales', 'sales-connection', [link('union', 'U1')]),
          customers: input('Customers', 'customers-connection', [link('union', 'U2')]),
          union: node('Combine', 'SimpleUnion', [link('split')], { baseType: 'transform' }),
          split: transform('Shared rows', [link('left'), link('right')]),
          left: transform('Left branch', [link('join', 'Left')]),
          right: transform('Right branch', [link('join', 'Right')]),
          join: node('Lookup', 'SimpleJoin', [link('result')], { baseType: 'transform' }),
          result: output('Result'),
        },
      },
    };

    expect(findings(document).some(({ code }) => code === 'PREP_PERF_MULTIPLE_CONNECTIONS')).toBe(
      false,
    );
  });

  it('keeps advisory text and related paths within the finding bounds', () => {
    const document = {
      flow: {
        nodes: {
          sales: input('Sales', 'sales-connection', [link('left'), link('right')]),
          customers: input('Customers', 'customers-connection', [link('join', 'Right')]),
          left: transform('Left branch', [link('union', 'U1')]),
          right: transform('Right branch', [link('union', 'U2')]),
          union: superStep(
            'Combine',
            'SuperUnion',
            [link('join', 'Left')],
            node('Union', 'SimpleUnion'),
          ),
          join: superStep(
            'Lookup',
            'SuperJoin',
            [link('firstOutput'), link('secondOutput')],
            node('Join', 'SimpleJoin'),
          ),
          firstOutput: output('First output'),
          secondOutput: output('Second output'),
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
