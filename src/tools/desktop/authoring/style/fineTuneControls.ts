import { z } from 'zod';

import { parseCanonicalColumnRef } from '../../../../desktop/metadata/field-resolver.js';
import { listFields } from '../../../../desktop/metadata/index.js';
import { DistributiveOmit } from '../../../../utils/types.js';
import type { FontElement, FontFormatControl } from './fontControls.js';
import {
  currencySymbolSchema,
  escapeAttribute,
  escapeRegExp,
  firstElementBounds,
  formatEntry,
  type FormatWorksheetDocumentResult,
  isMeasureValues,
  measureValuesMembers,
  numberFormatElements,
  numberFormatSchema,
  PANE_PATTERN,
  readXmlAttribute,
  type StyleEntry,
  upsertStyleEntry,
  upsertTableStyleEntry,
} from './formatWorksheets.js';

export const COLOR_PALETTES = {
  blue_10_0: {
    label: 'Blue',
    colors: [
      '#b9ddf1',
      '#a6d0ea',
      '#94c2e1',
      '#83b3d7',
      '#75a6cc',
      '#6798c1',
      '#598ab6',
      '#4c7dab',
      '#42709e',
      '#376491',
      '#2a5783',
    ],
  },
  orange_10_0: {
    label: 'Orange',
    colors: [
      '#ffc685',
      '#fab767',
      '#f5a847',
      '#f59536',
      '#f2822a',
      '#ed6f20',
      '#e16220',
      '#d05822',
      '#c04f23',
      '#af4623',
      '#9e3d22',
    ],
  },
  green_10_0: {
    label: 'Green',
    colors: [
      '#b3e0a6',
      '#99d788',
      '#87cc79',
      '#78bf6c',
      '#6ab25f',
      '#5ea654',
      '#4e9a51',
      '#408e4d',
      '#2f8243',
      '#27763d',
      '#24693d',
    ],
  },
  red_10_0: {
    label: 'Red',
    colors: [
      '#ffbeb2',
      '#feac9d',
      '#fc9b87',
      '#fa8971',
      '#f67561',
      '#f26250',
      '#eb4c48',
      '#e03841',
      '#d2283d',
      '#c11a3b',
      '#ae123a',
    ],
  },
  purple_10_0: {
    label: 'Purple',
    colors: [
      '#eec9e5',
      '#e7bada',
      '#dcadcd',
      '#d1a0c0',
      '#c792b5',
      '#bc86a9',
      '#b0799f',
      '#a06f99',
      '#916491',
      '#865986',
      '#7c4d79',
    ],
  },
  brown_10_0: {
    label: 'Brown',
    colors: [
      '#eedbbd',
      '#ecca96',
      '#e9b97a',
      '#e4a865',
      '#dc9856',
      '#d18954',
      '#c7784c',
      '#c0673f',
      '#b85536',
      '#ad4433',
      '#9f3632',
    ],
  },
  gray_10_0: {
    label: 'Gray',
    colors: [
      '#d5d5d5',
      '#c6c8c7',
      '#b6b9b9',
      '#a7acad',
      '#979fa1',
      '#889296',
      '#7a858b',
      '#6c7880',
      '#606b76',
      '#555f6a',
      '#49525e',
    ],
  },
  gray_warm_10_0: {
    label: 'Gray Warm',
    colors: [
      '#dcd4d0',
      '#cec5c1',
      '#c0b8b4',
      '#b3aaa7',
      '#a59c99',
      '#98908c',
      '#8b827f',
      '#7e7673',
      '#726866',
      '#665c5a',
      '#59504e',
    ],
  },
  blue_teal_10_0: {
    label: 'Blue-Teal',
    colors: [
      '#bce4d8',
      '#9dd3d1',
      '#81c3cb',
      '#65b3c2',
      '#45a2b9',
      '#368fae',
      '#347da0',
      '#306a93',
      '#2c5985',
    ],
  },
  orange_gold_10_0: {
    label: 'Orange-Gold',
    colors: [
      '#f4d166',
      '#f8be5c',
      '#f8aa4c',
      '#f5983b',
      '#f3852a',
      '#ef701b',
      '#e2621f',
      '#d65322',
      '#c54923',
      '#b14223',
      '#9e3a26',
    ],
  },
  green_gold_10_0: {
    label: 'Green-Gold',
    colors: [
      '#f4d166',
      '#d5ca60',
      '#b6c35c',
      '#98bb59',
      '#7cb257',
      '#60a656',
      '#4b9c53',
      '#3f8f4f',
      '#33834a',
      '#257740',
      '#146c36',
    ],
  },
  red_gold_10_0: {
    label: 'Red-Gold',
    colors: [
      '#f4d166',
      '#f6be59',
      '#f9aa51',
      '#fc964e',
      '#f6834b',
      '#ee734a',
      '#e56249',
      '#db5247',
      '#cf4244',
      '#c43141',
      '#b71d3e',
    ],
  },
  orange_blue_diverging_10_0: {
    label: 'Orange-Blue Diverging',
    colors: [
      '#9e3d22',
      '#ad4523',
      '#bc4d23',
      '#cb5522',
      '#d95e21',
      '#e76820',
      '#ee7725',
      '#f58a30',
      '#fa9e3f',
      '#fdb053',
      '#ffc171',
      '#d9d5c9',
      '#9dcbe4',
      '#8ec2df',
      '#80b6d9',
      '#73a8d0',
      '#669bc7',
      '#5c91bf',
      '#5385b2',
      '#487aa9',
      '#3b6ea0',
      '#306495',
      '#2b5c8a',
    ],
  },
  red_green_diverging_10_0: {
    label: 'Red-Green Diverging',
    colors: [
      '#ae123a',
      '#bf193b',
      '#ce253d',
      '#dc3440',
      '#e74545',
      '#ef574c',
      '#f46956',
      '#f77c66',
      '#fa8d75',
      '#fc9c89',
      '#feac9d',
      '#ced7c3',
      '#99d788',
      '#88cd7a',
      '#7bc26f',
      '#6fb663',
      '#64ab59',
      '#57a153',
      '#499550',
      '#3b8a4a',
      '#2d7f42',
      '#27753d',
      '#24693d',
    ],
  },
  green_blue_diverging_10_0: {
    label: 'Green-Blue Diverging',
    colors: [
      '#24693d',
      '#27753d',
      '#308143',
      '#3d8c4b',
      '#4a974f',
      '#58a153',
      '#66ad5a',
      '#72b966',
      '#7dc471',
      '#8cd07d',
      '#9cda8c',
      '#c9dad2',
      '#a0c9e0',
      '#90bddc',
      '#80b1d5',
      '#73a6cc',
      '#689ac3',
      '#5e8fb9',
      '#5283af',
      '#4878a5',
      '#406c99',
      '#35628e',
      '#2a5783',
    ],
  },
  red_blue_diverging_10_0: {
    label: 'Red-Blue Diverging',
    colors: [
      '#a90c38',
      '#bb163a',
      '#ca223c',
      '#d9303f',
      '#e44144',
      '#ee534b',
      '#f36755',
      '#f77a64',
      '#fa8b75',
      '#fd9b87',
      '#ffac9b',
      '#dfd4d1',
      '#a9cee6',
      '#96c2e1',
      '#88b6d9',
      '#7aabd0',
      '#6d9fc6',
      '#6192bc',
      '#5787b3',
      '#4c7ca9',
      '#42709e',
      '#386592',
      '#2e5a87',
    ],
  },
  red_black_10_0: {
    label: 'Red-Black Diverging',
    colors: [
      '#ae123a',
      '#bf193b',
      '#cf253d',
      '#dc3340',
      '#e74445',
      '#ef574c',
      '#f46a57',
      '#f77b66',
      '#fb8d75',
      '#fc9d89',
      '#feac9d',
      '#d9d9d9',
      '#c6c8c7',
      '#b8bbba',
      '#aaafaf',
      '#9ca3a5',
      '#8e979a',
      '#818b90',
      '#748087',
      '#68747d',
      '#5e6974',
      '#545e69',
      '#49525e',
    ],
  },
  gold_purple_diverging_10_0: {
    label: 'Gold-Purple Diverging',
    colors: [
      '#ad9024',
      '#b49629',
      '#bb9d32',
      '#c1a33b',
      '#c8ab43',
      '#cfb250',
      '#d4b95e',
      '#dbc06c',
      '#dfc689',
      '#e3d8cf',
      '#deb7cb',
      '#d9aec8',
      '#d4a3c3',
      '#ce9bbe',
      '#c892b8',
      '#c189b0',
      '#ba82a9',
      '#b37aa1',
      '#ac7299',
    ],
  },
  red_green_gold_diverging_10_0: {
    label: 'Red-Green-Gold Diverging',
    colors: [
      '#be2a3e',
      '#c7383f',
      '#d24743',
      '#de5748',
      '#e56349',
      '#ec714a',
      '#f37e4b',
      '#f88a4d',
      '#fa994e',
      '#fba952',
      '#fcbb58',
      '#f4d166',
      '#cec85e',
      '#b6c35a',
      '#9fbe5f',
      '#89b761',
      '#72b065',
      '#5fa866',
      '#4f9f63',
      '#459559',
      '#398a50',
      '#2e7f47',
      '#22763f',
    ],
  },
  sunrise_sunset_diverging_10_0: {
    label: 'Sunrise-Sunset Diverging',
    colors: [
      '#33608c',
      '#526598',
      '#7567a2',
      '#9768a5',
      '#b669a1',
      '#d16c98',
      '#e7718a',
      '#f67c7c',
      '#ff8974',
      '#f6ba57',
      '#ee9b47',
      '#ee8a43',
      '#ed7846',
      '#e96749',
      '#df5a47',
      '#d54c45',
      '#cb3f42',
      '#c12e3f',
      '#b81840',
    ],
  },
  orange_blue_white_diverging_10_0: {
    label: 'Orange-Blue-White Diverging',
    colors: [
      '#9e3d22',
      '#b24723',
      '#c55123',
      '#d85d21',
      '#e96b21',
      '#f17e29',
      '#f79236',
      '#fba749',
      '#febb65',
      '#ffcd93',
      '#ffdfc0',
      '#ffffff',
      '#d2ebfa',
      '#bbddf1',
      '#a5cfe7',
      '#8dc1df',
      '#7cb2d6',
      '#6da3cc',
      '#5f94c1',
      '#5386b3',
      '#4577a7',
      '#366a9b',
      '#2b5c8a',
    ],
  },
  red_green_white_diverging_10_0: {
    label: 'Red-Green-White Diverging',
    colors: [
      '#ae123a',
      '#c41e3c',
      '#d8303f',
      '#e84646',
      '#f16051',
      '#f77963',
      '#fa9079',
      '#fda695',
      '#ffbab0',
      '#fed1cc',
      '#fbe6e5',
      '#ffffff',
      '#daefd9',
      '#bce5b7',
      '#a1da93',
      '#89cd7b',
      '#79bf6c',
      '#6ab15e',
      '#59a354',
      '#489450',
      '#378747',
      '#29783e',
      '#24693d',
    ],
  },
  green_blue_white_diverging_10_0: {
    label: 'Green-Blue-White Diverging',
    colors: [
      '#24693d',
      '#29783e',
      '#368646',
      '#46934e',
      '#59a153',
      '#69b05d',
      '#77be6b',
      '#88cd79',
      '#9dda8e',
      '#b8e5b1',
      '#d5efd4',
      '#ffffff',
      '#cee8f3',
      '#b8daea',
      '#a3cbe1',
      '#8ebcdb',
      '#7cadd2',
      '#6c9ec6',
      '#5e8fb9',
      '#5081ad',
      '#4472a0',
      '#386591',
      '#2a5783',
    ],
  },
  red_blue_white_diverging_10_0: {
    label: 'Red-Blue-White Diverging',
    colors: [
      '#a90c38',
      '#c01a3b',
      '#d52c3e',
      '#e54245',
      '#f05c4f',
      '#f67660',
      '#fb8d78',
      '#fea391',
      '#ffbaae',
      '#ffd0cb',
      '#fbe6e5',
      '#ffffff',
      '#d2ebfa',
      '#bdddf0',
      '#a8cde6',
      '#93c0df',
      '#81b1d5',
      '#70a2c8',
      '#6192bc',
      '#5484b1',
      '#4776a3',
      '#3a6795',
      '#2e5a87',
    ],
  },
  red_black_white_diverging_10_0: {
    label: 'Red-Black-White Diverging',
    colors: [
      '#ae123a',
      '#c51d3c',
      '#d9303f',
      '#e84646',
      '#f16051',
      '#f77964',
      '#fb8f78',
      '#fda694',
      '#ffbab0',
      '#fed1cc',
      '#fbe6e5',
      '#ffffff',
      '#ebebeb',
      '#dadada',
      '#c9caca',
      '#b7bbba',
      '#a6acac',
      '#949c9e',
      '#838d91',
      '#727e86',
      '#646f79',
      '#56606b',
      '#49525e',
    ],
  },
} as const;

