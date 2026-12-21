import { Ok } from 'ts-results-es';

import {
  READBACK_POLL_INTERVAL_MS,
  READBACK_POLL_MAX_ATTEMPTS,
} from '../../../../desktop/wrappers/pollReadback.js';
import invariant from '../../../../utils/invariant.js';
import {
  type ChoiceFormatControl,
  COLOR_PALETTES,
  type ColorFormatControl,
  type ContinuousColorsControl,
  type NumberFormatSetting,
  readFineTuneControls,
  setColorPalette,
  setMarkColor,
  type ToggleFormatControl,
} from './fineTuneControls.js';
import { applyWorksheetEdits, formatWorksheetDocument } from './formatWorksheets.js';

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

describe('setColorPalette', () => {
  it('writes a palette onto Measure Values', () => {
    const result = setColorPalette(MEASURE_VALUES_XML, {
      palette: 'orange_blue_diverging_10_0',
      reversed: false,
    });

    invariant(result.ok);
    expect(result.xml).toContain(
      `<encoding attr='color' field='${MEASURE_VALUES}' palette='orange_blue_diverging_10_0' type='interpolated' />`,
    );
  });

  it('writes a listed palette onto the continuous color field', () => {
    const result = setColorPalette(CONTINUOUS_XML, { palette: 'green_10_0', reversed: false });

    invariant(result.ok);
    expect(result.xml).toContain(
      `<style><style-rule element='mark'><encoding attr='color' field='${SALES}' palette='green_10_0' type='interpolated' /></style-rule></style>`,
    );
  });

  it('keeps the range of an existing color ramp when changing its palette', () => {
    const result = setColorPalette(BUILT_IN_RAMP_XML, { palette: 'blue_10_0', reversed: false });

    invariant(result.ok);
    expect(result.xml).toContain(
      `<encoding attr='color' field='${SALES}' min='-0.5' max='0.5' num-steps='6' palette='blue_10_0' type='interpolated' />`,
    );
  });

  it('replaces an existing color ramp and reverses the palette', () => {
    const result = setColorPalette(CUSTOM_RAMP_XML, {
      palette: 'red_blue_diverging_10_0',
      reversed: true,
    });

    invariant(result.ok);
    expect(result.xml.match(/<encoding attr='color'/g)).toHaveLength(1);
    expect(result.xml).not.toContain('#FFFFFF');
    expect(readFineTuneControls(result.xml).continuousColors?.value).toEqual({
      palette: 'red_blue_diverging_10_0',
      reversed: true,
    });
  });

  it('fails closed when no continuous field is on Color', () => {
    expect(setColorPalette(WORKSHEET_XML, { palette: 'blue_10_0', reversed: false })).toEqual({
      ok: false,
      message: 'The worksheet has no continuous field on Color.',
    });
  });
});

