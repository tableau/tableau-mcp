import { DOMParser } from '@xmldom/xmldom';

import * as loggerModule from '../../logging/logger.js';
import * as dashboardsModule from '../metadata/dashboards.js';
import {
  DASHBOARD_SIZE_NORMALIZED_RULE_ID,
  type DashboardSize,
  dashboardSizePanelMode,
  dashboardSizeRequirement,
  isDashboardSizeNormalization,
  isDashboardSizeValid,
  normalizeDashboardSizes,
  repairDashboardSize,
} from './dashboardSize.js';

const REPORTED_SIZE =
  "<size maxwidth='1400' minheight='2400' minwidth='1400' sizing-mode='vscroll'/>";
const EVAL_SIZE = "<size minheight='800' minwidth='1000' sizing-mode='vscroll'/>";

function size(overrides: Partial<DashboardSize>): DashboardSize {
  return {
    sizingMode: 'unspecified',
    minWidth: 0,
    maxWidth: 0,
    minHeight: 0,
    maxHeight: 0,
    ...overrides,
  };
}

function dashboard(sizeXml: string, extra = '', attributes = "name='D'"): string {
  return `<dashboard ${attributes}>${sizeXml}<zones><zone id='1' name='Sheet 1'/></zones>${extra}</dashboard>`;
}

function workbook(...dashboards: string[]): string {
  return (
    "<?xml version='1.0' encoding='utf-8' ?><workbook><worksheets><worksheet name='Sheet 1'><table/></worksheet></worksheets>" +
    `<dashboards>${dashboards.join('')}</dashboards></workbook>`
  );
}

function dashboardSizeAttributes(xml: string, index = 0): Record<string, string> {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const sizes = Array.from(doc.getElementsByTagName('dashboard')).flatMap((element) =>
    Array.from(element.childNodes).filter(
      (node) => node.nodeType === 1 && node.nodeName === 'size',
    ),
  ) as unknown as Element[];
  const element = sizes[index];
  return Object.fromEntries(
    Array.from(element.attributes).map((attribute) => [attribute.name, attribute.value]),
  );
}

describe('dashboard size mirror', () => {
  it.each<[string, Partial<DashboardSize>, ReturnType<typeof dashboardSizePanelMode>, boolean]>([
    ['all zero, unspecified', {}, 'automatic', true],
    [
      'explicit automatic with bounds',
      { sizingMode: 'automatic', minWidth: 1 },
      'automatic',
      false,
    ],
    [
      'equal bounds, unspecified',
      { minWidth: 1000, maxWidth: 1000, minHeight: 800, maxHeight: 800 },
      'fixed',
      true,
    ],
    [
      'explicit fixed without heights',
      { sizingMode: 'fixed', minWidth: 10, maxWidth: 10 },
      'fixed',
      false,
    ],
    ['minimum', { minWidth: 800, minHeight: 600 }, 'minimum', true],
    ['maximum', { maxWidth: 800, maxHeight: 600 }, 'maximum', true],
    [
      'range',
      { sizingMode: 'range', minWidth: 800, maxWidth: 1200, minHeight: 600, maxHeight: 900 },
      'range',
      true,
    ],
    [
      'range with min above max',
      { sizingMode: 'range', minWidth: 1400, maxWidth: 1000, minHeight: 600, maxHeight: 900 },
      'range',
      false,
    ],
    [
      'fit width',
      { minWidth: 800, maxWidth: 1200, minHeight: 600, maxHeight: 600 },
      'fit-width',
      true,
    ],
    [
      'fit height',
      { minWidth: 800, maxWidth: 800, minHeight: 600, maxHeight: 900 },
      'fit-height',
      true,
    ],
    ['unspecified scroll height', { minHeight: 600, maxHeight: 600 }, 'scroll-height', true],
    ['vscroll', { sizingMode: 'vscroll', minHeight: 600, maxHeight: 600 }, 'scroll-height', true],
    [
      'reported vscroll tuple',
      { sizingMode: 'vscroll', minWidth: 1400, maxWidth: 1400, minHeight: 2400 },
      'scroll-height',
      false,
    ],
    [
      'eval vscroll tuple',
      { sizingMode: 'vscroll', minWidth: 1000, minHeight: 800 },
      'scroll-height',
      false,
    ],
    [
      'unspecified with a missing max height',
      { minWidth: 1400, maxWidth: 1400, minHeight: 2400 },
      'range',
      false,
    ],
    [
      'unspecified fit width with min above max',
      { minWidth: 10, maxWidth: 5, minHeight: 5, maxHeight: 5 },
      'fit-width',
      false,
    ],
    [
      'unspecified fit height with min above max',
      { minWidth: 5, maxWidth: 5, minHeight: 10, maxHeight: 5 },
      'fit-height',
      false,
    ],
    [
      'range fit width with min above max',
      { sizingMode: 'range', minWidth: 10, maxWidth: 5, minHeight: 5, maxHeight: 5 },
      'fit-width',
      false,
    ],
  ])('%s reads as %s (valid: %s)', (_label, overrides, mode, valid) => {
    expect(dashboardSizePanelMode(size(overrides))).toBe(mode);
    expect(isDashboardSizeValid(size(overrides))).toBe(valid);
  });
});

