import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';

import { makeExecutorMock } from '../../../../desktop/externalApi/executor.mock.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { TableauDesktopToolContext } from '../../toolContext.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import { getGetFormatOptionsTool } from './getFormatOptions.js';
import { DATA_MAX_ROWS } from './memberColorsData.js';
import {
  datasourceDoc,
  encodingXml,
  FIELD_CATEGORY,
  SET_CI,
  STRING_CI,
  styleXml,
  worksheetXml,
} from './memberColorsTestFixtures.js';

const WORKSHEET_XML = `<worksheet name='Sales by Category'>
  <table>
    <view>
      <datasource-dependencies datasource='Sample - Superstore'>
        <column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative'/>
        <column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative'/>
      </datasource-dependencies>
    </view>
    <style><style-rule element='label'><format attr='text-format' field='[Sample - Superstore].[sum:Sales:qk]' value='p0.0%'/></style-rule></style>
    <panes><pane><style><style-rule element='mark'><format attr='mark-labels-show' value='true'/></style-rule></style><mark class='Bar'/></pane></panes>
    <rows>[Sample - Superstore].[none:Category:nk]</rows>
    <cols>[Sample - Superstore].[sum:Sales:qk]</cols>
  </table>
</worksheet>`;

const CATEGORY_MEMBERS = ['Furniture', 'Office Supplies', 'Technology'];

