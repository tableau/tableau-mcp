import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { makeExecutorMock } from '../../../../desktop/externalApi/executor.mock.js';
import * as sessionResolution from '../../../../desktop/session/sessionResolution.js';
import { FineTuneWorkbookSubtype } from '../../../../errors/errorSubtypes.js';
import { ArgsValidationError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { TOOL_ERROR_SUBTYPE_META_KEY } from '../../../../utils/toolErrorMeta.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import {
  ChoiceFormatControl,
  COLOR_PALETTES,
  FormatControl,
  NumberFormatPart,
  setColorPalette,
  setMarkColor,
} from './fineTuneControls.js';
import { getFineTuneWorkbookTool } from './fineTuneWorkbook.js';
import { setFont } from './fontControls.js';
import { applyWorksheetEdits, formatWorksheetDocument } from './formatWorksheets.js';
import { readWorksheetControls, sheetControlId } from './getFineTuneOptions.js';
import { applyMemberColors } from './setMemberColors.js';

const STALE = FineTuneWorkbookSubtype.StaleControl;

vi.mock('../../../../desktop/session/sessionResolution.js');
vi.mock('./formatWorksheets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./formatWorksheets.js')>()),
  applyWorksheetEdits: vi.fn(),
  formatWorksheetDocument: vi.fn(),
}));
vi.mock('./fineTuneControls.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fineTuneControls.js')>()),
  setColorPalette: vi.fn(),
  setMarkColor: vi.fn(),
}));
vi.mock('./fontControls.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fontControls.js')>()),
  setFont: vi.fn(),
}));
vi.mock('./setMemberColors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./setMemberColors.js')>()),
  applyMemberColors: vi.fn(),
}));
vi.mock('./getFineTuneOptions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./getFineTuneOptions.js')>()),
  readWorksheetControls: vi.fn(),
}));

const SALES = '[superstore].[sum:Sales:qk]';
const CATEGORY = '[none:Category:nk]';
const WORKSHEETS = [
  { id: 'ws-1', name: 'Sales', hidden: false },
  { id: 'ws-2', name: 'Profit', hidden: false },
];

const MEMBER_COLORS_RESULT = {
  message: 'Set 1 member color(s).',
  field: 'Category',
  datasourceId: 'superstore',
  colors: [{ member: 'Furniture', color: '#ff0000' }],
};

const SHOW_LABELS = id('showLabels');
const MARK_COLOR = id('markColor');
const CONTINUOUS_COLORS = id('continuousColors');
const TITLE_FONT = id('font:title');
const TITLE_FONT_VALUE = { family: null, size: 12, bold: null, italic: null, color: null };
const FURNITURE = id(`memberColors:${CATEGORY}:Furniture`);
const TECHNOLOGY = id(`memberColors:${CATEGORY}:Technology`);

