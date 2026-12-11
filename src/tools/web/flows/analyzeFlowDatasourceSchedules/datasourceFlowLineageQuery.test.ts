import {
  buildPublishedDatasourceFlowLineageQuery,
  parsePublishedDatasourceFlowLineageResponse,
} from './datasourceFlowLineageQuery.js';

describe('datasourceFlowLineageQuery', () => {
  it('builds a site-wide paginated query without filter when datasourceLuids is omitted', () => {
    const query = buildPublishedDatasourceFlowLineageQuery({ first: 50, after: 'cursor-1' });
    expect(query).toContain('first: 50');
    expect(query).toContain('after: "cursor-1"');
    expect(query).not.toContain('luidWithin');
  });

  it('builds a targeted query with luidWithin filter when datasourceLuids is provided', () => {
    const query = buildPublishedDatasourceFlowLineageQuery({
      datasourceLuids: ['11111111-1111-4111-8111-111111111111'],
      first: 1,
    });
    expect(query).toContain('filter: { luidWithin: ["11111111-1111-4111-8111-111111111111"] }');
  });

  it('classifies chained upstream writers and downstream consumers accurately', () => {
    const page = parsePublishedDatasourceFlowLineageResponse({
      data: {
        publishedDatasourcesConnection: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              luid: 'ds-1',
              name: 'Shared Sales Mart',
              projectName: 'Analytics',
              hasExtracts: true,
              extractLastRefreshTime: '2026-12-06T06:00:00Z',
              owner: { luid: 'u-1', name: 'Alice', username: 'alice' },
              tags: [{ name: 'certified' }],
              upstreamFlowsConnection: {
                totalCount: 2,
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    luid: 'flow-raw',
                    name: 'Raw Ingest',
                    downstreamFlows: [{ luid: 'flow-mart' }],
                  },
                  {
                    luid: 'flow-mart',
                    name: 'Build Sales Mart',
                    downstreamFlows: [{ luid: 'flow-consumer-a' }],
                  },
                ],
              },
              downstreamFlowsConnection: {
                totalCount: 3,
                pageInfo: { hasNextPage: true },
                nodes: [
                  {
                    luid: 'flow-consumer-a',
                    name: 'Finance Rollup',
                    upstreamFlows: [{ luid: 'flow-mart' }],
                  },
                  {
                    luid: 'flow-consumer-b',
                    name: 'Exec KPI',
                    upstreamFlows: [{ luid: 'flow-consumer-a' }],
                  },
                  {
                    luid: 'flow-consumer-a',
                    name: 'Finance Rollup',
                    upstreamFlows: [{ luid: 'flow-mart' }],
                  },
                ],
              },
            },
          ],
        },
      },
      errors: [{ message: 'Partial permission error on one nested node' }],
    });

    expect(page.graphqlErrors).toEqual(['Partial permission error on one nested node']);
    expect(page.datasources).toHaveLength(1);
    const ds = page.datasources[0];
    expect(ds.upstreamFlows.map((f) => [f.luid, f.lineageRole])).toEqual([
      ['flow-raw', 'upstream_of_another_writer'],
      ['flow-mart', 'direct_or_terminal'],
    ]);
    expect(ds.downstreamFlows.map((f) => [f.luid, f.lineageRole])).toEqual([
      ['flow-consumer-a', 'direct_or_entry'],
      ['flow-consumer-b', 'downstream_of_another_consumer'],
    ]);
    expect(ds.downstreamFlowsTruncated).toBe(true);
    expect(ds.tags).toEqual(['certified']);
  });
});
