import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { makeExecutorMock } from '../../../../desktop/externalApi/executor.mock.js';
import * as sessionResolution from '../../../../desktop/session/sessionResolution.js';
import { FormatWorkbookSubtype } from '../../../../errors/errorSubtypes.js';
import { ArgsValidationError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { TOOL_ERROR_SUBTYPE_META_KEY } from '../../../../utils/toolErrorMeta.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import { getFormatWorkbookTool } from './formatWorkbook.js';
import {
  applyWorksheetFormats,
  ChoiceFormatControl,
  COLOR_PALETTES,
  FormatControlGroup,
  NumberFormatPart,
} from './formatWorksheets.js';
import { FormatControl, readWorksheetControls } from './getFormatOptions.js';
import { applyMemberColors } from './setMemberColors.js';

const STALE = FormatWorkbookSubtype.StaleControl;

vi.mock('../../../../desktop/session/sessionResolution.js');
vi.mock('./formatWorksheets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./formatWorksheets.js')>()),
  applyWorksheetFormats: vi.fn(),
}));
vi.mock('./setMemberColors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./setMemberColors.js')>()),
  applyMemberColors: vi.fn(),
}));
vi.mock('./getFormatOptions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./getFormatOptions.js')>()),
  readWorksheetControls: vi.fn(),
}));

const SALES = '[superstore].[sum:Sales:qk]';
const CATEGORY = '[none:Category:nk]';

const GROUP: FormatControlGroup = { id: 'g', textKey: 'g', label: 'G', offerWhen: 'always' };

const MEMBER_COLORS_RESULT = {
  message: 'Set 1 member color(s).',
  field: 'Category',
  datasource: 'superstore',
  colors: [{ member: 'Furniture', color: '#ff0000' }],
};

const CONTROLS: FormatControl[] = [
  {
    id: 'showLabels',
    textKey: 'showLabels',
    kind: 'toggle',
    label: 'Show mark labels',
    group: GROUP,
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
    group: GROUP,
    target: { property: 'markColor' },
    value: null,
  },
  {
    id: 'continuousColors',
    textKey: 'colorPalette',
    kind: 'continuousColors',
    label: 'Sales',
    group: GROUP,
    target: { property: 'colorPalette', field: SALES },
    value: { palette: null, reversed: false },
    palettes: Object.entries(COLOR_PALETTES).map(([id, palette]) => ({
      id: id as keyof typeof COLOR_PALETTES,
      label: palette.label,
      colors: [...palette.colors],
    })),
  },
  numberFormatControl('kind', 'percentage', ['number', 'currency', 'percentage']),
  numberFormatControl('decimals', '1', ['0', '1', '2']),
  numberFormatControl('displayUnits', null, ['none', 'thousands']),
  numberFormatControl('currencySymbol', null, ['$', '€']),
  memberColorControl('Furniture'),
  memberColorControl('Technology'),
  {
    id: 'memberColors:[io:Set:nk]',
    textKey: 'memberColors',
    kind: 'color',
    label: 'Set',
    group: GROUP,
    target: { property: 'memberColors', field: '[io:Set:nk]' },
    value: null,
    disabledReason: '"Set" is a set; colors can be set only on fields.',
  },
];

