// @vitest-environment jsdom
import type { CallToolResult } from '@modelcontextprotocol/server';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Ok } from 'ts-results-es';

import { makeExecutorMock } from '../../../../desktop/externalApi/executor.mock.js';
import * as sessionResolution from '../../../../desktop/session/sessionResolution.js';
import { getSummaryDataTool } from '../../../../tools/desktop/api/getSummaryData.js';
import { getShowWorksheetDataTool } from '../../../../tools/desktop/api/showWorksheetData.js';
import { getMockRequestHandlerExtra } from '../../../../tools/desktop/toolContext.mock.js';
import { Provider } from '../../../../utils/provider.js';
import { WORKSHEET_PREVIEW_MAX_ROWS } from '../../../../utils/worksheetPreviewRows.js';

const app = vi.hoisted(() => ({
  connect: vi.fn().mockResolvedValue(undefined),
  callServerTool: vi.fn(),
  ontoolresult: vi.fn<(result: CallToolResult) => void>(),
}));
vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: vi.fn().mockImplementation(function () {
    return app;
  }),
}));

const worksheet = { id: 'sheet-42', name: 'Sales by region' };
const literal = '<b>West</b>';
const summaryData = {
  columns: [
    { name: 'Region', dataType: 'string' },
    { name: 'Profit', dataType: 'real' },
    { name: 'Sales', dataType: 'real' },
  ],
  rows: [
    [literal, -50, 33697.43199999998],
    ['East', 0, null],
    ['South', 100, 1],
    ['Overflow', 200, 2],
  ],
};
const request = {
  name: 'get-summary-data',
  arguments: { session: '123', worksheetName: worksheet.id, maxRows: 3 },
};
const cap = WORKSHEET_PREVIEW_MAX_ROWS;
const distinctRows = Array.from({ length: cap + 1 }, (_, i) => [`Region-${i}`, i, i * 2]);

