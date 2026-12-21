import { type FormatControlBase, readStyleFormat } from './fineTuneControls.js';
import {
  escapeAttribute,
  escapeRegExp,
  formatEntry,
  type FormatWorksheetDocumentResult,
  PANE_PATTERN,
  upsertStyleEntry,
  upsertTableStyleEntry,
} from './formatWorksheets.js';

export type FontElement = 'worksheet' | 'title' | 'axis-title' | 'label' | 'datalabel' | 'tooltip';

export type FontValue = {
  family: string | null;
  size: number | null;
  bold: boolean | null;
  italic: boolean | null;
  color: string | null;
};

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

const RUN_FONT_ATTRIBUTE = /<run\b[^>]*\b(?:fontname|fontsize|fontcolor|bold|italic)\s*=/;

type FontText = {
  element: FontElement;
  textKey: string;
  label: string;
  applies: (worksheetXml: string) => boolean;
};

const FONT_TEXTS: FontText[] = [
  { element: 'worksheet', textKey: 'font_worksheet', label: 'Worksheet font', applies: () => true },
  {
    element: 'title',
    textKey: 'font_title',
    label: 'Title font',
    applies: (xml) => !hasRunFonts(xml, /<title>[\s\S]*?<\/title>/g),
  },
  {
    element: 'axis-title',
    textKey: 'font_axisTitle',
    label: 'Axis title font',
    applies: (xml) => /<(rows|cols)>[^<]*(?::qk\]|\[Multiple Values\])/.test(xml),
  },
  {
    element: 'label',
    textKey: 'font_label',
    label: 'Header and axis label font',
    applies: () => true,
  },
  {
    element: 'datalabel',
    textKey: 'font_datalabel',
    label: 'Mark label font',
    applies: (xml) =>
      xml.search(PANE_PATTERN) !== -1 &&
      !hasRunFonts(xml, /<customized-label\b[\s\S]*?<\/customized-label>/g),
  },
  {
    element: 'tooltip',
    textKey: 'font_tooltip',
    label: 'Tooltip font',
    applies: (xml) => !hasRunFonts(xml, /<customized-tooltip\b[\s\S]*?<\/customized-tooltip>/g),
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
  const tableScope = beforePanes(worksheetXml);
  const panes = [...worksheetXml.matchAll(PANE_PATTERN)].map(([pane]) => pane);
  return FONT_TEXTS.filter(({ applies }) => applies(worksheetXml)).map(
    ({ element, textKey, label }) => {
      const read = (attr: string): string | undefined =>
        element === 'datalabel'
          ? panes
              .map((pane) => readStyleFormat(pane, element, attr))
              .find((raw) => raw !== undefined)
          : readStyleFormat(tableScope, element, attr);
      const value = Object.fromEntries(
        FONT_ATTRIBUTES.map(({ key, attr, read: parse }) => {
          const raw = read(attr);
          return [key, raw === undefined ? null : parse(raw)];
        }),
      ) as FontValue;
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
    return { ok: false, message: 'The worksheet has no pane to format.' };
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