describe('readFineTuneControls', () => {
  it('reports labels off and an unformatted measure on a plain worksheet', () => {
    expect(readFineTuneControls(WORKSHEET_XML)).toEqual({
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

    expect(readFineTuneControls(formatted.xml)).toEqual({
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

    const [kind, ...rest] = readFineTuneControls(custom).numberFormats;
    expect(kind).toEqual({
      ...salesControls()[0],
      note: 'Custom format. Changing it replaces the custom format.',
    });
    expect(rest).toEqual(salesControls().slice(1));
  });

  it('lists only measures, not dimensions on a shelf', () => {
    const fields = readFineTuneControls(WORKSHEET_XML).numberFormats.map((f) => f.target.field);
    expect(fields).not.toContain('[Sample - Superstore].[none:Category:nk]');
  });

  it('reads a continuous color control with every listed palette', () => {
    expect(readFineTuneControls(CONTINUOUS_XML).continuousColors).toEqual(
      continuousControl({ palette: null, reversed: false }),
    );
  });

  it('reads a built-in palette and its direction', () => {
    expect(readFineTuneControls(BUILT_IN_RAMP_XML).continuousColors?.value).toEqual({
      palette: 'orange_blue_diverging_10_0',
      reversed: true,
    });
  });

  it('reports a palette of its own as no listed palette', () => {
    expect(readFineTuneControls(CUSTOM_RAMP_XML).continuousColors?.value).toEqual({
      palette: null,
      reversed: false,
    });
  });

  it('round-trips each listed palette in both directions', () => {
    for (const palette of Object.keys(COLOR_PALETTES) as Array<keyof typeof COLOR_PALETTES>) {
      for (const reversed of [false, true]) {
        const formatted = setColorPalette(CONTINUOUS_XML, { palette, reversed });
        invariant(formatted.ok);
        expect(readFineTuneControls(formatted.xml).continuousColors?.value).toEqual({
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
    expect(readFineTuneControls(discrete).continuousColors).toBeUndefined();
  });

  it('offers a Measure Values palette and a number format for each measure in it', () => {
    const options = readFineTuneControls(MEASURE_VALUES_XML);

    expect(options.continuousColors).toMatchObject({
      id: `continuousColors:${MEASURE_VALUES}`,
      label: 'Color palette',
      field: { id: MEASURE_VALUES, label: 'Measure Values' },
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
    expect(readFineTuneControls(paneless).showLabels).toBeUndefined();
  });

  it('reads the lowercased mark color of the first pane that has one', () => {
    const colored = TWO_PANE_XML.replace(
      "<pane id='2'>",
      "<pane id='2'><style><style-rule element='mark'><format attr='mark-color' value='#7B4FB8'/></style-rule></style>",
    );
    expect(readFineTuneControls(colored).markColor).toEqual(markColorControl('#7b4fb8'));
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
    expect(readFineTuneControls(xml).markColor).toBeUndefined();
  });
});

describe('setMarkColor', () => {
  it('writes the mark color to every pane, creating the style and rule where missing', () => {
    const withRule = TWO_PANE_XML.replace(
      "<pane id='2'>",
      "<pane id='2'><style><style-rule element='mark'><format attr='mark-labels-show' value='true'/></style-rule></style>",
    );

    const formatted = setMarkColor(withRule, '#7B4FB8');
    invariant(formatted.ok);

    const panes = [...formatted.xml.matchAll(/<pane\b[^>]*>[\s\S]*?<\/pane>/g)].map(([p]) => p);
    expect(panes).toEqual([
      "<pane id='1'><style><style-rule element='mark'><format attr='mark-color' value='#7b4fb8'/></style-rule></style><mark class='Bar'/></pane>",
      "<pane id='2'><style><style-rule element='mark'><format attr='mark-labels-show' value='true'/><format attr='mark-color' value='#7b4fb8'/></style-rule></style><mark class='Bar'/></pane>",
    ]);
  });

  it('replaces an existing mark color', () => {
    const first = setMarkColor(TWO_PANE_XML, '#7b4fb8');
    invariant(first.ok);

    const second = setMarkColor(first.xml, '#112233');
    invariant(second.ok);

    expect(second.xml.match(/attr='mark-color'/g)).toHaveLength(2);
    expect(second.xml).not.toContain('#7b4fb8');
    expect(readFineTuneControls(second.xml).markColor?.value).toBe('#112233');
  });

  it('rejects a mark color when a field is on Color', () => {
    expect(setMarkColor(CONTINUOUS_XML, '#7b4fb8')).toEqual({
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
    target: { property: 'markColor' },
    value,
  };
}

function continuousControl(value: ContinuousColorsControl['value']): ContinuousColorsControl {
  return {
    id: `continuousColors:${SALES}`,
    textKey: 'colorPalette',
    kind: 'continuousColors',
    label: 'Color palette',
    field: { id: SALES, label: 'Sales' },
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
    field: { id: field, label: 'Sales' },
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

describe('applyWorksheetEdits', () => {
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

    const result = await applyWorksheetEdits({
      executor: executor as never,
      edits: [
        {
          worksheetId: 'worksheet-1',
          edit: (xml) => setColorPalette(xml, { palette: 'orange_10_0', reversed: false }),
        },
      ],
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

    const result = await applyWorksheetEdits({
      executor: executor as never,
      edits: [{ worksheetId: 'worksheet-1', edit: (xml) => setMarkColor(xml, '#7b4fb8') }],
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

    const result = await applyWorksheetEdits({
      executor: executor as never,
      edits: [{ worksheetId: 'worksheet-1', edit: (xml) => setMarkColor(xml, '#7B4FB8') }],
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

    const resultPromise = applyWorksheetEdits({
      executor: executor as never,
      edits: [{ worksheetId: 'worksheet-1', edit: (xml) => setMarkColor(xml, '#7b4fb8') }],
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(READBACK_POLL_INTERVAL_MS * READBACK_POLL_MAX_ATTEMPTS);
    const result = await resultPromise;
    vi.useRealTimers();

    invariant(result.isErr());
    expect(result.error.message).toContain('did not survive readback');
  });
});