const RAMP_RANGE_ATTRIBUTES = ['min', 'max', 'center', 'num-steps', 'symmetric'];

export type ColorPaletteId = keyof typeof COLOR_PALETTES;

export type NumberFormatSetting = Omit<z.infer<typeof numberFormatSchema>, 'field'>;

export type NumberFormatPart = 'kind' | 'decimals' | 'displayUnits' | 'currencySymbol';

export type FormatControlTarget = {
  property: 'showLabels' | 'numberFormat' | 'memberColors' | 'colorPalette' | 'markColor' | 'font';
  field?: string;
  part?: NumberFormatPart;
  member?: string;
  element?: FontElement;
};

export type FormatControlField = {
  id: string;
  label: string;
  note?: string;
};

export type FormatControlBase = {
  id: string;
  textKey: string;
  label: string;
  field?: FormatControlField;
  note?: string;
  target: FormatControlTarget;
};

export type ToggleFormatControl = FormatControlBase & {
  kind: 'toggle';
  value: boolean;
  onLabel: string;
  offLabel: string;
};

export type ChoiceFormatControl = FormatControlBase & {
  kind: 'choice';
  value: string | null;
  options: Array<{ value: string; label: string }>;
};

export type SliderFormatControl = FormatControlBase & {
  kind: 'slider';
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
};

