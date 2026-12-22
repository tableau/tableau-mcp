import { type FormatControlBase } from './fineTuneControls.js';
import {
  escapeAttribute,
  escapeRegExp,
  formatEntry,
  type FormatWorksheetDocumentResult,
  PANE_PATTERN,
  readStyleFormat,
  upsertStyleEntry,
  upsertTableStyleEntry,
} from './styleXml.js';

export const FONT_ELEMENTS = [
  'worksheet',
  'title',
  'axis-title',
  'label',
  'datalabel',
  'tooltip',
] as const;

export type FontElement = (typeof FONT_ELEMENTS)[number];

export type FontValue = {
  family: string | null;
  size: number | null;
  bold: boolean | null;
  italic: boolean | null;
  color: string | null;
};

export type FontFormat = { element: FontElement } & Partial<FontValue>;

export type FontFormatControl = FormatControlBase & {
  kind: 'font';
  value: FontValue;
  suggestedFamilies: string[];
  sizes: number[];
};

const TABLEAU_FONTS = [
  'Tableau Light',
  'Tableau Book',
  'Tableau Regular',
  'Tableau Medium',
  'Tableau Semibold',
  'Tableau Bold',
];

const FONT_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36];

const NO_PANE = 'The worksheet has no pane to format.';

const RUN_FONT_ATTRIBUTE = /<run\b[^>]*\b(?:fontname|fontsize|fontcolor|bold|italic)\s*=/;

type FontText = {
  element: FontElement;
  textKey: string;
  label: string;
  unavailable: (worksheetXml: string) => string | undefined;
};

const FONT_TEXTS: FontText[] = [
  {
    element: 'worksheet',
    textKey: 'font_worksheet',
    label: 'Worksheet font',
    unavailable: () => undefined,
  },
  {
    element: 'title',
    textKey: 'font_title',
    label: 'Title font',
    unavailable: (xml) =>
      hasRunFonts(xml, /<title>[\s\S]*?<\/title>/g)
        ? 'The worksheet title sets its font run by run.'
        : undefined,
  },
  {
    element: 'axis-title',
    textKey: 'font_axisTitle',
    label: 'Axis title font',
    unavailable: (xml) =>
      /<(rows|cols)>[^<]*(?::qk\]|\[Multiple Values\])/.test(xml)
        ? undefined
        : 'The worksheet has no continuous axis.',
  },
  {
    element: 'label',
    textKey: 'font_label',
    label: 'Header and axis label font',
    unavailable: () => undefined,
  },
  {
    element: 'datalabel',
    textKey: 'font_datalabel',
    label: 'Mark label font',
    unavailable: (xml) => {
      if (xml.search(PANE_PATTERN) === -1) return NO_PANE;
      return hasRunFonts(xml, /<customized-label\b[\s\S]*?<\/customized-label>/g)
        ? 'The worksheet mark labels set their font run by run.'
        : undefined;
    },
  },
  {
    element: 'tooltip',
    textKey: 'font_tooltip',
    label: 'Tooltip font',
    unavailable: (xml) =>
      hasRunFonts(xml, /<customized-tooltip\b[\s\S]*?<\/customized-tooltip>/g)
        ? 'The worksheet tooltip sets its font run by run.'
        : undefined,
  },
];

type FontAttribute = {
  [K in keyof FontValue]: {
    key: K;
    attr: string;
    read: (raw: string) => FontValue[K];
    render: (value: NonNullable<FontValue[K]>) => string;
  };
}[keyof FontValue];

const FONT_ATTRIBUTES: FontAttribute[] = [
  { key: 'family', attr: 'font-family', read: (raw) => raw, render: escapeAttribute },
  {
    key: 'size',
    attr: 'font-size',
    read: (raw) => (Number.isFinite(Number(raw)) ? Number(raw) : null),
    render: String,
  },
  {
    key: 'bold',
    attr: 'font-weight',
    read: (raw) => raw === 'bold',
    render: (bold) => (bold ? 'bold' : 'normal'),
  },
  {
    key: 'italic',
    attr: 'font-style',
    read: (raw) => raw === 'italic',
    render: (italic) => (italic ? 'italic' : 'normal'),
  },
  { key: 'color', attr: 'color', read: (raw) => raw.toLowerCase(), render: (color) => color },
];