describe('fine-tune-workbook tool', () => {
  beforeEach(() => {
    vi.mocked(sessionResolution.resolveSession).mockReturnValue(Ok('12345'));
    vi.mocked(readWorksheetControls).mockImplementation(async ({ worksheetId }) =>
      Ok(controlsOn(worksheetId)),
    );
    vi.mocked(applyWorksheetEdits).mockResolvedValue(
      Ok({ formatted: [{ worksheetId: 'ws-1', worksheetName: 'Sales', verified: true }] }),
    );
    vi.mocked(formatWorksheetDocument).mockImplementation((xml) => ({ ok: true, xml }));
    vi.mocked(setColorPalette).mockImplementation((xml) => ({ ok: true, xml }));
    vi.mocked(setMarkColor).mockImplementation((xml) => ({ ok: true, xml }));
    vi.mocked(setFont).mockImplementation((xml) => ({ ok: true, xml }));
    vi.mocked(applyMemberColors).mockResolvedValue(Ok(MEMBER_COLORS_RESULT));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('is a write tool that takes control ids and values', () => {
    const tool = getFineTuneWorkbookTool(new DesktopMcpServer());
    expect(tool.name).toBe('fine-tune-workbook');
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(Object.keys(tool.paramsSchema)).toEqual(['session', 'changes']);
  });

  it('applies worksheet edits then member colors and returns both receipts', async () => {
    const result = await callTool([
      { id: SHOW_LABELS, value: true },
      { id: FURNITURE, value: '#ff0000' },
    ]);

    expect(body(result)).toEqual({
      formatted: [{ worksheetId: 'ws-1', worksheetName: 'Sales', verified: true }],
      memberColors: [MEMBER_COLORS_RESULT],
    });
    expect(readWorksheetControls).toHaveBeenCalledWith(
      expect.objectContaining({ worksheetId: 'ws-1' }),
    );
    expect(formatterRequests()).toEqual([{ showLabels: true }]);
    expect(applyMemberColors).toHaveBeenCalledWith(
      expect.objectContaining({
        worksheetId: 'ws-1',
        field: CATEGORY,
        colors: [{ member: 'Furniture', color: '#ff0000' }],
      }),
    );
  });

  it('sets every member color of a field in one call', async () => {
    await callTool([
      { id: FURNITURE, value: '#ff0000' },
      { id: TECHNOLOGY, value: '#00ff00' },
    ]);

    expect(applyWorksheetEdits).not.toHaveBeenCalled();
    expect(applyMemberColors).toHaveBeenCalledTimes(1);
    expect(applyMemberColors).toHaveBeenCalledWith(
      expect.objectContaining({
        colors: [
          { member: 'Furniture', color: '#ff0000' },
          { member: 'Technology', color: '#00ff00' },
        ],
      }),
    );
  });

  it('composes a number format from the changed part and the current parts', async () => {
    await callTool([{ id: numberFormatId('decimals'), value: '2' }]);

    expect(formatterRequests()).toEqual([
      { numberFormats: [{ field: SALES, kind: 'percentage', decimals: 2 }] },
    ]);
  });

  it('defaults the unset parts of a number format', async () => {
    await callTool([{ id: numberFormatId('kind'), value: 'currency' }]);

    expect(formatterRequests()).toEqual([
      {
        numberFormats: [
          {
            field: SALES,
            kind: 'currency',
            decimals: 1,
            displayUnits: 'none',
            currencySymbol: '$',
          },
        ],
      },
    ]);
  });

  it('applies every change on a worksheet as one edit', async () => {
    await callTool([
      { id: CONTINUOUS_COLORS, value: { palette: 'red_blue_diverging_10_0', reversed: true } },
      { id: MARK_COLOR, value: '#7b4fb8' },
    ]);

    const { edits } = vi.mocked(applyWorksheetEdits).mock.calls[0][0];
    expect(edits).toHaveLength(1);
    edits[0].edit('<worksheet/>');
    expect(setColorPalette).toHaveBeenCalledWith('<worksheet/>', {
      palette: 'red_blue_diverging_10_0',
      reversed: true,
    });
    expect(setMarkColor).toHaveBeenCalledWith('<worksheet/>', '#7b4fb8');
  });

  it('sets a font from the value it was read with', async () => {
    const value = { ...TITLE_FONT_VALUE, size: 18, bold: true };
    await callTool([{ id: TITLE_FONT, value }]);

    vi.mocked(applyWorksheetEdits).mock.calls[0][0].edits[0].edit('<worksheet/>');
    expect(setFont).toHaveBeenCalledWith('<worksheet/>', 'title', TITLE_FONT_VALUE, value);
  });

  it('sets a font family that is not in the suggested families', async () => {
    const value = { ...TITLE_FONT_VALUE, family: 'Comic Sans MS' };
    await callTool([{ id: TITLE_FONT, value }]);

    vi.mocked(applyWorksheetEdits).mock.calls[0][0].edits[0].edit('<worksheet/>');
    expect(setFont).toHaveBeenCalledWith('<worksheet/>', 'title', TITLE_FONT_VALUE, value);
  });

  it('stops a worksheet edit at the first change that cannot be made', async () => {
    await callTool([
      { id: SHOW_LABELS, value: true },
      { id: MARK_COLOR, value: '#7b4fb8' },
    ]);
    const [{ edit }] = vi.mocked(applyWorksheetEdits).mock.calls[0][0].edits;
    vi.mocked(formatWorksheetDocument).mockClear();
    vi.mocked(formatWorksheetDocument).mockReturnValueOnce({ ok: false, message: 'No pane.' });

    expect(edit('<worksheet/>')).toEqual({ ok: false, message: 'No pane.' });
    expect(setMarkColor).not.toHaveBeenCalled();
  });

  it('applies changes for each worksheet their controls belong to', async () => {
    await callTool([
      { id: SHOW_LABELS, value: true },
      { id: sheetControlId('ws-2', 'showLabels'), value: false },
    ]);

    expect(readWorksheetControls).toHaveBeenCalledTimes(2);
    expect(vi.mocked(applyWorksheetEdits).mock.calls[0][0].edits.map((e) => e.worksheetId)).toEqual(
      ['ws-1', 'ws-2'],
    );
    expect(formatterRequests('ws-2')).toEqual([{ showLabels: false }]);
  });

  it('stops before member colors when the worksheet edits fail', async () => {
    vi.mocked(applyWorksheetEdits).mockResolvedValue(
      new ArgsValidationError('Field "Sales" is not used by this worksheet.').toErr(),
    );

    const result = await callTool([
      { id: SHOW_LABELS, value: true },
      { id: FURNITURE, value: '#ff0000' },
    ]);

    expect(errorText(result)).toContain('Sales');
    expect(errorText(result)).not.toContain('already applied');
    expect(applyMemberColors).not.toHaveBeenCalled();
  });

  it('says how many changes were already applied when member colors fail', async () => {
    vi.mocked(applyMemberColors).mockResolvedValue(
      new ArgsValidationError('Members were not found.').toErr(),
    );

    const result = await callTool([
      { id: SHOW_LABELS, value: true },
      { id: FURNITURE, value: '#ff0000' },
    ]);

    expect(errorText(result)).toContain('1 earlier change was already applied.');
  });

  it.each([
    ['names an unknown control', { id: id('cornerRadius'), value: 8 }, 'cornerRadius', STALE],
    ['names a control without a worksheet', { id: 'showLabels', value: true }, 'showLabels', STALE],
    ['names a malformed worksheet', { id: '%E0%A4%A/showLabels', value: true }, '%E0', STALE],
    ['sends a string to a toggle', { id: SHOW_LABELS, value: 'yes' }, 'toggle', undefined],
    ['sends no value', { id: SHOW_LABELS }, 'toggle', undefined],
    [
      'sends a choice that is not offered',
      { id: numberFormatId('decimals'), value: '7' },
      'choice',
      undefined,
    ],
    ['sends a color that is not hex', { id: MARK_COLOR, value: 'purple' }, 'color', undefined],
    [
      'names an unknown palette',
      { id: CONTINUOUS_COLORS, value: { palette: 'rainbow', reversed: false } },
      'continuousColors',
      undefined,
    ],
    [
      'sends a palette shaped unlike the control value',
      { id: CONTINUOUS_COLORS, value: { palette: 'red_blue_diverging_10_0' } },
      'continuousColors',
      undefined,
    ],
    [
      'names a blank font family',
      { id: TITLE_FONT, value: { ...TITLE_FONT_VALUE, family: ' ' } },
      'font',
      undefined,
    ],
    [
      'names a font size that is not offered',
      { id: TITLE_FONT, value: { ...TITLE_FONT_VALUE, size: 13 } },
      'font',
      undefined,
    ],
    [
      'sends a font shaped unlike the control value',
      { id: TITLE_FONT, value: { size: 12 } },
      'font',
      undefined,
    ],
  ])(
    'rejects a change that %s before applying anything',
    async (_case, change, message, subtype) => {
      const result = await callTool([{ id: SHOW_LABELS, value: true }, change]);

      expect(errorText(result)).toContain(message);
      expect(result._meta?.[TOOL_ERROR_SUBTYPE_META_KEY]).toBe(subtype);
      expect(applyWorksheetEdits).not.toHaveBeenCalled();
      expect(applyMemberColors).not.toHaveBeenCalled();
    },
  );

  it('rejects a worksheet that is not in the workbook before reading its controls', async () => {
    const result = await callTool([{ id: sheetControlId('Missing', 'showLabels'), value: true }]);

    expect(errorText(result)).toContain('Missing');
    expect(result._meta?.[TOOL_ERROR_SUBTYPE_META_KEY]).toBe(STALE);
    expect(readWorksheetControls).not.toHaveBeenCalled();
  });
});

function id(controlId: string, worksheetId = 'ws-1'): string {
  return sheetControlId(worksheetId, controlId);
}

function controlsOn(worksheetId: string): FormatControl[] {
  const controls: FormatControl[] = [
    {
      id: 'showLabels',
      textKey: 'showLabels',
      kind: 'toggle',
      label: 'Show mark labels',
      target: { property: 'showLabels' },
      value: false,
      onLabel: 'Show',
      offLabel: 'Hide',
    },
    {
      id: 'markColor',
      textKey: 'markColor',
      kind: 'color',
      label: 'Mark color',
      target: { property: 'markColor' },
      value: null,
    },
    {
      id: 'continuousColors',
      textKey: 'colorPalette',
      kind: 'continuousColors',
      label: 'Sales',
      target: { property: 'colorPalette', field: SALES },
      value: { palette: null, reversed: false },
      palettes: Object.entries(COLOR_PALETTES).map(([paletteId, palette]) => ({
        id: paletteId as keyof typeof COLOR_PALETTES,
        label: palette.label,
        colors: [...palette.colors],
      })),
    },
    {
      id: 'font:title',
      textKey: 'font_title',
      kind: 'font',
      label: 'Title font',
      target: { property: 'font', element: 'title' },
      value: TITLE_FONT_VALUE,
      suggestedFamilies: ['Tableau Book', 'Tableau Bold'],
      sizes: [12, 18],
    },
    numberFormatControl('kind', 'percentage', ['number', 'currency', 'percentage']),
    numberFormatControl('decimals', '1', ['0', '1', '2']),
    numberFormatControl('displayUnits', null, ['none', 'thousands']),
    numberFormatControl('currencySymbol', null, ['$', '€']),
    memberColorControl('Furniture'),
    memberColorControl('Technology'),
  ];
  return controls.map((control) => ({ ...control, id: id(control.id, worksheetId) }));
}

function numberFormatId(part: NumberFormatPart): string {
  return id(`numberFormat:${SALES}:${part}`);
}

function numberFormatControl(
  part: NumberFormatPart,
  value: string | null,
  options: string[],
): ChoiceFormatControl {
  return {
    id: `numberFormat:${SALES}:${part}`,
    textKey: `numberFormat_${part}`,
    kind: 'choice',
    label: part,
    target: { property: 'numberFormat', field: SALES, part },
    value,
    options: options.map((option) => ({ value: option, label: option })),
  };
}

function memberColorControl(member: string): FormatControl {
  return {
    id: `memberColors:${CATEGORY}:${member}`,
    textKey: 'memberColors',
    kind: 'color',
    label: member,
    target: { property: 'memberColors', field: CATEGORY, member },
    value: null,
  };
}

function formatterRequests(worksheetId = 'ws-1'): unknown[] {
  const { edits } = vi.mocked(applyWorksheetEdits).mock.calls[0][0];
  const edit = edits.find((candidate) => candidate.worksheetId === worksheetId)?.edit;
  invariant(edit !== undefined);
  vi.mocked(formatWorksheetDocument).mockClear();
  edit('<worksheet/>');
  return vi.mocked(formatWorksheetDocument).mock.calls.map(([, request]) => request);
}

async function callTool(changes: unknown[]): Promise<CallToolResult> {
  const extra = {
    ...getMockRequestHandlerExtra(),
    getExecutor: vi.fn().mockResolvedValue(
      makeExecutorMock({
        listWorksheets: vi.fn().mockResolvedValue(Ok({ worksheets: WORKSHEETS })),
      }),
    ),
  };
  const tool = getFineTuneWorkbookTool(new DesktopMcpServer());
  const callback = await Provider.from(tool.callback);
  return await callback({ session: '12345', changes } as never, extra);
}

function body(result: CallToolResult): unknown {
  expect(result.isError).toBe(false);
  invariant(result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}

function errorText(result: CallToolResult): string {
  expect(result.isError).toBe(true);
  invariant(result.content[0].type === 'text');
  return result.content[0].text;
}