export type RangeFormatControl = FormatControlBase & {
  kind: 'range';
  value: [number, number];
  min: number;
  max: number;
  step: number;
  unit?: string;
};

export type ColorFormatControl = FormatControlBase & {
  kind: 'color';
  value: string | null;
};

export type ContinuousColorsControl = FormatControlBase & {
  kind: 'continuousColors';
  /** `palette` is null when the current colors match no listed palette. */
  value: { palette: ColorPaletteId | null; reversed: boolean };
  palettes: Array<{ id: ColorPaletteId; label: string; colors: string[] }>;
};

export type FormatControl =
  | ToggleFormatControl
  | ChoiceFormatControl
  | SliderFormatControl
  | RangeFormatControl
  | ColorFormatControl
  | ContinuousColorsControl
  | FontFormatControl;

export type OfferedFormatControl = DistributiveOmit<FormatControl, 'target'>;

export type FineTuneControls = {
  showLabels?: ToggleFormatControl;
  continuousColors?: ContinuousColorsControl;
  markColor?: ColorFormatControl;
  numberFormats: ChoiceFormatControl[];
};

const NUMBER_FORMAT_KIND_OPTIONS = [
  { value: 'number', label: 'Number' },
  { value: 'currency', label: 'Currency' },
  { value: 'percentage', label: 'Percentage' },
];
const DECIMALS_OPTIONS = ['0', '1', '2'].map((value) => ({ value, label: value }));
const DISPLAY_UNITS_OPTIONS = [
  { value: 'none', label: 'None' },
  { value: 'thousands', label: 'Thousands (K)' },
  { value: 'millions', label: 'Millions (M)' },
  { value: 'billions', label: 'Billions (B)' },
];
const CURRENCY_SYMBOL_OPTIONS = currencySymbolSchema.options.map((value) => ({
  value,
  label: value,
}));

