import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { makeExecutorMock } from '../../../desktop/externalApi/executor.mock.js';
import { ExternalApiToolExecutor } from '../../../desktop/externalApi/externalApiToolExecutor.js';
import * as sessionResolution from '../../../desktop/session/sessionResolution.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getDatasourceAggregateTool } from './getDatasourceAggregate.js';

vi.mock('../../../desktop/session/sessionResolution.js');

type FieldSpec = {
  name: string;
  type: string;
  table?: string;
};

const FIELDS: FieldSpec[] = [
  { name: 'Region', type: 'string' },
  { name: 'Sales', type: 'real' },
  { name: 'Qty', type: 'integer' },
  { name: 'Order Date', type: 'date' },
  { name: 'Return Reason', type: 'string', table: 'Returns_2' },
];

function datasourceXml({
  extra = '',
  columns = '',
  repository = false,
  fields = FIELDS,
}: {
  extra?: string;
  columns?: string;
  repository?: boolean;
  fields?: FieldSpec[];
} = {}): string {
  const records = fields
    .map(
      (field) =>
        `<metadata-record class='column'><remote-name>${field.name}</remote-name>` +
        `<local-name>[${field.name}]</local-name><local-type>${field.type}</local-type>` +
        `<parent-name>[T]</parent-name><object-id>[${field.table ?? 'Orders_1'}]</object-id></metadata-record>`,
    )
    .join('');
  return (
    "<datasource name='federated.abc' caption='Superstore'>" +
    (repository ? "<repository-location id='superstore' />" : '') +
    `<connection class='federated'><metadata-records>${records}</metadata-records></connection>` +
    columns +
    "<object-graph><objects><object id='Orders_1' /><object id='Returns_2' /></objects></object-graph>" +
    extra +
    '</datasource>'
  );
}

const TABLES = {
  tables: [
    { id: 'Orders_1', caption: 'Orders' },
    { id: 'Returns_2', caption: 'Returns' },
  ],
};

const salesColumns = {
  columns: [
    { name: 'Region', dataType: 'cstring' },
    { name: 'Sales', dataType: 'real' },
  ],
  rows: [
    ['West', 100],
    ['East', 50],
    ['West', 20.5],
    [null, 4],
  ],
};

type Setup = {
  xml?: string;
  data?: { columns: Array<{ name: string; dataType?: string }>; rows: unknown[][] };
  args?: Record<string, unknown>;
};

async function run({ xml = datasourceXml(), data = salesColumns, args = {} }: Setup = {}): Promise<{
  result: CallToolResult;
  executor: ExternalApiToolExecutor;
}> {
  const executor = makeExecutorMock({
    listWorkbookDatasources: vi
      .fn()
      .mockResolvedValue(
        Ok({ datasources: [{ id: 'ds1', name: 'federated.abc', caption: 'Superstore' }] }),
      ),
    getDatasourceDocument: vi.fn().mockResolvedValue(Ok({ xml })),
    listDatasourceLogicalTables: vi.fn().mockResolvedValue(Ok(TABLES)),
    getDatasourceLogicalTableData: vi.fn().mockResolvedValue(Ok(data)),
  });
  const tool = getDatasourceAggregateTool(new DesktopMcpServer());
  const callback = (await Provider.from(tool.callback)) as (
    args: Record<string, unknown>,
    extra: ReturnType<typeof getMockRequestHandlerExtra>,
  ) => Promise<CallToolResult>;
  const extra = {
    ...getMockRequestHandlerExtra(),
    getExecutor: vi.fn().mockResolvedValue(executor),
  };
  const result = await callback(
    { datasourceName: 'Superstore', dimension: 'Region', measure: 'Sales', ...args },
    extra,
  );
  return { result, executor };
}

