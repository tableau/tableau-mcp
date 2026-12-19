import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';
import { z } from 'zod';

import { ExternalApiToolExecutor } from '../../../desktop/externalApi/externalApiToolExecutor.js';
import {
  MockExternalApiServer,
  startMockExternalApiServer,
} from '../../../desktop/externalApi/mockExternalApiServer.js';
import { ExternalApiInstance } from '../../../desktop/externalApi/types.js';
import * as sessionResolution from '../../../desktop/session/sessionResolution.js';
import { UnknownError } from '../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getSummaryDataTool } from './getSummaryData.js';
import {
  fetchWorksheetSummaryData,
  type SummaryDataRead,
  type WorksheetSummaryData,
} from './summaryDataCore.js';

vi.mock('../../../desktop/session/sessionResolution.js');

const resultSchema = z.object({
  worksheet: z.object({ id: z.string(), name: z.string() }),
  maxRows: z.number(),
  truncated: z.boolean().nullable(),
  readScope: z.object({
    target: z.literal('worksheet'),
    ignoreSelection: z.literal(true),
  }),
  rowOrder: z.object({
    status: z.literal('unspecified'),
    usableFor: z.literal('value_readback'),
    notUsableFor: z.literal('visual_sort_verification'),
  }),
  shape: z.string(),
  repeatedRows: z
    .union([
      z.object({ copiesDropped: z.number(), timesEach: z.number() }),
      z.object({ copiesKept: z.number() }),
    ])
    .optional(),
  message: z.string().optional(),
  summaryData: z.object({
    columns: z.array(z.object({ name: z.string().optional(), dataType: z.string().optional() })),
    rows: z.array(z.array(z.unknown())),
  }),
});

type SummaryDataArgs = {
  session?: string;
  worksheetName?: string;
  worksheet?: string;
  maxRows?: number;
  columns?: string[];
};
type SummaryDataHarness = {
  server: MockExternalApiServer;
  executor: ExternalApiToolExecutor;
  callTool: (args: SummaryDataArgs) => Promise<CallToolResult>;
  close: () => Promise<void>;
};

const layerColumns: { name: string; dataType?: string }[] = [
  ['Code', 'cstring'],
  ['Year', 'integer'],
  ['SUM(Amount)', 'real'],
  ['Count', 'integer'],
  ['Rate', 'real'],
  ['Flag', 'boolean'],
  ['Group', 'cstring'],
].map(([name, dataType]) => ({ name, dataType }));
const codes = Array.from({ length: 18 }, (_, i) => i);
const years = [2001, 2002];
const mark = (i: number, year: number): unknown[] => [
  `C${i}`,
  year,
  i * 10,
  i,
  i / 10,
  i % 2 === 0,
  null,
];
const firstLayer = codes.flatMap((i) => years.map((year) => mark(i, year)));
const secondLayer = years.flatMap((year) => codes.map((i) => mark(i, year)));
const bothLayers = [...firstLayer, ...secondLayer];

function serveRows(rows: unknown[][], columns = layerColumns) {
  return (server: MockExternalApiServer): void => {
    server.setOverride('GET /v0/workbook/worksheets/sheet-sales/summaryData', {
      status: 200,
      contentType: 'application/json',
      get body() {
        const limit = Number(server.requests.at(-1)?.searchParams.maxRows);
        return JSON.stringify({ columns, rows: rows.slice(0, limit) });
      },
    });
  };
}