describe('dashboardSizeRequirement', () => {
  it.each<[Partial<DashboardSize>, string]>([
    [
      { minWidth: 10, maxWidth: 5, minHeight: 5, maxHeight: 5 },
      'a fit-width size needs minheight == maxheight > 0 and 0 < minwidth < maxwidth',
    ],
    [
      { minWidth: 5, maxWidth: 5, minHeight: 10, maxHeight: 5 },
      'a fit-height size needs minwidth == maxwidth > 0 and 0 < minheight < maxheight',
    ],
  ])('names the mode Desktop infers for %o', (overrides, requirement) => {
    expect(dashboardSizeRequirement(size(overrides))).toBe(requirement);
  });
});

describe('repairDashboardSize', () => {
  it.each<[string, Partial<DashboardSize>, Partial<DashboardSize>]>([
    [
      'vscroll drops widths and keeps the larger height',
      { sizingMode: 'vscroll', minWidth: 1400, maxWidth: 1400, minHeight: 2400 },
      { sizingMode: 'vscroll', minHeight: 2400, maxHeight: 2400 },
    ],
    [
      'vscroll uses max height when min height is missing',
      { sizingMode: 'vscroll', maxHeight: 600 },
      { sizingMode: 'vscroll', minHeight: 600, maxHeight: 600 },
    ],
    [
      'vscroll uses the larger of two unequal heights',
      { sizingMode: 'vscroll', minHeight: 500, maxHeight: 900 },
      { sizingMode: 'vscroll', minHeight: 900, maxHeight: 900 },
    ],
    [
      'vscroll with no height falls back to 800',
      { sizingMode: 'vscroll', minWidth: 1000 },
      { sizingMode: 'vscroll', minHeight: 800, maxHeight: 800 },
    ],
    [
      'fixed prefers max bounds',
      { sizingMode: 'fixed', minWidth: 800, maxWidth: 1200, minHeight: 600, maxHeight: 700 },
      { sizingMode: 'fixed', minWidth: 1200, maxWidth: 1200, minHeight: 700, maxHeight: 700 },
    ],
    [
      'fixed fills from min bounds',
      { sizingMode: 'fixed', minWidth: 1200, minHeight: 900 },
      { sizingMode: 'fixed', minWidth: 1200, maxWidth: 1200, minHeight: 900, maxHeight: 900 },
    ],
    [
      'fixed with no bounds falls back to 1000x800',
      { sizingMode: 'fixed' },
      { sizingMode: 'fixed', minWidth: 1000, maxWidth: 1000, minHeight: 800, maxHeight: 800 },
    ],
    [
      'automatic drops every bound',
      { sizingMode: 'automatic', minWidth: 1000, maxHeight: 800 },
      { sizingMode: 'automatic' },
    ],
    [
      'range swaps a min above its max',
      { sizingMode: 'range', minWidth: 1400, maxWidth: 1000, minHeight: 600, maxHeight: 900 },
      { sizingMode: 'range', minWidth: 1000, maxWidth: 1400, minHeight: 600, maxHeight: 900 },
    ],
    [
      'range fills a missing max from its min',
      { sizingMode: 'range', minWidth: 800, maxWidth: 1200, minHeight: 600 },
      { sizingMode: 'range', minWidth: 800, maxWidth: 1200, minHeight: 600, maxHeight: 600 },
    ],
    [
      'unspecified fills the reported tuple without a mode into a fixed size',
      { minWidth: 1400, maxWidth: 1400, minHeight: 2400 },
      { minWidth: 1400, maxWidth: 1400, minHeight: 2400, maxHeight: 2400 },
    ],
    [
      'unspecified falls back to fixed when no height exists',
      { maxWidth: 1000 },
      { sizingMode: 'fixed', minWidth: 1000, maxWidth: 1000, minHeight: 800, maxHeight: 800 },
    ],
    [
      'range falls back to fixed with the largest bounds',
      { sizingMode: 'range', minWidth: 900 },
      { sizingMode: 'fixed', minWidth: 900, maxWidth: 900, minHeight: 800, maxHeight: 800 },
    ],
  ])('%s', (_label, before, after) => {
    const repaired = repairDashboardSize(size(before));
    expect(repaired).toEqual(size(after));
    expect(isDashboardSizeValid(repaired!)).toBe(true);
  });

  it('leaves a valid size alone', () => {
    expect(
      repairDashboardSize(size({ sizingMode: 'vscroll', minHeight: 800, maxHeight: 800 })),
    ).toBeUndefined();
  });
});

