import { readFileSync } from 'fs';

import invariant from '../../utils/invariant.js';
import { rewriteFieldReferences } from '../templates/fieldReferenceRewriter.js';
import { buildInjectedWorkbookXml, ensureUserNamespace } from '../templates/injectTemplateCore.js';
import { readTemplate } from '../templates/templatePath.js';
import { createTemplateRuntimeSnapshot } from '../templates/templateRuntimeSnapshot.js';
import { spliceWaterfallAnchorFilter } from '../templates/waterfallAnchorFilter.js';
import { runValidation } from '../validation/registry.js';
import { parseXml } from '../validation/rules/parseXml.js';
import {
  appliedSortByFieldDirection,
  confirmMarkTypeApplied,
  confirmSortByFieldApplied,
  confirmSortDirectionApplied,
  confirmTopNApplied,
  planMarkType,
  planSortByField,
  planSortByFieldOnCategoricalAxis,
  planSortDirection,
  planTopN,
} from './refineWorksheet.js';

// A single-worksheet fragment shaped exactly like the sheet document endpoint returns:
// one nominal dimension CI (Region) + one measure CI (SUM Sales), a safe self-closing
// <computed-sort>, and <aggregation> — the ranking-ordered-bar envelope.
const BASE = `<worksheet name='Sales by Region' xmlns:user='http://www.tableausoftware.com/xml/user'>
  <table>
    <view>
      <datasources>
        <datasource caption='Superstore' name='Superstore' />
      </datasources>
      <datasource-dependencies datasource='Superstore'>
        <column datatype='string' name='[Region]' role='dimension' type='nominal' />
        <column datatype='real' name='[Sales]' role='measure' type='quantitative' />
        <column-instance column='[Region]' derivation='None' name='[none:Region:nk]' pivot='key' type='nominal' />
        <column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative' />
      </datasource-dependencies>
      <computed-sort column='[Superstore].[none:Region:nk]' direction='DESC' using='[Superstore].[sum:Sales:qk]' />
      <aggregation value='true' />
    </view>
    <style />
    <panes>
      <pane>
        <view><breakdown value='auto' /></view>
        <mark class='Bar' />
      </pane>
    </panes>
    <rows>[Superstore].[none:Region:nk]</rows>
    <cols>[Superstore].[sum:Sales:qk]</cols>
  </table>
  <simple-id uuid='00000000-0000-0000-0000-000000000001' />
</worksheet>`;

/** Replace the datasource-dependencies block body with custom columns/CIs. */
function withDeps(depBody: string): string {
  return BASE.replace(
    /<datasource-dependencies datasource='Superstore'>[\s\S]*?<\/datasource-dependencies>/,
    `<datasource-dependencies datasource='Superstore'>${depBody}</datasource-dependencies>`,
  );
}

const REGION_COL = "<column datatype='string' name='[Region]' role='dimension' type='nominal' />";
const SALES_COL = "<column datatype='real' name='[Sales]' role='measure' type='quantitative' />";
const REGION_CI =
  "<column-instance column='[Region]' derivation='None' name='[none:Region:nk]' pivot='key' type='nominal' />";
const SALES_CI =
  "<column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative' />";
const LINE_ITEM_COL =
  "<column caption='Line Item' datatype='string' name='[line_item]' role='dimension' type='nominal' />";
const DISPLAY_ORDER_COL =
  "<column caption='display_order' datatype='integer' name='[display_order]' role='measure' type='quantitative' />";
const LINE_ITEM_CI =
  "<column-instance column='[line_item]' derivation='None' name='[none:line_item:nk]' pivot='key' type='nominal' />";
const DISPLAY_ORDER_CI =
  "<column-instance column='[display_order]' derivation='Sum' name='[sum:display_order:qk]' pivot='key' type='quantitative' />";

describe('planMarkType', () => {
  it.each([
    ['automatic', 'Automatic'],
    ['bar', 'Bar'],
    ['line', 'Line'],
    ['area', 'Area'],
    ['square', 'Square'],
    ['circle', 'Circle'],
    ['shape', 'Shape'],
    ['text', 'Text'],
    ['pie', 'Pie'],
    ['gantt_bar', 'GanttBar'],
    ['polygon', 'Polygon'],
  ] as const)('changes one single-pane worksheet to %s', (markType, markClass) => {
    const result = planMarkType(BASE, { markType });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.markClass).toBe(markClass);
    expect(result.xml).toContain(`<mark class='${markClass}' />`);
    expect(result.xml.replace(`<mark class='${markClass}' />`, "<mark class='Bar' />")).toBe(BASE);
    expect(confirmMarkTypeApplied(result.xml, markClass)).toBe(true);
  });

  it('refuses an unsupported mark type', () => {
    const result = planMarkType(BASE, {
      markType: 'hexbin' as Parameters<typeof planMarkType>[1]['markType'],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/unsupported mark type.*hexbin/i);
  });

  it.each(['map', 'density'] as const)('refuses the unevidenced %s XML mark class', (markType) => {
    const result = planMarkType(BASE, {
      markType: markType as Parameters<typeof planMarkType>[1]['markType'],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(new RegExp(`unsupported mark type.*${markType}`, 'i'));
  });

  it('ignores suffixed mark tags and changes only the exact mark element', () => {
    const xml = BASE.replace(
      "<mark class='Bar' />",
      "<mark-style class='Bar' /><mark class='Line' />",
    );

    const result = planMarkType(xml, { markType: 'area' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain("<mark-style class='Bar' />");
    expect(result.xml).toContain("<mark class='Area' />");
  });

  it('ignores hyphenated attributes and changes only the exact class attribute', () => {
    const xml = BASE.replace("<mark class='Bar' />", "<mark data-class='metadata' class='Line' />");

    const result = planMarkType(xml, { markType: 'area' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.xml).toContain("<mark data-class='metadata' class='Area' />");
  });

  it('recognizes a self-closing pane as a pane before refusing its missing mark', () => {
    const xml = '<worksheet><table><panes><pane/></panes></table></worksheet>';

    const result = planMarkType(xml, { markType: 'area' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/exactly one mark.*found 0/i);
  });

  it('refuses a multi-pane worksheet without changing either mark', () => {
    const multiPane = BASE.replace(
      '</panes>',
      "  <pane><view><breakdown value='auto' /></view><mark class='Line' /></pane>\n    </panes>",
    );

    const result = planMarkType(multiPane, { markType: 'area' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/exactly one pane/i);
  });

  it('does not confirm a different or ambiguous readback mark', () => {
    expect(confirmMarkTypeApplied(BASE, 'Area')).toBe(false);
    expect(
      confirmMarkTypeApplied(
        BASE.replace(
          '</panes>',
          "  <pane><view><breakdown value='auto' /></view><mark class='Area' /></pane>\n    </panes>",
        ),
        'Area',
      ),
    ).toBe(false);
  });
});

describe('planTopN — happy path', () => {
  it('inserts a function=end top filter and a slices entry before aggregation', () => {
    const r = planTopN(BASE, { n: 5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.filterColumn).toBe('[Superstore].[none:Region:nk]');

    // The Top-N filter, with the confirmed native attributes.
    expect(r.xml).toContain("<filter class='categorical' column='[Superstore].[none:Region:nk]'>");
    expect(r.xml).toMatch(/function='end'\s+end='top'\s+count='5'/);
    expect(r.xml).toContain("function='order' direction='DESC' expression='SUM([Sales])'");
    expect(r.xml).toContain(
      "function='level-members' level='[none:Region:nk]' user:ui-enumeration='all'",
    );

    // A slices node listing the filtered CI was created.
    expect(r.xml).toContain('<slices><column>[Superstore].[none:Region:nk]</column></slices>');

    // Ordering invariant: filter + slices both precede <aggregation>.
    const filterIdx = r.xml.indexOf('<filter');
    const slicesIdx = r.xml.indexOf('<slices>');
    const aggIdx = r.xml.indexOf('<aggregation');
    expect(filterIdx).toBeGreaterThan(-1);
    expect(filterIdx).toBeLessThan(slicesIdx);
    expect(slicesIdx).toBeLessThan(aggIdx);
    // Filter is placed after the datasource-dependencies anchor.
    expect(filterIdx).toBeGreaterThan(r.xml.indexOf('</datasource-dependencies>'));
  });

  it('escapes names containing & and $ exactly once', () => {
    const xml = BASE.replaceAll('Superstore', () => 'R&amp;D')
      .replaceAll('Region', () => 'Region &amp; $1')
      .replaceAll('Sales]', () => 'Sales &amp; $&]')
      .replaceAll('Sales:', () => 'Sales &amp; $&:');
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.filterColumn).toBe('[R&D].[none:Region & $1:nk]');
    expect(r.xml).toContain(
      "<filter class='categorical' column='[R&amp;D].[none:Region &amp; $1:nk]'>",
    );
    expect(r.xml).toContain("expression='SUM([Sales &amp; $&amp;])'");
    expect(r.xml).not.toContain('&amp;amp;');
    expect(r.xml).toContain(
      '<slices><column>[R&amp;D].[none:Region &amp; $1:nk]</column></slices>',
    );
  });

  it('keeps the ordered-list head with direction=ASC for a bottom-N ask', () => {
    const r = planTopN(BASE, { n: 3, end: 'bottom' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toMatch(/function='end'\s+end='top'\s+count='3'/);
    expect(r.xml).toContain("function='order' direction='ASC'");
  });

  it('ranks a regular calculated measure used on the worksheet', () => {
    const xml = withDeps(
      REGION_COL +
        "<column caption='Attrition Value' datatype='real' name='[Calculation_1]' role='measure' type='quantitative'>" +
        "<calculation class='tableau' formula='FLOAT([Attrition Text])' />" +
        '</column>' +
        REGION_CI +
        "<column-instance column='[Calculation_1]' derivation='Sum' name='[sum:Calculation_1:qk]' pivot='key' type='quantitative' />",
    );

    const r = planTopN(xml, { n: 10, end: 'bottom' });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toContain("direction='ASC' expression='SUM([Calculation_1])'");
  });

  it('emits the minimum count of 1', () => {
    const r = planTopN(BASE, { n: 1 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toMatch(/function='end'\s+end='top'\s+count='1'/);
  });
});

describe('planTopN — filter placement', () => {
  const segment = '<column>[Superstore].[none:Segment:nk]</column>';
  const region = '<column>[Superstore].[none:Region:nk]</column>';

  it('places the filter after the data block when Parameters comes first', () => {
    const xml = BASE.replace(
      '<datasource-dependencies',
      "<datasource-dependencies datasource='Parameters'></datasource-dependencies><datasource-dependencies",
    );
    const plan = planTopN(xml, { n: 5 });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.filterColumn).toBe('[Superstore].[none:Region:nk]');
    expect(plan.xml.indexOf('<filter')).toBeGreaterThan(
      plan.xml.lastIndexOf('</datasource-dependencies>'),
    );
  });

  it('appends the ranked dimension to nonempty slices', () => {
    const xml = BASE.replace('<aggregation', `<slices>${segment}</slices><aggregation`);
    const plan = planTopN(xml, { n: 5 });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.xml).toContain(`<slices>${segment}${region}</slices>`);
  });

  it('leaves commented and pane slices untouched', () => {
    const xml = BASE.replace(
      '<aggregation',
      '<!-- <slices/> --><slices></slices><aggregation',
    ).replace('<panes>', '<panes><slices/>');
    const plan = planTopN(xml, { n: 5 });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.xml).toContain(`<!-- <slices/> --><slices>${region}</slices><aggregation`);
    expect(plan.xml).toContain('<panes><slices/>');
  });

  it('finds an existing entry beside a column with a user attribute', () => {
    const tagged = "<column user:note='x'>[Superstore].[none:Segment:nk]</column>";
    const xml = BASE.replace('<aggregation', `<slices>${region}${tagged}</slices><aggregation`);
    const plan = planTopN(xml, { n: 5 });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.xml).toContain(`<slices>${region}${tagged}</slices>`);
  });

  it('extends slices with whitespace before the tag ends', () => {
    const xml = BASE.replace('<aggregation', `<slices >${segment}</slices ><aggregation`);
    const plan = planTopN(xml, { n: 5 });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.xml.match(/<slices\b/g)).toHaveLength(1);
    expect(plan.xml).toContain(`<slices >${segment}${region}</slices >`);
  });

  it('refuses multiple data sources even when only one has rankable fields', () => {
    const xml = BASE.replace(
      '<datasource-dependencies',
      `<datasource-dependencies datasource='Map'>
        <column datatype='spatial' name='[Geometry]' role='measure' type='nominal' />
        <column-instance column='[Geometry]' derivation='Collect' name='[clct:Geometry:nk]' pivot='key' type='nominal' />
      </datasource-dependencies><datasource-dependencies`,
    );
    expect(planTopN(xml, { n: 5 })).toEqual({
      ok: false,
      reason:
        "this sheet uses fields from more than one data source, so this tool can't add a Top-N filter.",
    });
  });
});

describe('planTopN — kill criteria (refuse with message)', () => {
  it.each([0, -2])('refuses n below 1 (%s)', (n) => {
    const r = planTopN(BASE, { n });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain(`got ${n}`);
    expect(r.reason).toMatch(/between 1 and 50/);
  });

  it('refuses n above 50', () => {
    const r = planTopN(BASE, { n: 51 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/between 1 and 50/);
  });

  it('refuses a non-integer n', () => {
    const r = planTopN(BASE, { n: 2.5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/between 1 and 50/);
  });

  it('refuses a missing n', () => {
    const r = planTopN(BASE, { n: undefined as unknown as number });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/between 1 and 50/);
  });

  it('refuses when more than one categorical dimension is present', () => {
    const xml = withDeps(
      REGION_COL +
        "<column datatype='string' name='[Category]' role='dimension' type='nominal' />" +
        SALES_COL +
        REGION_CI +
        "<column-instance column='[Category]' derivation='None' name='[none:Category:nk]' pivot='key' type='nominal' />" +
        SALES_CI,
    );
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/more than one categorical dimension/i);
  });

  it('refuses when more than one measure is present', () => {
    const xml = withDeps(
      REGION_COL +
        SALES_COL +
        "<column datatype='real' name='[Profit]' role='measure' type='quantitative' />" +
        REGION_CI +
        SALES_CI +
        "<column-instance column='[Profit]' derivation='Sum' name='[sum:Profit:qk]' pivot='key' type='quantitative' />",
    );
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/more than one measure/i);
  });

  it('refuses when no categorical dimension can be identified', () => {
    const xml = withDeps(SALES_COL + SALES_CI);
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/single categorical dimension/i);
  });

  it('refuses when no measure can be identified', () => {
    const xml = withDeps(REGION_COL + REGION_CI);
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/single measure/i);
  });

  it('refuses when the worksheet uses a calculated field', () => {
    const xml = withDeps(
      REGION_COL +
        SALES_COL +
        REGION_CI +
        SALES_CI +
        "<column-instance column='[Calculation_1]' derivation='User' name='[usr:Calculation_1:qk]' pivot='key' type='quantitative' />",
    );
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/calculated field/i);
  });

  it('refuses when the worksheet uses a set/group', () => {
    const xml = BASE.replace(
      '</datasource-dependencies>',
      "</datasource-dependencies>\n      <group name='[Top Regions]' name-style='unqualified'><groupfilter function='member' level='[none:Region:nk]' member='East' /></group>",
    );
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/set\/group/i);
  });

  it('refuses when the worksheet references a parameter', () => {
    const xml = withDeps(
      REGION_COL +
        SALES_COL +
        "<column datatype='integer' name='[Top N]' param-domain-type='range' role='measure' type='quantitative' value='5' />" +
        REGION_CI +
        SALES_CI,
    );
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/parameter/i);
  });

  it('refuses when a Top-N (function=end) filter already exists', () => {
    const existing =
      "</datasource-dependencies>\n      <filter class='categorical' column='[Superstore].[none:Region:nk]'>" +
      "<groupfilter function='end' end='top' count='10'><groupfilter function='order' direction='DESC' expression='SUM([Sales])'>" +
      "<groupfilter function='level-members' level='[none:Region:nk]' user:ui-enumeration='all' /></groupfilter></groupfilter></filter>";
    const xml = BASE.replace('</datasource-dependencies>', existing);
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/already exists/i);
  });

  it('refuses when there is no datasource-dependencies anchor', () => {
    // CIs present (so dim/measure are unambiguous) but the block is self-closing, so
    // there is no </datasource-dependencies> to anchor the filter insertion against.
    const xml = BASE.replace(
      /<datasource-dependencies datasource='Superstore'>[\s\S]*?<\/datasource-dependencies>/,
      `<datasource-dependencies datasource='Superstore' />\n      ${REGION_CI}\n      ${SALES_CI}`,
    );
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/anchor/i);
  });
});