describe('fetchWorksheetSummaryData', () => {
  it('requests one extra row and keeps all 72 rows without repeat metadata by default', async () => {
    const harness = await startHarness(serveRows(bothLayers));
    try {
      const result = await fetchWorksheetSummaryData({
        read: async (_endpoint, run) =>
          Ok((await run(harness.executor, new AbortController().signal)).unwrap()),
        worksheet: 'sheet-sales',
        maxRows: 200,
      });
      if (result.isErr()) throw result.error;
      expect(harness.server.requests.at(-1)?.searchParams.maxRows).toBe('201');
      expect(result.value.rows).toHaveLength(72);
      expect(result.value.rows).toEqual(bothLayers);
      expect(result.value).not.toHaveProperty('repeatedRows');
    } finally {
      await harness.close();
    }
  });

  it('preserves endpoint row order and labels it unspecified', async () => {
    const endpointRows = [
      ['Middle', 20],
      ['Largest', 90],
      ['Smallest', 10],
    ];
    const read = (async (endpoint: string) => {
      if (endpoint === 'worksheet list') {
        return Ok({
          worksheets: [
            {
              id: 'sheet-sales',
              name: 'Sales by Region',
              hidden: false,
              datasources: ['Superstore'],
            },
          ],
        });
      }
      return Ok({
        columns: [{ name: 'Region' }, { name: 'SUM(Sales)' }],
        rows: endpointRows,
      });
    }) as SummaryDataRead;

    const result = await fetchWorksheetSummaryData({
      read,
      worksheet: 'Sales by Region',
      maxRows: 10,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw result.error;
    expect(result.value.rows).toEqual(endpointRows);
    expect(result.value.rowOrder).toEqual({
      status: 'unspecified',
      usableFor: 'value_readback',
      notUsableFor: 'visual_sort_verification',
    });
    expect(result.value.readScope).toEqual({
      target: 'worksheet',
      ignoreSelection: true,
    });
  });

  it('materializes a populated worksheet once before retrying an initially empty summary', async () => {
    const endpoints: string[] = [];
    let summaryReads = 0;
    const read = (async (endpoint: string) => {
      endpoints.push(endpoint);
      if (endpoint === 'worksheet list') {
        return Ok({
          worksheets: [
            {
              id: 'sheet-bubble',
              name: 'Sales vs Profit by Product',
              hidden: false,
              datasources: ['Sample - Superstore'],
            },
          ],
        });
      }
      if (endpoint === 'worksheet image') {
        return Ok({ imageBase64: 'cG5n', width: 1, height: 1 });
      }
      summaryReads += 1;
      return Ok(
        summaryReads === 1
          ? { columns: [], rows: [] }
          : {
              columns: [{ name: 'Product Name' }, { name: 'SUM(Sales)' }],
              rows: [['Acco 7-Outlet Power Adapter', 41.9]],
            },
      );
    }) as SummaryDataRead;

    const result = await fetchWorksheetSummaryData({
      read,
      worksheet: 'Sales vs Profit by Product',
      maxRows: 10,
      materializeEmpty: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw result.error;
    expect(result.value.columns).toEqual([{ name: 'Product Name' }, { name: 'SUM(Sales)' }]);
    expect(result.value.rows).toEqual([['Acco 7-Outlet Power Adapter', 41.9]]);
    expect(endpoints).toEqual([
      'worksheet list',
      'summary-data',
      'worksheet image',
      'summary-data',
    ]);
  });

  it('surfaces a materialization failure instead of misreporting a populated sheet as empty', async () => {
    const renderError = new UnknownError('worksheet image failed');
    const read = (async (endpoint: string) => {
      if (endpoint === 'worksheet list') {
        return Ok({
          worksheets: [
            {
              id: 'sheet-bubble',
              name: 'Sales vs Profit by Product',
              hidden: false,
              datasources: ['Sample - Superstore'],
            },
          ],
        });
      }
      if (endpoint === 'worksheet image') return Err(renderError);
      return Ok({ columns: [], rows: [] });
    }) as SummaryDataRead;

    const result = await fetchWorksheetSummaryData({
      read,
      worksheet: 'Sales vs Profit by Product',
      maxRows: 10,
      materializeEmpty: true,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected materialization failure');
    expect(result.error).toEqual({ type: 'request', error: renderError });
  });

  // The projection has two duplicate-caption guards; a first-match "simplification" of either
  // would silently project the wrong column. Both branches must error, not pick the first.
  it('rejects a requested column that exactly matches more than one returned column', async () => {
    const read = summaryReadReturning({
      columns: [{ name: 'SUM(Sales)' }, { name: 'SUM(Sales)' }],
      rows: [[1200, 900]],
    });

    const result = await fetchWorksheetSummaryData({
      read,
      worksheet: 'Sales by Region',
      maxRows: 200,
      columns: ['SUM(Sales)'],
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected a duplicate-column error');
    expect(result.error.type).toBe('columns');
    expect(result.error.error.message).toContain('matches more than one returned column');
    expect(result.error.error.message).toContain('SUM(Sales), SUM(Sales)');
  });

  it('rejects a base field name that normalizes to more than one returned column', async () => {
    // Neither returned caption equals "Sales" exactly, so the exact-match branch is skipped and
    // the normalized branch decides: both SUM(Sales) and AGG(Sales) normalize to "sales".
    const read = summaryReadReturning({
      columns: [{ name: 'SUM(Sales)' }, { name: 'AGG(Sales)' }],
      rows: [[1200, 900]],
    });

    const result = await fetchWorksheetSummaryData({
      read,
      worksheet: 'Sales by Region',
      maxRows: 200,
      columns: ['Sales'],
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected a duplicate-column error');
    expect(result.error.type).toBe('columns');
    expect(result.error.error.message).toContain('matches more than one returned column');
    expect(result.error.error.message).toContain('SUM(Sales), AGG(Sales)');
  });

  describe('truncation flag', () => {
    const rowsOf = (n: number): unknown[][] => Array.from({ length: n }, (_, i) => [i]);
    // Fake API: holds `available` rows and clamps any request to `serverCap`.
    const run = async ({
      maxRows,
      available,
      columns,
      serverCap = 10000,
      apiColumns = [{ name: 'a' }],
    }: {
      maxRows: number;
      available: number;
      columns?: string[];
      serverCap?: number;
      apiColumns?: unknown[];
    }): Promise<{ value: WorksheetSummaryData; requested: number | undefined }> => {
      let requested: number | undefined;
      const read = (async (endpoint: string, fn: (e: unknown, s: AbortSignal) => unknown) => {
        if (endpoint === 'worksheet list') {
          return Ok({ worksheets: [{ id: 's', name: 'S', hidden: false, datasources: ['d'] }] });
        }
        await fn(
          {
            getWorksheetSummaryData: (_id: string, q: { maxRows: number }) => {
              requested = q.maxRows;
              return Ok({});
            },
          },
          new AbortController().signal,
        );
        return Ok({
          columns: apiColumns,
          rows: rowsOf(Math.min(available, requested ?? 0, serverCap)),
        });
      }) as SummaryDataRead;
      const result = await fetchWorksheetSummaryData({
        read,
        worksheet: undefined,
        maxRows,
        columns,
      });
      if (result.isErr()) throw new Error('unexpected error');
      return { value: result.value, requested };
    };

    it('requests one extra row and reports truncated when more rows exist', async () => {
      const { value, requested } = await run({ maxRows: 5, available: 100 });
      expect(requested).toBe(6);
      expect(value.truncated).toBe(true);
      expect(value.rows).toHaveLength(5);
    });

    it('reports truncated with a column projection', async () => {
      const { value } = await run({ maxRows: 5, available: 100, columns: ['a'] });
      expect(value.truncated).toBe(true);
      expect(value.rows.length).toBe(5);
    });

    it('reports not truncated when exactly maxRows rows exist', async () => {
      const { value } = await run({ maxRows: 5, available: 5 });
      expect(value.truncated).toBe(false);
      expect(value.rows.length).toBe(5);
    });

    it('reports not truncated with a column projection and fewer rows', async () => {
      const { value } = await run({ maxRows: 5, available: 2, columns: ['a'] });
      expect(value.truncated).toBe(false);
      expect(value.rows.length).toBe(2);
    });

    it('reports unknown when maxRows reaches the API default cap and the cap is filled', async () => {
      const { value, requested } = await run({ maxRows: 10000, available: 20000 });
      expect(requested).toBe(10000);
      expect(value.truncated).toBeNull();
      expect(value.rows.length).toBe(10000);
    });

    it('reports unknown when maxRows is above the API default cap', async () => {
      const { value } = await run({ maxRows: 15000, available: 20000 });
      expect(value.truncated).toBeNull();
      expect(value.rows.length).toBe(10000);
    });

    it('reports not truncated at the API cap when fewer rows come back', async () => {
      const { value } = await run({ maxRows: 10000, available: 9999 });
      expect(value.truncated).toBe(false);
    });

    it('reports unknown when columns exist but no rows come back', async () => {
      const { value } = await run({ maxRows: 5, available: 0 });
      expect(value.truncated).toBeNull();
      expect(value.rows.length).toBe(0);
    });

    it('reports not truncated for an empty sheet with no columns', async () => {
      const { value } = await run({ maxRows: 5, available: 0, apiColumns: [] });
      expect(value.truncated).toBe(false);
    });

    // Documented limitation: a server cap at or below maxRows cuts rows without any signal.
    it('reports false when a server cap lower than maxRows silently cuts rows', async () => {
      const { value } = await run({ maxRows: 50, available: 100, serverCap: 20 });
      expect(value.rows.length).toBe(20);
      expect(value.truncated).toBe(false);
    });
  });

  describe('column names that contain parentheses', () => {
    async function project(
      columns: unknown[],
      requested: string[],
    ): Promise<Awaited<ReturnType<typeof fetchWorksheetSummaryData>>> {
      return await fetchWorksheetSummaryData({
        read: summaryReadReturning({ columns, rows: [columns.map((_, index) => index)] }),
        worksheet: 'Sales by Region',
        maxRows: 200,
        columns: requested,
      });
    }

    it('matches "Sales (USD)" to the aggregate header SUM(Sales (USD))', async () => {
      const result = await project(
        [{ name: 'Region' }, { name: 'SUM(Sales (USD))' }],
        ['Sales (USD)'],
      );

      expect(result.isOk()).toBe(true);
      if (result.isErr()) throw new Error('expected a projection');
      expect(result.value.columns).toEqual([{ name: 'SUM(Sales (USD))' }]);
    });

    it('does not match "USD" to a dimension header "Sales (USD)"', async () => {
      const result = await project([{ name: 'Sales (USD)' }], ['USD']);

      expect(result.isErr()).toBe(true);
      if (result.isOk()) throw new Error('expected an unmatched column error');
      expect(result.error.error.message).toContain('was not returned by the worksheet');
    });

    it('is not ambiguous when "Sales (USD)" and "Profit (USD)" are both returned', async () => {
      const result = await project(
        [{ name: 'Sales (USD)' }, { name: 'Profit (USD)' }],
        ['Sales (USD)'],
      );

      expect(result.isOk()).toBe(true);
      if (result.isErr()) throw new Error('expected a projection');
      expect(result.value.columns).toEqual([{ name: 'Sales (USD)' }]);
    });

    it('is not ambiguous when a bracketed request names one of two parenthesized headers', async () => {
      const result = await project(
        [{ name: 'SUM(Sales (USD))' }, { name: 'SUM(Profit (USD))' }],
        ['[Sales (USD)]'],
      );

      expect(result.isOk()).toBe(true);
      if (result.isErr()) throw new Error('expected a projection');
      expect(result.value.columns).toEqual([{ name: 'SUM(Sales (USD))' }]);
    });

    it.each([
      ['CNTD(Customer)', 'Customer'],
      ['YEAR(Order Date)', 'Order Date'],
    ])('matches the header %s to the bare name %s', async (header, bare) => {
      const result = await project([{ name: header }], [bare]);

      expect(result.isOk()).toBe(true);
      if (result.isErr()) throw new Error('expected a projection');
      expect(result.value.columns).toEqual([{ name: header }]);
    });
  });
});

// A minimal read that resolves the sole worksheet and returns the given summary payload, for
// exercising fetchWorksheetSummaryData's projection without the mock HTTP harness.
function summaryReadReturning(summary: { columns: unknown[]; rows: unknown[][] }): SummaryDataRead {
  return (async (endpoint: string) => {
    if (endpoint === 'worksheet list') {
      return Ok({
        worksheets: [
          {
            id: 'sheet-sales',
            name: 'Sales by Region',
            hidden: false,
            datasources: ['Sample - Superstore'],
          },
        ],
      });
    }
    return Ok(summary);
  }) as SummaryDataRead;
}

describe('getSummaryDataTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sessionResolution.resolveSession).mockReturnValue(Ok('999'));
  });

  describe('repeated rows', () => {
    const marks = (count: number): unknown[][] =>
      Array.from({ length: count }, (_, i) => mark(i, 2001));

    async function readRows(
      rows: unknown[][],
      args: SummaryDataArgs = {},
      columns = layerColumns,
    ): Promise<z.infer<typeof resultSchema>> {
      const harness = await startHarness(serveRows(rows, columns));
      try {
        const result = await harness.callTool({ worksheetName: 'sheet-sales', ...args });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toBeUndefined();
        expect(parseJsonResult(result)).not.toHaveProperty('rereadCanRemove');
        return parseResult(result);
      } finally {
        await harness.close();
      }
    }

    it('returns the first occurrence of each full row across two differently ordered layers', async () => {
      const body = await readRows(bothLayers);
      expect(body.summaryData.rows).toEqual(firstLayer);
      expect(body.shape).toBe('36 rows x 7 columns');
      expect(body.truncated).toBe(false);
      expect(body.repeatedRows).toEqual({ copiesDropped: 36, timesEach: 2 });
      expect(body.message).toBe(
        'Tableau returned every row exactly 2 times, usually one copy per mark layer (as on a dual-axis chart); the tool removed 36 copies.',
      );
    });

    it('reads all three layers of 100 marks even when the first 200 rows look uniform', async () => {
      const layer = marks(100);
      const body = await readRows([...layer, ...layer, ...layer], { maxRows: 200 });
      expect(body.summaryData.rows).toEqual(layer);
      expect(body.repeatedRows).toEqual({ copiesDropped: 200, timesEach: 3 });
      expect(body.truncated).toBe(false);
    });

    it('returns 150 marks from two full layers at the default limit', async () => {
      const layer = marks(150);
      const body = await readRows([...layer, ...layer]);
      expect(body.summaryData.rows).toEqual(layer);
      expect(body.repeatedRows).toEqual({ copiesDropped: 150, timesEach: 2 });
      expect(body.truncated).toBe(false);
    });

    it('keeps the first copy of each row when copies sit next to each other', async () => {
      const [a, b] = firstLayer;
      const body = await readRows([a, a, b, b]);
      expect(body.summaryData.rows).toEqual([a, b]);
      expect(body.repeatedRows).toEqual({ copiesDropped: 2, timesEach: 2 });
    });

    it('keeps uniform repeats without an aggregation in any column name', async () => {
      const columns = layerColumns.map((column) => ({
        ...column,
        name: column.name === 'SUM(Amount)' ? 'Amount' : column.name,
      }));
      const body = await readRows(bothLayers, {}, columns);
      expect(body.summaryData.rows).toEqual(bothLayers);
      expect(body.repeatedRows).toEqual({ copiesKept: 36 });
      expect(body.truncated).toBe(false);
    });

    it.each(['YEAR(Order Date)', 'Sales(USD)', 'Running SUM(Sales)', 'SUM(Sales) x'])(
      'keeps repeated records when %s is not an aggregation',
      async (header) => {
        const columns = [
          { name: 'Order', dataType: 'cstring' },
          { name: header, dataType: 'integer' },
          { name: 'Amount', dataType: 'integer' },
        ];
        const records = [
          ['A', 2020, 10],
          ['B', 2021, 5],
        ];
        const rows = [...records, ...records];
        const body = await readRows(rows, {}, columns);
        expect(body.summaryData.rows).toEqual(rows);
        expect(body.repeatedRows).toEqual({ copiesKept: 2 });
      },
    );

    it.each([
      'AGG(Profit Ratio)',
      'ATTR(Region)',
      ...[
        'SUM',
        'AVG',
        'MIN',
        'MAX',
        'MEDIAN',
        'COUNT',
        'COUNTD',
        'CNT',
        'STDEV',
        'STDEVP',
        'VAR',
        'VARP',
      ].map((aggregation) => `${aggregation}(Value)`),
      'cntd(Order)',
      ' [SUM(Sales)] ',
    ])('removes dual-axis copies when %s is the only aggregation', async (name) => {
      const columns = [
        { name: 'Code', dataType: 'cstring' },
        { name, dataType: 'real' },
      ];
      const layer = [
        ['A', 1],
        ['B', 2],
      ];
      const body = await readRows([...layer, ...layer], {}, columns);
      expect(body.summaryData.rows).toEqual(layer);
      expect(body.repeatedRows).toEqual({ copiesDropped: 2, timesEach: 2 });
    });

    it.each([
      { dataType: 'date', cells: ['2020-01-01', '2020-02-01'] },
      { dataType: 'datetime', cells: ['2020-01-01 00:00:00', '2020-02-01 00:00:00'] },
      { dataType: 'spatial', cells: ['a1f3', 'b2e4'] },
      { dataType: 'tuple', cells: ['(1, 2)', '(3, 4)'] },
    ])('removes dual-axis copies when a column is $dataType', async ({ dataType, cells }) => {
      const columns = [
        { name: 'Key', dataType },
        { name: 'SUM(Sales)', dataType: 'real' },
      ];
      const layer = cells.map((cell, i) => [cell, i]);
      const body = await readRows([...layer, ...layer], {}, columns);
      expect(body.summaryData.rows).toEqual(layer);
      expect(body.repeatedRows).toEqual({ copiesDropped: 2, timesEach: 2 });
    });

    it('reports a single copy removed for one mark on two layers', async () => {
      const columns = [
        { name: 'AGG(Profit Ratio)', dataType: 'real' },
        { name: 'ATTR(Region)', dataType: 'cstring' },
      ];
      const row = [0.95, 'Central'];
      const body = await readRows([row, row], {}, columns);
      expect(body.summaryData.rows).toEqual([row]);
      expect(body.repeatedRows).toEqual({ copiesDropped: 1, timesEach: 2 });
      expect(body.message).toMatch(/the tool removed 1 copy\.$/);
    });

    it.each([{ cell: { value: 1 } }, { cell: [1] }])(
      'keeps all rows with a nonprimitive cell $cell',
      async ({ cell }) => {
        const layer = [firstLayer[0], [cell, ...firstLayer[1].slice(1)]];
        const rows = [...layer, ...layer];
        const body = await readRows(rows);
        expect(body.summaryData.rows).toEqual(rows);
        expect(body.repeatedRows).toEqual({ copiesKept: 2 });
      },
    );

    it.each(['binary', 'table', 'time', 'unknown'])(
      'keeps repeated records when a %s column hides their differences',
      async (dataType) => {
        const columns = [
          { name: 'Employee', dataType: 'cstring' },
          { name: 'Start', dataType },
          { name: 'CNT(Shifts)', dataType: 'integer' },
        ];
        const rows = [
          ['A', null, 1],
          ['A', null, 1],
          ['B', null, 1],
          ['B', null, 1],
        ];
        const body = await readRows(rows, {}, columns);
        expect(body.summaryData.rows).toEqual(rows);
        expect(body.repeatedRows).toEqual({ copiesKept: 2 });
      },
    );

    it.each([
      { label: 'no type', dataType: undefined },
      { label: 'a type the tool does not list', dataType: 'geometry' },
    ])('keeps repeated records when a column has $label', async ({ dataType }) => {
      const columns = layerColumns.map((column) =>
        column.name === 'Group' ? { name: column.name, dataType } : column,
      );
      const body = await readRows(bothLayers, {}, columns);
      expect(body.summaryData.rows).toEqual(bothLayers);
      expect(body.repeatedRows).toEqual({ copiesKept: 36 });
    });

    it('distinguishes numbers and null from their string representations', async () => {
      const layer = [1, '1', null, 'null'].map((cell) => [cell, ...firstLayer[0].slice(1)]);
      const body = await readRows([...layer, ...layer]);
      expect(body.summaryData.rows).toEqual(layer);
      expect(body.repeatedRows).toEqual({ copiesDropped: 4, timesEach: 2 });
    });

    it('keeps all ten rows and warns when only one row repeats', async () => {
      const rows = [...firstLayer.slice(0, 9), firstLayer[0]];
      const body = await readRows(rows);
      expect(body.summaryData.rows).toEqual(rows);
      expect(body.repeatedRows).toEqual({ copiesKept: 1 });
      expect(body.message).toBe(
        '1 of the returned rows repeats an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up.',
      );
    });

    it('keeps every row when all rows repeat but at different rates', async () => {
      const [a, b] = firstLayer;
      const rows = [a, b, a, b, b, b];
      const body = await readRows(rows);
      expect(body.summaryData.rows).toEqual(rows);
      expect(body.repeatedRows).toEqual({ copiesKept: 4 });
    });

    it('keeps distinct marks with equal projected values', async () => {
      const body = await readRows(firstLayer.slice(0, 2), { columns: ['Amount'] });
      expect(body.summaryData.rows).toEqual([[0], [0]]);
      expect(body).not.toHaveProperty('repeatedRows');
      expect(body).not.toHaveProperty('message');
    });

    it('removes copies before projecting both layers', async () => {
      const body = await readRows(bothLayers, { columns: ['Amount'] });
      expect(body.summaryData.rows).toEqual(firstLayer.map((row) => [row[2]]));
      expect(body.shape).toBe('36 rows x 1 columns');
      expect(body.repeatedRows).toEqual({ copiesDropped: 36, timesEach: 2 });
    });

    it('reports no copies when the returned rows all belong to the first layer', async () => {
      const body = await readRows([...marks(300), ...marks(300)], { maxRows: 200 });
      expect(body.summaryData.rows).toEqual(marks(200));
      expect(body.truncated).toBe(true);
      expect(body).not.toHaveProperty('repeatedRows');
      expect(body).not.toHaveProperty('message');
    });

    it('counts interleaved copies only within the returned rows', async () => {
      const rows = marks(300).flatMap((row) => [row, row]);
      const body = await readRows(rows);
      expect(body.summaryData.rows).toEqual(rows.slice(0, 200));
      expect(body.truncated).toBe(true);
      expect(body.repeatedRows).toEqual({ copiesKept: 100 });
      expect(body.message).toBe(
        '100 of the returned rows repeat an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up. Re-read with a larger maxRows (up to 1000); copies from extra mark layers are removed when the whole response fits.',
      );
    });

    it.each([
      {
        reason: 'no aggregation column',
        columns: layerColumns.map((column) => ({
          ...column,
          name: column.name === 'SUM(Amount)' ? 'Amount' : column.name,
        })),
        cell: null,
      },
      {
        reason: 'a time column',
        columns: layerColumns.map((column) =>
          column.name === 'Group' ? { ...column, dataType: 'time' } : column,
        ),
        cell: null,
      },
      { reason: 'a nonprimitive cell', columns: layerColumns, cell: { value: 1 } },
    ])(
      'omits the re-read hint when a re-read cannot remove copies ($reason)',
      async ({ columns, cell }) => {
        const rows = marks(300)
          .map((row) => [...row.slice(0, 6), cell])
          .flatMap((row) => [row, row]);
        const body = await readRows(rows, {}, columns);
        expect(body.truncated).toBe(true);
        expect(body.repeatedRows).toEqual({ copiesKept: 100 });
        expect(body.message).toBe(
          '100 of the returned rows repeat an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up.',
        );
      },
    );

    it('keeps a uniform prefix when the extra row proves the response is cut off', async () => {
      const rows = [...bothLayers, ...bothLayers, firstLayer[0]];
      const body = await readRows(rows, { maxRows: 72 });
      expect(body.truncated).toBe(true);
      expect(body.summaryData.rows).toEqual(bothLayers);
      expect(body.repeatedRows).toEqual({ copiesKept: 36 });
    });

    it('keeps the first 50 rows when the complete response has uneven counts', async () => {
      const body = await readRows([...bothLayers, firstLayer[0]], { maxRows: 50 });
      expect(body.summaryData.rows).toEqual(bothLayers.slice(0, 50));
      expect(body.truncated).toBe(true);
      expect(body.repeatedRows).toEqual({ copiesKept: 14 });
      expect(body.message).toBe(
        '14 of the returned rows repeat an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up.',
      );
    });

    it('omits the re-read hint at the maximum row limit even when the response is cut off', async () => {
      const rows = marks(1001).flatMap((row) => [row, row]);
      const body = await readRows(rows, { maxRows: 1000 });
      expect(body.truncated).toBe(true);
      expect(body.repeatedRows).toEqual({ copiesKept: 500 });
      expect(body.message).toBe(
        '500 of the returned rows repeat an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up.',
      );
    });

    it('omits the re-read hint when more than 1000 distinct rows were already read', async () => {
      const rows = [...marks(50).flatMap((row) => [row, row]), ...marks(1800).slice(50)];
      const body = await readRows(rows, { maxRows: 900 });
      expect(body.truncated).toBe(true);
      expect(body.summaryData.rows).toEqual(rows.slice(0, 900));
      expect(body.repeatedRows).toEqual({ copiesKept: 50 });
      expect(body.message).toBe(
        '50 of the returned rows repeat an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up.',
      );
    });

    it('offers the re-read hint when exactly 1000 distinct rows with two copies each could fit', async () => {
      const tail = marks(1000).slice(800);
      const rows = [...marks(800).flatMap((row) => [row, row]), ...tail, ...tail];

      const cut = await readRows(rows, { maxRows: 900 });
      expect(cut.truncated).toBe(true);
      expect(cut.repeatedRows).toEqual({ copiesKept: 450 });
      expect(cut.message).toContain('Re-read with a larger maxRows (up to 1000)');

      const reread = await readRows(rows, { maxRows: 1000 });
      expect(reread.truncated).toBe(false);
      expect(reread.repeatedRows).toEqual({ timesEach: 2, copiesDropped: 1000 });
      expect(reread.summaryData.rows).toHaveLength(1000);
    });

    it('omits the re-read hint when rows already seen three times could not fit in a read at the limit', async () => {
      const rows = [...marks(700), ...marks(700), ...marks(700)];
      const body = await readRows(rows, { maxRows: 900 });
      expect(body.truncated).toBe(true);
      expect(body.summaryData.rows).toEqual(rows.slice(0, 900));
      expect(body.repeatedRows).toEqual({ copiesKept: 200 });
      expect(body.message).toBe(
        '200 of the returned rows repeat an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up.',
      );
    });
  });

  it('describes the worksheet scope and dashboard-instance limitation', () => {
    const tool = getSummaryDataTool(new DesktopMcpServer());

    expect(tool.name).toBe('get-summary-data');
    expect(tool.description).toContain(
      'Read aggregated summary rows from a worksheet, ignoring selection (only fields on the view). These rows do not verify values shown by a worksheet instance in a dashboard.',
    );
    expect(tool.description).toContain('Cells are raw values');
    expect(tool.description).toContain('truncated: true means more rows exist; null means unknown');
    expect(tool.paramsSchema).toMatchObject({
      session: expect.any(Object),
      worksheetName: expect.any(Object),
      maxRows: expect.any(Object),
      columns: expect.any(Object),
    });
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
  });

  it('resolves an exact worksheet name to id and returns summary data', async () => {
    const harness = await startHarness();
    try {
      const result = await harness.callTool({
        worksheetName: 'Sales by Region',
        maxRows: 50,
      });

      expect(result.isError).toBe(false);
      const body = parseResult(result);
      expect(body.worksheet).toEqual({ id: 'sheet-sales', name: 'Sales by Region' });
      expect(body.maxRows).toBe(50);
      expect(body).not.toHaveProperty('repeatedRows');
      expect(body).not.toHaveProperty('message');
      expect(body.truncated).toBe(false);
      expect(body.rowOrder).toEqual({
        status: 'unspecified',
        usableFor: 'value_readback',
        notUsableFor: 'visual_sort_verification',
      });
      expect(body.readScope).toEqual({ target: 'worksheet', ignoreSelection: true });
      expect(body.shape).toBe('2 rows x 3 columns');
      expect(body.summaryData.columns).toEqual([
        { name: 'Region', dataType: 'string' },
        { name: 'Sales', dataType: 'real' },
        { name: 'Profit', dataType: 'real' },
      ]);
      expect(body.summaryData.rows).toEqual([
        ['West', 1200, 240],
        ['East', 900, 120],
      ]);

      const summaryRequest = harness.server.requests.at(-1) as any;
      expect(summaryRequest?.path).toBe('/v0/workbook/worksheets/sheet-sales/summaryData');
      // Columns are projected from the returned data client-side, so no column filter is sent.
      expect(summaryRequest?.searchParams).toMatchObject({
        maxRows: '101',
        ignoreSelection: 'true',
      });
      expect(summaryRequest?.searchParams).not.toHaveProperty('columnsToIncludeByFieldName');
    } finally {
      await harness.close();
    }
  });

  it('projects requested base field names when Desktop returns aggregated captions', async () => {
    const harness = await startHarness((server) => {
      server.setOverride('GET /v0/workbook/worksheets/sheet-sales/summaryData', {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          columns: [
            { name: 'Region', dataType: 'string' },
            { name: 'SUM(Profit)', dataType: 'real' },
            { name: 'SUM(Sales)', dataType: 'real' },
          ],
          rows: [['West', 240, 1200]],
        }),
      });
    });

    try {
      const result = await harness.callTool({
        worksheet: 'Sales by Region',
        columns: ['Region', 'Profit'],
      });

      expect(result.isError).toBe(false);
      expect(parseResult(result).summaryData).toEqual({
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'SUM(Profit)', dataType: 'real' },
        ],
        rows: [['West', 240]],
      });
      expect(parseResult(result).readScope).toEqual({
        target: 'worksheet',
        ignoreSelection: true,
      });
      const summaryRequest = harness.server.requests.at(-1) as any;
      expect(summaryRequest?.searchParams).toMatchObject({
        maxRows: '401',
        ignoreSelection: 'true',
      });
      expect(summaryRequest?.searchParams).not.toHaveProperty('columnsToIncludeByFieldName');
    } finally {
      await harness.close();
    }
  });

  it('surfaces a raw column error when a requested column is not returned', async () => {
    const harness = await startHarness();
    try {
      const result = await harness.callTool({
        worksheet: 'Sales by Region',
        columns: ['Region', 'Not A Real Field'],
      });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toContain('Available columns: Region, Sales, Profit');
    } finally {
      await harness.close();
    }
  });

  it('returns aggregated data with no datasource as an empty summary, without querying', async () => {
    const harness = await startHarness((server) => {
      server.setOverride('GET /v0/workbook/worksheets', {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          worksheets: [
            {
              id: 'sheet-empty',
              name: 'Empty Sheet',
              hidden: false,
              isActiveSheet: false,
              datasources: [],
            },
          ],
        }),
      });
    });

    try {
      const result = await harness.callTool({ worksheetName: 'Empty Sheet' });

      expect(result.isError).toBe(false);
      expect(parseResult(result)).toMatchObject({
        worksheet: { id: 'sheet-empty', name: 'Empty Sheet' },
        maxRows: 200,
        shape: '0 rows x 0 columns',
        rowOrder: {
          status: 'unspecified',
          usableFor: 'value_readback',
          notUsableFor: 'visual_sort_verification',
        },
        summaryData: { columns: [], rows: [] },
        readScope: { target: 'worksheet', ignoreSelection: true },
      });
      expect(harness.server.requests.some((request) => request.path.endsWith('/summaryData'))).toBe(
        false,
      );
    } finally {
      await harness.close();
    }
  });

  it('returns an empty summary when the worksheet has no marks', async () => {
    const harness = await startHarness((server) => {
      server.setOverride('GET /v0/workbook/worksheets/sheet-sales/summaryData', {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ columns: [], rows: [] }),
      });
    });

    try {
      const result = await harness.callTool({ worksheetName: 'Sales by Region' });

      expect(result.isError).toBe(false);
      expect(parseJsonResult(result)).not.toHaveProperty('repeatedRows');
      expect(parseJsonResult(result)).not.toHaveProperty('message');
      expect(parseResult(result)).toMatchObject({
        shape: '0 rows x 0 columns',
        summaryData: { columns: [], rows: [] },
      });
    } finally {
      await harness.close();
    }
  });

  it('identifies worksheet image materialization when an initially empty summary cannot render', async () => {
    const harness = await startHarness((server) => {
      server.setOverride('GET /v0/workbook/worksheets/sheet-sales/summaryData', {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ columns: [], rows: [] }),
      });
      server.setOverride('GET /v0/workbook/worksheets/sheet-sales/image', {
        status: 409,
        body: JSON.stringify({
          type: 'problem',
          code: 'visualization-not-ready',
          status: 409,
          instance: '/v0/mock',
          title: 'The worksheet is not ready to render.',
          detail: 'The worksheet is not ready to render.',
        }),
      });
    });

    try {
      const result = await harness.callTool({ worksheetName: 'Sales by Region' });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toContain('The worksheet is not ready to render.');
      expect(errorText(result)).toContain('tableau-error-code: visualization-not-ready');
      expect(errorText(result)).toContain(
        'Operation: get-summary-data materialization requested a worksheet image for worksheet "Sales by Region" ("sheet-sales").',
      );
      expect(harness.server.requests.map((request) => request.path)).toEqual([
        '/v0/workbook/worksheets',
        '/v0/workbook/worksheets/sheet-sales/summaryData',
        '/v0/workbook/worksheets/sheet-sales/image',
      ]);
    } finally {
      await harness.close();
    }
  });

  it('returns the columns and zero rows when a populated worksheet query has no rows', async () => {
    const harness = await startHarness((server) => {
      server.setOverride('GET /v0/workbook/worksheets/sheet-sales/summaryData', {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ columns: [{ name: 'Sales', dataType: 'real' }], rows: [] }),
      });
    });

    try {
      const result = await harness.callTool({ worksheetName: 'Sales by Region' });

      expect(result.isError).toBe(false);
      expect(parseResult(result)).toMatchObject({
        shape: '0 rows x 1 columns',
        rowOrder: {
          status: 'unspecified',
          usableFor: 'value_readback',
          notUsableFor: 'visual_sort_verification',
        },
        summaryData: { columns: [{ name: 'Sales', dataType: 'real' }], rows: [] },
      });
    } finally {
      await harness.close();
    }
  });

  it('accepts the deprecated worksheet alias key and rejects a conflict with worksheetName', async () => {
    const harness = await startHarness();
    try {
      const aliased = await harness.callTool({ worksheet: 'Sales by Region' });
      expect(aliased.isError).toBe(false);
      expect(parseResult(aliased).worksheet).toEqual({
        id: 'sheet-sales',
        name: 'Sales by Region',
      });

      const conflict = await harness.callTool({
        worksheetName: 'Sales by Region',
        worksheet: 'Profit by Category',
      });
      expect(conflict.isError).toBe(true);
      invariant(conflict.content[0].type === 'text');
      expect(conflict.content[0].text).toContain('worksheetName ("Sales by Region")');
      expect(conflict.content[0].text).toContain('Pass one of them.');
    } finally {
      await harness.close();
    }
  });

  it('surfaces a raw request error when the summary query fails', async () => {
    const harness = await startHarness((server) => {
      server.setOverride('GET /v0/workbook/worksheets/sheet-sales/summaryData', {
        status: 500,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          type: 'summary-failed',
          title: 'Summary unavailable',
          status: 500,
          detail: 'Could not query worksheet',
        }),
      });
    });

    try {
      const result = await harness.callTool({ worksheetName: 'Sales by Region' });
      expect(result.isError).toBe(true);
      // The raw executor message reaches the caller so it can read the reason, not a bare status.
      expect(errorText(result)).toContain('Could not query worksheet');
    } finally {
      await harness.close();
    }
  });

  it('uses the only worksheet when worksheet is omitted', async () => {
    const harness = await startHarness((server) => {
      server.setOverride('GET /v0/workbook/worksheets', {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          worksheets: [
            { id: 'sheet-only', name: 'Only Sheet', hidden: false, isActiveSheet: true },
          ],
        }),
      });
      server.setOverride('GET /v0/workbook/worksheets/sheet-only/summaryData', {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          columns: [{ name: 'Sales', dataType: 'real' }],
          rows: [[1200]],
        }),
      });
    });

    try {
      const result = await harness.callTool({});

      expect(result.isError).toBe(false);
      const body = parseResult(result);
      expect(body.worksheet).toEqual({ id: 'sheet-only', name: 'Only Sheet' });
    } finally {
      await harness.close();
    }
  });

  it('surfaces a raw error when worksheet is omitted but ambiguous', async () => {
    const harness = await startHarness();
    try {
      const result = await harness.callTool({});

      expect(result.isError).toBe(true);
      expect(errorText(result)).toContain('Multiple worksheets exist');
    } finally {
      await harness.close();
    }
  });

  it('surfaces a raw error when worksheet name is ambiguous', async () => {
    const harness = await startHarness((server) => {
      server.setOverride('GET /v0/workbook/worksheets', {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          worksheets: [
            { id: 'sheet-a', name: 'Regional Sales', hidden: false, isActiveSheet: false },
            { id: 'sheet-b', name: 'Regional Sales', hidden: false, isActiveSheet: false },
          ],
        }),
      });
    });

    try {
      const result = await harness.callTool({ worksheetName: 'Regional Sales' });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(/matched multiple worksheets.*sheet-a.*sheet-b/);
    } finally {
      await harness.close();
    }
  });

  it('surfaces a raw error when the worksheet is not found', async () => {
    const harness = await startHarness();
    try {
      const result = await harness.callTool({ worksheetName: 'Missing Sheet' });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(
        /Worksheet "Missing Sheet" was not found.*Sales by Region.*Profit by Category/,
      );
    } finally {
      await harness.close();
    }
  });

  it('clamps maxRows to 1000 before querying summary data', async () => {
    const harness = await startHarness();
    try {
      const result = await harness.callTool({ worksheetName: 'sheet-sales', maxRows: 5000 });

      expect(result.isError).toBe(false);
      expect(parseResult(result).maxRows).toBe(1000);

      const summaryRequest = harness.server.requests.at(-1) as any;
      expect(summaryRequest?.searchParams?.maxRows).toBe('2001');
    } finally {
      await harness.close();
    }
  });
});

