// @vitest-environment jsdom
import type { CallToolResult } from '@modelcontextprotocol/server';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Ok } from 'ts-results-es';

import { makeExecutorMock } from '../../../../desktop/externalApi/executor.mock.js';
import * as sessionResolution from '../../../../desktop/session/sessionResolution.js';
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
  arguments: { session: '123', worksheetName: worksheet.id, maxRows: 3 },
};

describe('worksheet view', () => {
  beforeEach(async () => {
    const html = readFileSync(join(__dirname, 'worksheet.html'), 'utf8');
    document.body.replaceChildren(
      ...new DOMParser().parseFromString(html, 'text/html').body.children,
    );
    vi.resetModules();
    await import('./worksheet.js');

    vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('123'));
    const executor = makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(Ok({ worksheets: [worksheet] })),
      getWorksheetSummaryData: vi.fn().mockResolvedValue(Ok(summaryData)),
    });
    const extra = {
      ...getMockRequestHandlerExtra(),
      getExecutor: vi.fn().mockResolvedValue(executor),
    };
    const callback = await Provider.from(getShowWorksheetDataTool(extra.server).callback);
    const launch = await callback({ worksheet: worksheet.name, maxRows: 3 }, extra);
    app.callServerTool.mockReset().mockResolvedValueOnce({
      content: [{ type: 'text', text: JSON.stringify({ worksheet, summaryData }) }],
    });
    app.ontoolresult(launch);
    await vi.waitFor(() => expect(document.querySelector('button')!.disabled).toBe(false));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('pins both reads and clears stale rows and title if refresh fails', async () => {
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

  it('renders literal text and limits real numbers to two decimal places', () => {
    const row = document.querySelector('tbody tr')!;
    expect(row.querySelector('b')).toBeNull();
    expect(row.children[0].textContent).toBe(literal);
    expect(row.children[2].textContent).toBe('33,697.43');
  });

  it('caps the displayed rows before scaling signed bars', () => {
    expect(document.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(document.querySelector('[role="status"]')!.textContent).toContain('3 rows');
    const bars = Array.from(document.querySelectorAll<HTMLElement>('.bar'));
    expect(bars).toHaveLength(3);
    for (const [i, width] of [100 / 3, 0, 200 / 3].entries()) {
      expect(parseFloat(bars[i].style.width)).toBeCloseTo(width);
      expect(parseFloat(bars[i].style.left)).toBeCloseTo(i === 0 ? 0 : 100 / 3);
    }
  });
});