describe('planTopN — security (hostile derived values are escaped, not injected)', () => {
  it('escapes a datasource name containing XML metacharacters at insertion', () => {
    // A hostile datasource name carrying `& < >` — chars that WOULD break out of the
    // column='...' attribute (or open a bogus element) if the derived filterColumn were
    // string-built verbatim. Only the dependencies' datasource is changed; the CIs stay
    // unambiguous so the plan still succeeds.
    const xml = BASE.replace(
      "datasource-dependencies datasource='Superstore'",
      "datasource-dependencies datasource='Ev&il<x>'",
    );
    const r = planTopN(xml, { n: 5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The raw filterColumn is returned unescaped (used for the readback xpath) ...
    expect(r.filterColumn).toBe('[Ev&il<x>].[none:Region:nk]');
    // ... but the spliced attribute value is fully entity-escaped — no raw `& < >`.
    expect(r.xml).toContain("column='[Ev&amp;il&lt;x&gt;].[none:Region:nk]'");
    expect(r.xml).not.toContain("column='[Ev&il<x>]");
  });
});

describe('confirmTopNApplied', () => {
  it('is true for a patch that landed and false for the un-patched source', () => {
    const r = planTopN(BASE, { n: 5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(confirmTopNApplied(r.xml, r.filterColumn)).toBe(true);
    expect(confirmTopNApplied(BASE, r.filterColumn)).toBe(false);
  });

  it("neither throws nor false-positives on a column ref containing a quote ([none:O'Brien:nk])", () => {
    const quoted = "[none:O'Brien:nk]";
    const withFilter = `<worksheet name='q' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table><view>
        <filter class='categorical' column="${quoted}"><groupfilter function='end' /></filter>
      </view></table>
    </worksheet>`;
    expect(confirmTopNApplied(withFilter, quoted)).toBe(true);
    expect(confirmTopNApplied(withFilter, '[none:Other:nk]')).toBe(false);
    // The injection shape: a value engineered to alter an interpolated XPath
    // predicate must simply not match (it is compared as a plain string).
    expect(confirmTopNApplied(withFilter, "x' or @column!='")).toBe(false);
  });
});

describe('planSortDirection', () => {
  it('flips DESC to ASC on the single self-closing computed-sort', () => {
    const r = planSortDirection(BASE, { direction: 'ASC' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[none:Region:nk]');
    expect(r.xml).toContain(
      "<computed-sort column='[Superstore].[none:Region:nk]' direction='ASC' using='[Superstore].[sum:Sales:qk]' />",
    );
    expect(r.xml).not.toContain("direction='DESC'");
  });

  it('refuses an invalid direction', () => {
    const r = planSortDirection(BASE, { direction: 'SIDEWAYS' as unknown as 'ASC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/ASC.*DESC/);
  });

  it('refuses when no computed-sort is present on a shape richer than a simple bar', () => {
    // This assertion previously used BASE-minus-sort (a single-dim/single-measure bar) to
    // prove the historic "refuse when unsorted" limitation. That exact shape is now the
    // ADD-a-sort case (covered below), so it can no longer refuse. The no-sort refusal is
    // still correct — and still exercised here — for any shape richer than the simple bar
    // (two categorical dimensions), where we never guess a sort.
    const xml = withDeps(
      REGION_COL +
        "<column datatype='string' name='[Category]' role='dimension' type='nominal' />" +
        SALES_COL +
        REGION_CI +
        "<column-instance column='[Category]' derivation='None' name='[none:Category:nk]' pivot='key' type='nominal' />" +
        SALES_CI,
    ).replace(/<computed-sort[^>]*\/>/, '');
    const r = planSortDirection(xml, { direction: 'ASC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it('refuses when more than one computed-sort is present', () => {
    const xml = BASE.replace(
      "<aggregation value='true' />",
      "<computed-sort column='[Superstore].[none:Region:nk]' direction='ASC' using='[Superstore].[sum:Sales:qk]' />\n      <aggregation value='true' />",
    );
    const r = planSortDirection(xml, { direction: 'ASC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/more than one <computed-sort>/i);
  });

  it('refuses the nested <sort class=computed-sort> crash form', () => {
    const nested = BASE.replace(
      /<computed-sort[^>]*\/>/,
      "<sort class='computed-sort' column='[Superstore].[none:Region:nk]' direction='DESC'><sort-computation direction='DESC' field='[Superstore].[sum:Sales:qk]' /></sort>",
    );
    const r = planSortDirection(nested, { direction: 'ASC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/nested/i);
  });
});

describe('planSortByField', () => {
  const WATERFALL = BASE.replace(
    /<datasource-dependencies datasource='Superstore'>[\s\S]*?<\/datasource-dependencies>/,
    `<datasource-dependencies datasource='Superstore'>${LINE_ITEM_COL}${DISPLAY_ORDER_COL}${LINE_ITEM_CI}${DISPLAY_ORDER_CI}</datasource-dependencies>`,
  )
    .replaceAll('[Superstore].[none:Region:nk]', '[Superstore].[none:line_item:nk]')
    .replaceAll('[Superstore].[sum:Sales:qk]', '[Superstore].[sum:display_order:qk]')
    .replace(/<computed-sort[^>]*\/>/, '');

  it('inserts a computed-sort for a target caption using a separate sort-by caption', () => {
    const r = planSortByField(WATERFALL, {
      targetField: 'Line Item',
      sortByField: 'display_order',
      direction: 'ASC',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[none:line_item:nk]');
    expect(r.using).toBe('[Superstore].[sum:display_order:qk]');
    expect(r.xml).toContain(
      "<computed-sort column='[Superstore].[none:line_item:nk]' direction='ASC' using='[Superstore].[sum:display_order:qk]' />",
    );
    expect(confirmSortByFieldApplied(r.xml, r.column, r.using, 'ASC')).toBe(true);
  });

  it('defaults direction to ASC', () => {
    const r = planSortByField(WATERFALL, {
      targetField: 'Line Item',
      sortByField: 'display_order',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.direction).toBe('ASC');
    expect(r.xml).toContain("direction='ASC'");
  });

  it('replaces the empty paired computed-sort shape emitted by the real template inject serializer', () => {
    const paired = WATERFALL.replace(
      "<aggregation value='true' />",
      '<computed-sort column="[Superstore].[none:line_item:nk]" direction="DESC" using="[Superstore].[sum:display_order:qk]"></computed-sort>\n      <aggregation value=\'true\' />',
    );
    const r = planSortByField(paired, {
      targetField: 'Line Item',
      sortByField: 'display_order',
      direction: 'ASC',
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toContain(
      "<computed-sort column='[Superstore].[none:line_item:nk]' direction='ASC' using='[Superstore].[sum:display_order:qk]' />",
    );
    expect(r.xml).not.toContain('</computed-sort>');
  });

  it('replaces only the computed-sort child inside a plain nested sort wrapper', () => {
    const nested = WATERFALL.replace(
      "<aggregation value='true' />",
      '<sort class="computed-sort">\n        <computed-sort column="[Superstore].[none:line_item:nk]" direction="DESC" using="[Superstore].[sum:display_order:qk]" />\n      </sort>\n      <aggregation value=\'true\' />',
    );
    const r = planSortByField(nested, {
      targetField: 'Line Item',
      sortByField: 'display_order',
      direction: 'ASC',
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toContain('<sort class="computed-sort">');
    expect(r.xml).toContain(
      "<computed-sort column='[Superstore].[none:line_item:nk]' direction='ASC' using='[Superstore].[sum:display_order:qk]' />",
    );
  });

  it('still refuses a nested sort wrapper with a sort-computation child', () => {
    const nested = WATERFALL.replace(
      "<aggregation value='true' />",
      '<sort class="computed-sort" column="[Superstore].[none:line_item:nk]" direction="DESC">\n        <sort-computation direction="DESC" field="[Superstore].[sum:display_order:qk]" />\n      </sort>\n      <aggregation value=\'true\' />',
    );
    const r = planSortByField(nested, {
      targetField: 'Line Item',
      sortByField: 'display_order',
      direction: 'ASC',
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/nested/);
  });

  const calcInstance =
    "<column-instance column='[Calculation_1]' derivation='User' name='[usr:Calculation_1:qk]' pivot='key' type='quantitative' />";
  const withCalc = BASE.replace(
    '</datasource-dependencies>',
    `<column caption='Availability' datatype='real' name='[Calculation_1]' role='measure' type='quantitative'>
        <calculation class='tableau' formula='SUM([Sales])' />
      </column>
      ${calcInstance}
      </datasource-dependencies>`,
  ).replace('</cols>', ' + [Superstore].[usr:Calculation_1:qk]</cols>');
  const runningCalc = withCalc.replace('SUM([Sales])', 'RUNNING_SUM(SUM([Sales]))');
  /** A worksheet cut out of a workbook loses the workbook's `xmlns:user` declaration. */
  const sliced = (xml: string): string =>
    xml
      .replace(" xmlns:user='http://www.tableausoftware.com/xml/user'", '')
      .replace('<table>', "<table user:ui-builder='true'>");
  const userNs = "xmlns:user='http://www.tableausoftware.com/xml/user'";
  const slicedVariants: Array<[string, (xml: string) => string]> = [
    ['cut out of its workbook', sliced],
    [
      'cut out of its workbook, with the namespace on a child',
      (xml) => sliced(xml).replace('<style />', `<style ${userNs} />`),
    ],
    [
      'cut out of its workbook, with namespace text in a value',
      (xml) => sliced(xml).replace('Sales by Region', 'Sales xmlns:user= Region'),
    ],
    [
      'cut out of its workbook, after a comment',
      (xml) => `<?xml version='1.0'?>\n<!-- <x/> -->\n${sliced(xml)}`,
    ],
    [
      'cut out of its workbook, with a dotted user attribute',
      (xml) => sliced(xml).replace('ui-builder', 'ui.builder'),
    ],
    ['cut out of its workbook, after a DOCTYPE', (xml) => `<!DOCTYPE worksheet>\n${sliced(xml)}`],
    [
      'cut out of its workbook, after a DOCTYPE with a bracket in a quoted entity',
      (xml) => `<!DOCTYPE worksheet [<!ENTITY f '[Sales]'>]>\n${sliced(xml)}`,
    ],
    [
      'cut out of its workbook, with a quoted namespace declaration inside a value',
      (xml) => sliced(xml).replace("name='Sales by Region'", `name="Sales ${userNs} Region"`),
    ],
  ];

  it('keeps the schema sort reference when a worksheet calc shares its caption', () => {
    const sortByColumnRef = '[Superstore].[sum:Sales:qk]';
    expect(
      planSortByFieldOnCategoricalAxis(withCalc.replace('Availability', 'Revenue'), {
        sortByField: 'Revenue',
        sortByColumnRef,
      }),
    ).toMatchObject({ ok: true, using: sortByColumnRef });
  });

  const parameters = `<datasource-dependencies datasource='Parameters'>
        <column caption='Top N' datatype='integer' name='[Parameter 1]' param-domain-type='range' role='measure' type='quantitative' value='10'>
          <calculation class='tableau' formula='10' />
          <range granularity='1' max='50' min='1' />
        </column>
      </datasource-dependencies>`;
  const emptyParameters = "<datasource-dependencies datasource='Parameters' />";
  const afterData = (xml: string, block: string): string =>
    xml.replace('</datasource-dependencies>', `$&\n      ${block}`);
  const beforeData = (xml: string, block: string): string =>
    xml.replace('<datasource-dependencies', `${block}\n      $&`);

  it('names the datasource from the datasource list only when no Parameters block is present', () => {
    const unnamed = BASE.replace(
      "<datasource-dependencies datasource='Superstore'>",
      '<datasource-dependencies>',
    );
    const sales = { targetField: 'Region', sortByField: 'Sales' };
    expect(planSortByField(unnamed, sales)).toMatchObject({
      ok: true,
      using: '[Superstore].[sum:Sales:qk]',
    });
    expect(planSortByField(afterData(unnamed, parameters), sales)).toEqual({
      ok: false,
      reason: 'could not determine the worksheet datasource name.',
    });
  });

  it('ignores a parameter caption matching the target column name', () => {
    const picker = parameters.replace('[Parameter 1]', '[Region]').replace('Top N', 'Picker');
    expect(
      planSortByField(afterData(BASE, picker), { targetField: 'Picker', sortByField: 'Sales' }),
    ).toEqual({
      ok: false,
      reason: 'unknown target field caption "Picker". Available target field captions: Region.',
    });
  });

  it('ignores a sortByColumnRef from another datasource', () => {
    expect(
      planSortByFieldOnCategoricalAxis(afterData(BASE, parameters), {
        sortByField: 'Top N',
        sortByColumnRef: '[Parameters].[Parameter 1]',
      }),
    ).toEqual({
      ok: false,
      reason: 'unknown sort-by field caption "Top N". Available sort-by field captions: Sales.',
    });
  });

  it('keeps a table calculation refusal over sortByColumnRef when calculations are enabled', () => {
    expect(
      planSortByFieldOnCategoricalAxis(
        withCalc.replace('SUM([Sales])', 'RUNNING_SUM(SUM([Sales]))'),
        {
          sortByField: 'Availability',
          sortByColumnRef: '[Superstore].[usr:Calculation_1:qk]',
          allowAggregateCalc: true,
        },
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("This tool can't sort by a table calculation."),
    });
  });

  describe('a sortByColumnRef fallback', () => {
    const calcRef = '[Superstore].[usr:Calculation_1:qk]';
    const fallback = (
      xml: string,
      sortByColumnRef: string,
    ): ReturnType<typeof planSortByFieldOnCategoricalAxis> =>
      planSortByFieldOnCategoricalAxis(xml, { sortByField: 'Availability', sortByColumnRef });
    const userCalcRefusal = {
      ok: false,
      reason:
        '"Availability" is on this sheet. This tool can\'t sort by a calculated field with derivation="User". Available sort-by field captions: Sales.',
    };

    it('sorts by a plain calculated field', () => {
      expect(fallback(withCalc, calcRef)).toMatchObject({ ok: true, using: calcRef });
      expect(fallback(sliced(withCalc), calcRef)).toMatchObject({ ok: true, using: calcRef });
    });

    const ownTableCalc = (ci: string): string =>
      ci.replace(' />', "><table-calc ordering-type='Rows' type='PctTotal' /></column-instance>");
    const pctSales = ownTableCalc(SALES_CI.replace("name='[", "name='[pcto:"));

    it.each([
      ['a calculated field whose formula is a table calculation', runningCalc, calcRef],
      [
        'a calculated field with its own quick table calculation',
        withCalc.replace(calcInstance, ownTableCalc(calcInstance)),
        calcRef,
      ],
      [
        'a measure with its own quick table calculation',
        withCalc.replace(SALES_CI, SALES_CI + pctSales),
        '[Superstore].[pcto:sum:Sales:qk]',
      ],
      [
        'a quick table calculation after an attribute holding "/>"',
        withCalc.replace(
          SALES_CI,
          SALES_CI + pctSales.replace("'quantitative'>", "'quantitative' note='/>'>"),
        ),
        '[Superstore].[pcto:sum:Sales:qk]',
      ],
      [
        'a table calculation read through spaced attributes',
        runningCalc.replace("column='[Calculation_1]'", "column = '[Calculation_1]'"),
        calcRef,
      ],
      [
        'a table calculation declared twice',
        runningCalc.replace(calcInstance, calcInstance + calcInstance),
        calcRef,
      ],
      [
        'a table calculation beside a second declaration with no formula',
        runningCalc.replace(
          calcInstance,
          `<column datatype='real' name='[Calculation_1]' role='measure' type='quantitative' />${calcInstance}`,
        ),
        calcRef,
      ],
      ...slicedVariants.map(([where, cut]): [string, string, string] => [
        `a table calculation in a worksheet ${where}`,
        cut(runningCalc),
        calcRef,
      ]),
      [
        'a table calculation with derivation text inside another attribute',
        runningCalc.replace(
          calcInstance,
          calcInstance.replace('column=', 'note="derivation = \'Sum\'" column='),
        ),
        calcRef,
      ],
      [
        'a table calculation declared after a plain declaration of the same name',
        runningCalc.replace(
          calcInstance,
          calcInstance.replace(
            "column='[Calculation_1]' derivation='User'",
            "column='[Sales]' derivation='Sum'",
          ) + calcInstance,
        ),
        calcRef,
      ],
      [
        'a measure declared twice, once with its own quick table calculation',
        withCalc.replace(
          SALES_CI,
          SALES_CI + SALES_CI.replace("name='[", "name='[pcto:") + pctSales,
        ),
        '[Superstore].[pcto:sum:Sales:qk]',
      ],
    ])('refuses %s', (_, xml, ref) => {
      expect(fallback(xml, ref)).toEqual({
        ok: false,
        reason:
          '"Availability" is a table calculation. This tool can\'t sort by a table calculation.',
      });
    });

    it.each([
      ['plain', withCalc],
      ['table', runningCalc],
    ])('refuses a %s calculation on a sheet the strict parser rejects', (_, xml) => {
      expect(fallback(xml.replace('<table>', "<table foo:x='1'>"), calcRef)).toEqual(
        userCalcRefusal,
      );
    });

    it('refuses a plain measure on a sheet the strict parser rejects', () => {
      expect(
        fallback(withCalc.replace('<table>', "<table foo:x='1'>"), '[Superstore].[sum:Sales:qk]'),
      ).toEqual(userCalcRefusal);
    });

    it.each(['[Superstore].[none:Region:nk]', '[Superstore].[sum:Profit:qk]'])(
      'refuses %s, which is not a measure declared on the sheet',
      (sortByColumnRef) => {
        expect(fallback(withCalc, sortByColumnRef)).toEqual(userCalcRefusal);
      },
    );
  });

  describe('one instance name declared twice', () => {
    const pcto = SALES_CI.replace("name='[", "name='[pcto:");
    const ownPct = pcto.replace(
      ' />',
      "><table-calc ordering-type='Rows' type='PctTotal' /></column-instance>",
    );
    it.each([
      ['plain first', pcto + ownPct],
      ['table calculation first', ownPct + pcto],
      ['on another column', pcto.replace('[Sales]', '[Other]') + ownPct],
    ])('refuses it when either declaration is a table calculation (%s)', (_, both) => {
      const xml = BASE.replace(SALES_CI, SALES_CI + both);
      for (const allowAggregateCalc of [false, true]) {
        expect(
          planSortByField(xml, {
            targetField: 'Region',
            sortByField: '[pcto:sum:Sales:qk]',
            allowAggregateCalc,
          }),
        ).toMatchObject({ ok: false });
      }
      expect(planSortByField(xml, { targetField: 'Region', sortByField: 'Sales' })).toMatchObject({
        ok: true,
        using: '[Superstore].[sum:Sales:qk]',
      });
    });
  });

  describe('a field declaration the scan cannot read', () => {
    const unreadable = {
      ok: false,
      reason:
        "this sheet has a field declaration (<column-instance>) this tool can't read, so it won't change the sheet.",
    };
    const pcto = SALES_CI.replace("name='[", "name='[pcto:");
    const ownPct = pcto.replace(
      ' />',
      "><table-calc ordering-type='Rows' type='PctTotal' /></column-instance>",
    );
    const PROFIT_CI =
      "<column-instance column='[Profit]' derivation='Sum' name='[sum:Profit:qk]' pivot='key' type='quantitative' />";
    const quoteInComment = `<!-- <column-instance note=' -->${PROFIT_CI}`;
    const addDeclarations = (xml: string, decls: string): string =>
      xml.replace('</datasource-dependencies>', `${decls}$&`);

    it.each([
      ['a bare attribute', pcto + ownPct.replace('<column-instance ', '<column-instance bare ')],
      ['no name', SALES_CI.replace(" name='[sum:Sales:qk]'", '')],
      ['an open tag that never ends', "<column-instance name='[x]' note='"],
      ['a repeated attribute', pcto + ownPct.replace(" pivot='key'", " name='[x]' pivot='key'")],
    ])('refuses to sort when a declaration has %s', (_, decls) => {
      const xml = addDeclarations(withCalc, decls);
      expect(
        planSortByFieldOnCategoricalAxis(xml, {
          sortByField: 'Availability',
          sortByColumnRef: '[Superstore].[pcto:sum:Sales:qk]',
        }),
      ).toEqual(unreadable);
      for (const allowAggregateCalc of [false, true]) {
        expect(
          planSortByField(xml, { targetField: 'Region', sortByField: 'Sales', allowAggregateCalc }),
        ).toEqual(unreadable);
      }
    });

    it.each([
      ['a comment hides a declaration', quoteInComment],
      [
        'a bare attribute after a name hides a second measure',
        "<column-instance name='[sum:Profit:qk]' bare column='[Profit]' derivation='Sum' pivot='key' type='quantitative' />",
      ],
    ])('refuses Top-N when %s', (_, decls) => {
      expect(planTopN(addDeclarations(BASE, decls), { n: 5 })).toEqual(unreadable);
    });

    it('does not insert a sort when a comment hides a declaration', () => {
      const unsorted = BASE.replace(/<computed-sort[^>]*\/>/, '');
      expect(
        planSortDirection(addDeclarations(unsorted, quoteInComment), { direction: 'DESC' }),
      ).toEqual({
        ok: false,
        reason: 'no <computed-sort> present to change direction on.',
      });
    });

    it('reads past a comment on the sort path, which blanks comments first', () => {
      expect(
        planSortByField(addDeclarations(BASE, quoteInComment), {
          targetField: 'Region',
          sortByField: 'Sales',
        }),
      ).toMatchObject({ ok: true, using: '[Superstore].[sum:Sales:qk]' });
    });

    it.each([
      [
        'open tags before an unclosed quote',
        `${'<column-instance '.repeat(20000)}note='`,
        unreadable,
      ],
      [
        'unclosed instances',
        "<column-instance name='[x]'><table-calc />".repeat(40000),
        { ok: true, using: '[Superstore].[sum:Sales:qk]' },
      ],
    ])('reads a sheet with many %s in linear time', (_, junk, expected) => {
      const xml = addDeclarations(BASE, junk);
      const start = performance.now();
      expect(planSortByField(xml, { targetField: 'Region', sortByField: 'Sales' })).toMatchObject(
        expected,
      );
      expect(performance.now() - start).toBeLessThan(1000);
    });
  });

  const invalidDependencies = {
    ok: false,
    reason: 'expected exactly one datasource-dependencies block to resolve field captions.',
  };

  it('resolves a caption holding ">"', () => {
    const xml = BASE.replace(
      SALES_COL,
      SALES_COL.replace('<column ', "<column caption='Sales > Plan' "),
    );
    expect(
      planSortByField(xml, { targetField: 'Region', sortByField: 'Sales > Plan' }),
    ).toMatchObject({ ok: true, using: '[Superstore].[sum:Sales:qk]' });
  });

  it('reads an entity-encoded Parameters name as Parameters', () => {
    const encoded = "datasource='&#80;arameters'";
    const sales = { targetField: 'Region', sortByField: 'Sales' };
    expect(
      planSortByField(
        afterData(BASE, parameters.replace("datasource='Parameters'", encoded)),
        sales,
      ),
    ).toMatchObject({ ok: true, using: '[Superstore].[sum:Sales:qk]' });
    const dataNamedParameters = beforeData(BASE, parameters).replace(
      "datasource='Superstore'",
      encoded,
    );
    expect(planSortByField(dataNamedParameters, sales)).toEqual(invalidDependencies);
  });

  it('refuses a dependency block outside the sheet view', () => {
    const xml = BASE.replace('<view><breakdown', `<view>${emptyParameters}<breakdown`);
    expect(planSortByField(xml, { targetField: 'Region', sortByField: 'Sales' })).toEqual(
      invalidDependencies,
    );
  });

  const close = '</datasource-dependencies>';
  const unsorted = BASE.replace(/\s*<computed-sort [^>]*\/>/, '');
  const node =
    "<computed-sort column='[Superstore].[none:Region:nk]' direction='ASC' using='[Superstore].[sum:Sales:qk]' />";

  describe.each([
    ['a comment', (text: string): string => `<!-- ${text} -->`],
    ['CDATA', (text: string): string => `<![CDATA[${text}]]>`],
    ['a processing instruction', (text: string): string => `<?probe ${text} ?>`],
  ])('dependency markup inside %s', (_, hide) => {
    it.each([
      ['a closing tag in the data block', unsorted.replace(close, `${hide(close)}$&`)],
      ['a Parameters block after the data block', afterData(unsorted, hide(emptyParameters))],
      [
        'a closing tag in a real Parameters block',
        afterData(unsorted, parameters.replace(close, `${hide(close)}$&`)),
      ],
    ])('inserts after the last real block with %s', (_, xml) => {
      const at = xml.lastIndexOf(close) + close.length;
      expect(planSortByField(xml, { targetField: 'Region', sortByField: 'Sales' })).toMatchObject({
        ok: true,
        xml: `${xml.slice(0, at)}\n      ${node}${xml.slice(at)}`,
      });
    });
  });

  it('reads comment and CDATA openers inside a processing instruction as text', () => {
    const sales = { targetField: 'Region', sortByField: 'Sales' };
    const blend = afterData(
      unsorted,
      "<?probe <!-- ?><datasource-dependencies datasource='Other' /><!-- end -->",
    );
    expect(planSortByField(blend, sales)).toEqual(invalidDependencies);
    const xml = unsorted.replace(close, `<?probe <![CDATA[ ?>$&<?probe ]]> ${close} ?>`);
    const at = xml.indexOf(close) + close.length;
    expect(planSortByField(xml, sales)).toMatchObject({
      ok: true,
      xml: `${xml.slice(0, at)}\n      ${node}${xml.slice(at)}`,
    });
  });

  describe.each(['Region', undefined])('sort captions with targetField=%s', (targetField) => {
    const opts = { targetField, allowAggregateCalc: true, sortByField: 'Availability' };
    const using = '[Superstore].[usr:Calculation_1:qk]';
    const available = 'Available sort-by field captions: Availability, Calculation_1, Sales.';

    const sales = { targetField, sortByField: 'Sales' };
    const bySales = {
      ok: true,
      column: '[Superstore].[none:Region:nk]',
      using: '[Superstore].[sum:Sales:qk]',
    };
    it.each(slicedVariants)('judges calculations in a worksheet %s', (_, cut) => {
      expect(planSortByField(cut(withCalc), opts)).toMatchObject({ ok: true, using });
      expect(planSortByField(cut(runningCalc), opts)).toEqual({
        ok: false,
        reason:
          '"Availability" is on this sheet. This tool can\'t sort by a table calculation. Available sort-by field captions: Sales.',
      });
    });
    it.each([
      ['first', beforeData(BASE, parameters)],
      ['last', afterData(BASE, parameters)],
      ['self-closing and last', afterData(BASE, emptyParameters)],
    ])('inserts after the last dependency with Parameters %s', (_, xml) => {
      const unsorted = xml.replace(/\s*<computed-sort [^>]*\/>/, '');
      expect(planSortByField(unsorted, sales)).toMatchObject({
        ...bySales,
        xml: xml.replace("direction='DESC'", "direction='ASC'"),
      });
    });

    it.each([
      ['first', beforeData(BASE, parameters)],
      ['last', afterData(BASE, parameters)],
    ])('replaces the sort in place with Parameters %s', (_, xml) => {
      const sorted = xml.replace('<computed-sort', '<slices />\n      <computed-sort');
      expect(planSortByField(sorted, sales)).toMatchObject({
        ...bySales,
        xml: sorted.replace("direction='DESC'", "direction='ASC'"),
      });
    });

    it('ignores a parameter caption on a matching measure name', () => {
      const slider = parameters.replace('[Parameter 1]', '[Sales]').replace('Top N', 'Slider');
      const xml = afterData(BASE, slider);
      expect(planSortByField(xml, { targetField, sortByField: 'Slider' })).toEqual({
        ok: false,
        reason: 'unknown sort-by field caption "Slider". Available sort-by field captions: Sales.',
      });
      expect(planSortByField(xml, sales)).toMatchObject(bySales);
    });

    it('sorts by a verified aggregate on a sheet with parameters', () => {
      expect(planSortByField(beforeData(withCalc, parameters), opts)).toMatchObject({
        ok: true,
        using,
      });
    });

    it('sorts by an aggregate calculated field when enabled', () => {
      expect(planSortByField(withCalc, opts)).toMatchObject({ ok: true, using });
    });

    it.each(['AGG(Availability)', 'agg(availability)', 'AGG([Availability])', '[Availability]'])(
      'suggests the same aggregate calculated field for %s',
      (sortByField) => {
        const result = planSortByField(withCalc, { ...opts, sortByField });
        const caption = sortByField === 'agg(availability)' ? 'availability' : 'Availability';
        expect(result).toEqual({
          ok: false,
          reason: `For ${sortByField}, use sortByField="${caption}". ${available}`,
        });
        const retry = /sortByField="([^"]+)"/.exec(result.ok ? '' : result.reason)?.[1];
        expect(planSortByField(withCalc, { ...opts, sortByField: retry ?? '' })).toMatchObject({
          ok: true,
          using,
        });
      },
    );

    it('names AGG when the requested aggregation differs', () => {
      expect(planSortByField(withCalc, { ...opts, sortByField: 'SUM(Availability)' })).toEqual({
        ok: false,
        reason: `"SUM(Availability)" doesn't match the aggregation on this sheet, which uses AGG(Availability). ${available}`,
      });
    });

    it('counts a shared calculated caption only when enabled', () => {
      const xml = withCalc.replace('Availability', 'Sales');
      expect(planSortByField(xml, { ...opts, sortByField: 'Sales' })).toEqual({
        ok: false,
        reason: 'ambiguous sort-by field caption "Sales" matched 2 fields.',
      });
      expect(planSortByField(xml, { targetField, sortByField: 'Sales' })).toMatchObject({
        ok: true,
        using: '[Superstore].[sum:Sales:qk]',
      });
      expect(planSortByField(xml, { ...opts, sortByField: 'AGG(Sales)' })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('use sortByField="[usr:Calculation_1:qk]"'),
      });
    });

    it('points a nominal calculated field to the available captions', () => {
      const xml = withCalc
        .replace(calcInstance, calcInstance.replace('quantitative', 'nominal'))
        .replace(' + [Superstore].[usr:Calculation_1:qk]', '');
      expect(planSortByField(xml, opts)).toEqual({
        ok: false,
        reason:
          '"Availability" is on this sheet. Pick a sort-by field from the available captions. Available sort-by field captions: Sales.',
      });
    });

    const withFormula = (formula: string): string =>
      withCalc.replace('SUM([Sales])', formula.replaceAll("'", '&apos;'));
    const withChild = withCalc.replace(
      calcInstance,
      calcInstance.replace(' />', '><table-calc /></column-instance>'),
    );
    const withReference = (formula: string): string =>
      withFormula('[Other] + [Other]').replace(
        '</datasource-dependencies>',
        `<column name='[Other]'><calculation class='tableau' formula='${formula}' /></column></datasource-dependencies>`,
      );

    it('allows repeated references and ignores function names in strings and field names', () => {
      const xml = withReference(
        'IF MIN([INDEX(]) = &quot;[Unknown] FIRST()&quot; THEN SUM([Sales]) END',
      ).replace(
        '</datasource-dependencies>',
        "<column name='[INDEX(]' /></datasource-dependencies>",
      );
      expect(planSortByField(xml, opts)).toMatchObject({ ok: true, using });
    });

    it('reads attributes with spaces around the equals sign', () => {
      const spaced = withCalc.replace("column='[Calculation_1]'", "column = '[Calculation_1]'");
      expect(planSortByField(spaced, opts)).toMatchObject({ ok: true, using });
    });

    const tableCalcRefusal = {
      ok: false,
      reason:
        '"Availability" is on this sheet. This tool can\'t sort by a table calculation. Available sort-by field captions: Sales.',
    };
    const unknownRefusal = {
      ok: false,
      reason:
        "\"Availability\" is on this sheet. This tool can't confirm this calculated field isn't a table calculation, so it can't sort by it. Available sort-by field captions: Sales.",
    };
    const tableFunctions = `
      FIRST INDEX LAST LOOKUP PREVIOUS_VALUE SIZE TOTAL
      RANK RANK_DENSE RANK_MODIFIED RANK_PERCENTILE RANK_UNIQUE
      RUNNING_AVG RUNNING_COUNT RUNNING_MAX RUNNING_MIN RUNNING_SUM
      SCRIPT_BOOL SCRIPT_INT SCRIPT_REAL SCRIPT_STR
      WINDOW_AVG WINDOW_CORR WINDOW_COUNT WINDOW_COVAR WINDOW_COVARP WINDOW_MEDIAN WINDOW_MAX
      WINDOW_MIN WINDOW_PERCENTILE WINDOW_STDEV WINDOW_STDEVP WINDOW_SUM WINDOW_VAR WINDOW_VARP
      MODEL_PERCENTILE MODEL_QUANTILE MODEL_EXTENSION_BOOL MODEL_EXTENSION_INT MODEL_EXTENSION_REAL MODEL_EXTENSION_STRING
      model_quantile
    `
      .trim()
      .split(/\s+/);

    it.each(tableFunctions)('refuses %s as a table calculation', (name) => {
      expect(planSortByField(withFormula(`${name}(SUM([Sales]))`), opts)).toEqual(tableCalcRefusal);
    });

    it.each([
      ['IF and ELSE', withFormula('IF SUM([Sales]) > 0 THEN SUM([Sales]) ELSE 0 END')],
      ['logical keywords', withFormula('IIF(SUM([Sales]) > 0 AND TRUE, 1, NULL)')],
      ['a fixed expression', withFormula('SUM({FIXED [Region] : SUM([Sales])})')],
      ['lowercase keywords', withFormula('case when SUM([Sales]) > 0 then 1 end')],
      ['scientific notation', withFormula('SUM ([Sales]) * 1e3')],
      ['a single-quoted RANK(', withFormula("IF MIN([Region]) = 'RANK(' THEN SUM([Sales]) END")],
      ['a doubled single quote', withFormula("IF MIN([Region]) = 'it''s' THEN SUM([Sales]) END")],
      ['an XML warning', withCalc.replace('Sales by Region', 'Sales � Region')],
      ['a field reference alone', withFormula('[Sales]')],
      [
        'a doubled quote in a string',
        withFormula('IF MIN([Region]) = "a""b" THEN SUM([Sales]) END'),
      ],
      ['decimal numbers', withFormula('SUM([Sales]) * 0.5 + .25 + 1.')],
    ])('sorts with %s', (_, xml) => {
      expect(planSortByField(xml, opts)).toMatchObject({ ok: true, using });
    });

    it.each(['&#x2028;', '&#x85;'])('ends a line comment at %s', (lineBreak) => {
      const xml = withFormula(`MIN([Sales]) // c${lineBreak}+ RUNNING_SUM(SUM([Sales]))`);
      expect(planSortByField(xml, opts)).toMatchObject({ ok: false });
    });

    const definition = "<calculation class='tableau' formula='SUM([Sales])' />";
    const withDefinition = (body: string): string => withCalc.replace(definition, body);
    const marker = "<table-calc ordering-type='Rows' />";
    it.each([
      ['an instance table calculation', withChild],
      ['a nested instance marker', withChild.replace('<table-calc />', `<x>${marker}</x>`)],
      ['a marker beside the calculation', withDefinition(definition + marker)],
      [
        'a backslash before a closing single quote',
        withFormula("IF MIN([Region]) = '\\' THEN RUNNING_SUM(SUM([Sales])) END // \\''"),
      ],
      ['a spaced closing tag', withChild.replace('</column-instance>', '</column-instance >')],
      [
        'a column table calculation',
        withCalc.replace("SUM([Sales])' />", "SUM([Sales])'><table-calc /></calculation>"),
      ],
      ['a formula call', withFormula('running_sum (SUM([Sales]))')],
      ['a model call', withFormula('MODEL_QUANTILE(0.5, SUM([Sales]), COUNT([Region]))')],
      [
        'a backslash before a closing quote',
        withFormula('IF MIN([Region]) = "\\" THEN RUNNING_SUM(SUM([Sales])) END // \\""'),
      ],
      [
        'a referenced model without a class',
        withReference('MODEL_PERCENTILE(SUM([Sales]), COUNT([Region]))').replace(
          "class='tableau' formula='MODEL",
          "formula='MODEL",
        ),
      ],
      [
        'an unknown dependency before a table calculation',
        withReference('INDEX()').replace('[Other] + [Other]', '[Missing] + [Other]'),
      ],
      ['a referenced table calculation', withReference('WINDOW_SUM(SUM([Sales]))')],
      [
        'a second declaration that has its own quick table calculation',
        withCalc.replace(
          calcInstance,
          calcInstance + calcInstance.replace(' />', '><table-calc /></column-instance>'),
        ),
      ],
      [
        'a referenced instance table calculation',
        withReference('SUM([Sales])').replace(
          '</datasource-dependencies>',
          "<column-instance column='[Other]' name='[usr:Other:qk]' derivation='User' type='quantitative'><table-calc /></column-instance></datasource-dependencies>",
        ),
      ],
    ])('refuses a table calculation with %s', (_, xml) => {
      expect(planSortByField(xml, opts)).toEqual(tableCalcRefusal);
    });

    const parameter = withFormula('SUM([Sales]) * [Parameters].[Rate]');
    const rate = parameters.replace('[Parameter 1]', '[Rate]');
    it.each(['[Rate]', '[Parameters].[Rate]'])(
      'cannot verify a calculation using %s from Parameters',
      (ref) => {
        expect(
          planSortByField(beforeData(withFormula(`SUM([Sales]) * ${ref}`), rate), opts),
        ).toEqual(unknownRefusal);
      },
    );

    const cross = withFormula('SUM([Other].[Sales])');
    const twoDeps = cross.replace(
      '</view>',
      "<datasource-dependencies datasource='Other' /></view>",
    );
    const otherInstance = calcInstance.replaceAll('Calculation_1', 'Other');
    it('finds a table calculation beyond a cycle for both matching fields', () => {
      const xml = withReference('[Calculation_1]')
        .replace('[Other] + [Other]', '[Other] + [Rank]')
        .replace("<column name='[Other]'", "<column caption='Availability' name='[Other]'")
        .replace(
          calcInstance,
          `${calcInstance}${otherInstance}
          <column name='[Rank]'><calculation class='tableau' formula='INDEX()' /></column>`,
        );
      expect(planSortByField(xml, opts)).toEqual(tableCalcRefusal);
    });

    const unsafeLeaf = withFormula('[Other]').replace(
      calcInstance,
      `${calcInstance}<column name='[Other]' />${otherInstance}`,
    );

    it.each([
      ['two datasources plus Parameters', beforeData(twoDeps, parameters)],
      ['a qualified field with two datasources', twoDeps],
    ])('explains the datasource guard for %s', (_, xml) => {
      expect(planSortByField(xml, opts)).toEqual({
        ok: false,
        reason:
          '"Availability" is on this sheet, but this sheet uses fields from more than one data source, so this tool can\'t sort it.',
      });
    });

    it('keeps the datasource guard for plain sorts and when disabled', () => {
      const refusal = {
        ok: false,
        reason: 'expected exactly one datasource-dependencies block to resolve field captions.',
      };
      expect(planSortByField(twoDeps, { ...opts, sortByField: 'Sales' })).toEqual(refusal);
      expect(planSortByField(beforeData(twoDeps, parameters), sales)).toEqual(refusal);
      expect(planSortByField(twoDeps, { ...opts, allowAggregateCalc: false })).toEqual(refusal);
    });

    it.each([
      [
        'an instance in Parameters',
        afterData(withCalc, parameters.replace('</datasource-dependencies>', `${SALES_CI}$&`)),
      ],
      ['two Parameters blocks', beforeData(afterData(withCalc, emptyParameters), parameters)],
      ['only Parameters', withCalc.replace("datasource='Superstore'", "datasource='Parameters'")],
      ['no block', withCalc.replace(/<\/?datasource-dependencies[^>]*>/g, '')],
      [
        'two blocks for one data source',
        withCalc.replace('</view>', "<datasource-dependencies datasource='Superstore' /></view>"),
      ],
    ])('keeps the datasource guard text with %s', (_, xml) => {
      expect(planSortByField(xml, opts)).toEqual({
        ok: false,
        reason: 'expected exactly one datasource-dependencies block to resolve field captions.',
      });
    });

    it.each([
      ['a missing calculation', withDefinition('')],
      ['an empty formula', withFormula('')],
      ['a blank formula', withFormula('  ')],
      ['a comment', withFormula('// test')],
      ['a block comment', withFormula(' /* test */ ')],
      ['a group', withDefinition('<group />')],
      ['a bin', withDefinition('<calculation class="bin" />')],
      ['another class', withDefinition(definition.replace('tableau', 'bin'))],
      ['two calculations', withDefinition(definition + definition)],
      ['a referenced blank calculation', withReference('  ')],
      [
        'a referenced non-Tableau calculation',
        withReference('SUM([Sales])').replace(definition, definition.replace('tableau', 'bin')),
      ],
      ['a referenced User field without a calculation', unsafeLeaf],
      ['a qualified field', cross],
      ['a parameter without a Parameters block', parameter],
      ['an undeclared bare name', withFormula('Nowhere * 1')],
      [
        'a bare table calculation reference',
        withReference('RUNNING_SUM(SUM([Sales]))')
          .replace('[Other] + [Other]', 'Calc_RunningProfit * 1')
          .replace('[Other]', '[Calc_RunningProfit]'),
      ],
      ['a qualified field whose names both exist', withFormula('SUM([Region].[Sales])')],
      ['a comment inside a qualified field', withFormula('SUM([Region] /**/ . [Sales])')],
      ['an unterminated block comment', withFormula('SUM([Sales]) /*')],
      ['a full-width parenthesis', withFormula('RUNNING_SUM\uff08SUM([Sales])\uff09')],
      [
        'mixed matches for the caption',
        withFormula('INDEX()').replace(
          calcInstance,
          `${calcInstance}<column caption='Availability' name='[Other]' />${otherInstance}`,
        ),
      ],
      ['a cycle', withReference('[Calculation_1]')],
      ['an undeclared field', withFormula('SUM([Missing])')],
      [
        'a duplicate column',
        withCalc.replace(
          '</datasource-dependencies>',
          "<column caption='Availability' name='[Calculation_1]' /></datasource-dependencies>",
        ),
      ],
      ['a duplicate instance', withCalc.replace(calcInstance, calcInstance + calcInstance)],
      ['malformed XML', withCalc.replace('</worksheet>', '</wrong>')],
    ])('reports an unverified calculation with %s', (_, xml) => {
      expect(planSortByField(xml, opts)).toEqual(unknownRefusal);
    });

    const avgSales = SALES_CI.replace("derivation='Sum'", "derivation='Avg'").replace(
      'sum:',
      'avg:',
    );

    it.each([
      ['Availability', 'Availability'],
      ['AGG(Availability)', 'Availability'],
      ['agg(availability)', 'availability'],
    ])('explains why %s cannot be the sort key', (sortByField, caption) => {
      expect(planSortByField(withCalc, { targetField, sortByField })).toEqual({
        ok: false,
        reason: `"${caption}" is on this sheet. This tool can't sort by a calculated field with derivation="User". Available sort-by field captions: Sales.`,
      });
    });

    it('points a dimension to the available sort-by fields', () => {
      expect(planSortByField(BASE, { targetField, sortByField: 'Region' })).toEqual({
        ok: false,
        reason:
          '"Region" is on this sheet. Pick a sort-by field from the available captions. Available sort-by field captions: Sales.',
      });
    });

    it.each([
      ['AGG([Availability])', 'Availability'],
      ['[Availability]', 'Availability'],
    ])('explains why bracketed %s cannot be the sort key', (sortByField, caption) => {
      expect(planSortByField(withCalc, { targetField, sortByField })).toEqual({
        ok: false,
        reason: `"${caption}" is on this sheet. This tool can't sort by a calculated field with derivation="User". Available sort-by field captions: Sales.`,
      });
    });

    it.each(['SUM([Sales])', '[Sales]', 'sum( sales )'])(
      'suggests a retry that resolves for %s',
      (sortByField) => {
        const r = planSortByField(BASE, { targetField, sortByField });
        expect(r).toEqual({
          ok: false,
          reason: `For ${sortByField}, use sortByField="${sortByField === 'sum( sales )' ? 'sales' : 'Sales'}". Available sort-by field captions: Sales.`,
        });
        const retry = /sortByField="([^"]+)"/.exec(r.ok ? '' : r.reason)?.[1];
        expect(planSortByField(BASE, { targetField, sortByField: retry ?? '' })).toMatchObject({
          ok: true,
          using: '[Superstore].[sum:Sales:qk]',
        });
      },
    );

    it('reads CNT and CNTD as the Count and CountD aggregations', () => {
      const countSales = SALES_CI.replace("derivation='Sum'", "derivation='Count'");
      const xml = BASE.replace(SALES_CI, countSales).replaceAll('sum:Sales', 'cnt:Sales');
      expect(planSortByField(xml, { targetField, sortByField: 'CNT(Sales)' })).toEqual({
        ok: false,
        reason: 'For CNT(Sales), use sortByField="Sales". Available sort-by field captions: Sales.',
      });
      expect(planSortByField(BASE, { targetField, sortByField: 'CNTD(Sales)' })).toEqual({
        ok: false,
        reason:
          '"CNTD(Sales)" doesn\'t match the aggregation on this sheet, which uses SUM(Sales). Available sort-by field captions: Sales.',
      });
    });

    it('names the sheet aggregation when AGG wraps a plain measure', () => {
      expect(planSortByField(BASE, { targetField, sortByField: 'AGG(Sales)' })).toEqual({
        ok: false,
        reason:
          '"AGG(Sales)" doesn\'t match the aggregation on this sheet, which uses SUM(Sales). Available sort-by field captions: Sales.',
      });
    });

    it('suggests a bare caption only for the same aggregation', () => {
      expect(planSortByField(BASE, { targetField, sortByField: 'SUM(Sales)' })).toEqual({
        ok: false,
        reason: 'For SUM(Sales), use sortByField="Sales". Available sort-by field captions: Sales.',
      });
    });

    it('refuses a different aggregation and names the one on the sheet', () => {
      const xml = BASE.replace(SALES_CI, avgSales).replaceAll('sum:Sales', 'avg:Sales');
      expect(planSortByField(xml, { targetField, sortByField: 'SUM(Sales)' })).toEqual({
        ok: false,
        reason:
          '"SUM(Sales)" doesn\'t match the aggregation on this sheet, which uses AVG(Sales). Available sort-by field captions: Sales.',
      });
    });

    it('points to the one instance with the asked aggregation when the caption is shared', () => {
      const xml = BASE.replace(SALES_CI, SALES_CI + avgSales);
      expect(planSortByField(xml, { targetField, sortByField: 'Sales' })).toEqual({
        ok: false,
        reason: 'ambiguous sort-by field caption "Sales" matched 2 fields.',
      });
      expect(planSortByField(xml, { targetField, sortByField: 'SUM(Sales)' })).toEqual({
        ok: false,
        reason:
          'For SUM(Sales), use sortByField="[sum:Sales:qk]". Available sort-by field captions: Sales, Sales.',
      });
      expect(planSortByField(xml, { targetField, sortByField: '[sum:Sales:qk]' })).toMatchObject({
        ok: true,
        using: '[Superstore].[sum:Sales:qk]',
      });
    });

    it('stays ambiguous when two instances share the asked aggregation', () => {
      const xml = BASE.replace(
        SALES_CI,
        SALES_CI + SALES_CI.replace('sum:Sales:qk', 'sum:Sales:qk2'),
      );
      expect(planSortByField(xml, { targetField, sortByField: 'SUM(Sales)' })).toEqual({
        ok: false,
        reason: 'ambiguous sort-by field caption "SUM(Sales)" matched 2 fields.',
      });
    });

    it('gives no hint toward a table-calc instance', () => {
      const pcto = SALES_CI.replace('sum:Sales', 'pcto:sum:Sales').replace(
        ' />',
        "><table-calc ordering-type='Rows' type='PctTotal' /></column-instance>",
      );
      const xml = BASE.replace(SALES_CI, avgSales + pcto).replace(
        '<cols>[Superstore].[sum:Sales:qk]</cols>',
        '<cols>[Superstore].[avg:Sales:qk] + [Superstore].[pcto:sum:Sales:qk]</cols>',
      );
      expect(planSortByField(xml, { targetField, sortByField: 'SUM(Sales)' })).toEqual({
        ok: false,
        reason:
          '"SUM(Sales)" doesn\'t match the aggregation on this sheet, which uses AVG(Sales). Available sort-by field captions: Sales.',
      });
    });

    describe('a quick table calculation on the sheet', () => {
      const quick = (ci: string): string =>
        ci
          .replace("name='[", "name='[pcto:")
          .replace(' />', "><table-calc ordering-type='Rows' type='PctTotal' /></column-instance>");
      const besideSum = BASE.replace(SALES_CI, SALES_CI + quick(SALES_CI)).replace(
        '</cols>',
        ' + [Superstore].[pcto:sum:Sales:qk]</cols>',
      );
      const onlyQuick = BASE.replace(SALES_CI, quick(SALES_CI)).replaceAll(
        '[Superstore].[sum:Sales:qk]',
        '[Superstore].[pcto:sum:Sales:qk]',
      );
      const besideCalc = withCalc
        .replace(calcInstance, calcInstance + quick(calcInstance))
        .replace('</cols>', ' + [Superstore].[pcto:usr:Calculation_1:qk]</cols>');
      const tableCalc = (value: string, captions: string): { ok: false; reason: string } => ({
        ok: false,
        reason: `"${value}" is on this sheet. This tool can't sort by a table calculation. Available sort-by field captions: ${captions}.`,
      });

      it.each(['[pcto:sum:Sales:qk]', '[Superstore].[pcto:sum:Sales:qk]'])(
        'refuses %s on a measure',
        (sortByField) => {
          expect(planSortByField(besideSum, { targetField, sortByField })).toEqual(
            tableCalc(sortByField, 'Sales'),
          );
          expect(planSortByField(besideSum, { ...opts, sortByField })).toEqual(
            tableCalc(sortByField, 'Sales'),
          );
        },
      );

      it.each(['Sales', '[sum:Sales:qk]'])('sorts by the plain measure for %s', (sortByField) => {
        expect(planSortByField(besideSum, { targetField, sortByField })).toMatchObject(bySales);
      });

      it('refuses a measure whose only instance is one', () => {
        expect(planSortByField(onlyQuick, sales)).toEqual(tableCalc('Sales', '(none)'));
      });

      it.each(['Availability', '[usr:Calculation_1:qk]'])(
        'sorts by the plain calculated field for %s',
        (sortByField) => {
          expect(planSortByField(besideCalc, { ...opts, sortByField })).toMatchObject({
            ok: true,
            using,
          });
        },
      );

      it('refuses the quick table calculation on the calculated field', () => {
        const sortByField = '[pcto:usr:Calculation_1:qk]';
        expect(planSortByField(besideCalc, { ...opts, sortByField })).toEqual(
          tableCalc(sortByField, 'Availability, Calculation_1, Sales'),
        );
      });

      it('reads a closing tag with a space before the bracket', () => {
        const spaced = (xml: string): string =>
          xml.replaceAll('</column-instance>', '</column-instance >');
        const sortByField = '[pcto:sum:Sales:qk]';
        expect(planSortByField(spaced(besideSum), { targetField, sortByField })).toEqual(
          tableCalc(sortByField, 'Sales'),
        );
        const plain = besideSum.replace(SALES_CI, SALES_CI.replace(' />', '></column-instance >'));
        expect(
          planSortByField(spaced(plain), { targetField, sortByField: '[sum:Sales:qk]' }),
        ).toMatchObject(bySales);
      });

      it('reads a quick table calculation after an attribute holding "/>"', () => {
        const noted = besideSum.replace(
          "'quantitative'><table-calc",
          "'quantitative' note='/>'><table-calc",
        );
        const sortByField = '[pcto:sum:Sales:qk]';
        expect(planSortByField(noted, { targetField, sortByField })).toEqual(
          tableCalc(sortByField, 'Sales'),
        );
      });
    });

    it.each([
      [
        'a decoded name that matches another field',
        (xml: string) =>
          xml
            .replace(
              SALES_COL,
              "<column caption='Sales' datatype='real' name='[P&amp;amp;L]' role='measure' type='quantitative' />" +
                "<column caption='Costs' datatype='real' name='[P&amp;L]' role='measure' type='quantitative' />",
            )
            .replace(
              SALES_CI,
              SALES_CI.replaceAll('Sales', 'P&amp;amp;L') +
                avgSales.replaceAll('Sales', 'P&amp;amp;L') +
                SALES_CI.replaceAll('Sales', 'P&amp;L'),
            )
            .replaceAll('[Superstore].[sum:Sales:qk]', '[Superstore].[sum:P&amp;amp;L:qk]'),
      ],
      [
        'a name that is also another field caption',
        (xml: string) =>
          xml
            .replace(
              SALES_COL,
              SALES_COL +
                "<column caption='[sum:Sales:qk]' datatype='real' name='[Profit]' role='measure' type='quantitative' />",
            )
            .replace(SALES_CI, SALES_CI + avgSales + SALES_CI.replaceAll('Sales', 'Profit')),
      ],
    ])('gives no hint when retrying it would not select the same field: %s', (_, edit) => {
      expect(planSortByField(edit(BASE), { targetField, sortByField: 'SUM(Sales)' })).toEqual({
        ok: false,
        reason: 'ambiguous sort-by field caption "SUM(Sales)" matched 2 fields.',
      });
    });

    it('resolves a literal aggregation-like caption before interpreting the wrapper', () => {
      const xml = BASE.replace(SALES_COL, "<column caption='SUM(Sales)' name='[Revenue]' />")
        .replaceAll('[Sales]', '[Revenue]')
        .replaceAll('sum:Sales', 'sum:Revenue');
      expect(planSortByField(xml, { targetField, sortByField: 'SUM(Sales)' })).toMatchObject({
        ok: true,
        using: '[Superstore].[sum:Revenue:qk]',
      });
    });

    it.each(['YEAR(Order Date)', 'SUM(AVG(Sales))', 'Missing Field'])(
      'keeps the unknown caption reason for %s',
      (sortByField) => {
        const xml = BASE.replace(REGION_COL, "<column caption='Order Date' name='[Region]' />");
        expect(planSortByField(xml, { targetField, sortByField })).toEqual({
          ok: false,
          reason: `unknown sort-by field caption "${sortByField}". Available sort-by field captions: Sales.`,
        });
      },
    );
  });

  it.each(['Region', 'AGG(Sales)', 'SUM(Sales)', 'Missing Field'])(
    'falls back to sortByColumnRef when %s is refused',
    (sortByField) => {
      // The binder declares the fallback field before it passes the ref.
      const withProfit = BASE.replace(
        SALES_CI,
        SALES_CI + SALES_CI.replaceAll('Sales', 'Profit'),
      ).replace(SALES_COL, SALES_COL + SALES_COL.replace('Sales', 'Profit'));
      expect(
        planSortByFieldOnCategoricalAxis(withProfit, {
          sortByField,
          sortByColumnRef: '[Superstore].[sum:Profit:qk]',
          direction: 'DESC',
        }),
      ).toMatchObject({ ok: true, using: '[Superstore].[sum:Profit:qk]' });
    },
  );

  it('explains why a measure cannot be the sort target', () => {
    expect(planSortByField(BASE, { targetField: 'Sales', sortByField: 'Sales' })).toEqual({
      ok: false,
      reason:
        '"Sales" is on this sheet. This tool can\'t use this field as the sort target. Available target field captions: Region.',
    });
  });

  it('refuses an unknown target caption with a clear field message', () => {
    const r = planSortByField(WATERFALL, {
      targetField: 'Missing Field',
      sortByField: 'display_order',
      direction: 'DESC',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/target field/i);
    expect(r.reason).toMatch(/Missing Field/);
  });

  it('auto-detects the single categorical axis when targetField is omitted (never throws)', () => {
    // The observed crash: only the sort-by measure is named, no targetField. It must route
    // to the single shelf axis (line_item) and succeed, not throw on undefined.trim().
    const r = planSortByField(WATERFALL, {
      sortByField: 'display_order',
      direction: 'DESC',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[none:line_item:nk]');
    expect(r.using).toBe('[Superstore].[sum:display_order:qk]');
    expect(r.xml).toContain(
      "<computed-sort column='[Superstore].[none:line_item:nk]' direction='DESC' using='[Superstore].[sum:display_order:qk]' />",
    );
  });

  it('treats an empty-string targetField the same as omitted (auto-detects the axis)', () => {
    const r = planSortByField(WATERFALL, {
      targetField: '   ',
      sortByField: 'display_order',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[none:line_item:nk]');
  });

  const nestedGroupCountry = (rows: string): string =>
    withDeps(
      "<column caption='Group' datatype='string' name='[Group]' role='dimension' type='nominal' />" +
        "<column caption='Country' datatype='string' name='[Country]' role='dimension' type='nominal' />" +
        SALES_COL +
        "<column-instance column='[Group]' derivation='None' name='[none:Group:nk]' pivot='key' type='nominal' />" +
        "<column-instance column='[Country]' derivation='None' name='[none:Country:nk]' pivot='key' type='nominal' />" +
        SALES_CI,
    )
      .replace(/<computed-sort[^>]*\/>/, '')
      .replace('<rows>[Superstore].[none:Region:nk]</rows>', `<rows>${rows}</rows>`);

  it('omitted targetField sorts a nested YEAR date-part pill, not the outer plain dim', () => {
    // Live Desktop (2026-09-04): Rows Region / YEAR(Order Date) sorts YEAR, not Region.
    // YEAR is ordinal + derivation Year — not nominal/None — and must still be the target.
    const xml = withDeps(
      REGION_COL +
        "<column caption='Order Date' datatype='date' name='[Order Date]' role='dimension' type='ordinal' />" +
        SALES_COL +
        REGION_CI +
        "<column-instance column='[Order Date]' derivation='Year' name='[yr:Order Date:ok]' pivot='key' type='ordinal' />" +
        SALES_CI,
    )
      .replace(/<computed-sort[^>]*\/>/, '')
      .replace(
        '<rows>[Superstore].[none:Region:nk]</rows>',
        '<rows>[Superstore].[none:Region:nk] / [Superstore].[yr:Order Date:ok]</rows>',
      );
    const r = planSortByField(xml, { sortByField: 'Sales', direction: 'ASC' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[yr:Order Date:ok]');
    expect(r.using).toBe('[Superstore].[sum:Sales:qk]');
  });

  it('explicit targetField can name a YEAR date-part CI', () => {
    const xml = withDeps(
      REGION_COL +
        "<column caption='Order Date' datatype='date' name='[Order Date]' role='dimension' type='ordinal' />" +
        SALES_COL +
        REGION_CI +
        "<column-instance column='[Order Date]' derivation='Year' name='[yr:Order Date:ok]' pivot='key' type='ordinal' />" +
        SALES_CI,
    )
      .replace(/<computed-sort[^>]*\/>/, '')
      .replace(
        '<rows>[Superstore].[none:Region:nk]</rows>',
        '<rows>[Superstore].[none:Region:nk] / [Superstore].[yr:Order Date:ok]</rows>',
      );
    const r = planSortByField(xml, {
      targetField: '[yr:Order Date:ok]',
      sortByField: 'Sales',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[yr:Order Date:ok]');
  });

  it('resolves a decoded P&L qualified sortByField against an XML-escaped datasource name', () => {
    const xml = BASE.replaceAll('Superstore', 'P&amp;L Data').replace(/<computed-sort[^>]*\/>/, '');
    const r = planSortByField(xml, {
      targetField: 'Region',
      sortByField: '[P&L Data].[sum:Sales:qk]',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.using).toBe('[P&L Data].[sum:Sales:qk]');
    expect(r.xml).toContain("using='[P&amp;L Data].[sum:Sales:qk]'");
    expect(r.xml).not.toContain('P&amp;amp;L');
  });

  it('omitted targetField sorts the innermost pill on a nested same-shelf pair', () => {
    const r = planSortByField(
      nestedGroupCountry('[Superstore].[none:Group:nk] / [Superstore].[none:Country:nk]'),
      { sortByField: 'Sales', direction: 'ASC' },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[none:Country:nk]');
    expect(r.using).toBe('[Superstore].[sum:Sales:qk]');
  });

  it('omitted targetField still sorts innermost when Tableau wraps the nested shelf in grouping parens', () => {
    const r = planSortByField(
      nestedGroupCountry('([Superstore].[none:Group:nk] / [Superstore].[none:Country:nk])'),
      { sortByField: 'Sales' },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[none:Country:nk]');
  });

  it('explicit targetField still sorts an outer nested pill', () => {
    const r = planSortByField(
      nestedGroupCountry('[Superstore].[none:Group:nk] / [Superstore].[none:Country:nk]'),
      { targetField: 'Group', sortByField: 'Sales' },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[none:Group:nk]');
  });

  it('resolves sortByField from a datasource-qualified column-instance ref', () => {
    const r = planSortByField(
      nestedGroupCountry('[Superstore].[none:Group:nk] / [Superstore].[none:Country:nk]'),
      { sortByField: '[Superstore].[sum:Sales:qk]' },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.using).toBe('[Superstore].[sum:Sales:qk]');
    expect(r.column).toBe('[Superstore].[none:Country:nk]');
  });

  it('refuses (never throws) when targetField is omitted and no axis can be identified', () => {
    // Two categorical axes on shelves → the auto-detect is ambiguous; refuse cleanly.
    const twoAxis = withDeps(
      REGION_COL +
        "<column datatype='string' name='[Category]' role='dimension' type='nominal' />" +
        SALES_COL +
        REGION_CI +
        "<column-instance column='[Category]' derivation='None' name='[none:Category:nk]' pivot='key' type='nominal' />" +
        SALES_CI,
    )
      .replace(/<computed-sort[^>]*\/>/, '')
      .replace(
        '<cols>[Superstore].[sum:Sales:qk]</cols>',
        '<cols>[Superstore].[none:Category:nk]</cols>',
      );
    const r = planSortByField(twoAxis, { sortByField: 'Sales' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/more than one categorical axis/i);
    expect(r.reason).toMatch(/Region/i);
    expect(r.reason).toMatch(/Category/i);
    expect(r.reason).toMatch(/targetField/i);
  });
});

describe('appliedSortByFieldDirection — distinguishes wrong-direction from never-landed', () => {
  const COL = '[Superstore].[none:line_item:nk]';
  const USING = '[Superstore].[sum:display_order:qk]';
  const withSort = (direction: string): string =>
    BASE.replace(
      /<datasource-dependencies datasource='Superstore'>[\s\S]*?<\/datasource-dependencies>/,
      `<datasource-dependencies datasource='Superstore'>${LINE_ITEM_COL}${DISPLAY_ORDER_COL}${LINE_ITEM_CI}${DISPLAY_ORDER_CI}</datasource-dependencies>`,
    ).replace(
      /<computed-sort[^>]*\/>/,
      `<computed-sort column='${COL}' direction='${direction}' using='${USING}' />`,
    );

  it('returns the direction that actually landed (ASC when DESC was requested)', () => {
    // The wrong-direction readback: the node is present, so this is NOT a never-landed miss.
    expect(appliedSortByFieldDirection(withSort('ASC'), COL, USING)).toBe('ASC');
    expect(appliedSortByFieldDirection(withSort('DESC'), COL, USING)).toBe('DESC');
  });

  it('returns null when no matching computed-sort landed at all (async-settle miss)', () => {
    const noSort = BASE.replace(/<computed-sort[^>]*\/>/, '');
    expect(appliedSortByFieldDirection(noSort, COL, USING)).toBeNull();
  });

  it('confirmSortByFieldApplied stays false on the wrong direction (no false success)', () => {
    // The two helpers agree: applied ASC never confirms the requested DESC.
    expect(confirmSortByFieldApplied(withSort('ASC'), COL, USING, 'DESC')).toBe(false);
    expect(appliedSortByFieldDirection(withSort('ASC'), COL, USING)).toBe('ASC');
  });

  it('neither throws nor false-positives on a column ref containing a quote', () => {
    const quoted = "[none:O'Brien:nk]";
    const withQuoted = `<worksheet name='q' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table><view>
        <computed-sort column="${quoted}" direction='ASC' using="${USING}" />
      </view></table>
    </worksheet>`;
    expect(appliedSortByFieldDirection(withQuoted, quoted, USING)).toBe('ASC');
    expect(appliedSortByFieldDirection(withQuoted, '[none:Other:nk]', USING)).toBeNull();
  });
});

describe('planSortByField — nested sortDirection.direction is honored', () => {
  const WATERFALL = BASE.replace(
    /<datasource-dependencies datasource='Superstore'>[\s\S]*?<\/datasource-dependencies>/,
    `<datasource-dependencies datasource='Superstore'>${LINE_ITEM_COL}${DISPLAY_ORDER_COL}${LINE_ITEM_CI}${DISPLAY_ORDER_CI}</datasource-dependencies>`,
  )
    .replaceAll('[Superstore].[none:Region:nk]', '[Superstore].[none:line_item:nk]')
    .replaceAll('[Superstore].[sum:Sales:qk]', '[Superstore].[sum:display_order:qk]')
    .replace(/<computed-sort[^>]*\/>/, '');

  it('applies DESC when the planner is given DESC (the value the tool derives from the nested alias)', () => {
    // The tool normalizes sortDirection.direction into this DESC before calling the planner;
    // this pins the planner half — DESC in must produce direction='DESC', never a silent ASC.
    const r = planSortByField(WATERFALL, {
      targetField: 'Line Item',
      sortByField: 'display_order',
      direction: 'DESC',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.direction).toBe('DESC');
    expect(r.xml).toContain(
      "<computed-sort column='[Superstore].[none:line_item:nk]' direction='DESC' using='[Superstore].[sum:display_order:qk]' />",
    );
    expect(r.xml).not.toContain("direction='ASC'");
  });
});

describe('planSortDirection — INSERT a sort on an unsorted simple bar', () => {
  // The unsorted single-dim/single-measure bar: BASE with its <computed-sort> removed —
  // the exact shape magnitude-simple-bar.xml ships, minus the sort node.
  const UNSORTED = BASE.replace(/<computed-sort[^>]*\/>/, '');

  it('inserts a safe self-closing computed-sort (desc) with template placement/attributes', () => {
    const r = planSortDirection(UNSORTED, { direction: 'DESC' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.column).toBe('[Superstore].[none:Region:nk]');
    expect(r.direction).toBe('DESC');

    // Mirrors magnitude-simple-bar.xml:24 exactly (column = dim CI, using = measure CI).
    expect(r.xml).toContain(
      "<computed-sort column='[Superstore].[none:Region:nk]' direction='DESC' using='[Superstore].[sum:Sales:qk]' />",
    );
    // Exactly one sort node (no accidental duplicate) and the XML still parses.
    expect([...r.xml.matchAll(/<computed-sort\b/g)]).toHaveLength(1);
    expect(parseXml(r.xml)?.documentElement).toBeTruthy();

    // Placed after the dependencies anchor and before <aggregation> (template ordering).
    const sortIdx = r.xml.indexOf('<computed-sort');
    expect(sortIdx).toBeGreaterThan(r.xml.indexOf('</datasource-dependencies>'));
    expect(sortIdx).toBeLessThan(r.xml.indexOf('<aggregation'));
  });

  it('honors the requested direction on insert (ASC)', () => {
    const r = planSortDirection(UNSORTED, { direction: 'ASC' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toContain(
      "<computed-sort column='[Superstore].[none:Region:nk]' direction='ASC' using='[Superstore].[sum:Sales:qk]' />",
    );
  });

  it('round-trip: the inserted node passes the SAME preflight validation the apply path runs', () => {
    const r = planSortDirection(UNSORTED, { direction: 'DESC' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Mirror refineWorksheet.ts: ensureUserNamespace(patched) → runValidation(_, 'worksheet').
    const result = runValidation(ensureUserNamespace(r.xml), 'worksheet');
    expect(result.valid).toBe(true);
    expect(result.issues.filter((i) => i.severity === 'error')).toEqual([]);
    // Specifically NOT the crashing nested form.
    expect(result.issues.some((i) => i.ruleId === 'computed-sort-crash')).toBe(false);
    // And the inserted sort is confirmable by the same readback check the tool uses.
    expect(confirmSortDirectionApplied(r.xml, r.column, 'DESC')).toBe(true);
  });
});

describe('planSortDirection — INSERT refusals (richer shapes keep the no-sort refusal)', () => {
  const stripSort = (xml: string): string => xml.replace(/<computed-sort[^>]*\/>/, '');

  it('refuses to insert when a second measure makes the ranking key ambiguous', () => {
    const xml = stripSort(
      withDeps(
        REGION_COL +
          SALES_COL +
          "<column datatype='real' name='[Profit]' role='measure' type='quantitative' />" +
          REGION_CI +
          SALES_CI +
          "<column-instance column='[Profit]' derivation='Sum' name='[sum:Profit:qk]' pivot='key' type='quantitative' />",
      ),
    );
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it('refuses to insert when the sheet uses a calculated field', () => {
    const xml = stripSort(
      withDeps(
        REGION_COL +
          SALES_COL +
          REGION_CI +
          "<column-instance column='[Calculation_1]' derivation='User' name='[usr:Calculation_1:qk]' pivot='key' type='quantitative' />",
      ),
    );
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it('refuses to insert when a table calc is present', () => {
    // Still one dim + one measure CI (derivation Sum), but the measure carries a
    // <table-calc> child → out of the simple-bar envelope; the guard keeps the refusal.
    const xml = stripSort(BASE).replace(
      SALES_CI,
      "<column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative'><table-calc ordering-type='Rows' /></column-instance>",
    );
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it('refuses to insert on a dual-axis / multi-pane sheet', () => {
    const xml = stripSort(BASE).replace(
      '</panes>',
      "  <pane><view><breakdown value='auto' /></view><mark class='Line' /></pane>\n    </panes>",
    );
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it('refuses to insert when the dimension is not bound to a shelf (sort would dangle)', () => {
    // 1 dim + 1 measure, but the dimension pill is not on rows/cols → the computed-sort
    // would couple to a pill that isn't placed; keep the refusal rather than guess.
    const xml = stripSort(BASE).replace('<rows>[Superstore].[none:Region:nk]</rows>', '<rows />');
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it('refuses to insert when the same dimension is bound to BOTH shelves (P1c)', () => {
    // rows AND cols both carry the dimension CI, so this is not the verified simple-bar
    // shape (dim on exactly one shelf, measure on the other). The old `includes` check
    // over the concatenated shelves would pass; the per-shelf binding must refuse.
    const xml = stripSort(BASE).replace(
      '<cols>[Superstore].[sum:Sales:qk]</cols>',
      '<cols>[Superstore].[none:Region:nk] / [Superstore].[sum:Sales:qk]</cols>',
    );
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it('refuses to insert when more than one datasource-dependencies block is present (P1b)', () => {
    // A second dependency block (column metadata only) leaves the primary Region/Sales
    // CIs unambiguous, but insertion would land between the two blocks — refuse unless
    // there is EXACTLY one dependency block.
    const xml = stripSort(BASE).replace(
      '</datasource-dependencies>',
      "</datasource-dependencies>\n      <datasource-dependencies datasource='Superstore'>" +
        "<column datatype='string' name='[Segment]' role='dimension' type='nominal' /></datasource-dependencies>",
    );
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it('refuses to insert when the datasource name carries XML-special characters (P1a)', () => {
    // A datasource whose name contains an apostrophe/ampersand would be interpolated raw
    // into single-quoted attributes → malformed XML. The shelves here reference the same
    // name (double-quoted, apostrophe-safe source) so shelf-binding passes and the ONLY
    // reason to refuse is the unescaped special char in the built column/using values.
    const xml = stripSort(BASE)
      .replace(
        "<datasource-dependencies datasource='Superstore'>",
        '<datasource-dependencies datasource="Bob\'s &amp; Sons">',
      )
      .replaceAll('[Superstore].', "[Bob's &amp; Sons].");
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });

  it("refuses to insert when the only 'dimension' is the Measure Names pseudo-field (P2)", () => {
    // Measure Names ([:Measure Names], nominal/None) matches the dimension pattern but is
    // an internal pseudo-CI, not a real categorical dimension — exclude it so the sheet
    // has no dimension to order and the insert refuses.
    const xml = stripSort(
      withDeps(
        "<column datatype='string' name='[:Measure Names]' role='dimension' type='nominal' />" +
          SALES_COL +
          "<column-instance column='[:Measure Names]' derivation='None' name='[none:Measure Names:nk]' pivot='key' type='nominal' />" +
          SALES_CI,
      ),
    ).replace(
      '<rows>[Superstore].[none:Region:nk]</rows>',
      '<rows>[Superstore].[none:Measure Names:nk]</rows>',
    );
    const r = planSortDirection(xml, { direction: 'DESC' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/no <computed-sort>/i);
  });
});

describe('confirmSortDirectionApplied', () => {
  it('confirms the flipped direction on readback and rejects the stale one', () => {
    const r = planSortDirection(BASE, { direction: 'ASC' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(confirmSortDirectionApplied(r.xml, r.column, 'ASC')).toBe(true);
    expect(confirmSortDirectionApplied(BASE, r.column, 'ASC')).toBe(false);
  });

  it('neither throws nor false-positives on a column ref containing a quote', () => {
    const quoted = "[sum:O'Brien Sales:qk]";
    const withSort = `<worksheet name='q' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table><view>
        <computed-sort column="${quoted}" direction='ASC' />
      </view></table>
    </worksheet>`;
    expect(confirmSortDirectionApplied(withSort, quoted, 'ASC')).toBe(true);
    expect(confirmSortDirectionApplied(withSort, quoted, 'DESC')).toBe(false);
    expect(confirmSortDirectionApplied(withSort, "x' or @column!='", 'ASC')).toBe(false);
  });
});

describe('planSortByFieldOnCategoricalAxis — anchor_category coexistence (waterfall seam)', () => {
  // The real part-to-whole-waterfall template, field-rewritten and anchor-spliced exactly as
  // bind-template produces it: <cols> carries the axis [none:line_item:nk], while binding
  // anchor_category adds a SECOND nominal/None CI [none:category:nk] that lives ONLY inside
  // the exclude <filter>. Before the fix, that filter-only CI was counted as a rival axis and
  // tripped "more than one categorical axis is present; sort is ambiguous." — so a waterfall
  // could never carry both an anchor AND a proposal sort. The DS name is `P&L Data` (ampersand)
  // to prove the shelf-membership check works against XML-escaped refs, not just clean names.
  const WATERFALL_XML = readTemplate('part-to-whole-waterfall')!;
  const DS = 'P&L Data';
  const anchoredWaterfall = (): string => {
    const mapping = {
      Profit: `[${DS}].[sum:amount:qk]`,
      'Sub-Category': `[${DS}].[none:line_item:nk]`,
      'Anchor Category': `[${DS}].[none:category:nk]`,
      '{{field_base_1}}': `[${DS}].[sum:amount:qk]`,
      '{{field_base_2}}': `[${DS}].[none:line_item:nk]`,
    };
    const rewritten = rewriteFieldReferences(
      ensureUserNamespace(WATERFALL_XML),
      mapping,
      DS,
      undefined,
      {
        templateSlots: [
          { template_field: 'Profit', required: true, bindable: true },
          { template_field: 'Sub-Category', required: true, bindable: true },
          { template_field: 'Anchor Category', required: false, bindable: true },
        ],
      },
    );
    return spliceWaterfallAnchorFilter(rewritten, mapping);
  };

  it('sorts the shelf axis even when an anchor_category filter adds a second dimension CI', () => {
    const xml = anchoredWaterfall();
    // Sanity: two nominal/None CIs are present (the axis + the anchor filter's), so this
    // exercises the exact multi-dimension shape that used to be refused.
    const nominalNoneCis = [...xml.matchAll(/<column-instance\b[^>]*\/?>/g)].filter(
      (m) => /derivation=(?:'None'|"None")/.test(m[0]) && /type=(?:'nominal'|"nominal")/.test(m[0]),
    );
    expect(nominalNoneCis.length).toBeGreaterThanOrEqual(2);

    // Production path (bindTemplate.applyProposalSplices): the sort-by measure resolves
    // exactly in the schema, so a DS-qualified columnRef is passed in — caption resolution of
    // the measure is bypassed. The seam being tested is the DIMENSION-axis selection, not the
    // measure lookup, so pin the measure deterministically the way the real caller does.
    const sorted = planSortByFieldOnCategoricalAxis(xml, {
      sortByField: 'Profit',
      sortByColumnRef: `[${DS}].[sum:amount:qk]`,
      direction: 'DESC',
    });

    // Fail-before: this returned { ok:false, reason:'more than one categorical axis…' }.
    expect(sorted.ok).toBe(true);
    if (!sorted.ok) return;
    // The sort targets the SHELF axis (line_item), never the filter-only anchor (category).
    // The plan returns logical (decoded) refs; emission escapeXml's once into the node.
    expect(sorted.column).toBe('[P&L Data].[none:line_item:nk]');
    expect(sorted.column).not.toContain('none:category:nk');
    expect(sorted.xml).toContain("column='[P&amp;L Data].[none:line_item:nk]'");
    expect(sorted.xml).not.toContain('P&amp;amp;L');
    expect(confirmSortByFieldApplied(sorted.xml, sorted.column, sorted.using, 'DESC')).toBe(true);
  });

  it('does not mistake a filter-only dim whose name PREFIXES the shelf axis for a rival axis', () => {
    // Boundary hazard (raised in review): if membership used a loose substring, a filter-only
    // CI [none:Region:nk] could false-match a shelf axis [none:RegionName:nk]. The `:suffix]`
    // grammar makes the ref match exact — prove it: the axis is RegionName (on cols), and a
    // filter-only Region CI shares the prefix. Only the shelf axis must count.
    const xml = `<worksheet name='x' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table><view>
        <datasource-dependencies datasource='DS'>
          <column-instance column='[RegionName]' derivation='None' name='[none:RegionName:nk]' pivot='key' type='nominal' />
          <column-instance column='[Region]' derivation='None' name='[none:Region:nk]' pivot='key' type='nominal' />
          <column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative' />
        </datasource-dependencies>
        <filter class='categorical' column='[DS].[none:Region:nk]'><groupfilter function='except' /></filter>
        <aggregation value='true' />
      </view>
      <cols>[DS].[none:RegionName:nk]</cols>
      </table>
    </worksheet>`;
    const sorted = planSortByFieldOnCategoricalAxis(xml, {
      sortByField: 'Sales',
      sortByColumnRef: '[DS].[sum:Sales:qk]',
      direction: 'DESC',
    });
    expect(sorted.ok).toBe(true);
    if (!sorted.ok) return;
    expect(sorted.column).toBe('[DS].[none:RegionName:nk]');
  });

  it('still refuses when TWO real dimension CIs are both on shelves (genuine ambiguity)', () => {
    // A crosstab-like shape: two nominal/None CIs, each placed on a shelf. This is the case the
    // ambiguity refusal is FOR — the fix must not swallow it.
    const twoAxisXml = `<worksheet name='x' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table><view>
        <datasource-dependencies datasource='DS'>
          <column-instance column='[Region]' derivation='None' name='[none:Region:nk]' pivot='key' type='nominal' />
          <column-instance column='[Category]' derivation='None' name='[none:Category:nk]' pivot='key' type='nominal' />
          <column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative' />
        </datasource-dependencies>
        <aggregation value='true' />
      </view>
      <rows>[DS].[none:Region:nk]</rows>
      <cols>[DS].[none:Category:nk]</cols>
      </table>
    </worksheet>`;
    const r = planSortByFieldOnCategoricalAxis(twoAxisXml, { sortByField: 'Sales' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/more than one categorical axis/i);
    expect(r.reason).toMatch(/Region/i);
    expect(r.reason).toMatch(/Category/i);
    expect(r.reason).toMatch(/targetField/i);
  });
});

describe('planTopN — pie template (known gap)', () => {
  it('refuses the real pie worksheet because the pcto quick-table-calc instance counts as a second measure', () => {
    const snap = createTemplateRuntimeSnapshot(
      'part-to-whole-pie-chart',
      readFileSync('src/desktop/data/templates/part-to-whole-pie-chart.tbm', 'utf8'),
    );
    const workbookXml =
      "<?xml version='1.0'?><workbook><datasources><datasource name='SS'><column caption='State' name='[State]' role='dimension' type='nominal' datatype='string' /><column caption='Sales' name='[Sales]' role='measure' type='quantitative' datatype='real' /></datasource></datasources></workbook>";
    const injected = buildInjectedWorkbookXml({
      workbookXml,
      templateXml: snap.xml,
      title: 'P',
      sheetType: 'worksheet',
      templateParameters: { DATASOURCE: 'SS' },
      fieldMapping: {
        '{{field_base_1}}': '[SS].[none:State:nk]',
        '{{field_base_2}}': '[SS].[sum:Sales:qk]',
      },
      templateSlots: snap.descriptor.slots,
      applyNonce: 'n',
    });
    invariant(injected.ok);

    const plan = planTopN(injected.xml, { n: 10 });

    expect(plan).toEqual({
      ok: false,
      reason: 'more than one measure is present; the ranking measure is ambiguous.',
    });
  });
});