describe('get-format-options tool', () => {
  it('is a read-only tool', () => {
    const tool = getGetFormatOptionsTool(new DesktopMcpServer());
    expect(tool.name).toBe('get-format-options');
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it('reads the labels toggle and number formats of a sheet with nothing on Color', async () => {
    const { result, executor } = await callTool(['worksheet-1']);

    expect(body(result)).toEqual({
      worksheets: [
        {
          worksheetId: 'worksheet-1',
          worksheetName: 'Sales by Category',
          controls: [
            {
              id: 'showLabels',
              kind: 'toggle',
              label: 'Show mark labels',
              group: { id: 'labels', label: 'Labels' },
              target: { property: 'showLabels' },
              value: true,
              onLabel: 'Show',
              offLabel: 'Hide',
            },
            {
              id: 'markColor',
              kind: 'color',
              label: 'Mark color',
              group: { id: 'colors', label: 'Colors' },
              target: { property: 'markColor' },
              value: null,
            },
            {
              id: 'numberFormat:[Sample - Superstore].[sum:Sales:qk]:kind',
              kind: 'choice',
              label: 'Format',
              group: { id: 'numberFormat:[Sample - Superstore].[sum:Sales:qk]', label: 'Sales' },
              target: {
                property: 'numberFormat',
                field: '[Sample - Superstore].[sum:Sales:qk]',
                part: 'kind',
              },
              value: 'percentage',
              options: [
                { value: 'number', label: 'Number' },
                { value: 'currency', label: 'Currency' },
                { value: 'percentage', label: 'Percentage' },
              ],
            },
            {
              id: 'numberFormat:[Sample - Superstore].[sum:Sales:qk]:decimals',
              kind: 'choice',
              label: 'Decimal places',
              group: { id: 'numberFormat:[Sample - Superstore].[sum:Sales:qk]', label: 'Sales' },
              target: {
                property: 'numberFormat',
                field: '[Sample - Superstore].[sum:Sales:qk]',
                part: 'decimals',
              },
              value: '1',
              options: [
                { value: '0', label: '0' },
                { value: '1', label: '1' },
                { value: '2', label: '2' },
              ],
            },
          ],
        },
      ],
    });
    expect(executor.listWorkbookDatasources).not.toHaveBeenCalled();
  });

  it('lists member colors with current colors and null palette defaults', async () => {
    const { result } = await callTool(['ws-1'], {
      sheetXml: worksheetXml(),
      datasource: datasourceDoc({
        instances: STRING_CI,
        style: styleXml(
          encodingXml(FIELD_CATEGORY, [
            ['#FF0000', '&quot;Furniture&quot;'],
            ['#00ff00', '&quot;Retired&quot;'],
          ]),
        ),
      }),
    });

    expect(controls(result).filter(({ target }) => target.property === 'memberColors')).toEqual(
      [
        ['Furniture', '#ff0000'],
        ['Office Supplies', null],
        ['Technology', null],
        ['Retired', '#00ff00'],
      ].map(([member, value]) => ({
        id: `memberColors:[none:Category:nk]:${member}`,
        kind: 'color',
        label: member,
        group: { id: 'memberColors:[none:Category:nk]', label: 'Category' },
        target: { property: 'memberColors', field: '[none:Category:nk]', member },
        value,
      })),
    );
  });

  it('orders controls labels, colors, then number formats', async () => {
    const sheetXml = worksheetXml().replace(
      '<style />',
      "<style><style-rule element='label'><format attr='text-format' field='[superstore].[sum:Sales:qk]' value='p0%'/></style-rule></style>",
    );
    const { result } = await callTool(['ws-1'], { sheetXml });

    expect(controls(result).map(({ group }) => group.id)).toEqual([
      'labels',
      ...CATEGORY_MEMBERS.map(() => 'memberColors:[none:Category:nk]'),
      'numberFormat:[superstore].[sum:Sales:qk]',
      'numberFormat:[superstore].[sum:Sales:qk]',
    ]);
  });

  it('caps the members at 24 and notes that only some are shown', async () => {
    const members = Array.from({ length: 30 }, (_, index) => `Member ${index}`);
    const { result } = await callTool(['ws-1'], { sheetXml: worksheetXml(), members });

    const colors = memberColorControls(result);
    expect(colors).toHaveLength(24);
    expect(colors[0].group).toEqual({
      id: 'memberColors:[none:Category:nk]',
      label: 'Category',
      note: 'Only some members are shown.',
    });
  });

  it('offers a continuous color control instead of member colors for a measure on Color', async () => {
    const { result, executor } = await callTool(['worksheet-1'], {
      sheetXml: WORKSHEET_XML.replace(
        "<mark class='Bar'/>",
        "<mark class='Bar'/><encodings><color column='[Sample - Superstore].[sum:Sales:qk]'/></encodings>",
      ),
    });

    expect(controls(result).map(({ id }) => id)).toEqual([
      'showLabels',
      'continuousColors:[Sample - Superstore].[sum:Sales:qk]',
      'numberFormat:[Sample - Superstore].[sum:Sales:qk]:kind',
      'numberFormat:[Sample - Superstore].[sum:Sales:qk]:decimals',
    ]);
    expect(controls(result)[1]).toMatchObject({
      kind: 'continuousColors',
      value: { palette: null, reversed: false },
    });
    expect(controls(result)[1]).not.toHaveProperty('disabledReason');
    expect(executor.listWorkbookDatasources).not.toHaveBeenCalled();
  });

  it('returns a disabled colors control when the field on Color is unsupported', async () => {
    const { result, executor } = await callTool(['ws-1'], {
      sheetXml: worksheetXml({
        panes: ['[superstore].[io:Sub-Category Set:nk]'],
        instances: [SET_CI],
      }),
    });

    expect(memberColorControls(result)).toEqual([
      {
        id: 'memberColors:[io:Sub-Category Set:nk]',
        kind: 'color',
        label: 'Sub-Category Set',
        group: { id: 'memberColors:[io:Sub-Category Set:nk]', label: 'Sub-Category Set' },
        target: { property: 'memberColors', field: '[io:Sub-Category Set:nk]' },
        value: null,
        disabledReason: '"Sub-Category Set" is a set; colors can be set only on fields.',
      },
    ]);
    expect(executor.getDatasourceDocument).not.toHaveBeenCalled();
  });

  it('returns a disabled colors control when the datasource is not in the workbook', async () => {
    const { result } = await callTool(['ws-1'], {
      sheetXml: worksheetXml(),
      executorOverrides: {
        listWorkbookDatasources: vi.fn().mockResolvedValue(Ok({ datasources: [] })),
      },
    });

    expect(memberColorControls(result)).toEqual([
      expect.objectContaining({
        value: null,
        disabledReason: 'Datasource "superstore" is not in the workbook.',
      }),
    ]);
  });

  it('returns a disabled colors control and keeps the other controls when the datasource read fails', async () => {
    const { result } = await callTool(['ws-1'], {
      sheetXml: worksheetXml(),
      executorOverrides: {
        getDatasourceDocument: vi.fn().mockResolvedValue(
          Err({
            type: 'command-failed',
            error: { code: 'read-failed', message: 'Read failed.', recoverable: false },
          }),
        ),
      },
    });

    const sheetControls = controls(result);
    expect(sheetControls.map(({ group }) => group.id)).toContain('labels');
    expect(memberColorControls(result)).toEqual([
      expect.objectContaining({
        value: null,
        disabledReason: expect.stringContaining('Read failed.'),
      }),
    ]);
  });

  it('notes that only some members are shown when the data read hits the row limit', async () => {
    const members = Array.from({ length: DATA_MAX_ROWS }, (_, index) => `Member ${index % 3}`);
    const { result } = await callTool(['ws-1'], { sheetXml: worksheetXml(), members });

    const colors = memberColorControls(result);
    expect(colors).toHaveLength(3);
    expect(colors.map(({ group }) => group.note)).toEqual(
      Array(3).fill('Only some members are shown.'),
    );
  });

  it('reads each datasource once across sheets', async () => {
    const { result, executor } = await callTool(['ws-1', 'worksheet-1'], {
      sheetXml: worksheetXml(),
    });

    expect(body(result).worksheets).toHaveLength(2);
    expect(executor.listWorkbookDatasources).toHaveBeenCalledTimes(1);
    expect(executor.getDatasourceDocument).toHaveBeenCalledTimes(1);
  });

  it('returns no controls for an unknown worksheet id and still reads the others', async () => {
    const { result, executor } = await callTool(['Sales by Category', 'worksheet-1']);

    const { worksheets } = body(result);
    expect(worksheets[0]).toEqual({ worksheetId: 'Sales by Category', controls: [] });
    expect(worksheets[1].worksheetId).toBe('worksheet-1');
    expect(worksheets[1].controls.length).toBeGreaterThan(0);
    expect(executor.getWorksheetDocument).toHaveBeenCalledTimes(1);
  });
});

async function callTool(
  worksheetIds: string[],
  {
    sheetXml = WORKSHEET_XML,
    datasource = datasourceDoc({ instances: STRING_CI }),
    members = CATEGORY_MEMBERS,
    executorOverrides = {},
  }: {
    sheetXml?: string;
    datasource?: string;
    members?: string[];
    executorOverrides?: Parameters<typeof makeExecutorMock>[0];
  } = {},
): Promise<{ result: CallToolResult; executor: ReturnType<typeof makeExecutorMock> }> {
  const executor = makeExecutorMock({
    listWorksheets: vi.fn().mockResolvedValue(
      Ok({
        worksheets: [
          { id: 'worksheet-1', name: 'Sales by Category' },
          { id: 'ws-1', name: 'L1' },
        ],
      }),
    ),
    getWorksheetDocument: vi.fn().mockResolvedValue(Ok({ xml: sheetXml })),
    listWorkbookDatasources: vi
      .fn()
      .mockResolvedValue(Ok({ datasources: [{ id: 'superstore', name: 'superstore' }] })),
    getDatasourceDocument: vi.fn().mockResolvedValue(Ok({ xml: datasource })),
    getWorksheetSummaryData: vi.fn().mockResolvedValue(
      Ok({
        columns: [{ name: 'Category', dataType: 'cstring' }],
        rows: members.map((member) => [member]),
      }),
    ),
    ...executorOverrides,
  });
  const extra = {
    ...getMockRequestHandlerExtra(),
    getExecutor: vi
      .fn()
      .mockResolvedValue(executor) as unknown as TableauDesktopToolContext['getExecutor'],
  };
  const tool = getGetFormatOptionsTool(new DesktopMcpServer());
  const callback = await Provider.from(tool.callback);
  const result = await callback({ session: '12345', worksheetIds }, extra);
  return { result, executor };
}

function body(result: CallToolResult): Record<string, any> {
  expect(result.isError).toBe(false);
  invariant(result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}

function controls(result: CallToolResult): Array<Record<string, any>> {
  return body(result).worksheets[0].controls;
}

function memberColorControls(result: CallToolResult): Array<Record<string, any>> {
  return controls(result).filter(({ target }) => target.property === 'memberColors');
}