async function startHarness(
  configure?: (server: MockExternalApiServer) => void | Promise<void>,
): Promise<SummaryDataHarness> {
  const server = await startMockExternalApiServer();
  await configure?.(server);
  const executor = new ExternalApiToolExecutor({ discover: () => [instanceFor(server)] });
  await executor.start();
  const tool = getSummaryDataTool(new DesktopMcpServer());
  const callback = await Provider.from(tool.callback);
  const extra = {
    ...getMockRequestHandlerExtra(),
    getExecutor: vi.fn().mockResolvedValue(executor),
  };

  return {
    server,
    executor,
    callTool: async (args: SummaryDataArgs) =>
      await callback(
        {
          session: args.session,
          worksheetName: args.worksheetName,
          worksheet: args.worksheet,
          maxRows: args.maxRows,
          columns: args.columns,
        },
        extra,
      ),
    close: async () => {
      executor.stop();
      await server.close();
    },
  };
}

function instanceFor(server: MockExternalApiServer): ExternalApiInstance {
  return {
    baseUrl: server.baseUrl,
    token: 'valid-token',
    pid: 999,
    instanceId: 'inst-summary-data',
    apiVersion: '1.0',
  };
}

function parseResult(result: CallToolResult): z.infer<typeof resultSchema> {
  return resultSchema.parse(parseJsonResult(result));
}

function parseJsonResult(result: CallToolResult): unknown {
  invariant(result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}

// The clean wrapper surfaces a failure as the executor's raw error text, so a caller reads
// the reason straight from the message rather than from a status/guidance envelope.
function errorText(result: CallToolResult): string {
  invariant(result.content[0].type === 'text');
  return result.content[0].text;
}
