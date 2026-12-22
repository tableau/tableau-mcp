import { Ok } from 'ts-results-es';

import {
  READBACK_POLL_INTERVAL_MS,
  READBACK_POLL_MAX_ATTEMPTS,
} from '../../../../desktop/wrappers/pollReadback.js';
import invariant from '../../../../utils/invariant.js';
import { type FontValue, formatFont, readFontControls, setFont } from './fontControls.js';
import { applyWorksheetEdits } from './formatWorksheets.js';

const UNSET: FontValue = { family: null, size: null, bold: null, italic: null, color: null };

function worksheet({
  tableStyle = '',
  paneStyle = '',
  panes = 1,
  rows = '[ds].[none:Category:nk]',
  extra = '',
}: {
  tableStyle?: string;
  paneStyle?: string;
  panes?: number;
  rows?: string;
  extra?: string;
} = {}): string {
  const pane = `<pane>${paneStyle ? `<style>${paneStyle}</style>` : ''}<mark class='Bar'/></pane>`;
  return `<worksheet name='Sales'>${extra}<table><view/><style>${tableStyle}</style><panes>${pane.repeat(panes)}</panes><rows>${rows}</rows><cols>[ds].[sum:Sales:qk]</cols></table></worksheet>`;
}

function font(xml: string, element: string): FontValue | undefined {
  return readFontControls(xml).find(({ id }) => id === `font:${element}`)?.value;
}

describe('readFontControls', () => {
  it('offers every element unset on a plain worksheet with a continuous axis', () => {
    const controls = readFontControls(worksheet());

    expect(controls.map(({ id }) => id)).toEqual([
      'font:worksheet',
      'font:title',
      'font:axis-title',
      'font:label',
      'font:datalabel',
      'font:tooltip',
    ]);
    expect(controls.every(({ value }) => JSON.stringify(value) === JSON.stringify(UNSET))).toBe(
      true,
    );
  });

  it('reads the table-scope font of an element', () => {
    const xml = worksheet({
      tableStyle:
        "<style-rule element='title'><format attr='font-family' value='Tableau Bold'/><format attr='font-size' value='18'/><format attr='font-weight' value='bold'/><format attr='font-style' value='normal'/><format attr='color' value='#1F77B4'/></style-rule>",
    });

    expect(font(xml, 'title')).toEqual({
      family: 'Tableau Bold',
      size: 18,
      bold: true,
      italic: false,
      color: '#1f77b4',
    });
  });

  it('ignores a font formatted for one field', () => {
    const xml = worksheet({
      tableStyle:
        "<style-rule element='label'><format attr='font-size' field='[ds].[sum:Sales:qk]' value='14'/></style-rule>",
    });

    expect(font(xml, 'label')).toEqual(UNSET);
  });

  it('reads the mark label font from the first pane that has one', () => {
    const xml = worksheet({
      paneStyle:
        "<style-rule element='datalabel'><format attr='font-size' value='12'/></style-rule>",
    });

    expect(font(xml, 'datalabel')?.size).toBe(12);
  });

  it('adds an unlisted current family and size to the offered lists', () => {
    const xml = worksheet({
      tableStyle:
        "<style-rule element='worksheet'><format attr='font-family' value='Georgia'/><format attr='font-size' value='13'/></style-rule>",
    });
    const control = readFontControls(xml).find(({ id }) => id === 'font:worksheet');

    expect(control?.suggestedFamilies.at(-1)).toBe('Georgia');
    expect(control?.sizes).toEqual([8, 9, 10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 36]);
  });

  it('omits the axis title font when no shelf has a continuous field', () => {
    const xml = worksheet().replace('[ds].[sum:Sales:qk]', '[ds].[none:Region:nk]');

    expect(font(xml, 'axis-title')).toBeUndefined();
  });

  it('omits the mark label font when the worksheet has no pane', () => {
    const xml = worksheet({ panes: 0 });

    expect(font(xml, 'datalabel')).toBeUndefined();
  });

  it.each([
    [
      'title',
      "<layout-options><title><formatted-text><run fontsize='20'>Sales</run></formatted-text></title></layout-options>",
    ],
    [
      'datalabel',
      "<customized-label><formatted-text><run bold='true'>&lt;Sales&gt;</run></formatted-text></customized-label>",
    ],
    [
      'tooltip',
      "<customized-tooltip><formatted-text><run fontcolor='#ff0000'>x</run></formatted-text></customized-tooltip>",
    ],
  ])('omits the %s font when its text sets fonts run by run', (element, extra) => {
    expect(font(worksheet({ extra }), element)).toBeUndefined();
  });

  it('keeps the title font when the title text has no font runs', () => {
    const extra =
      '<layout-options><title><formatted-text><run>Sales</run></formatted-text></title></layout-options>';

    expect(font(worksheet({ extra }), 'title')).toEqual(UNSET);
  });
});

