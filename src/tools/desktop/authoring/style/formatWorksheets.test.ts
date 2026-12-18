import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';

import {
  READBACK_POLL_INTERVAL_MS,
  READBACK_POLL_MAX_ATTEMPTS,
} from '../../../../desktop/wrappers/pollReadback.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import {
  applyWorksheetFormats,
  type ChoiceFormatControl,
  COLOR_PALETTES,
  type ColorFormatControl,
  type ContinuousColorsControl,
  formatWorksheetDocument,
  getFormatWorksheetsTool,
  type NumberFormatSetting,
  readFormatOptions,
  type ToggleFormatControl,
} from './formatWorksheets.js';

const WORKSHEET_XML = `<worksheet name='Sales by Category'>
  <table>
    <view>
      <datasources><datasource caption='Sample - Superstore' name='Sample - Superstore'/></datasources>
      <datasource-dependencies datasource='Sample - Superstore'>
        <column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative'/>
        <column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative'/>
      </datasource-dependencies>
      <aggregation value='true'/>
    </view>
    <style/>
    <panes><pane><mark class='Bar'/><encodings><text column='[Sample - Superstore].[sum:Sales:qk]'/></encodings></pane></panes>
    <rows>[Sample - Superstore].[none:Category:nk]</rows>
    <cols>[Sample - Superstore].[sum:Sales:qk]</cols>
  </table>
  <simple-id uuid='worksheet-1'/>
</worksheet>`;

const SALES = '[Sample - Superstore].[sum:Sales:qk]';
const CONTINUOUS_XML = WORKSHEET_XML.replace(
  '<encodings><text',
  `<encodings><color column='${SALES}'/><text`,
);
const CUSTOM_RAMP_XML = CONTINUOUS_XML.replace(
  '<style/>',
  `<style><style-rule element='mark'><encoding attr='color' field='${SALES}' type='custom-interpolated'><color-palette custom='true' name='' type='ordered-diverging'><color>#FFFFFF</color><color>#08519c</color></color-palette></encoding></style-rule></style>`,
);
const BUILT_IN_RAMP_XML = CONTINUOUS_XML.replace(
  '<style/>',
  `<style><style-rule element='mark'><encoding attr='color' field='${SALES}' max='0.5' min='-0.5' num-steps='6' palette='orange_blue_diverging_10_0' reverse='true' type='interpolated' /></style-rule></style>`,
);
const TWO_PANE_XML = WORKSHEET_XML.replace(
  /<panes>[\s\S]*<\/panes>/,
  "<panes><pane id='1'><mark class='Bar'/></pane><pane id='2'><mark class='Bar'/></pane></panes>",
);
const PROFIT = '[Sample - Superstore].[sum:Profit:qk]';
const MEASURE_VALUES = '[Sample - Superstore].[Multiple Values]';
const MEASURE_VALUES_XML = `<worksheet name='Sales Crosstab'>
  <table>
    <view>
      <datasources><datasource caption='Sample - Superstore' name='Sample - Superstore'/></datasources>
      <filter class='categorical' column='[Sample - Superstore].[:Measure Names]'>
        <groupfilter function='union' user:op='manual'>
          <groupfilter function='member' level='[:Measure Names]' member='&quot;${SALES}&quot;' />
          <groupfilter function='member' level='[:Measure Names]' member='&quot;${PROFIT}&quot;' />
        </groupfilter>
      </filter>
      <aggregation value='true'/>
    </view>
    <style/>
    <panes><pane><mark class='Square'/><encodings><text column='${MEASURE_VALUES}'/><color column='${MEASURE_VALUES}'/></encodings></pane></panes>
    <rows>[Sample - Superstore].[none:Category:nk]</rows>
    <cols>[Sample - Superstore].[:Measure Names]</cols>
  </table>
</worksheet>`;