export function readFineTuneControls(worksheetXml: string): FineTuneControls {
  const pane = firstElementBounds(worksheetXml, 'pane');
  const showLabels: ToggleFormatControl | undefined =
    pane === undefined
      ? undefined
      : {
          id: 'showLabels',
          kind: 'toggle',
          textKey: 'showLabels',
          label: 'Show mark labels',
          target: { property: 'showLabels' },
          value:
            readStyleFormat(
              worksheetXml.slice(pane.start, pane.end),
              'mark',
              'mark-labels-show',
            ) === 'true',
          onLabel: 'Show',
          offLabel: 'Hide',
        };

  const panesStart = worksheetXml.search(/<panes\b/);
  const tableScope = panesStart === -1 ? worksheetXml : worksheetXml.slice(0, panesStart);
  const measures = [
    ...listFields(worksheetXml).map(({ column }) => column),
    ...measureValuesMembers(worksheetXml),
  ]
    .filter((column, index, columns) => columns.indexOf(column) === index)
    .filter(
      (column) =>
        parseCanonicalColumnRef(column)?.pivot === 'qk' &&
        numberFormatElements(worksheetXml, column).length > 0,
    );

  const numberFormats = measures.flatMap((column) => {
    const raw =
      readStyleFormat(tableScope, 'label', 'text-format', column) ??
      readStyleFormat(tableScope, 'cell', 'text-format', column);
    return numberFormatControls(
      column,
      raw,
      raw === undefined ? undefined : parseNumberFormat(raw),
    );
  });
  const continuousColors = readContinuousColorsControl(worksheetXml, tableScope);
  const markColor = readMarkColorControl(worksheetXml);
  return {
    ...(showLabels === undefined ? {} : { showLabels }),
    ...(continuousColors === undefined ? {} : { continuousColors }),
    ...(markColor === undefined ? {} : { markColor }),
    numberFormats,
  };
}