function bodyOf(result: CallToolResult): any {
  invariant(result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}

function expectRefusal(result: CallToolResult, pattern: RegExp): void {
  expect(result.isError).toBe(true);
  invariant(result.content[0].type === 'text');
  expect(result.content[0].text).toMatch(pattern);
  expect(result.content[0].text).not.toMatch(/summaryData/);
}

describe('get-datasource-aggregate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sessionResolution.resolveSession).mockReturnValue(Ok('999'));
  });

  it('is a read-only tool whose description names an aggregate over the whole data source', () => {
    const tool = getDatasourceAggregateTool(new DesktopMcpServer());
    expect(tool.name).toBe('get-datasource-aggregate');
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool.description).toMatch(/aggregate/i);
    expect(tool.description).toContain('whole data source');
  });

  it('returns the body shape for a happy-path SUM and queries the two qualified columns at 10000', async () => {
    const { result, executor } = await run();

    expect(result.isError).toBe(false);
    expect(bodyOf(result)).toEqual({
      datasource: { name: 'Superstore' },
      aggregate: { dimension: 'Region', measure: 'Sales', agg: 'SUM' },
      receipt: {
        rowsScanned: 4,
        complete: true,
        rowCapAssumed: 10000,
        dataSourceFilters: 'none',
      },
      summaryData: {
        columns: [
          { name: 'Region', dataType: 'cstring' },
          { name: 'SUM(Sales)', dataType: 'real' },
        ],
        rows: [
          ['West', 120.5],
          ['East', 50],
          [null, 4],
        ],
      },
    });
    expect(executor.getDatasourceLogicalTableData).toHaveBeenCalledWith(
      'ds1',
      'Orders_1',
      {
        maxRows: 10000,
        columnsToIncludeByFieldName: ['[federated.abc].[Region]', '[federated.abc].[Sales]'],
      },
      expect.anything(),
    );
  });

  it('names COUNT and integer SUM columns like Tableau', async () => {
    const counted = await run({ args: { agg: 'COUNT' } });
    expect(bodyOf(counted.result).summaryData.columns[1]).toEqual({
      name: 'CNT(Sales)',
      dataType: 'integer',
    });

    const summed = await run({
      args: { measure: 'Qty' },
      data: {
        columns: [
          { name: 'Region', dataType: 'cstring' },
          { name: 'Qty', dataType: 'integer' },
        ],
        rows: [
          ['A', 2],
          ['A', 3],
        ],
      },
    });
    expect(bodyOf(summed.result).summaryData).toEqual({
      columns: [
        { name: 'Region', dataType: 'cstring' },
        { name: 'SUM(Qty)', dataType: 'integer' },
      ],
      rows: [['A', 5]],
    });
  });

  it('resolves a renamed field by caption and expects the caption as the response header', async () => {
    const xml = datasourceXml({
      columns:
        "<column name='[Sales]' caption='Revenue' datatype='real' role='measure' type='quantitative' />" +
        "<column name='[Region]' caption='Territory' datatype='string' role='dimension' type='nominal' />",
    });
    const { result, executor } = await run({
      xml,
      args: { dimension: 'Territory', measure: 'Revenue' },
      data: {
        columns: [
          { name: 'Revenue', dataType: 'real' },
          { name: 'Territory', dataType: 'cstring' },
        ],
        rows: [
          [5, 'N'],
          [6, 'N'],
        ],
      },
    });

    expect(result.isError).toBe(false);
    expect(bodyOf(result).summaryData).toEqual({
      columns: [
        { name: 'Territory', dataType: 'cstring' },
        { name: 'SUM(Revenue)', dataType: 'real' },
      ],
      rows: [['N', 11]],
    });
    expect(executor.getDatasourceLogicalTableData).toHaveBeenCalledWith(
      'ds1',
      'Orders_1',
      expect.objectContaining({
        columnsToIncludeByFieldName: ['[federated.abc].[Region]', '[federated.abc].[Sales]'],
      }),
      expect.anything(),
    );
  });

  it('refuses at the row cap and returns no numbers', async () => {
    const rows = Array.from({ length: 10000 }, () => ['A', 1]);
    const { result } = await run({ data: { columns: salesColumns.columns, rows } });
    expectRefusal(result, /10000 or more rows/);
  });

  it.each([1000, 2000, 2500, 5000])(
    'refuses a read of exactly %i rows as a likely configured cap',
    async (length) => {
      const rows = Array.from({ length }, () => ['A', 1]);
      const { result } = await run({ data: { columns: salesColumns.columns, rows } });
      expectRefusal(result, new RegExp(`exactly ${length} rows`));
    },
  );

  it('still answers a read just under a likely cap', async () => {
    const rows = Array.from({ length: 4999 }, () => ['A', 1]);
    const { result } = await run({ data: { columns: salesColumns.columns, rows } });
    expect(result.isError).toBe(false);
    expect(bodyOf(result).summaryData.rows).toEqual([['A', 4999]]);
    expect(bodyOf(result).receipt).toMatchObject({ rowsScanned: 4999, rowCapAssumed: 10000 });
  });

  it('refuses when the route returns every column instead of the two asked for', async () => {
    const { result } = await run({
      data: {
        columns: [{ name: 'Region' }, { name: 'Sales' }, { name: 'Qty' }],
        rows: [['A', 1, 2]],
      },
    });
    expectRefusal(result, /instead of exactly/);
  });

  it('refuses when a returned header does not match the expected caption', async () => {
    const { result } = await run({
      data: { columns: [{ name: 'Region' }, { name: 'Revenue' }], rows: [['A', 1]] },
    });
    expectRefusal(result, /instead of exactly/);
  });

  it('refuses a calculated measure', async () => {
    const xml = datasourceXml({
      columns:
        "<column name='[Margin]' caption='Margin' datatype='real' role='measure' type='quantitative'>" +
        "<calculation class='tableau' formula='[Sales] / 2' /></column>",
    });
    const { result, executor } = await run({ xml, args: { measure: 'Margin' } });
    expectRefusal(result, /calculation, group, bin or LOD/);
    expect(executor.getDatasourceLogicalTableData).not.toHaveBeenCalled();
  });

  it('refuses a group dimension', async () => {
    const xml = datasourceXml({
      columns:
        "<column name='[Region (group)]' caption='Region (group)' datatype='string' role='dimension' type='nominal'>" +
        "<calculation class='categorical-bin' column='[Region]' /></column>",
    });
    const { result } = await run({ xml, args: { dimension: 'Region (group)' } });
    expectRefusal(result, /calculation, group, bin or LOD/);
  });

  it('refuses a field that is not in the data source', async () => {
    const { result } = await run({ args: { measure: 'Profit' } });
    expectRefusal(result, /not a plain field/);
  });

  it('refuses a date dimension', async () => {
    const { result, executor } = await run({ args: { dimension: 'Order Date' } });
    expectRefusal(result, /type date, which is not supported/);
    expect(executor.getDatasourceLogicalTableData).not.toHaveBeenCalled();
  });

  it('refuses a spatial dimension declared on the field', async () => {
    const fields = FIELDS.map((field) =>
      field.name === 'Region' ? { ...field, type: 'spatial' } : field,
    );
    const { result, executor } = await run({ xml: datasourceXml({ fields }) });
    expectRefusal(result, /type spatial, which is not supported/);
    expect(executor.getDatasourceLogicalTableData).not.toHaveBeenCalled();
  });

  it.each([
    ['date', '2020-01-01'],
    ['time', null],
    ['spatial', 'a1b2c3'],
    ['tuple', 'x'],
    ['unknown', null],
  ])('refuses a %s dimension reported only by the response', async (dataType, label) => {
    const { result } = await run({
      data: {
        columns: [
          { name: 'Region', dataType },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [
          [label, 1],
          [label, 2],
        ],
      },
    });
    expectRefusal(result, new RegExp(`type ${dataType}, which is not supported`));
  });

  it('refuses a response dimension column with no dataType', async () => {
    const { result } = await run({
      data: {
        columns: [{ name: 'Region' }, { name: 'Sales', dataType: 'real' }],
        rows: [['A', 1]],
      },
    });
    expectRefusal(result, /type unknown, which is not supported/);
  });

  it.each([
    ['integer', 7],
    ['boolean', true],
  ])('answers a %s dimension', async (dataType, label) => {
    const { result } = await run({
      data: {
        columns: [
          { name: 'Region', dataType },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [
          [label, 1],
          [label, 2],
        ],
      },
    });
    expect(result.isError).toBe(false);
    expect(bodyOf(result).summaryData.rows).toEqual([[label, 3]]);
  });

  it('refuses a dimension with aliases and reads no data', async () => {
    const xml = datasourceXml({
      columns:
        "<column name='[Region]' datatype='string' role='dimension' type='nominal'>" +
        "<aliases><alias key='&quot;East&quot;' value='Eastern' /></aliases></column>",
    });
    const { result, executor } = await run({ xml });
    expectRefusal(result, /has aliases/);
    expect(executor.getDatasourceLogicalTableData).not.toHaveBeenCalled();
  });

  it('allows aliases on the measure column', async () => {
    const xml = datasourceXml({
      columns:
        "<column name='[Sales]' datatype='real' role='measure' type='quantitative'>" +
        "<aliases><alias key='1' value='One' /></aliases></column>" +
        "<column name='[Region]' datatype='string' role='dimension' type='nominal' />",
    });
    const { result } = await run({ xml });
    expect(result.isError).toBe(false);
  });

  it('refuses more than 50 groups', async () => {
    const rows = Array.from({ length: 51 }, (_, index) => [`g${index}`, 1]);
    const { result } = await run({ data: { columns: salesColumns.columns, rows } });
    expectRefusal(result, /51 groups/);
  });

  it('refuses early when approx-count already exceeds 50', async () => {
    const xml = datasourceXml().replace(
      '<remote-name>Region</remote-name>',
      '<remote-name>Region</remote-name><approx-count>200</approx-count>',
    );
    const { result, executor } = await run({ xml });
    expectRefusal(result, /about 200 values/);
    expect(executor.getDatasourceLogicalTableData).not.toHaveBeenCalled();
  });

  it('refuses when the data source carries a filter', async () => {
    const xml = datasourceXml({
      extra:
        "<filter class='categorical' column='[Region]'><groupfilter function='member' member='West' /></filter>",
    });
    const { result, executor } = await run({ xml });
    expectRefusal(result, /has filters/);
    expect(executor.getDatasourceLogicalTableData).not.toHaveBeenCalled();
  });

  it('reports dataSourceFilters unknown for a published data source', async () => {
    const { result } = await run({ xml: datasourceXml({ repository: true }) });
    expect(bodyOf(result).receipt.dataSourceFilters).toBe('unknown');
  });

  it('refuses fields on different logical tables', async () => {
    const { result, executor } = await run({ args: { dimension: 'Return Reason' } });
    expectRefusal(result, /different logical tables/);
    expect(executor.getDatasourceLogicalTableData).not.toHaveBeenCalled();
  });

  it('refuses a non-numeric measure for SUM but allows COUNT', async () => {
    const textData = {
      columns: [
        { name: 'Region', dataType: 'cstring' },
        { name: 'Sales', dataType: 'cstring' },
      ],
      rows: [['A', 'x']],
    };
    const summed = await run({ data: textData });
    expectRefusal(summed.result, /needs a numeric measure/);

    const counted = await run({ data: textData, args: { agg: 'COUNT' } });
    expect(bodyOf(counted.result).summaryData.rows).toEqual([['A', 1]]);
  });

  it('refuses zero rows', async () => {
    const { result } = await run({ data: { columns: salesColumns.columns, rows: [] } });
    expectRefusal(result, /no rows/);
  });
});