describe('formatWorksheetDocument', () => {
  it('writes a palette and per-measure cell formats onto Measure Values', () => {
    const result = formatWorksheetDocument(MEASURE_VALUES_XML, {
      colorPalette: { palette: 'orange_blue_diverging_10_0' },
      numberFormats: [{ field: 'Profit', kind: 'number', decimals: 0, displayUnits: 'thousands' }],
    });

    invariant(result.ok);
    expect(result.xml).toContain(
      `<encoding attr='color' field='${MEASURE_VALUES}' palette='orange_blue_diverging_10_0' type='interpolated' />`,
    );
    expect(result.xml).toContain(
      `<style-rule element='cell'><format attr='text-format' field='${PROFIT}'`,
    );
    expect(result.xml).not.toContain("<style-rule element='label'>");
  });

  it('lists Measure Values members when a requested field is not in the view', () => {
    const result = formatWorksheetDocument(MEASURE_VALUES_XML, {
      numberFormats: [{ field: 'Quantity', kind: 'number' }],
    });

    invariant(!result.ok);
    expect(result.message).toContain('Sales');
    expect(result.message).toContain('Profit');
  });

  it('writes a listed palette onto the continuous color field', () => {
    const result = formatWorksheetDocument(CONTINUOUS_XML, {
      colorPalette: { palette: 'green_10_0' },
    });

    invariant(result.ok);
    expect(result.xml).toContain(
      `<style><style-rule element='mark'><encoding attr='color' field='${SALES}' palette='green_10_0' type='interpolated' /></style-rule></style>`,
    );
  });

  it('keeps the range of an existing color ramp when changing its palette', () => {
    const result = formatWorksheetDocument(BUILT_IN_RAMP_XML, {
      colorPalette: { palette: 'blue_10_0' },
    });

    invariant(result.ok);
    expect(result.xml).toContain(
      `<encoding attr='color' field='${SALES}' min='-0.5' max='0.5' num-steps='6' palette='blue_10_0' type='interpolated' />`,
    );
  });

  it('replaces an existing color ramp and reverses the palette', () => {
    const result = formatWorksheetDocument(CUSTOM_RAMP_XML, {
      colorPalette: { palette: 'red_blue_diverging_10_0', reversed: true },
    });

    invariant(result.ok);
    expect(result.xml.match(/<encoding attr='color'/g)).toHaveLength(1);
    expect(result.xml).not.toContain('#FFFFFF');
    expect(readFormatOptions(result.xml).continuousColors?.value).toEqual({
      palette: 'red_blue_diverging_10_0',
      reversed: true,
    });
  });

  it('fails closed when no continuous field is on Color', () => {
    expect(
      formatWorksheetDocument(WORKSHEET_XML, { colorPalette: { palette: 'blue_10_0' } }),
    ).toEqual({
      ok: false,
      message: 'The worksheet has no continuous field on Color.',
    });
  });

  it('adds labels and an explicit USD format without copying donor currency', () => {
    const result = formatWorksheetDocument(WORKSHEET_XML, {
      showLabels: true,
      numberFormats: [
        {
          field: 'Sales',
          kind: 'currency',
          currencySymbol: '$',
          decimals: 1,
          displayUnits: 'millions',
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain("attr='mark-labels-show' value='true'");
    expect(result.xml).toContain("field='[Sample - Superstore].[sum:Sales:qk]'");
    expect(result.xml).toContain('&quot;$&quot;');
    expect(result.xml).toContain('#,##0,,.0M');
    expect(result.xml).not.toContain('£');
  });

  it('replaces an existing donor currency on the same field', () => {
    const existing = WORKSHEET_XML.replace(
      '<style/>',
      "<style><style-rule element='label'><format attr='text-format' field='[Sample - Superstore].[sum:Sales:qk]' value='c&quot;£&quot;#,##0,K;-&quot;£&quot;#,##0,K' /></style-rule></style>",
    );
    const result = formatWorksheetDocument(existing, {
      numberFormats: [
        {
          field: 'Sales',
          kind: 'currency',
          currencySymbol: '$',
          decimals: 0,
          displayUnits: 'thousands',
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain('&quot;$&quot;');
    expect(result.xml).not.toContain('£');
    expect(result.xml.match(/attr='text-format'/g)).toHaveLength(2);
  });

  it('writes both cell and label formats when the field is on text and a shelf', () => {
    const result = formatWorksheetDocument(WORKSHEET_XML, {
      numberFormats: [{ field: 'Sales', kind: 'percentage', decimals: 1 }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml.match(/attr='text-format'/g)).toHaveLength(2);
    expect(result.xml.match(/value='p0\.0%'/g)).toHaveLength(2);
    expect(result.xml).toContain("element='cell'");
    expect(result.xml).toContain("element='label'");
  });

  it('writes a cell format when the field is used only as a mark value', () => {
    const textOnly = WORKSHEET_XML.replace(
      '    <cols>[Sample - Superstore].[sum:Sales:qk]</cols>\n',
      '',
    );
    const result = formatWorksheetDocument(textOnly, {
      numberFormats: [{ field: 'Sales', kind: 'number', decimals: 0 }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain("element='cell'");
    expect(result.xml).not.toContain("element='label'");
  });

  it('writes a label format when the field is used only on a shelf', () => {
    const shelfOnly = WORKSHEET_XML.replace(
      "<encodings><text column='[Sample - Superstore].[sum:Sales:qk]'/></encodings>",
      '<encodings/>',
    );
    const result = formatWorksheetDocument(shelfOnly, {
      numberFormats: [{ field: 'Sales', kind: 'number', decimals: 0 }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain("element='label'");
    expect(result.xml).not.toContain("element='cell'");
  });

  it('writes a label format for an entity-encoded field used only on a shelf', () => {
    const shelfOnly = WORKSHEET_XML.replaceAll('Sales', 'R&amp;D Spend').replace(
      "<encodings><text column='[Sample - Superstore].[sum:R&amp;D Spend:qk]'/></encodings>",
      '<encodings/>',
    );
    const result = formatWorksheetDocument(shelfOnly, {
      numberFormats: [{ field: 'R&D Spend', kind: 'number', decimals: 0 }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain("element='label'");
    expect(result.xml).not.toContain("element='cell'");
  });

  it.each([
    {
      requestedField: "O'Brien",
      metadataField: 'O&apos;Brien',
      shelfField: "O'Brien",
    },
    {
      requestedField: 'R&D Spend',
      metadataField: 'R&amp;D Spend',
      shelfField: 'R&#38;D Spend',
    },
  ])(
    'writes a label format for $requestedField when its shelf uses a different entity encoding',
    ({ requestedField, metadataField, shelfField }) => {
      const shelfOnly = WORKSHEET_XML.replaceAll('Sales', metadataField)
        .replace(
          `<encodings><text column='[Sample - Superstore].[sum:${metadataField}:qk]'/></encodings>`,
          '<encodings/>',
        )
        .replace(
          `<cols>[Sample - Superstore].[sum:${metadataField}:qk]</cols>`,
          `<cols>[Sample - Superstore].[sum:${shelfField}:qk]</cols>`,
        );
      const result = formatWorksheetDocument(shelfOnly, {
        numberFormats: [{ field: requestedField, kind: 'number', decimals: 0 }],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.xml).toContain("element='label'");
      expect(result.xml).not.toContain("element='cell'");
    },
  );

  it('writes a label format for a field whose name literally contains an entity', () => {
    const shelfOnly = WORKSHEET_XML.replaceAll('Sales', 'R&amp;amp;D Spend').replace(
      "<encodings><text column='[Sample - Superstore].[sum:R&amp;amp;D Spend:qk]'/></encodings>",
      '<encodings/>',
    );
    const result = formatWorksheetDocument(shelfOnly, {
      numberFormats: [{ field: 'R&amp;D Spend', kind: 'number', decimals: 0 }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain("element='label'");
    expect(result.xml).not.toContain("element='cell'");
  });

  it('is idempotent when the same format is applied twice', () => {
    const first = formatWorksheetDocument(WORKSHEET_XML, {
      showLabels: true,
      numberFormats: [{ field: 'Sales', kind: 'number', decimals: 0 }],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = formatWorksheetDocument(first.xml, {
      showLabels: true,
      numberFormats: [{ field: 'Sales', kind: 'number', decimals: 0 }],
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.xml.match(/attr='mark-labels-show'/g)).toHaveLength(1);
    expect(second.xml.match(/attr='text-format'/g)).toHaveLength(2);
  });

  it('fails closed when the requested field is not used by the worksheet', () => {
    const result = formatWorksheetDocument(WORKSHEET_XML, {
      numberFormats: [{ field: 'Profit', kind: 'currency', currencySymbol: '$', decimals: 0 }],
    });

    expect(result).toMatchObject({ ok: false });
    if (result.ok) return;
    expect(result.message).toContain('Profit');
    expect(result.message).toContain('Sales');
  });

  it.each([
    ['thousands', 0, 'n#,##0,K;-#,##0,K'],
    ['thousands', 1, 'n#,##0,.0K;-#,##0,.0K'],
    ['thousands', 2, 'n#,##0,.00K;-#,##0,.00K'],
    ['millions', 0, 'n#,##0,,M;-#,##0,,M'],
    ['millions', 1, 'n#,##0,,.0M;-#,##0,,.0M'],
    ['millions', 2, 'n#,##0,,.00M;-#,##0,,.00M'],
    ['billions', 0, 'n#,##0,,,B;-#,##0,,,B'],
    ['billions', 1, 'n#,##0,,,.0B;-#,##0,,,.0B'],
    ['billions', 2, 'n#,##0,,,.00B;-#,##0,,,.00B'],
  ] as const)('places %s scale before %i decimals', (displayUnits, decimals, expected) => {
    const result = formatWorksheetDocument(WORKSHEET_XML, {
      numberFormats: [{ field: 'Sales', kind: 'number', displayUnits, decimals }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain(`value='${expected}'`);
  });
});

describe('readFormatOptions', () => {
  it('reports labels off and an unformatted measure on a plain worksheet', () => {
    expect(readFormatOptions(WORKSHEET_XML)).toEqual({
      showLabels: labelsControl(false),
      markColor: markColorControl(null),
      numberFormats: salesControls(),
    });
  });

  it.each([
    [{ kind: 'currency', currencySymbol: '€', decimals: 1, displayUnits: 'millions' }],
    [{ kind: 'number', decimals: 2, displayUnits: 'none' }],
    [{ kind: 'number', decimals: 0, displayUnits: 'billions' }],
    [{ kind: 'percentage', decimals: 1 }],
  ] as const)('round-trips a format written by formatWorksheetDocument: %o', (setting) => {
    const formatted = formatWorksheetDocument(WORKSHEET_XML, {
      showLabels: true,
      numberFormats: [{ field: 'Sales', ...setting }],
    });
    invariant(formatted.ok);

    expect(readFormatOptions(formatted.xml)).toEqual({
      showLabels: labelsControl(true),
      markColor: markColorControl(null),
      numberFormats: salesControls(setting),
    });
  });

  it('flags a format the tool cannot express as custom', () => {
    const custom = WORKSHEET_XML.replace(
      '<style/>',
      "<style><style-rule element='label'><format attr='text-format' field='[Sample - Superstore].[sum:Sales:qk]' value='*0.000e+00' /></style-rule></style>",
    );

    const [kind, ...rest] = readFormatOptions(custom).numberFormats;
    expect(kind).toEqual({
      ...salesControls()[0],
      note: 'Custom format. Changing it replaces the custom format.',
    });
    expect(rest).toEqual(salesControls().slice(1));
  });

  it('lists only measures, not dimensions on a shelf', () => {
    const fields = readFormatOptions(WORKSHEET_XML).numberFormats.map((f) => f.target.field);
    expect(fields).not.toContain('[Sample - Superstore].[none:Category:nk]');
  });

  it('reads a continuous color control with every listed palette', () => {
    expect(readFormatOptions(CONTINUOUS_XML).continuousColors).toEqual(
      continuousControl({ palette: null, reversed: false }),
    );
  });

  it('reads a built-in palette and its direction', () => {
    expect(readFormatOptions(BUILT_IN_RAMP_XML).continuousColors?.value).toEqual({
      palette: 'orange_blue_diverging_10_0',
      reversed: true,
    });
  });

  it('reports a palette of its own as no listed palette', () => {
    expect(readFormatOptions(CUSTOM_RAMP_XML).continuousColors?.value).toEqual({
      palette: null,
      reversed: false,
    });
  });

  it('round-trips each listed palette in both directions', () => {
    for (const palette of Object.keys(COLOR_PALETTES) as Array<keyof typeof COLOR_PALETTES>) {
      for (const reversed of [false, true]) {
        const formatted = formatWorksheetDocument(CONTINUOUS_XML, {
          colorPalette: { palette, reversed },
        });
        invariant(formatted.ok);
        expect(readFormatOptions(formatted.xml).continuousColors?.value).toEqual({
          palette,
          reversed,
        });
      }
    }
  });

  it('omits the continuous color control for a discrete field on Color', () => {
    const discrete = WORKSHEET_XML.replace(
      '<encodings><text',
      "<encodings><color column='[Sample - Superstore].[none:Category:nk]'/><text",
    );
    expect(readFormatOptions(discrete).continuousColors).toBeUndefined();
  });

  it('offers a Measure Values palette and a number format for each measure in it', () => {
    const options = readFormatOptions(MEASURE_VALUES_XML);

    expect(options.continuousColors).toMatchObject({
      id: `continuousColors:${MEASURE_VALUES}`,
      label: 'Measure Values',
      target: { property: 'colorPalette', field: MEASURE_VALUES },
      value: { palette: null, reversed: false },
    });
    expect([...new Set(options.numberFormats.map(({ target }) => target.field))]).toEqual([
      SALES,
      PROFIT,
    ]);
  });

  it('omits the labels control when the worksheet has no pane', () => {
    const paneless = WORKSHEET_XML.replace(/<panes>[\s\S]*<\/panes>/, '');
    expect(readFormatOptions(paneless).showLabels).toBeUndefined();
  });

  it('reads the lowercased mark color of the first pane that has one', () => {
    const colored = TWO_PANE_XML.replace(
      "<pane id='2'>",
      "<pane id='2'><style><style-rule element='mark'><format attr='mark-color' value='#7B4FB8'/></style-rule></style>",
    );
    expect(readFormatOptions(colored).markColor).toEqual(markColorControl('#7b4fb8'));
  });

  it.each([
    ['a continuous', CONTINUOUS_XML],
    [
      'a discrete',
      WORKSHEET_XML.replace(
        '<encodings><text',
        "<encodings><color column='[Sample - Superstore].[none:Category:nk]'/><text",
      ),
    ],
  ])('omits the mark color control for %s field on Color', (_, xml) => {
    expect(readFormatOptions(xml).markColor).toBeUndefined();
  });
});

describe('formatWorksheetDocument markColor', () => {
  it('writes the mark color to every pane, creating the style and rule where missing', () => {
    const withRule = TWO_PANE_XML.replace(
      "<pane id='2'>",
      "<pane id='2'><style><style-rule element='mark'><format attr='mark-labels-show' value='true'/></style-rule></style>",
    );

    const formatted = formatWorksheetDocument(withRule, { markColor: '#7B4FB8' });
    invariant(formatted.ok);

    const panes = [...formatted.xml.matchAll(/<pane\b[^>]*>[\s\S]*?<\/pane>/g)].map(([p]) => p);
    expect(panes).toEqual([
      "<pane id='1'><style><style-rule element='mark'><format attr='mark-color' value='#7b4fb8'/></style-rule></style><mark class='Bar'/></pane>",
      "<pane id='2'><style><style-rule element='mark'><format attr='mark-labels-show' value='true'/><format attr='mark-color' value='#7b4fb8'/></style-rule></style><mark class='Bar'/></pane>",
    ]);
  });

  it('replaces an existing mark color', () => {
    const first = formatWorksheetDocument(TWO_PANE_XML, { markColor: '#7b4fb8' });
    invariant(first.ok);

    const second = formatWorksheetDocument(first.xml, { markColor: '#112233' });
    invariant(second.ok);

    expect(second.xml.match(/attr='mark-color'/g)).toHaveLength(2);
    expect(second.xml).not.toContain('#7b4fb8');
    expect(readFormatOptions(second.xml).markColor?.value).toBe('#112233');
  });

  it('rejects a mark color when a field is on Color', () => {
    expect(formatWorksheetDocument(CONTINUOUS_XML, { markColor: '#7b4fb8' })).toEqual({
      ok: false,
      message: 'The worksheet has a field on Color, so a single mark color does not apply.',
    });
  });
});

function markColorControl(value: string | null): ColorFormatControl {
  return {
    id: 'markColor',
    textKey: 'markColor',
    kind: 'color',
    label: 'Mark color',
    group: {
      id: 'colors',
      textKey: 'colors',
      label: 'Colors',
      offerWhen:
        'a measure was put on Color or recolored, or the marks were recolored to one color',
    },
    target: { property: 'markColor' },
    value,
  };
}

function continuousControl(value: ContinuousColorsControl['value']): ContinuousColorsControl {
  return {
    id: `continuousColors:${SALES}`,
    textKey: 'colorPalette',
    kind: 'continuousColors',
    label: 'Sales',
    group: {
      id: 'colors',
      textKey: 'colors',
      label: 'Colors',
      offerWhen:
        'a measure was put on Color or recolored, or the marks were recolored to one color',
    },
    target: { property: 'colorPalette', field: SALES },
    value,
    palettes: Object.entries(COLOR_PALETTES).map(([id, palette]) => ({
      id: id as keyof typeof COLOR_PALETTES,
      label: palette.label,
      colors: [...palette.colors],
    })),
  };
}

function labelsControl(value: boolean): ToggleFormatControl {
  return {
    id: 'showLabels',
    textKey: 'showLabels',
    kind: 'toggle',
    label: 'Show mark labels',
    group: {
      id: 'labels',
      textKey: 'labels',
      label: 'Labels',
      offerWhen: 'mark labels were turned on or off',
    },
    target: { property: 'showLabels' },
    value,
    onLabel: 'Show',
    offLabel: 'Hide',
  };
}

function salesControls(setting?: NumberFormatSetting): ChoiceFormatControl[] {
  const field = '[Sample - Superstore].[sum:Sales:qk]';
  const control = (
    part: 'kind' | 'decimals' | 'displayUnits' | 'currencySymbol',
    label: string,
    value: string | null,
    options: Array<[string, string]>,
  ): ChoiceFormatControl => ({
    id: `numberFormat:${field}:${part}`,
    textKey: `numberFormat_${part}`,
    kind: 'choice',
    label,
    group: {
      id: `numberFormat:${field}`,
      textKey: 'numberFormat',
      label: 'Sales',
      offerWhen: "this measure's number format was set, or its values were shown as text or labels",
    },
    target: { property: 'numberFormat', field, part },
    value,
    options: options.map(([value, label]) => ({ value, label })),
  });
  return [
    control('kind', 'Format', setting?.kind ?? null, [
      ['number', 'Number'],
      ['currency', 'Currency'],
      ['percentage', 'Percentage'],
    ]),
    control('decimals', 'Decimal places', setting ? String(setting.decimals) : null, [
      ['0', '0'],
      ['1', '1'],
      ['2', '2'],
    ]),
    ...(setting?.kind === 'percentage'
      ? []
      : [
          control('displayUnits', 'Display units', setting?.displayUnits ?? null, [
            ['none', 'None'],
            ['thousands', 'Thousands (K)'],
            ['millions', 'Millions (M)'],
            ['billions', 'Billions (B)'],
          ]),
        ]),
    ...(setting?.kind === 'currency'
      ? [
          control('currencySymbol', 'Currency symbol', setting.currencySymbol ?? null, [
            ['$', '$'],
            ['€', '€'],
            ['£', '£'],
            ['¥', '¥'],
          ]),
        ]
      : []),
  ];
}

describe('applyWorksheetFormats', () => {
  it('verifies a palette read back with reordered attributes', async () => {
    let current = CONTINUOUS_XML;
    const executor = {
      listWorksheets: vi.fn(async () => Ok({ worksheets: [{ id: 'worksheet-1', name: 'Sales' }] })),
      getWorksheetDocument: vi.fn(async () => Ok({ xml: current })),
      applyWorksheetDocument: vi.fn(async (_id: string, xml: string) => {
        current = xml.replace(
          / palette='([^']*)' type='interpolated' \/>/,
          ' type="interpolated" palette="$1"/>',
        );
        return Ok({});
      }),
    };

    const result = await applyWorksheetFormats({
      executor: executor as never,
      worksheets: [{ worksheetId: 'worksheet-1', colorPalette: { palette: 'orange_10_0' } }],
      signal: new AbortController().signal,
    });

    expect(result.isOk()).toBe(true);
    expect(executor.applyWorksheetDocument).toHaveBeenCalledTimes(1);
    expect(current).toContain('palette="orange_10_0"');
  });

  it('rejects a mark color on a worksheet with a field on Color before applying', async () => {
    const executor = {
      listWorksheets: vi.fn(async () => Ok({ worksheets: [{ id: 'worksheet-1', name: 'Sales' }] })),
      getWorksheetDocument: vi.fn(async () => Ok({ xml: CONTINUOUS_XML })),
      applyWorksheetDocument: vi.fn(),
    };

    const result = await applyWorksheetFormats({
      executor: executor as never,
      worksheets: [{ worksheetId: 'worksheet-1', markColor: '#7b4fb8' }],
      signal: new AbortController().signal,
    });

    invariant(result.isErr());
    expect(result.error.message).toContain('field on Color');
    expect(executor.applyWorksheetDocument).not.toHaveBeenCalled();
  });

  it('verifies a mark color read back on every pane', async () => {
    let current = TWO_PANE_XML;
    const executor = {
      listWorksheets: vi.fn(async () => Ok({ worksheets: [{ id: 'worksheet-1', name: 'Sales' }] })),
      getWorksheetDocument: vi.fn(async () => Ok({ xml: current })),
      applyWorksheetDocument: vi.fn(async (_id: string, xml: string) => {
        current = xml;
        return Ok({});
      }),
    };

    const result = await applyWorksheetFormats({
      executor: executor as never,
      worksheets: [{ worksheetId: 'worksheet-1', markColor: '#7B4FB8' }],
      signal: new AbortController().signal,
    });

    expect(result.isOk()).toBe(true);
    expect(current.match(/<format attr='mark-color' value='#7b4fb8'\/>/g)).toHaveLength(2);
  });

  it('rejects a mark color that does not survive readback', async () => {
    vi.useFakeTimers();
    let current = TWO_PANE_XML;
    const executor = {
      listWorksheets: vi.fn(async () => Ok({ worksheets: [{ id: 'worksheet-1', name: 'Sales' }] })),
      getWorksheetDocument: vi.fn(async () => Ok({ xml: current })),
      applyWorksheetDocument: vi.fn(async (_id: string, xml: string) => {
        current = xml.replaceAll("<format attr='mark-color' value='#7b4fb8'/>", '');
        return Ok({});
      }),
    };

    const resultPromise = applyWorksheetFormats({
      executor: executor as never,
      worksheets: [{ worksheetId: 'worksheet-1', markColor: '#7b4fb8' }],
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(READBACK_POLL_INTERVAL_MS * READBACK_POLL_MAX_ATTEMPTS);
    const result = await resultPromise;
    vi.useRealTimers();

    invariant(result.isErr());
    expect(result.error.message).toContain('did not survive readback');
  });
});

describe('format-worksheets tool', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses a bounded public schema and never accepts a raw number-format string', () => {
    const tool = getFormatWorksheetsTool(new DesktopMcpServer());
    expect(tool.name).toBe('format-worksheets');
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(Object.keys(tool.paramsSchema)).toEqual(['session', 'worksheets']);
    expect(JSON.stringify(tool.paramsSchema)).not.toContain('rawFormat');
  });

  it('formats each exact worksheet with its own field contract', async () => {
    const { result, applyWorksheetDocument } = await callTool({
      worksheets: [
        {
          worksheetId: 'worksheet-1',
          showLabels: true,
          numberFormats: [{ field: 'Sales', kind: 'currency', currencySymbol: '$', decimals: 0 }],
        },
        {
          worksheetId: 'worksheet-2',
          showLabels: true,
          numberFormats: [{ field: 'Profit', kind: 'currency', currencySymbol: '$', decimals: 0 }],
        },
      ],
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      formatted: [
        { worksheetId: 'worksheet-1', worksheetName: 'Sales by Category', verified: true },
        { worksheetId: 'worksheet-2', worksheetName: 'Profit KPI', verified: true },
      ],
    });
    expect(applyWorksheetDocument).toHaveBeenCalledTimes(2);
  });

  it('rejects duplicate worksheet targets before applying', async () => {
    const { result, applyWorksheetDocument } = await callTool({
      worksheets: [
        { worksheetId: 'worksheet-1', showLabels: true },
        { worksheetId: 'worksheet-1', showLabels: true },
      ],
    });

    expect(result.isError).toBe(true);
    expect(applyWorksheetDocument).not.toHaveBeenCalled();
  });

  it('rejects one worksheet selected by both name and id before applying', async () => {
    const { result, getWorksheetDocument, applyWorksheetDocument } = await callTool({
      worksheets: [
        { worksheetId: 'Sales by Category', showLabels: true },
        { worksheetId: 'worksheet-1', showLabels: true },
      ],
    });

    expect(result.isError).toBe(true);
    expect(getWorksheetDocument).not.toHaveBeenCalled();
    expect(applyWorksheetDocument).not.toHaveBeenCalled();
  });

  it('preflights every target before applying any worksheet', async () => {
    const { result, applyWorksheetDocument } = await callTool({
      worksheets: [
        { worksheetId: 'worksheet-1', showLabels: true },
        {
          worksheetId: 'worksheet-2',
          numberFormats: [{ field: 'Discount', kind: 'percentage', decimals: 1 }],
        },
      ],
    });

    expect(result.isError).toBe(true);
    expect(applyWorksheetDocument).not.toHaveBeenCalled();
  });

  it('rejects an ambiguous shelf field before applying and lists each canonical candidate', async () => {
    const salesSum = '[Sample - Superstore].[sum:Sales:qk]';
    const salesAvg = '[Sample - Superstore].[avg:Sales:qk]';
    const { result, applyWorksheetDocument } = await callTool(
      {
        worksheets: [
          {
            worksheetId: 'worksheet-1',
            numberFormats: [{ field: 'Sales', kind: 'number', decimals: 0 }],
          },
        ],
      },
      {
        sourceTransform: (xml) =>
          xml.replace(`<cols>${salesSum}</cols>`, `<cols>${salesSum} / ${salesAvg}</cols>`),
      },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(salesSum);
    expect(result.content[0].text).toContain(salesAvg);
    expect(applyWorksheetDocument).not.toHaveBeenCalled();
  });

  it('skips apply when Tableau already has the requested formatting', async () => {
    const { result, applyWorksheetDocument } = await callTool(
      {
        worksheets: [
          {
            worksheetId: 'worksheet-1',
            showLabels: true,
            numberFormats: [{ field: 'Sales', kind: 'currency', currencySymbol: '$', decimals: 0 }],
          },
        ],
      },
      { preformatted: true },
    );

    expect(result.isError).toBe(false);
    expect(applyWorksheetDocument).not.toHaveBeenCalled();
  });

  it('rejects a matching text format read back under a cell style rule', async () => {
    const { result } = await callTool(
      {
        worksheets: [
          {
            worksheetId: 'worksheet-1',
            numberFormats: [{ field: 'Sales', kind: 'number', decimals: 0 }],
          },
        ],
      },
      {
        readbackTransform: (xml) =>
          xml.replace("<style-rule element='label'>", "<style-rule element='cell'>"),
      },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('did not survive readback');
  });

  it('rejects matching mark-label formatting read back in another pane', async () => {
    const { result } = await callTool(
      { worksheets: [{ worksheetId: 'worksheet-1', showLabels: true }] },
      {
        sourceTransform: (xml) =>
          xml
            .replace('<panes><pane>', "<panes><pane id='first'>")
            .replace(
              '</pane></panes>',
              "</pane><pane id='second'><mark class='Bar'/></pane></panes>",
            ),
        readbackTransform: moveMarkLabelFormatToSecondPane,
      },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('did not survive readback');
  });

  it('rejects readback that keeps formatting but drops a worksheet shelf', async () => {
    const { result } = await callTool(
      { worksheets: [{ worksheetId: 'worksheet-1', showLabels: true }] },
      {
        readbackTransform: (xml) =>
          xml.replace('    <rows>[Sample - Superstore].[none:Category:nk]</rows>\n', ''),
      },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('worksheet semantics');
  });

  it('accepts semantically equal quotes in a currency format read back by Tableau', async () => {
    const { result } = await callTool(
      {
        worksheets: [
          {
            worksheetId: 'worksheet-1',
            numberFormats: [{ field: 'Sales', kind: 'currency', currencySymbol: '$', decimals: 0 }],
          },
        ],
      },
      { readbackTransform: (xml) => xml.replaceAll('&quot;', '"') },
    );

    expect(result.isError).toBe(false);
  });

  it.each(['command', 'readback'] as const)(
    'reports earlier updates when the second worksheet hits a %s error',
    async (secondFailure) => {
      const { result } = await callTool(
        {
          worksheets: [
            { worksheetId: 'worksheet-1', showLabels: true },
            { worksheetId: 'worksheet-2', showLabels: true },
          ],
        },
        { secondFailure },
      );

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('1 earlier worksheet may already be updated.');
    },
  );

  it('reports earlier updates when the second worksheet never settles on readback', async () => {
    vi.useFakeTimers();
    const resultPromise = callTool(
      {
        worksheets: [
          { worksheetId: 'worksheet-1', showLabels: true },
          { worksheetId: 'worksheet-2', showLabels: true },
        ],
      },
      { secondFailure: 'unsettled' },
    );

    await vi.advanceTimersByTimeAsync(READBACK_POLL_INTERVAL_MS * READBACK_POLL_MAX_ATTEMPTS);
    const { result } = await resultPromise;

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('1 earlier worksheet may already be updated.');
  });

  it('returns a persistent same-field shelf reorder as a readback warning instead of failing', async () => {
    const ds = '[Sample - Superstore]';
    const intendedRows = `<rows>${ds}.[sum:Sales:qk] + ${ds}.[sum:Profit:qk]</rows>`;
    const swappedRows = `<rows>${ds}.[sum:Profit:qk] + ${ds}.[sum:Sales:qk]</rows>`;
    vi.useFakeTimers();
    const resultPromise = callTool(
      { worksheets: [{ worksheetId: 'worksheet-1', showLabels: true }] },
      {
        sourceTransform: (xml) =>
          xml.replace(`<rows>${ds}.[none:Category:nk]</rows>`, intendedRows),
        readbackTransform: (xml) => xml.replace(intendedRows, swappedRows),
      },
    );
    await vi.advanceTimersByTimeAsync(READBACK_POLL_INTERVAL_MS * READBACK_POLL_MAX_ATTEMPTS);
    const { result } = await resultPromise;

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('readbackWarning');
  });

  it('does not post a worksheet that drifts from Bar to Line after preparation', async () => {
    const { result, applyWorksheetDocument } = await callTool(
      {
        worksheets: [
          { worksheetId: 'worksheet-1', showLabels: true },
          { worksheetId: 'worksheet-2', showLabels: true },
        ],
      },
      { driftSecondBeforeApply: true },
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Profit KPI');
    expect(result.content[0].text).toContain('1 earlier worksheet may already be updated.');
    expect(applyWorksheetDocument).toHaveBeenCalledTimes(1);
    expect(applyWorksheetDocument).not.toHaveBeenCalledWith(
      'worksheet-2',
      expect.any(String),
      expect.anything(),
    );
  });
});

type ToolArgs = {
  worksheets: Array<{
    worksheetId: string;
    showLabels?: boolean;
    numberFormats?: Array<{
      field: string;
      kind: 'number' | 'currency' | 'percentage';
      decimals: number;
      displayUnits?: 'none' | 'thousands' | 'millions' | 'billions';
      currencySymbol?: '$' | '€' | '£' | '¥';
    }>;
  }>;
};

async function callTool(
  args: ToolArgs,
  options: {
    preformatted?: boolean;
    sourceTransform?: (xml: string) => string;
    readbackTransform?: (xml: string) => string;
    driftSecondBeforeApply?: boolean;
    secondFailure?: 'command' | 'readback' | 'unsettled';
  } = {},
): Promise<{
  result: CallToolResult;
  getWorksheetDocument: ReturnType<typeof vi.fn>;
  applyWorksheetDocument: ReturnType<typeof vi.fn>;
}> {
  const worksheets = [
    { id: 'worksheet-1', name: 'Sales by Category' },
    { id: 'worksheet-2', name: 'Profit KPI' },
  ];
  const documents = new Map(
    worksheets.map(({ id, name }) => {
      const source =
        name === 'Profit KPI'
          ? WORKSHEET_XML.replaceAll('Sales', 'Profit').replace(
              "name='Profit by Category'",
              "name='Profit KPI'",
            )
          : WORKSHEET_XML.replace("name='Sales by Category'", `name='${name}'`);
      const transformedSource = options.sourceTransform?.(source) ?? source;
      const request = args.worksheets.find(({ worksheetId }) => worksheetId === id);
      const prepared =
        options.preformatted && request
          ? formatWorksheetDocument(transformedSource, {
              showLabels: request.showLabels,
              numberFormats: request.numberFormats,
            })
          : undefined;
      return [id, prepared?.ok ? prepared.xml.replaceAll('/>', ' />') : transformedSource];
    }),
  );
  const appliedIds = new Set<string>();
  const applyWorksheetDocument = vi.fn(async (id: string, xml: string) => {
    if (id === 'worksheet-2' && options.secondFailure === 'command') {
      return new Err({
        type: 'command-failed' as const,
        error: { code: 'apply-failed', message: 'Apply failed.', recoverable: false },
      });
    }
    if (!(id === 'worksheet-2' && options.secondFailure === 'unsettled')) {
      documents.set(id, (options.readbackTransform?.(xml) ?? xml).replaceAll('/>', ' />'));
    }
    appliedIds.add(id);
    if (options.driftSecondBeforeApply && id === 'worksheet-1') {
      documents.set(
        'worksheet-2',
        documents.get('worksheet-2')!.replace("class='Bar'", "class='Line'"),
      );
    }
    return new Ok({ command_id: 'apply-1', status: 'completed', result: null });
  });
  const getWorksheetDocument = vi.fn(async (id: string) => {
    if (id === 'worksheet-2' && options.secondFailure === 'readback' && appliedIds.has(id)) {
      return new Err({ type: 'command-timed-out' as const, error: 'Readback timed out.' });
    }
    return new Ok({ xml: documents.get(id)! });
  });
  const executor = {
    instanceId: 'desktop-instance',
    listWorksheets: vi.fn().mockResolvedValue(new Ok({ worksheets })),
    getWorksheetDocument,
    applyWorksheetDocument,
  };
  const extra = {
    ...getMockRequestHandlerExtra(),
    getExecutor: vi.fn().mockResolvedValue(executor),
  };
  const tool = getFormatWorksheetsTool(new DesktopMcpServer());
  const callback = await Provider.from(tool.callback);
  const result = await callback(
    {
      session: '12345',
      worksheets: args.worksheets,
    },
    extra,
  );
  return { result, getWorksheetDocument, applyWorksheetDocument };
}

function moveMarkLabelFormatToSecondPane(xml: string): string {
  const style =
    /<style><style-rule element='mark'><format attr='mark-labels-show' value='true'\s*\/><\/style-rule><\/style>/.exec(
      xml,
    )?.[0];
  if (!style) return xml;
  return xml.replace(style, '').replace("<pane id='second'>", `<pane id='second'>${style}`);
}