function numberFormatControls(
  column: string,
  raw: string | undefined,
  setting: NumberFormatSetting | undefined,
): ChoiceFormatControl[] {
  const field = formatControlField(column);
  const control = (
    part: NumberFormatPart,
    label: string,
    value: string | null,
    options: ChoiceFormatControl['options'],
  ): ChoiceFormatControl => ({
    id: `numberFormat:${column}:${part}`,
    kind: 'choice',
    textKey: `numberFormat_${part}`,
    label,
    field,
    target: { property: 'numberFormat', field: column, part },
    value,
    options,
  });
  return [
    {
      ...control('kind', 'Format', setting?.kind ?? null, NUMBER_FORMAT_KIND_OPTIONS),
      ...(raw !== undefined && setting === undefined
        ? { note: 'Custom format. Changing it replaces the custom format.' }
        : {}),
    },
    control(
      'decimals',
      'Decimal places',
      setting === undefined ? null : String(setting.decimals ?? 0),
      DECIMALS_OPTIONS,
    ),
    ...(setting?.kind === 'percentage'
      ? []
      : [
          control(
            'displayUnits',
            'Display units',
            setting?.displayUnits ?? null,
            DISPLAY_UNITS_OPTIONS,
          ),
        ]),
    ...(setting?.kind === 'currency'
      ? [
          control(
            'currencySymbol',
            'Currency symbol',
            setting.currencySymbol ?? null,
            CURRENCY_SYMBOL_OPTIONS,
          ),
        ]
      : []),
  ];
}