describe('normalizeDashboardSizes', () => {
  beforeEach(() => {
    vi.spyOn(loggerModule, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('repairs the reported vscroll tuple in a workbook and explains the change', () => {
    const { xml, issues } = normalizeDashboardSizes(workbook(dashboard(REPORTED_SIZE)));

    expect(dashboardSizeAttributes(xml)).toEqual({
      minheight: '2400',
      maxheight: '2400',
      'sizing-mode': 'vscroll',
    });
    expect(issues).toEqual([
      {
        ruleId: DASHBOARD_SIZE_NORMALIZED_RULE_ID,
        severity: 'warning',
        message:
          'Dashboard "D" had an invalid size that Desktop asserts on (error 6A063CF5) when its size panel refreshes ' +
          '(sizing-mode="vscroll" needs minheight == maxheight > 0 and no width bounds (the width follows the window)). ' +
          'Changed <size minwidth="1400" maxwidth="1400" minheight="2400" sizing-mode="vscroll"/> to ' +
          '<size minheight="2400" maxheight="2400" sizing-mode="vscroll"/> before the apply.',
        xpath: '//dashboard[@name="D"]/size',
        suggestion:
          'Write <size minheight="2400" maxheight="2400" sizing-mode="vscroll"/> in later edits so the size is applied as sent.',
      },
    ]);
    expect(loggerModule.log).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'warning', logger: 'dashboardSize' }),
    );
  });

  it('repairs the eval vscroll tuple in a bare dashboard fragment', () => {
    const { xml, issues } = normalizeDashboardSizes(dashboard(EVAL_SIZE));

    expect(dashboardSizeAttributes(xml)).toEqual({
      minheight: '800',
      maxheight: '800',
      'sizing-mode': 'vscroll',
    });
    expect(issues).toHaveLength(1);
    expect(xml).toContain('<zone id="1" name="Sheet 1"/>');
  });

  it('names storyboards as storyboards', () => {
    const story = dashboard(
      "<size sizing-mode='fixed' minwidth='1016'/>",
      '',
      "name='Story 1' type-v2='storyboard'",
    );

    const { xml, issues } = normalizeDashboardSizes(workbook(story));

    expect(dashboardSizeAttributes(xml)).toEqual({
      'sizing-mode': 'fixed',
      minwidth: '1016',
      maxwidth: '1016',
      minheight: '800',
      maxheight: '800',
    });
    expect(issues[0]?.message).toMatch(/^Storyboard "Story 1" had an invalid size/);
  });

  it('removes bounds from an automatic size', () => {
    const { xml } = normalizeDashboardSizes(
      dashboard("<size sizing-mode='automatic' minwidth='1000' maxheight='800'/>"),
    );

    expect(dashboardSizeAttributes(xml)).toEqual({ 'sizing-mode': 'automatic' });
  });

  it('switches an unrepairable range to fixed', () => {
    const { xml } = normalizeDashboardSizes(dashboard("<size maxwidth='1000'/>"));

    expect(dashboardSizeAttributes(xml)).toEqual({
      maxwidth: '1000',
      'sizing-mode': 'fixed',
      minwidth: '1000',
      minheight: '800',
      maxheight: '800',
    });
  });

  it.each([
    ['vscroll', "<size minheight='800' maxheight='800' sizing-mode='vscroll'/>"],
    [
      'fixed',
      "<size minwidth='1000' maxwidth='1000' minheight='800' maxheight='800' sizing-mode='fixed'/>",
    ],
    ['automatic', "<size sizing-mode='automatic'/>"],
    [
      'range',
      "<size minwidth='800' maxwidth='1200' minheight='600' maxheight='900' sizing-mode='range'/>",
    ],
    ['minimum', "<size minwidth='800' minheight='600'/>"],
    ['no size element', ''],
  ])('returns a valid %s size byte for byte', (_label, sizeXml) => {
    const input = workbook(dashboard(sizeXml));

    const result = normalizeDashboardSizes(input);

    expect(result.xml).toBe(input);
    expect(result.issues).toEqual([]);
    expect(loggerModule.log).not.toHaveBeenCalled();
  });

  it('reports a size it cannot repair without changing it or logging a normalization', () => {
    vi.spyOn(dashboardsModule, 'createValidSize').mockReturnValue({ '@_sizing-mode': 'vscroll' });
    const input = workbook(dashboard("<size sizing-mode='vscroll'/>"));

    const { xml, issues } = normalizeDashboardSizes(input);

    expect(xml).toBe(input);
    expect(issues).toEqual([
      {
        ruleId: 'dashboard-size-valid',
        severity: 'warning',
        message: expect.stringContaining('The apply cannot repair it automatically.'),
        xpath: '//dashboard[@name="D"]/size',
      },
    ]);
    expect(issues.some(isDashboardSizeNormalization)).toBe(false);
    expect(loggerModule.log).not.toHaveBeenCalled();
  });

  it.each([
    ['a decimal bound', "<size minheight='800.5' minwidth='1000' sizing-mode='vscroll'/>"],
    ['a negative bound', "<size minheight='-1' sizing-mode='vscroll'/>"],
    ['a non-numeric bound', "<size minheight='tall' sizing-mode='vscroll'/>"],
    ['an empty bound', "<size minheight='' minwidth='1000' sizing-mode='vscroll'/>"],
  ])('leaves a size with %s untouched', (_label, sizeXml) => {
    const input = workbook(dashboard(sizeXml));

    expect(normalizeDashboardSizes(input)).toEqual({ xml: input, issues: [] });
  });

  it.each([
    ['an unknown', "<size minheight='800' minwidth='1000' sizing-mode='auto'/>"],
    ['an empty', "<size minheight='800' minwidth='1000' sizing-mode=''/>"],
    [
      'an explicit unspecified',
      "<size minheight='800' minwidth='1000' sizing-mode='unspecified'/>",
    ],
  ])('leaves a valid minimum size with %s sizing mode untouched', (_label, sizeXml) => {
    const input = workbook(dashboard(sizeXml));

    expect(normalizeDashboardSizes(input)).toEqual({ xml: input, issues: [] });
  });

  it('never touches device layout sizes', () => {
    const phone =
      "<devicelayouts><devicelayout auto-generated='true' name='Phone'><size minheight='700'/>" +
      '<zones/></devicelayout></devicelayouts>';
    const valid = workbook(
      dashboard("<size minheight='800' maxheight='800' sizing-mode='vscroll'/>", phone),
    );

    expect(normalizeDashboardSizes(valid)).toEqual({ xml: valid, issues: [] });

    const { xml, issues } = normalizeDashboardSizes(workbook(dashboard(EVAL_SIZE, phone)));
    expect(issues).toHaveLength(1);
    expect(dashboardSizeAttributes(xml)).toEqual({
      minheight: '800',
      maxheight: '800',
      'sizing-mode': 'vscroll',
    });
    expect(xml).toContain(
      '<devicelayout auto-generated="true" name="Phone"><size minheight="700"/>',
    );
  });

  it('never touches worksheet encoding sizes', () => {
    const input = workbook(dashboard(EVAL_SIZE)).replace(
      '<table/>',
      "<table><panes><pane><encodings><size column='[ds].[sum:Sales:qk]'/></encodings></pane></panes></table>",
    );

    const { xml } = normalizeDashboardSizes(input);

    expect(xml).toContain('<encodings><size column="[ds].[sum:Sales:qk]"/></encodings>');
  });

  it('repairs each dashboard independently', () => {
    const { xml, issues } = normalizeDashboardSizes(
      workbook(
        dashboard(EVAL_SIZE, '', "name='A'"),
        dashboard("<size minheight='800' maxheight='800' sizing-mode='vscroll'/>", '', "name='B'"),
        dashboard(REPORTED_SIZE, '', "name='C'"),
      ),
    );

    expect(issues.map(({ xpath }) => xpath)).toEqual([
      '//dashboard[@name="A"]/size',
      '//dashboard[@name="C"]/size',
    ]);
    expect(dashboardSizeAttributes(xml, 2)).toEqual({
      minheight: '2400',
      maxheight: '2400',
      'sizing-mode': 'vscroll',
    });
  });

  it.each([
    ['an explicit unspecified', 'unspecified', ''],
    [
      'an unknown',
      'auto',
      ' Desktop reads the unknown sizing-mode="auto" as unspecified and infers the mode from the bounds.',
    ],
    [
      'an empty',
      '',
      ' Desktop reads the unknown sizing-mode="" as unspecified and infers the mode from the bounds.',
    ],
  ])('repairs %s sizing mode the way Desktop reads it', (_label, mode, note) => {
    const input = workbook(
      dashboard(
        `<size sizing-mode='${mode}' minwidth='1400' minheight='800' maxwidth='1000' maxheight='800'/>`,
      ),
    );

    const { xml, issues } = normalizeDashboardSizes(input);

    expect(dashboardSizeAttributes(xml)).toEqual({
      'sizing-mode': mode,
      minwidth: '1000',
      minheight: '800',
      maxwidth: '1400',
      maxheight: '800',
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toBe(
      'Dashboard "D" had an invalid size that Desktop asserts on (error 6A063CF5) when its size panel refreshes ' +
        `(a fit-width size needs minheight == maxheight > 0 and 0 < minwidth < maxwidth).${note} ` +
        'Changed <size minwidth="1400" maxwidth="1000" minheight="800" maxheight="800"/> to ' +
        '<size minwidth="1000" maxwidth="1400" minheight="800" maxheight="800"/> before the apply.',
    );
  });

  it('sets a known sizing mode when an unknown one falls back to fixed', () => {
    const { xml, issues } = normalizeDashboardSizes(
      dashboard("<size sizing-mode='auto' maxwidth='1000'/>"),
    );

    expect(dashboardSizeAttributes(xml)).toEqual({
      'sizing-mode': 'fixed',
      maxwidth: '1000',
      minwidth: '1000',
      minheight: '800',
      maxheight: '800',
    });
    expect(issues[0]?.message).toContain('Desktop reads the unknown sizing-mode="auto"');
  });

  it('writes a valid XPath literal for a dashboard name with double quotes', () => {
    const { issues } = normalizeDashboardSizes(dashboard(EVAL_SIZE, '', 'name=\'Sales "Q1"\''));

    expect(issues[0]?.xpath).toBe('//dashboard[@name=\'Sales "Q1"\']/size');
  });

  it('is idempotent', () => {
    const once = normalizeDashboardSizes(workbook(dashboard(REPORTED_SIZE)));

    expect(normalizeDashboardSizes(once.xml)).toEqual({ xml: once.xml, issues: [] });
  });

  it.each([
    [
      'a mismatched end tag',
      `<workbook><dashboards>${dashboard(EVAL_SIZE)}</worksheets></workbook>`,
    ],
    ['a truncated document', `<dashboard name='D'>${EVAL_SIZE}<zone`],
  ])('returns XML with %s unchanged', (_label, input) => {
    expect(normalizeDashboardSizes(input)).toEqual({ xml: input, issues: [] });
  });
});