export function readFontControls(worksheetXml: string): FontFormatControl[] {
  return FONT_TEXTS.filter(({ unavailable }) => unavailable(worksheetXml) === undefined).map(
    ({ element, textKey, label }) => {
      const value = readFontValue(worksheetXml, element);
      return {
        id: `font:${element}`,
        kind: 'font',
        textKey,
        label,
        target: { property: 'font', element },
        value,
        suggestedFamilies: withCurrent(TABLEAU_FONTS, value.family),
        sizes: withCurrent(FONT_SIZES, value.size).sort((a, b) => a - b),
      };
    },
  );
}

export function formatFont(
  worksheetXml: string,
  { element, ...parts }: FontFormat,
): FormatWorksheetDocumentResult {
  const unavailable = FONT_TEXTS.find((text) => text.element === element)?.unavailable(
    worksheetXml,
  );
  if (unavailable !== undefined) return { ok: false, message: unavailable };
  const from = readFontValue(worksheetXml, element);
  const requested = Object.fromEntries(
    Object.entries(parts).filter(([, value]) => value !== undefined),
  );
  return setFont(worksheetXml, element, from, { ...from, ...requested });
}

export function setFont(
  worksheetXml: string,
  element: FontElement,
  from: FontValue,
  to: FontValue,
): FormatWorksheetDocumentResult {
  const changed = FONT_ATTRIBUTES.filter(({ key }) => from[key] !== to[key]).map((attribute) => ({
    attr: attribute.attr,
    value: renderFontValue(attribute, to),
  }));
  if (element !== 'datalabel') {
    return {
      ok: true,
      xml: changed.reduce(
        (xml, { attr, value }) =>
          value === undefined
            ? withinTableScope(xml, (scope) => removeStyleFormat(scope, element, attr))
            : upsertTableStyleEntry(xml, element, formatEntry({ attr, value })),
        worksheetXml,
      ),
    };
  }
  if (worksheetXml.search(PANE_PATTERN) === -1) {
    return { ok: false, message: NO_PANE };
  }
  return {
    ok: true,
    xml: worksheetXml.replace(PANE_PATTERN, (paneXml) =>
      changed.reduce(
        (pane, { attr, value }) =>
          value === undefined
            ? removeStyleFormat(pane, element, attr)
            : upsertStyleEntry(pane, element, formatEntry({ attr, value })),
        paneXml,
      ),
    ),
  };
}

function readFontValue(worksheetXml: string, element: FontElement): FontValue {
  const read = (attr: string): string | undefined =>
    element === 'datalabel'
      ? [...worksheetXml.matchAll(PANE_PATTERN)]
          .map(([pane]) => readStyleFormat(pane, element, attr))
          .find((raw) => raw !== undefined)
      : readStyleFormat(beforePanes(worksheetXml), element, attr);
  return Object.fromEntries(
    FONT_ATTRIBUTES.map(({ key, attr, read: parse }) => {
      const raw = read(attr);
      return [key, raw === undefined ? null : parse(raw)];
    }),
  ) as FontValue;
}

function renderFontValue(attribute: FontAttribute, to: FontValue): string | undefined {
  const value = to[attribute.key];
  if (value === null) return undefined;
  return (attribute.render as (raw: typeof value) => string)(value);
}

function hasRunFonts(worksheetXml: string, owner: RegExp): boolean {
  return [...worksheetXml.matchAll(owner)].some(([block]) => RUN_FONT_ATTRIBUTE.test(block));
}

function withCurrent<T>(listed: T[], current: T | null): T[] {
  return current === null || listed.includes(current) ? [...listed] : [...listed, current];
}

function beforePanes(worksheetXml: string): string {
  const panesStart = worksheetXml.search(/<panes\b/);
  return panesStart === -1 ? worksheetXml : worksheetXml.slice(0, panesStart);
}

function withinTableScope(worksheetXml: string, edit: (scope: string) => string): string {
  const scope = beforePanes(worksheetXml);
  return edit(scope) + worksheetXml.slice(scope.length);
}

function removeStyleFormat(styleOwnerXml: string, element: string, attr: string): string {
  const { pattern } = formatEntry({ attr, value: '' });
  return styleOwnerXml.replace(
    new RegExp(
      `<style-rule\\b[^>]*element=(['"])${escapeRegExp(element)}\\1[^>]*>[\\s\\S]*?<\\/style-rule>`,
      'g',
    ),
    (rule) => {
      const kept = rule.replace(pattern, '');
      return /<style-rule\b[^>]*>\s*<\/style-rule>/.test(kept) ? '' : kept;
    },
  );
}