function readMarkColorControl(worksheetXml: string): ColorFormatControl | undefined {
  if (colorEncodingColumn(worksheetXml) !== undefined) return undefined;
  const panes = [...worksheetXml.matchAll(PANE_PATTERN)];
  if (panes.length === 0) return undefined;
  const current = panes
    .map(([pane]) => readStyleFormat(pane, 'mark', 'mark-color'))
    .find((value) => value !== undefined);
  return {
    id: 'markColor',
    kind: 'color',
    textKey: 'markColor',
    label: 'Mark color',
    target: { property: 'markColor' },
    value: current?.toLowerCase() ?? null,
  };
}

function colorEncodingColumn(worksheetXml: string): string | undefined {
  return [...worksheetXml.matchAll(/<color\b[^>]*>/g)]
    .map(([tag]) => readXmlAttribute(tag, 'column'))
    .find((value) => value !== undefined);
}

function continuousColorColumn(worksheetXml: string): string | undefined {
  const column = colorEncodingColumn(worksheetXml);
  return column !== undefined &&
    (parseCanonicalColumnRef(column)?.pivot === 'qk' || isMeasureValues(column))
    ? column
    : undefined;
}

function formatControlField(column: string): FormatControlField {
  return {
    id: column,
    label: isMeasureValues(column)
      ? 'Measure Values'
      : (parseCanonicalColumnRef(column)?.localFieldName ?? column),
  };
}

function readContinuousColorsControl(
  worksheetXml: string,
  tableScope: string,
): ContinuousColorsControl | undefined {
  const column = continuousColorColumn(worksheetXml);
  if (column === undefined) return undefined;
  const tag = colorEncodingTag(tableScope, column);
  const palette = readXmlAttribute(tag, 'palette');
  const builtIn =
    readXmlAttribute(tag, 'type') === 'interpolated' &&
    palette !== undefined &&
    palette in COLOR_PALETTES
      ? (palette as ColorPaletteId)
      : null;
  const palettes = Object.entries(COLOR_PALETTES) as Array<
    [ColorPaletteId, (typeof COLOR_PALETTES)[ColorPaletteId]]
  >;
  return {
    id: `continuousColors:${column}`,
    kind: 'continuousColors',
    textKey: 'colorPalette',
    label: 'Color palette',
    field: formatControlField(column),
    target: { property: 'colorPalette', field: column },
    value: {
      palette: builtIn,
      reversed: builtIn !== null && readXmlAttribute(tag, 'reverse') === 'true',
    },
    palettes: palettes.map(([id, palette]) => ({
      id,
      label: palette.label,
      colors: [...palette.colors],
    })),
  };
}

function colorEncodingPattern(column: string): RegExp {
  return new RegExp(
    `<encoding\\b(?=[^>]*\\battr=(['"])color\\1)(?=[^>]*\\bfield=(['"])${escapeRegExp(escapeAttribute(column))}\\2)[^>]*?(?:\\/>|>[\\s\\S]*?<\\/encoding>)`,
  );
}

function colorEncodingTag(tableScope: string, column: string): string {
  const encoding = colorEncodingPattern(column).exec(tableScope)?.[0] ?? '';
  return /<encoding\b[^>]*>/.exec(encoding)?.[0] ?? '';
}

