import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';
import { z } from 'zod';

import { makeExecutorMock } from '../../../desktop/externalApi/executor.mock.js';
import type { ExternalApiToolExecutor } from '../../../desktop/externalApi/externalApiToolExecutor.js';
import { activateSheetValidated } from '../../../desktop/wrappers/activateSheet.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getActivateSheetTool } from './activateSheet.js';

function worksheetXml(name: string): string {
  return `<worksheet name='${name}'><simple-id uuid='id-${name}'/><table><view/><style/><panes><pane><view/></pane></panes></table></worksheet>`;
}

function dashboardXml(name: string): string {
  return `<dashboard name='${name}'><style/><zones/></dashboard>`;
}

function windowXml(name: string, windowClass: 'worksheet' | 'dashboard', attributes = ''): string {
  return `<window class='${windowClass}' name='${name}'${attributes}><cards/></window>`;
}

function buildWorkbook({
  worksheetNames = ['Alpha', 'Beta'],
  dashboardNames = [],
  activeSheetName,
}: {
  worksheetNames?: string[];
  dashboardNames?: string[];
  activeSheetName?: string;
} = {}): string {
  const firstSheet = activeSheetName ?? worksheetNames[0] ?? dashboardNames[0];
  return [
    "<?xml version='1.0' encoding='utf-8'?>",
    "<workbook version='18.1'>",
    "<datasources><datasource name='Superstore'/></datasources>",
    `<worksheets>${worksheetNames.map(worksheetXml).join('')}</worksheets>`,
    `<dashboards>${dashboardNames.map(dashboardXml).join('')}</dashboards>`,
    '<windows>',
    ...worksheetNames.map((name) =>
      windowXml(name, 'worksheet', name === firstSheet ? " active='true' maximized='true'" : ''),
    ),
    ...dashboardNames.map((name) =>
      windowXml(name, 'dashboard', name === firstSheet ? " active='true' maximized='true'" : ''),
    ),
    '</windows>',
    '</workbook>',
  ].join('');
}

const successSchema = z.object({
  focusRequested: z.boolean(),
  sheetId: z.string(),
  sheetName: z.string(),
  message: z.string(),
  availableSheets: z.array(z.object({ id: z.string(), name: z.string() })),
});