describe('setFont', () => {
  it('writes only the changed attributes into the table style', () => {
    const result = setFont(worksheet(), 'title', UNSET, { ...UNSET, size: 18, bold: true });

    invariant(result.ok);
    expect(font(result.xml, 'title')).toEqual({ ...UNSET, size: 18, bold: true });
    expect(result.xml).not.toContain("attr='font-family'");
  });

  it('writes a mark label font into every pane', () => {
    const result = setFont(worksheet({ panes: 2 }), 'datalabel', UNSET, {
      ...UNSET,
      color: '#333333',
    });

    invariant(result.ok);
    expect(result.xml.match(/<format attr='color' value='#333333'\/>/g)).toHaveLength(2);
  });

  it('removes an unset attribute and an emptied rule', () => {
    const xml = worksheet({
      tableStyle:
        "<style-rule element='tooltip'><format attr='font-style' value='italic'/></style-rule>",
    });
    const result = setFont(xml, 'tooltip', { ...UNSET, italic: true }, UNSET);

    invariant(result.ok);
    expect(result.xml).not.toContain("element='tooltip'");
  });

  it('keeps the field formats of an element when changing its font', () => {
    const fieldFormat = "<format attr='font-size' field='[ds].[sum:Sales:qk]' value='14'/>";
    const xml = worksheet({
      tableStyle: `<style-rule element='label'>${fieldFormat}</style-rule>`,
    });
    const result = setFont(xml, 'label', UNSET, { ...UNSET, size: 10 });

    invariant(result.ok);
    expect(result.xml).toContain(fieldFormat);
    expect(font(result.xml, 'label')?.size).toBe(10);
  });

  it('escapes a family name', () => {
    const result = setFont(worksheet(), 'worksheet', UNSET, { ...UNSET, family: "O'Neil Sans" });

    invariant(result.ok);
    expect(font(result.xml, 'worksheet')?.family).toBe("O'Neil Sans");
  });
});

describe('formatFont', () => {
  it('changes only the requested parts and keeps the rest', () => {
    const xml = worksheet({
      tableStyle:
        "<style-rule element='title'><format attr='font-family' value='Georgia'/><format attr='font-size' value='12'/></style-rule>",
    });
    const result = formatFont(xml, { element: 'title', size: 18, bold: true });

    invariant(result.ok);
    expect(font(result.xml, 'title')).toEqual({
      ...UNSET,
      family: 'Georgia',
      size: 18,
      bold: true,
    });
  });

  it('resets a part set to null', () => {
    const xml = worksheet({
      tableStyle:
        "<style-rule element='tooltip'><format attr='font-style' value='italic'/></style-rule>",
    });
    const result = formatFont(xml, { element: 'tooltip', italic: null });

    invariant(result.ok);
    expect(font(result.xml, 'tooltip')).toEqual(UNSET);
  });

  it('writes a mark label font into every pane', () => {
    const result = formatFont(worksheet({ panes: 2 }), { element: 'datalabel', color: '#333333' });

    invariant(result.ok);
    expect(result.xml.match(/<format attr='color' value='#333333'\/>/g)).toHaveLength(2);
  });

  it.each([
    ['datalabel', worksheet({ panes: 0 }), 'The worksheet has no pane to format.'],
    [
      'axis-title',
      worksheet().replace('[ds].[sum:Sales:qk]', '[ds].[none:Region:nk]'),
      'The worksheet has no continuous axis.',
    ],
    [
      'title',
      worksheet({
        extra:
          "<layout-options><title><formatted-text><run fontsize='20'>Sales</run></formatted-text></title></layout-options>",
      }),
      'The worksheet title sets its font run by run.',
    ],
  ] as const)('refuses the %s font when the worksheet cannot take it', (element, xml, message) => {
    expect(formatFont(xml, { element, bold: true })).toEqual({ ok: false, message });
  });
});

describe('applyWorksheetEdits with fonts', () => {
  const BOLD_TOOLTIP = worksheet({
    tableStyle:
      "<style-rule element='tooltip'><format attr='font-weight' value='bold'/></style-rule>",
  });

  it('applies and verifies a font that only removes formatting', async () => {
    let current = BOLD_TOOLTIP;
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
      edits: [
        {
          worksheetId: 'worksheet-1',
          edit: (xml) => setFont(xml, 'tooltip', { ...UNSET, bold: true }, UNSET),
        },
      ],
      signal: new AbortController().signal,
    });

    expect(result.isOk()).toBe(true);
    expect(executor.applyWorksheetDocument).toHaveBeenCalledTimes(1);
    expect(current).not.toContain("attr='font-weight'");
  });

  it('rejects a removal that does not survive readback', async () => {
    vi.useFakeTimers();
    const executor = {
      listWorksheets: vi.fn(async () => Ok({ worksheets: [{ id: 'worksheet-1', name: 'Sales' }] })),
      getWorksheetDocument: vi.fn(async () => Ok({ xml: BOLD_TOOLTIP })),
      applyWorksheetDocument: vi.fn(async () => Ok({})),
    };

    const resultPromise = applyWorksheetEdits({
      executor: executor as never,
      edits: [
        {
          worksheetId: 'worksheet-1',
          edit: (xml) => setFont(xml, 'tooltip', { ...UNSET, bold: true }, UNSET),
        },
      ],
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(READBACK_POLL_INTERVAL_MS * READBACK_POLL_MAX_ATTEMPTS);
    const result = await resultPromise;
    vi.useRealTimers();

    invariant(result.isErr());
    expect(result.error.message).toContain('did not survive readback');
  });
});