describe('worksheet view', () => {
  beforeEach(async () => {
    const html = readFileSync(join(__dirname, 'worksheet.html'), 'utf8');
    document.body.replaceChildren(
      ...new DOMParser().parseFromString(html, 'text/html').body.children,
    );
    vi.resetModules();
    await import('./worksheet.js');
  });

  async function show(
    data: { columns: typeof summaryData.columns; rows: unknown[][] } = summaryData,
    maxRows = request.arguments.maxRows,
  ): Promise<CallToolResult> {
    vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('123'));
    const executor = makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(Ok({ worksheets: [worksheet] })),
      getWorksheetSummaryData: vi
        .fn()
        .mockImplementation(async (_id, { maxRows }) =>
          Ok({ ...data, rows: data.rows.slice(0, maxRows) }),
        ),
    });
    const extra = {
      ...getMockRequestHandlerExtra(),
      getExecutor: vi.fn().mockResolvedValue(executor),
    };
    const callback = await Provider.from(getShowWorksheetDataTool(extra.server).callback);
    const launch = await callback({ worksheet: worksheet.name, maxRows }, extra);
    const read = await Provider.from(getSummaryDataTool(extra.server).callback);
    app.callServerTool
      .mockReset()
      .mockImplementationOnce((input: typeof request) => read(input.arguments, extra));
    app.ontoolresult(launch);
    const expected = { ...request, arguments: { ...request.arguments, maxRows } };
    expect(app.callServerTool.mock.calls).toEqual([[expected]]);
    await vi.waitFor(() => expect(document.querySelector('button')!.disabled).toBe(false));
    return launch;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('pins both reads and clears stale rows and title if refresh fails', async () => {
    await show();
    expect(document.querySelector('h1')!.textContent).toBe(worksheet.name);
    app.callServerTool.mockResolvedValueOnce({ isError: true, content: [] });
    const button = document.querySelector('button')!;
    button.click();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(app.callServerTool.mock.calls).toEqual([[request], [request]]);
    expect(document.querySelector('table')).toBeNull();
    expect(document.querySelector('h1')!.textContent).toBe('Worksheet preview');
    expect(document.querySelector('[role="status"]')!.textContent).toContain(
      'If the sheet was deleted or Desktop restarted, ask to show the worksheet again.',
    );
  });

  it('renders literal text and limits real numbers to two decimal places', async () => {
    await show();
    const row = document.querySelector('tbody tr')!;
    expect(row.querySelector('b')).toBeNull();
    expect(row.children[0].textContent).toBe(literal);
    expect(row.children[2].textContent).toBe(new Intl.NumberFormat().format(33697.43));
  });

  it('shows exactly three rows without a limit warning when all three fit', async () => {
    await show({ ...summaryData, rows: summaryData.rows.slice(0, 3) });
    expect(document.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(document.querySelector('[role="status"]')!.textContent).toBe('3 rows · 3 columns');
  });

  it('shows the full preview at the row limit and flags one more row', async () => {
    const launch = await show({ ...summaryData, rows: distinctRows }, cap);
    expect(launch.structuredContent).toMatchObject({ rowCount: cap, truncated: true });
    expect(document.querySelectorAll('tbody tr')).toHaveLength(cap);
    expect(document.querySelector('[role="status"]')!.textContent).toBe(
      `${cap} rows · 3 columns · Preview limit reached`,
    );
  });

  it('shows exactly the row limit without a warning when all rows fit', async () => {
    const launch = await show({ ...summaryData, rows: distinctRows.slice(0, cap) }, cap);
    expect(launch.structuredContent).toMatchObject({ rowCount: cap, truncated: false });
    expect(document.querySelectorAll('tbody tr')).toHaveLength(cap);
    expect(document.querySelector('[role="status"]')!.textContent).toBe(`${cap} rows · 3 columns`);
  });

  it('refuses a launch above the row limit without reading the worksheet', () => {
    app.callServerTool.mockReset();
    app.ontoolresult({
      content: [],
      structuredContent: { session: '123', worksheet, maxRows: cap + 1 },
    });
    expect(app.callServerTool).not.toHaveBeenCalled();
    expect(document.querySelector('[role="status"]')!.textContent).toBe(
      'Could not open the preview. Run show-worksheet-data again.',
    );
  });

  it('styles the preview as a bounded scroll box with a sticky header', async () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(join(__dirname, 'worksheet.css'), 'utf8');
    document.body.append(style);
    await show({ ...summaryData, rows: distinctRows }, cap);
    const data = getComputedStyle(document.querySelector('#data')!);
    expect(data.maxHeight).toBe('340px');
    expect(data.overflow).toBe('auto');
    const header = getComputedStyle(document.querySelector('th')!);
    expect(header.position).toBe('sticky');
    expect(header.top).toBe('0px');
  });

  it.each([
    {
      sheet: 'two layers that fit',
      marks: 36,
      stack: (layer: unknown[][]) => [...layer, ...[...layer].reverse()],
      maxRows: 50,
      status: '36 rows · 7 columns',
      truncated: false,
    },
    {
      // 42 rows: more than the launch reads at maxRows 20, fewer than a read at 21 would get.
      sheet: 'three layers just past the limit',
      marks: 14,
      stack: (layer: unknown[][]) => [...layer, ...layer, ...layer],
      maxRows: 20,
      status: '20 rows · 7 columns · Preview limit reached',
      truncated: true,
    },
  ])('agrees with the launch count when refreshing $sheet', async (sheet) => {
    const columns = [
      { name: 'Region', dataType: 'cstring' },
      { name: 'Year', dataType: 'integer' },
      { name: 'AGG(Rate)', dataType: 'real' },
      { name: 'SUM(Hours)', dataType: 'real' },
      { name: 'Category', dataType: 'cstring' },
      { name: 'SUM(Sales)', dataType: 'real' },
      { name: 'COUNT(Orders)', dataType: 'integer' },
    ];
    const layer = Array.from({ length: sheet.marks }, (_, i) => [
      `Region-${i % 12}`,
      2022 + Math.floor(i / 12),
      0.125 + i / 100,
      300.5 + i,
      'Furniture',
      8400.75 + i,
      600 + i,
    ]);
    const rows = sheet.stack(layer);
    const launch = await show({ columns, rows }, sheet.maxRows);
    expect(document.querySelector('[role="status"]')!.textContent).toBe(sheet.status);
    const shown = document.querySelectorAll('tbody tr').length;
    expect(launch.structuredContent).toMatchObject({ rowCount: shown, truncated: sheet.truncated });
  });

  it('uses singular labels for a single row and column', async () => {
    await show({ columns: [summaryData.columns[0]], rows: [['West']] });
    expect(document.querySelector('[role="status"]')!.textContent).toBe('1 row · 1 column');
  });

  it('caps the displayed rows before scaling signed bars', async () => {
    await show();
    expect(document.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(document.querySelector('[role="status"]')!.textContent).toBe(
      '3 rows · 3 columns · Preview limit reached',
    );
    const bars = Array.from(document.querySelectorAll<HTMLElement>('.bar'));
    expect(bars).toHaveLength(3);
    for (const [i, width] of [100 / 3, 0, 200 / 3].entries()) {
      expect(parseFloat(bars[i].style.width)).toBeCloseTo(width);
      expect(parseFloat(bars[i].style.left)).toBeCloseTo(i === 0 ? 0 : 100 / 3);
    }
  });
});