describe('format-workbook tool', () => {
  beforeEach(() => {
    vi.mocked(sessionResolution.resolveSession).mockReturnValue(Ok('12345'));
    vi.mocked(readWorksheetControls).mockResolvedValue(Ok(CONTROLS));
    vi.mocked(applyWorksheetFormats).mockResolvedValue(
      Ok({ formatted: [{ worksheetId: 'ws-1', worksheetName: 'Sales', verified: true }] }),
    );
    vi.mocked(applyMemberColors).mockResolvedValue(Ok(MEMBER_COLORS_RESULT));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('is a write tool', () => {
    const tool = getFormatWorkbookTool(new DesktopMcpServer());
    expect(tool.name).toBe('format-workbook');
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(Object.keys(tool.paramsSchema)).toEqual(['session', 'worksheetId', 'changes']);
  });

  it('applies worksheet formats then member colors and returns both receipts', async () => {
    const result = await callTool([
      { controlId: 'showLabels', value: true },
      { controlId: `memberColors:${CATEGORY}:Furniture`, value: '#ff0000' },
    ]);

    expect(body(result)).toEqual({
      worksheet: { worksheetId: 'ws-1', worksheetName: 'Sales', verified: true },
      memberColors: [MEMBER_COLORS_RESULT],
    });
    expect(readWorksheetControls).toHaveBeenCalledWith(
      expect.objectContaining({ worksheetId: 'ws-1' }),
    );
    expect(applyWorksheetFormats).toHaveBeenCalledWith(
      expect.objectContaining({ worksheets: [{ worksheetId: 'ws-1', showLabels: true }] }),
    );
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
      { controlId: `memberColors:${CATEGORY}:Furniture`, value: '#ff0000' },
      { controlId: `memberColors:${CATEGORY}:Technology`, value: '#00ff00' },
    ]);

    expect(applyWorksheetFormats).not.toHaveBeenCalled();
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
    await callTool([{ controlId: numberFormatId('decimals'), value: '2' }]);

    expect(applyWorksheetFormats).toHaveBeenCalledWith(
      expect.objectContaining({
        worksheets: [
          {
            worksheetId: 'ws-1',
            numberFormats: [{ field: SALES, kind: 'percentage', decimals: 2 }],
          },
        ],
      }),
    );
  });

  it('defaults the unset parts of a number format', async () => {
    await callTool([{ controlId: numberFormatId('kind'), value: 'currency' }]);

    expect(applyWorksheetFormats).toHaveBeenCalledWith(
      expect.objectContaining({
        worksheets: [
          {
            worksheetId: 'ws-1',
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
        ],
      }),
    );
  });

  it('sets a palette and a mark color through the worksheet formatter', async () => {
    await callTool([
      {
        controlId: 'continuousColors',
        value: { palette: 'red_blue_diverging_10_0', reversed: true },
      },
      { controlId: 'markColor', value: '#7b4fb8' },
    ]);

    expect(applyWorksheetFormats).toHaveBeenCalledWith(
      expect.objectContaining({
        worksheets: [
          {
            worksheetId: 'ws-1',
            colorPalette: { palette: 'red_blue_diverging_10_0', reversed: true },
            markColor: '#7b4fb8',
          },
        ],
      }),
    );
  });

  it('stops before member colors when the worksheet formats fail', async () => {
    vi.mocked(applyWorksheetFormats).mockResolvedValue(
      new ArgsValidationError('Field "Sales" is not used by this worksheet.').toErr(),
    );

    const result = await callTool([
      { controlId: 'showLabels', value: true },
      { controlId: `memberColors:${CATEGORY}:Furniture`, value: '#ff0000' },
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
      { controlId: 'showLabels', value: true },
      { controlId: `memberColors:${CATEGORY}:Furniture`, value: '#ff0000' },
    ]);

    expect(errorText(result)).toContain('1 earlier change was already applied.');
  });

  it.each([
    ['names an unknown control', { controlId: 'cornerRadius', value: 8 }, 'cornerRadius', STALE],
    [
      'names a disabled control',
      { controlId: 'memberColors:[io:Set:nk]', value: '#ff0000' },
      'is a set',
      STALE,
    ],
    ['sends a string to a toggle', { controlId: 'showLabels', value: 'yes' }, 'toggle', undefined],
    [
      'sends a choice that is not offered',
      { controlId: numberFormatId('decimals'), value: '7' },
      'choice',
      undefined,
    ],
    [
      'sends a color that is not hex',
      { controlId: 'markColor', value: 'purple' },
      'color',
      undefined,
    ],
    [
      'names an unknown palette',
      { controlId: 'continuousColors', value: { palette: 'rainbow', reversed: false } },
      'continuousColors',
      undefined,
    ],
  ])(
    'rejects a change that %s before applying anything',
    async (_case, change, message, subtype) => {
      const result = await callTool([{ controlId: 'showLabels', value: true }, change]);

      expect(errorText(result)).toContain(message);
      expect(result._meta?.[TOOL_ERROR_SUBTYPE_META_KEY]).toBe(subtype);
      expect(applyWorksheetFormats).not.toHaveBeenCalled();
      expect(applyMemberColors).not.toHaveBeenCalled();
    },
  );

  it('rejects an unknown worksheet before reading its controls', async () => {
    const result = await callTool([{ controlId: 'showLabels', value: true }], 'Missing');

    expect(errorText(result)).toContain('Missing');
    expect(result._meta?.[TOOL_ERROR_SUBTYPE_META_KEY]).toBe(STALE);
    expect(readWorksheetControls).not.toHaveBeenCalled();
  });
});

function numberFormatId(part: NumberFormatPart): string {
  return `numberFormat:${SALES}:${part}`;
}

function numberFormatControl(
  part: NumberFormatPart,
  value: string | null,
  options: string[],
): ChoiceFormatControl {
  return {
    id: numberFormatId(part),
    textKey: `numberFormat_${part}`,
    kind: 'choice',
    label: part,
    group: GROUP,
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
    group: GROUP,
    target: { property: 'memberColors', field: CATEGORY, member },
    value: null,
  };
}

async function callTool(changes: unknown[], worksheetId = 'ws-1'): Promise<CallToolResult> {
  const extra = {
    ...getMockRequestHandlerExtra(),
    getExecutor: vi.fn().mockResolvedValue(
      makeExecutorMock({
        listWorksheets: vi
          .fn()
          .mockResolvedValue(Ok({ worksheets: [{ id: 'ws-1', name: 'Sales', hidden: false }] })),
      }),
    ),
  };
  const tool = getFormatWorkbookTool(new DesktopMcpServer());
  const callback = await Provider.from(tool.callback);
  return await callback({ session: '12345', worksheetId, changes } as never, extra);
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