describe('activateSheetValidated', () => {
  const signal = new AbortController().signal;

  it('fresh-reads the workbook, then dispatches goToSheet with the validated sheet id', async () => {
    const { executor, getWorkbookDocument, goToSheet } = makeXmlExecutor();

    const result = await activateSheetValidated({
      sheetId: 'id-Beta',
      sheetName: 'Stale name',
      executor,
      signal,
    });

    expect(result).toEqual({
      status: 'activated',
      previousSheet: 'Alpha',
      availableSheets: ['Alpha', 'Beta'],
    });
    expect(getWorkbookDocument).toHaveBeenCalledTimes(1);
    expect(goToSheet).toHaveBeenCalledExactlyOnceWith('id-Beta', signal);
  });

  it('falls back to the exact name when no id is given', async () => {
    const { executor, goToSheet } = makeXmlExecutor();

    const result = await activateSheetValidated({ sheetName: 'Beta', executor, signal });

    expect(result).toMatchObject({ status: 'activated', previousSheet: 'Alpha' });
    expect(goToSheet).toHaveBeenCalledExactlyOnceWith('id-Beta', signal);
  });

  it('refuses a missing sheet without navigating', async () => {
    const { executor, goToSheet } = makeXmlExecutor();

    const result = await activateSheetValidated({
      sheetId: 'id-Missing',
      sheetName: 'Missing',
      executor,
      signal,
    });

    expect(result).toEqual({ status: 'not-found', availableSheets: ['Alpha', 'Beta'] });
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('dispatches nothing when the target window is already the maximized one', async () => {
    const { executor, getWorkbook, goToSheet } = makeXmlExecutor({
      xml: buildWorkbook({ activeSheetName: 'Beta' }),
    });

    const result = await activateSheetValidated({
      sheetId: 'id-Beta',
      sheetName: 'Beta',
      executor,
      signal,
    });

    expect(result).toEqual({
      status: 'already-active',
      previousSheet: 'Beta',
      availableSheets: ['Alpha', 'Beta'],
    });
    expect(getWorkbook).not.toHaveBeenCalled();
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('returns not-found when the sheet is in the XML but absent from the inventory', async () => {
    const { executor, goToSheet } = makeXmlExecutor({ inventoryNames: ['Alpha'] });

    const result = await activateSheetValidated({
      sheetId: 'id-Beta',
      sheetName: 'Beta',
      executor,
      signal,
    });

    expect(result).toEqual({ status: 'not-found', availableSheets: ['Alpha'] });
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('returns read-failed when the inventory read fails', async () => {
    const error = { type: 'command-timed-out' as const, error: 'inventory timeout' };
    const { executor, getWorkbook, goToSheet } = makeXmlExecutor();
    getWorkbook.mockResolvedValue(Err(error));

    const result = await activateSheetValidated({
      sheetId: 'id-Beta',
      sheetName: 'Beta',
      executor,
      signal,
    });

    expect(result).toEqual({ status: 'read-failed', error });
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('returns command-failed when goToSheet fails', async () => {
    const error = { type: 'command-timed-out' as const, error: 'goto timeout' };
    const { executor, goToSheet } = makeXmlExecutor();
    goToSheet.mockResolvedValue(Err(error));

    const result = await activateSheetValidated({
      sheetId: 'id-Beta',
      sheetName: 'Beta',
      executor,
      signal,
    });

    expect(result).toEqual({ status: 'command-failed', error });
  });
});

describe('activateSheetTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requests focus on the sheet id via goToSheet', async () => {
    const { executor, goToSheet } = makeApiExecutor();

    const result = await getToolResult({ sheetId: 'sheet-sales', executor });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const parsed = successSchema.parse(JSON.parse(result.content[0].text));
    expect(parsed.sheetId).toBe('sheet-sales');
    expect(parsed.sheetName).toBe('Sales by Region');
    expect(parsed.focusRequested).toBe(true);
    expect(parsed.message).toContain('Requested focus on sheet "Sales by Region"');
    expect(parsed.availableSheets).toEqual([
      { id: 'sheet-sales', name: 'Sales by Region' },
      { id: 'sheet-profit', name: 'Profit' },
      { id: 'dash-exec', name: 'Executive Dashboard' },
      { id: 'story-qbr', name: 'QBR Story' },
    ]);
    expect(goToSheet).toHaveBeenCalledWith('sheet-sales', expect.anything());
  });

  it('falls back to a unique sheet name match', async () => {
    const { executor, goToSheet } = makeApiExecutor();

    const result = await getToolResult({ sheetId: 'Sales by Region', executor });

    expect(result.isError).toBe(false);
    expect(goToSheet).toHaveBeenCalledWith('sheet-sales', expect.anything());
  });

  it('requests focus on a dashboard id', async () => {
    const { executor, goToSheet } = makeApiExecutor();

    const result = await getToolResult({ sheetId: 'dash-exec', executor });

    expect(result.isError).toBe(false);
    expect(goToSheet).toHaveBeenCalledWith('dash-exec', expect.anything());
  });

  it('requests focus on a storyboard id', async () => {
    const { executor, goToSheet } = makeApiExecutor();

    const result = await getToolResult({ sheetId: 'story-qbr', executor });

    expect(result.isError).toBe(false);
    expect(goToSheet).toHaveBeenCalledWith('story-qbr', expect.anything());
  });

  it('passes an ambiguous name error through and issues no command', async () => {
    const { executor, goToSheet } = makeApiExecutor({
      dashboards: [{ id: 'dash-profit', name: 'Profit' }],
    });

    const result = await getToolResult({ sheetId: 'Profit', executor });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Sheet "Profit" matched multiple sheets');
    expect(result.content[0].text).not.toContain('was not found');
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('errors for an unknown sheet with the available sheet ids and issues no command', async () => {
    const { executor, goToSheet } = makeApiExecutor();

    const result = await getToolResult({ sheetId: 'Missing', executor });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Sheet "Missing" was not found');
    expect(result.content[0].text).toContain('"Sales by Region" (sheet-sales)');
    expect(result.structuredContent).toEqual({
      message: result.content[0].text,
      availableSheets: [
        { id: 'sheet-sales', name: 'Sales by Region' },
        { id: 'sheet-profit', name: 'Profit' },
        { id: 'dash-exec', name: 'Executive Dashboard' },
        { id: 'story-qbr', name: 'QBR Story' },
      ],
      nextAction: {
        label: 'Choose an available sheet id and retry',
        kind: 'prefill',
      },
    });
    expect(goToSheet).not.toHaveBeenCalled();
  });
});

async function getToolResult({
  sheetId,
  executor,
}: {
  sheetId: string;
  executor: ExternalApiToolExecutor;
}): Promise<CallToolResult> {
  const tool = getActivateSheetTool(new DesktopMcpServer());
  const callback = await Provider.from(tool.callback);
  const extra = {
    ...getMockRequestHandlerExtra(),
    getExecutor: vi.fn().mockResolvedValue(executor),
  };

  return await callback({ session: '12345', sheetId }, extra);
}

function makeApiExecutor({
  dashboards = [{ id: 'dash-exec', name: 'Executive Dashboard' }],
}: { dashboards?: Array<{ id: string; name: string }> } = {}): {
  executor: ExternalApiToolExecutor;
  goToSheet: ReturnType<typeof vi.fn>;
} {
  const listWorksheets = vi.fn().mockResolvedValue(
    Ok({
      worksheets: [
        { id: 'sheet-sales', name: 'Sales by Region' },
        { id: 'sheet-profit', name: 'Profit' },
      ],
    }),
  );
  const listDashboards = vi.fn().mockResolvedValue(Ok({ dashboards }));
  const listStoryboards = vi
    .fn()
    .mockResolvedValue(Ok({ storyboards: [{ id: 'story-qbr', name: 'QBR Story' }] }));
  const goToSheet = vi.fn().mockResolvedValue(Ok({ status: 'completed' }));
  return {
    executor: makeExecutorMock({ listWorksheets, listDashboards, listStoryboards, goToSheet }),
    goToSheet,
  };
}

function makeXmlExecutor({
  xml = buildWorkbook(),
  inventoryNames = ['Alpha', 'Beta'],
}: { xml?: string; inventoryNames?: string[] } = {}): {
  executor: ExternalApiToolExecutor;
  getWorkbookDocument: ReturnType<typeof vi.fn>;
  getWorkbook: ReturnType<typeof vi.fn>;
  goToSheet: ReturnType<typeof vi.fn>;
} {
  const getWorkbookDocument = vi.fn().mockResolvedValue(
    Ok({
      xml,
      applicationVersion: undefined,
      xsdPayloadVersion: undefined,
    }),
  );
  const getWorkbook = vi.fn().mockResolvedValue(
    Ok({
      title: 'Book',
      unsavedChanges: false,
      worksheets: inventoryNames.map((name) => ({ id: `id-${name}`, name, hidden: false })),
    }),
  );
  const goToSheet = vi
    .fn()
    .mockResolvedValue(Ok({ command_id: 'goto-1', status: 'completed', submitted_at: '' }));
  return {
    executor: makeExecutorMock({ getWorkbookDocument, getWorkbook, goToSheet }),
    getWorkbookDocument,
    getWorkbook,
    goToSheet,
  };
}
