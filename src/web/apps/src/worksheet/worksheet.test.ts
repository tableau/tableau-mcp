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
  arguments: { session: '123', worksheetName: worksheet.id, maxRows: 4 },
};

describe('worksheet view', () => {
  beforeEach(async () => {
    const html = readFileSync(join(__dirname, 'worksheet.html'), 'utf8');
    document.body.replaceChildren(
      ...new DOMParser().parseFromString(html, 'text/html').body.children,
    );
    vi.resetModules();
    await import('./worksheet.js');
  });

  async function show(data = summaryData): Promise<void> {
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
    const launch = await callback({ worksheet: worksheet.name, maxRows: 3 }, extra);
    const read = await Provider.from(getSummaryDataTool(extra.server).callback);
    app.callServerTool
      .mockReset()
      .mockImplementationOnce((input: typeof request) => read(input.arguments, extra));
    app.ontoolresult(launch);
    await vi.waitFor(() => expect(document.querySelector('button')!.disabled).toBe(false));
  }

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('pins both reads and clears stale rows and title if refresh fails', async () => {
    await show();
    expect(app.callServerTool.mock.calls).toEqual([[request]]);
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