function colorEncodingEntry(
  xml: string,
  column: string,
  { palette, reversed }: ColorPalette,
): StyleEntry {
  const panesStart = xml.search(/<panes\b/);
  const existing = colorEncodingTag(panesStart === -1 ? xml : xml.slice(0, panesStart), column);
  const range = RAMP_RANGE_ATTRIBUTES.flatMap((name) => {
    const value = readXmlAttribute(existing, name);
    return value === undefined ? [] : [` ${name}='${escapeAttribute(value)}'`];
  }).join('');
  return {
    pattern: colorEncodingPattern(column),
    rendered:
      `<encoding attr='color' field='${escapeAttribute(column)}'${range} palette='${palette}'` +
      `${reversed ? " reverse='true'" : ''} type='interpolated' />`,
  };
}

export function readStyleFormat(
  styleOwnerXml: string,
  element: string,
  attr: string,
  field?: string,
): string | undefined {
  const rules = styleOwnerXml.matchAll(
    new RegExp(
      `<style-rule\\b[^>]*element=(['"])${escapeRegExp(element)}\\1[^>]*>[\\s\\S]*?<\\/style-rule>`,
      'g',
    ),
  );
  for (const [rule] of rules) {
    for (const [tag] of rule.matchAll(/<format\b[^>]*\/?\s*>/g)) {
      if (readXmlAttribute(tag, 'attr') !== attr) continue;
      if (readXmlAttribute(tag, 'field') !== field) continue;
      return readXmlAttribute(tag, 'value');
    }
  }
  return undefined;
}

function parseNumberFormat(value: string): NumberFormatSetting | undefined {
  const percentage = /^p0(?:\.(0{1,2}))?%$/.exec(value);
  if (percentage) return { kind: 'percentage', decimals: percentage[1]?.length ?? 0 };

  const match =
    /^(n|c"([$€£¥])")#,##0(,{0,3})(?:\.(0{1,2}))?([KMB]?);-(?:"\2")?#,##0\3(?:\.\4)?\5$/.exec(
      value,
    );
  if (!match) return undefined;
  const [, prefix, currencySymbol, scale, decimalZeros, suffix] = match;
  const displayUnits = (
    { '': 'none', ',K': 'thousands', ',,M': 'millions', ',,,B': 'billions' } as const
  )[`${scale}${suffix}` as '' | ',K' | ',,M' | ',,,B'];
  if (displayUnits === undefined) return undefined;
  const decimals = decimalZeros?.length ?? 0;
  if (prefix === 'n') return { kind: 'number', decimals, displayUnits };
  return {
    kind: 'currency',
    decimals,
    displayUnits,
    currencySymbol: currencySymbol as NumberFormatSetting['currencySymbol'],
  };
}

export type ColorPalette = { palette: ColorPaletteId; reversed: boolean };

export function setColorPalette(
  worksheetXml: string,
  palette: ColorPalette,
): FormatWorksheetDocumentResult {
  const column = continuousColorColumn(worksheetXml);
  if (column === undefined) {
    return { ok: false, message: 'The worksheet has no continuous field on Color.' };
  }
  return {
    ok: true,
    xml: upsertTableStyleEntry(
      worksheetXml,
      'mark',
      colorEncodingEntry(worksheetXml, column, palette),
    ),
  };
}

export function setMarkColor(worksheetXml: string, color: string): FormatWorksheetDocumentResult {
  if (colorEncodingColumn(worksheetXml) !== undefined) {
    return {
      ok: false,
      message: 'The worksheet has a field on Color, so a single mark color does not apply.',
    };
  }
  if (worksheetXml.search(PANE_PATTERN) === -1) {
    return { ok: false, message: 'The worksheet has no pane to format.' };
  }
  const entry = formatEntry({ attr: 'mark-color', value: color.toLowerCase() });
  return {
    ok: true,
    xml: worksheetXml.replace(PANE_PATTERN, (paneXml) => upsertStyleEntry(paneXml, 'mark', entry)),
  };
}
