import { CallToolResult as SdkCallToolResult } from '@modelcontextprotocol/server';
import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';
import { createHash } from 'crypto';
import { Err, Ok } from 'ts-results-es';
import type { Mock } from 'vitest';
import { z } from 'zod';

import { listDataAssetNames, readDataAsset } from '../../../../desktop/assets.js';
import type { BinderResult, BindingProposal } from '../../../../desktop/binder/binder.js';
import * as binderModule from '../../../../desktop/binder/binder.js';
import {
  extractExactFilterFieldNames,
  MAX_CLASSIFIABLE_FIELDS,
} from '../../../../desktop/binder/classify.js';
import type { RuntimeTemplateDescriptor } from '../../../../desktop/binder/manifest-types.js';
import * as routeSpecModule from '../../../../desktop/binder/route-spec.js';
import { normalizeAskForMatch } from '../../../../desktop/binder/route-spec.js';
import type { SchemaField } from '../../../../desktop/binder/schema-summary.js';
import * as externalDiscovery from '../../../../desktop/externalApi/discovery.js';
import { normalizeArray, parseXML } from '../../../../desktop/metadata/parser.js';
import { extractSheetXml, extractWorksheetWindowXml } from '../../../../desktop/metadata/sheets.js';
import type {
  ParsedColumn,
  ParsedColumnInstance,
  ParsedWindow,
} from '../../../../desktop/metadata/types.js';
import { serializeRouteReceipt, sessionRouteState } from '../../../../desktop/route/route-state.js';
import {
  buildInjectedWorkbookXml,
  classifyWorksheetReplaceTarget,
  ensureUserNamespace,
  workbookHasSheetNamed,
} from '../../../../desktop/templates/injectTemplateCore.js';
import type { RuntimeTemplateCatalogSnapshot } from '../../../../desktop/templates/runtimeTemplateCatalog.js';
import * as runtimeTemplateCatalogModule from '../../../../desktop/templates/runtimeTemplateCatalog.js';
import { readTemplate } from '../../../../desktop/templates/templatePath.js';
import { createTemplateRuntimeSnapshot } from '../../../../desktop/templates/templateRuntimeSnapshot.js';
import * as validationRegistry from '../../../../desktop/validation/registry.js';
import { calcFieldNamesRule } from '../../../../desktop/validation/rules/calcFieldNames.js';
import * as getWorkbookXmlModule from '../../../../desktop/wrappers/getWorkbookXml.js';
import type { LoadWorkbookXmlError } from '../../../../desktop/wrappers/loadWorkbookXml.js';
import * as loadWorkbookXmlModule from '../../../../desktop/wrappers/loadWorkbookXml.js';
import { decodeXmlEntities } from '../../../../desktop/xmlElement.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import { NoDesktopInstancesFoundError } from '../../../../errors/mcpToolError.js';
import * as loggerModule from '../../../../logging/logger.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { TableauDesktopRequestHandlerExtra, TableauDesktopToolContext } from '../../toolContext.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import { appliedSheetSignature } from './appliedSheetSignature.js';
import { getBindTemplateTool, POST_APPLY_UNCERTAINTY_GUIDANCE } from './bindTemplate.js';
import { proposalSignature } from './proposalSignature.js';

// The SDK types `structuredContent` as `unknown`; these tests read named fields from it.
type CallToolResult = SdkCallToolResult & {
  structuredContent?: Record<string, any>;
};

// Auto-mock the live-read command. Partial-mock the binder core so the pure
// DERIVATION_* exports used to build the zod schema stay intact while only
// bindTemplate is stubbed. The runtime catalog is built from the real bundled TBMs;
// static manifests are intentionally absent.
vi.mock('../../../../desktop/wrappers/getWorkbookXml.js');
vi.mock('../../../../desktop/wrappers/loadWorkbookXml.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../desktop/wrappers/loadWorkbookXml.js')>();
  return { ...actual, loadWorkbookXml: vi.fn(actual.loadWorkbookXml) };
});
vi.mock('../../../../desktop/binder/binder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../desktop/binder/binder.js')>();
  return { ...actual, bindTemplate: vi.fn() };
});
vi.mock('../../../../desktop/templates/runtimeTemplateCatalog.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../../desktop/templates/runtimeTemplateCatalog.js')
    >();
  return { ...actual, loadRuntimeTemplateCatalogSnapshots: vi.fn() };
});

// ── Auto-apply / session-default seams ──────────────────────────────────
// The auto-apply leg runs the REAL validated apply path (loadWorkbookXml → real
// runValidation → executor dispatch) so a bind can never silently skip preflight;
// only the boundaries are mocked. External Client API discovery is mocked for session-default
// resolution. The shared inject core is stubbed (its transform is proven by
// injectTemplate's own suite) so these tests own only the bind-template wiring.
vi.mock('../../../../desktop/externalApi/discovery.js');
vi.mock('../../../../desktop/templates/injectTemplateCore.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../desktop/templates/injectTemplateCore.js')>();
  return {
    ...actual,
    buildInjectedWorkbookXml: vi.fn(),
    classifyWorksheetReplaceTarget: vi.fn(),
    workbookHasSheetNamed: vi.fn(),
  };
});
vi.mock('../../../../desktop/templates/templatePath.js');
vi.mock('../../../../desktop/validation/registry.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../desktop/validation/registry.js')>();
  return { ...actual, runValidation: vi.fn() };
});
// Partial fs mock: the bound template is read via the mocked SEA-aware
// `readTemplate` seam (templatePath.js above); only writes are stubbed so no test
// touches disk.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    default: (actual as unknown as { default?: typeof actual }).default ?? actual,
    writeFileSync: vi.fn(),
  };
});

type GetExecutor = TableauDesktopToolContext['getExecutor'];
const executorStub = {} as Awaited<ReturnType<GetExecutor>>;

const XML = '<?xml version="1.0"?><workbook></workbook>';
const NOT_APPLIED_GUIDANCE =
  'NOT APPLIED — the worksheet is unchanged. Resubmit this exact bind-template call with auto_apply:true to apply the bind.';

let bundledRuntimeCatalog: Map<string, RuntimeTemplateCatalogSnapshot> | undefined;

function mockedRuntimeCatalog(): Map<string, RuntimeTemplateCatalogSnapshot> {
  if (!bundledRuntimeCatalog) {
    bundledRuntimeCatalog = new Map();
    for (const fileName of listDataAssetNames('templates').filter(
      (name) => name.endsWith('.tbm') && !name.includes('__'),
    )) {
      const bookmark = readDataAsset(`templates/${fileName}`);
      invariant(bookmark);
      const template = fileName.slice(0, -'.tbm'.length);
      const snapshot = createTemplateRuntimeSnapshot(template, bookmark);
      bundledRuntimeCatalog.set(template, {
        snapshot,
        descriptor: runtimeTemplateCatalogModule.runtimeTemplateDescriptorFromSnapshot(snapshot),
      });
    }
  }
  return new Map(bundledRuntimeCatalog);
}

function runtimeDescriptors(): Map<string, RuntimeTemplateDescriptor> {
  return new Map(
    [...mockedRuntimeCatalog()].map(([template, entry]) => [template, entry.descriptor]),
  );
}
const ENCODING_GUIDANCE_XML = `<?xml version='1.0'?>
<workbook>
  <datasources>
    <datasource name='World Cup'>
      <column name='[country_code]' caption='Country Code' role='dimension' type='nominal' datatype='string' />
      <column name='[goals]' caption='Goals' role='measure' type='quantitative' datatype='integer' />
      <column name='[goals_for]' caption='Goals For' role='measure' type='quantitative' datatype='integer' />
    </datasource>
  </datasources>
</workbook>`;
const RANKING_CONTEXT_WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <datasources>
    <datasource name='Superstore'>
      <column caption='Customer Name' name='[Customer Name]' role='dimension' type='nominal' datatype='string' />
      <column caption='Sales' name='[Sales]' role='measure' type='quantitative' datatype='real' />
      <column caption='Profit' name='[Profit]' role='measure' type='quantitative' datatype='real' />
    </datasource>
  </datasources>
</workbook>`;
const RETAINED_HISTOGRAM_WORKSHEET_XML = `<worksheet name='Create a histogram chart of Revenue.' xmlns:user='http://www.tableausoftware.com/xml/user'>
  <table>
    <view>
      <datasources>
        <datasource caption='h6-gross-margin-calc' name='federated.csv040059ff380b040059ff380b' />
      </datasources>
      <datasource-dependencies datasource='federated.csv040059ff380b040059ff380b'>
        <column aggregation='None' caption='revenue' datatype='integer' name='[Profit (bin)_tpl_12e12d4d]' role='dimension' type='ordinal'>
          <calculation class='bin' decimals='2' formula='[revenue]' peg='0' size='500' />
        </column>
        <column-instance column='[revenue]' derivation='Count' name='[cnt:revenue:qk]' pivot='key' type='quantitative' />
        <column-instance column='[Profit (bin)_tpl_12e12d4d]' derivation='None' name='[none:Profit (bin)_tpl_12e12d4d:qk]' pivot='key' type='quantitative' />
        <column caption='Revenue' datatype='integer' name='[revenue]' role='measure' type='quantitative' />
      </datasource-dependencies>
      <aggregation value='true' />
    </view>
    <style />
    <panes>
      <pane selection-relaxation-option='selection-relaxation-allow'>
        <view>
          <breakdown value='auto' />
        </view>
        <mark class='Bar' />
        <mark-sizing custom-mark-size-in-axis-units='1.0' mark-alignment='mark-alignment-left' mark-sizing-setting='marks-scaling-on' use-custom-mark-size='false' />
      </pane>
    </panes>
    <rows>[federated.csv040059ff380b040059ff380b].[cnt:revenue:qk]</rows>
    <cols>[federated.csv040059ff380b040059ff380b].[none:Profit (bin)_tpl_12e12d4d:qk]</cols>
    <show-full-range>
      <column>[federated.csv040059ff380b040059ff380b].[none:Profit (bin)_tpl_12e12d4d:qk]</column>
    </show-full-range>
  </table>
  <simple-id uuid='{8C2294E5-4AA0-4DCA-992E-790D6F5B661D}' />
</worksheet>
`;

const CURRENCY_WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <datasources>
    <datasource name='Superstore'>
      <column caption='Region' name='[Region]' role='dimension' type='nominal' datatype='string' />
      <column caption='Currency Code' name='[currency_code]' role='dimension' type='nominal' datatype='string' />
      <column caption='Sales' name='[Sales]' role='measure' type='quantitative' datatype='real' />
    </datasource>
  </datasources>
</workbook>`;

/**
 * The block a client actually receives: the JSON body plus the nextAction envelope. A
 * client that prefers structuredContent drops content[0] outright, so asserting the body is
 * folded in is asserting the agent still learns status, guidance and the sheet_name it just
 * created — not just "what to do next".
 */
function expectStructuredBlock(result: CallToolResult, nextAction: unknown): void {
  invariant(result.content[0].type === 'text');
  expect(result.structuredContent).toEqual({
    ...JSON.parse(result.content[0].text),
    nextAction,
  });
}

/** The terminal marker a complete auto-apply mints, receipt and all. */
const COMPLETE_BIND_NEXT_ACTION = {
  label: 'Chart complete — no further calls needed',
  kind: 'done',
  receipt: {
    did: expect.arrayContaining([expect.stringContaining('Desktop accepted the document')]),
    didNot: [],
    // This fixture has no binder encoding report, and structural readback never sees pixels.
    // Both gaps must remain explicit instead of becoming successful claims by omission.
    unverified: expect.arrayContaining([
      expect.stringContaining('encoding analysis did not run'),
      expect.stringContaining('query execution or rendering'),
    ]),
  },
};

const INJECTED_RANKING_WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <worksheets>
    <worksheet name='Sales by Region' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table>
        <view>
          <datasources>
            <datasource caption='Superstore' name='Superstore' />
          </datasources>
          <datasource-dependencies datasource='Superstore'>
            <column caption='Region' datatype='string' name='[Region]' role='dimension' type='nominal' />
            <column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />
            <column-instance column='[Region]' derivation='None' name='[none:Region:nk]' pivot='key' type='nominal' />
            <column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative' />
          </datasource-dependencies>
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
    </worksheet>
  </worksheets>
</workbook>`;
const INJECTED_RANKING_WITH_CURRENCY_COLOR_XML = INJECTED_RANKING_WORKBOOK_XML.replace(
  "            <column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
  [
    "            <column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
    "            <column caption='Currency Code' datatype='string' name='[currency_code]' role='dimension' type='nominal' />",
    "            <column-instance column='[currency_code]' derivation='None' name='[none:currency_code:nk]' pivot='key' type='nominal' />",
  ].join('\n'),
).replace(
  "            <mark class='Bar' />",
  "            <mark class='Bar' />\n            <encodings><color column='[Superstore].[none:currency_code:nk]' /></encodings>",
);
const INJECTED_RANKING_WITH_AVERAGE_XML = INJECTED_RANKING_WORKBOOK_XML.replaceAll(
  'sum:Sales',
  'avg:Sales',
).replace("derivation='Sum'", "derivation='Average'");
const INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <worksheets>
    <worksheet name='Old Sheet'><table /></worksheet>
    <worksheet name='Sales by Region'><table /><simple-id uuid='sheet-sales-by-region' /></worksheet>
  </worksheets>
  <windows>
    <window class='worksheet' name='Old Sheet' active='true' maximized='true' />
    <window class='worksheet' name='Sales by Region' />
  </windows>
</workbook>`;
const P_AND_L_WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <datasources>
    <datasource name='PL'>
      <column name='[line_item]' role='dimension' type='nominal' datatype='string' />
      <column name='[amount]' role='measure' type='quantitative' datatype='real' />
      <column name='[category]' role='dimension' type='nominal' datatype='string' />
      <column name='[display_order]' role='measure' type='quantitative' datatype='integer' />
    </datasource>
  </datasources>
</workbook>`;
const P_AND_L_WORKBOOK_XML_WITHOUT_DISPLAY_ORDER = P_AND_L_WORKBOOK_XML.replace(
  /\n {6}<column name='\[display_order\]'[^>]* \/>/,
  '',
);
const P_AND_L_WORKBOOK_XML_WITHOUT_CATEGORY = P_AND_L_WORKBOOK_XML.replace(
  /\n {6}<column name='\[category\]'[^>]* \/>/,
  '',
);
const INJECTED_WATERFALL_WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <worksheets>
    <worksheet name='P&amp;L Waterfall'>
      <table>
        <view>
          <datasources>
            <datasource name='PL' />
          </datasources>
          <datasource-dependencies datasource='PL'>
            <column caption='-SUM([amount])' datatype='real' name='[Calculation_767019348535836686]' role='measure' type='quantitative'>
              <calculation class='tableau' formula='-SUM([amount])' />
            </column>
            <column datatype='real' name='[amount]' role='measure' type='quantitative' />
            <column datatype='string' name='[line_item]' role='dimension' type='nominal' />
            <column-instance column='[amount]' derivation='Sum' name='[cum:sum:amount:qk]' pivot='key' type='quantitative'>
              <table-calc aggregation='Sum' ordering-type='Rows' type='CumTotal' />
            </column-instance>
            <column-instance column='[line_item]' derivation='None' name='[none:line_item:nk]' pivot='key' type='nominal' />
            <column-instance column='[amount]' derivation='Sum' name='[sum:amount:qk]' pivot='key' type='quantitative' />
            <column-instance column='[Calculation_767019348535836686]' derivation='User' name='[usr:Calculation_767019348535836686:qk]' pivot='key' type='quantitative' />
          </datasource-dependencies>
          <computed-sort column='[PL].[none:line_item:nk]' direction='DESC' using='[PL].[sum:amount:qk]' />
          <aggregation value='true' />
        </view>
        <panes><pane><mark class='GanttBar' /></pane></panes>
        <rows>[PL].[cum:sum:amount:qk]</rows>
        <cols>[PL].[none:line_item:nk]</cols>
      </table>
      <simple-id uuid='sheet-p-and-l-waterfall' />
    </worksheet>
  </worksheets>
</workbook>`;
const REAL_INJECTED_WATERFALL_SORT_SHAPE_XML = INJECTED_WATERFALL_WORKBOOK_XML.replace(
  "<computed-sort column='[PL].[none:line_item:nk]' direction='DESC' using='[PL].[sum:amount:qk]' />",
  '<computed-sort column="[PL].[none:line_item:nk]" direction="DESC" using="[PL].[sum:amount:qk]"></computed-sort>',
);
const CALC_BASE_XML = [
  "<?xml version='1.0' encoding='utf-8'?>",
  "<workbook version='18.1'>",
  '<datasources>',
  "<datasource name='Superstore'>",
  "<column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
  '</datasource>',
  '</datasources>',
  "<worksheets><worksheet name='Sheet 1' /></worksheets>",
  '</workbook>',
].join('');
const CALC_COLUMN_XML =
  "<column caption='Margin' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[Sales] * 0.2' /></column>";
const CALC_READBACK_XML = CALC_BASE_XML.replace('</datasource>', `${CALC_COLUMN_XML}</datasource>`);
const MULTI_DATASOURCE_CALC_BASE_XML = CALC_BASE_XML.replace(
  '</datasources>',
  "<datasource name='Inventory'><column caption='Quantity' datatype='integer' name='[Quantity]' role='measure' type='quantitative' /></datasource></datasources>",
);
const INVENTORY_CALC_COLUMN_XML =
  "<column caption='Double Quantity' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[Quantity] * 2' /></column>";
const MULTI_DATASOURCE_CALC_READBACK_XML = MULTI_DATASOURCE_CALC_BASE_XML.replace(
  '</datasource></datasources>',
  `${INVENTORY_CALC_COLUMN_XML}</datasource></datasources>`,
);
const CAPTIONED_MULTI_DATASOURCE_CALC_BASE_XML = [
  "<?xml version='1.0' encoding='utf-8'?>",
  "<workbook version='18.1'><datasources>",
  "<datasource caption='Orders' inline='true' name='federated.orders'>",
  "<connection class='federated'><named-connections>",
  "<named-connection caption='Orders' name='textscan.orders' />",
  '</named-connections></connection>',
  "<column caption='Sales' datatype='real' name='[sales]' role='measure' type='quantitative' />",
  '</datasource>',
  "<datasource caption='Inventory' inline='true' name='federated.inventory'>",
  "<connection class='federated'><named-connections>",
  "<named-connection caption='Inventory' name='textscan.inventory' />",
  '</named-connections></connection>',
  "<column caption='Quantity' datatype='integer' name='[quantity]' role='measure' type='quantitative' />",
  '</datasource></datasources>',
  "<worksheets><worksheet name='Sheet 1' /></worksheets></workbook>",
].join('');
const CAPTIONED_CALC_COLUMN_XML =
  "<column caption='Double Quantity' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[quantity] * 2' /></column>";
const CAPTIONED_MULTI_DATASOURCE_CALC_READBACK_XML =
  CAPTIONED_MULTI_DATASOURCE_CALC_BASE_XML.replace(
    '</datasource></datasources>',
    `${CAPTIONED_CALC_COLUMN_XML}</datasource></datasources>`,
  );

const boundResult: BinderResult = {
  status: 'bound',
  used_llm: false,
  apply_hint: 'worksheet-path',
  apply_instruction: 'Create a sheet, substitute the fragment, then apply-worksheet.',
  args: {
    template_name: 'bar-basic',
    title: 'Sales by Region',
    sheet_type: 'worksheet',
    template_parameters: { DATASOURCE: 'Superstore' },
    field_mapping: { cat: '[Region]', val: '[Sales]' },
  },
};
const PIE_WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <datasources>
    <datasource name='Superstore'>
      <column caption='Region' name='[Region]' role='dimension' type='nominal' datatype='string' />
      <column caption='Sales' name='[Sales]' role='measure' type='quantitative' datatype='real' />
    </datasource>
  </datasources>
</workbook>`;
const boundPieResult: Extract<BinderResult, { status: 'bound' }> = {
  ...boundResult,
  args: {
    template_name: 'part-to-whole-pie-chart',
    title: 'Sales by Region',
    sheet_type: 'worksheet',
    template_parameters: { DATASOURCE: 'Superstore' },
    field_mapping: {
      '{{field_base_1}}': '[Superstore].[none:Region:nk]',
      '{{field_base_2}}': '[Superstore].[sum:Sales:qk]',
    },
  },
  encodings: { filled: [], unfilled: [] },
};
const LEGACY_APPLY_INSTRUCTION =
  'tabdoc:new-worksheet tableau-apply-worksheet tableau-inject-template apply-workbook build-and-apply-worksheet';
const FORBIDDEN_LEGACY_APPLY_DIALECT = [
  'tableau-',
  'tabdoc:',
  'inject-template',
  'apply-workbook',
  'build-and-apply-worksheet',
];

const proposeResult: BinderResult = {
  status: 'propose',
  decline_reason: {
    code: 'no_llm_classifier_declined',
    detail: 'classifyNoLlm returned no deterministic template; routed to proposal candidates',
  },
  llm_input: {
    ask: 'bar chart of Sales by Region',
    candidate_templates: [
      {
        template: 'bar-basic',
        description: 'Bar chart',
        intent_keywords: ['bar'],
        slots: [
          { slot_id: 'cat', role: ['dimension'], kind: 'categorical', required: true },
          { slot_id: 'val', role: ['measure'], kind: 'quantitative', required: true },
        ],
      },
    ],
    fields: [
      { name: 'Region', role: 'dimension', type: 'nominal', datatype: 'string' },
      { name: 'Sales', role: 'measure', type: 'quantitative', datatype: 'real' },
      { name: 'Profit', role: 'measure', type: 'quantitative', datatype: 'real' },
    ],
  } as unknown as Extract<BinderResult, { status: 'propose' }>['llm_input'],
  output_schema: { type: 'object' },
};
const recommendedProposeResult: BinderResult = {
  ...proposeResult,
  llm_input: {
    ...proposeResult.llm_input,
    recommended: {
      measure: 'Sales',
      top_n: 10,
      reason: 'revenue-like measure; top-N defaults to 10',
      context_measures: ['Profit'],
      binding: {
        template: 'bar-basic',
        bindings: [
          { slot_id: 'cat', field: 'Region' },
          { slot_id: 'val', field: 'Sales' },
        ],
      },
    } as any,
  },
};
const contestedRevenueProposeResult: BinderResult = {
  ...proposeResult,
  llm_input: {
    ...proposeResult.llm_input,
    ask: 'Show me our top customers.',
    fields: [
      { name: 'Customer Name', role: 'dimension', type: 'nominal', datatype: 'string' },
      { name: 'Sales', role: 'measure', type: 'quantitative', datatype: 'real' },
      { name: 'Revenue', role: 'measure', type: 'quantitative', datatype: 'real' },
    ],
  },
};
const ambiguousGoalsProposeResult: BinderResult = {
  status: 'propose',
  decline_reason: {
    code: 'no_llm_classifier_declined',
    detail: 'classifyNoLlm returned no deterministic template; routed to proposal candidates',
  },
  llm_input: {
    ask: 'symbol map of countries by goals scored',
    candidate_templates: [
      {
        template: 'spatial-symbol-map',
        description: 'Symbol map',
        intent_keywords: ['symbol-map'],
        slots: [
          { slot_id: 'country', role: ['dimension'], kind: 'geo', required: true },
          { slot_id: 'sales', role: ['measure'], kind: 'quantitative', required: true },
        ],
      },
    ],
    fields: [
      { name: 'Country Code', role: 'dimension', type: 'nominal', datatype: 'string' },
      {
        name: 'Goals',
        role: 'measure',
        type: 'quantitative',
        datatype: 'integer',
        table: '[players.csv]',
        label: 'Goals (from players.csv)',
      },
      {
        name: 'Goals For',
        role: 'measure',
        type: 'quantitative',
        datatype: 'integer',
        table: '[standings.csv]',
        label: 'Goals For (from standings.csv)',
      },
      {
        name: 'Goals Against',
        role: 'measure',
        type: 'quantitative',
        datatype: 'integer',
        table: '[standings.csv]',
        label: 'Goals Against (from standings.csv)',
      },
      { name: 'Goal Difference', role: 'measure', type: 'quantitative', datatype: 'integer' },
    ],
  } as unknown as Extract<BinderResult, { status: 'propose' }>['llm_input'],
  output_schema: { type: 'object' },
};
const waterfallProposeResult: BinderResult = {
  status: 'propose',
  decline_reason: {
    code: 'no_llm_classifier_declined',
    detail: 'classifyNoLlm returned no deterministic template; routed to proposal candidates',
  },
  llm_input: {
    ask: 'P&L waterfall',
    candidate_templates: [
      {
        template: 'part-to-whole-waterfall',
        description: 'Waterfall chart',
        intent_keywords: ['waterfall'],
        slots: [
          { slot_id: 'profit', role: ['measure'], kind: 'quantitative', required: true },
          {
            slot_id: 'sub_category',
            role: ['dimension'],
            kind: 'categorical',
            required: true,
          },
          {
            slot_id: 'anchor_category',
            role: ['dimension'],
            kind: 'categorical',
            required: false,
          },
        ],
      },
    ],
    fields: [
      { name: 'line_item', role: 'dimension', type: 'nominal', datatype: 'string' },
      { name: 'category', role: 'dimension', type: 'nominal', datatype: 'string' },
      { name: 'amount', role: 'measure', type: 'quantitative', datatype: 'real' },
      { name: 'budget', role: 'measure', type: 'quantitative', datatype: 'real' },
    ],
  } as unknown as Extract<BinderResult, { status: 'propose' }>['llm_input'],
  output_schema: { type: 'object' },
};

const escalateResult: BinderResult = {
  status: 'escalate',
  reason: 'field-not-found',
  blockers: [{ code: 'field-not-found', slot_id: 'val', detail: 'No field named "Revenue".' }],
};

const noDatasourceFieldsResult: BinderResult = {
  status: 'escalate',
  reason: 'no-datasource-fields',
  blockers: [
    { code: 'no-datasource-fields', detail: 'The workbook has no connected datasource fields' },
  ],
};

const tier2EscalateResult: BinderResult = {
  status: 'escalate',
  reason: 'not-fast-path',
  blockers: [
    {
      code: 'not-fast-path',
      detail: "template 'ww-ou-diff' is not fast-path eligible (readiness=experimental)",
    },
  ],
};

const sampleProposal: BindingProposal & { confidence: number } = {
  template: 'bar-basic',
  title: 'Sales by Region',
  bindings: [
    { slot_id: 'cat', field: 'Region' },
    { slot_id: 'val', field: 'Sales' },
  ],
  confidence: 0.9,
};
const sampleProposalTitleOnlyChange: BindingProposal & { confidence: number } = {
  ...sampleProposal,
  title: 'Sales by Region v2',
  confidence: 0.99,
};
const changedProposal: BindingProposal & { confidence: number } = {
  ...sampleProposal,
  bindings: [
    { slot_id: 'cat', field: 'Region' },
    { slot_id: 'val', field: 'Profit' },
  ],
};
const missingCountryProposal: BindingProposal & { confidence: number } = {
  ...sampleProposal,
  bindings: sampleProposal.bindings.filter((binding) => binding.slot_id !== 'country'),
};
const repairedCountryProposal: BindingProposal & { confidence: number } = {
  ...missingCountryProposal,
  bindings: [...missingCountryProposal.bindings, { slot_id: 'country', field: 'Country' }],
};
const missingCountryEscalateResult: BinderResult = {
  status: 'escalate',
  reason: 'missing-required-slot',
  blockers: [
    {
      code: 'missing-required-slot',
      slot_id: 'country',
      detail: "required slot 'country' has no binding",
    },
  ],
  proposal: missingCountryProposal,
};

// A Call-2 proposal that validated into a bound result is marked used_llm:true.
// The auto-apply gate should preserve that field on non-applied results, but it no
// longer blocks server-side auto-apply by itself.
const boundViaProposalResult: BinderResult = { ...boundResult, used_llm: true };
const boundWithSortResult: BinderResult = {
  ...boundViaProposalResult,
  args: {
    ...boundViaProposalResult.args,
    sort: { by: 'Sales', direction: 'desc' },
  },
};
const boundWithTopNResult: BinderResult = {
  ...boundViaProposalResult,
  args: {
    ...boundViaProposalResult.args,
    top_n: 10,
  },
};
const boundWithSortAndTopNResult: BinderResult = {
  ...boundViaProposalResult,
  args: {
    ...boundViaProposalResult.args,
    sort: { by: 'Sales', direction: 'desc' },
    top_n: 10,
  },
};
// Declarative-filter (order-of-operations) fixtures. READ workbook carries product/region/sales
// so the filter splice can resolve "Region" → its CI; the injected sheet ranks PRODUCT (top-10),
// with a worksheet window so the shown filter card has a home.
const M7_WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <datasources>
    <datasource name='M7'>
      <column caption='Product' name='[product]' role='dimension' type='nominal' datatype='string' />
      <column caption='Region' name='[region]' role='dimension' type='nominal' datatype='string' />
      <column caption='Segment' name='[segment]' role='dimension' type='nominal' datatype='string' />
      <column caption='Sales' name='[sales]' role='measure' type='quantitative' datatype='integer' />
    </datasource>
  </datasources>
</workbook>`;
const INJECTED_M7_RANKING_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <worksheets>
    <worksheet name='Top 10 Products' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table>
        <view>
          <datasources>
            <datasource caption='M7' name='M7' />
          </datasources>
          <datasource-dependencies datasource='M7'>
            <column caption='Product' datatype='string' name='[product]' role='dimension' type='nominal' />
            <column caption='Sales' datatype='integer' name='[sales]' role='measure' type='quantitative' />
            <column-instance column='[product]' derivation='None' name='[none:product:nk]' pivot='key' type='nominal' />
            <column-instance column='[sales]' derivation='Sum' name='[sum:sales:qk]' pivot='key' type='quantitative' />
          </datasource-dependencies>
          <aggregation value='true' />
        </view>
        <style />
        <panes>
          <pane>
            <view><breakdown value='auto' /></view>
            <mark class='Bar' />
          </pane>
        </panes>
        <rows>[M7].[none:product:nk]</rows>
        <cols>[M7].[sum:sales:qk]</cols>
      </table>
      <simple-id uuid='00000000-0000-0000-0000-000000000001' />
    </worksheet>
  </worksheets>
  <windows>
    <window class='worksheet' name='Top 10 Products'>
      <cards />
      <simple-id uuid='00000000-0000-0000-0000-000000000002' />
    </window>
  </windows>
</workbook>`;
const INJECTED_M7_TWO_WORKSHEET_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <worksheets>
    <worksheet name='Sibling' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table>
        <view>
          <datasources><datasource caption='M7' name='M7' /></datasources>
          <datasource-dependencies datasource='M7'>
            <column caption='Product' datatype='string' name='[product]' role='dimension' type='nominal' />
            <column caption='Sales' datatype='integer' name='[sales]' role='measure' type='quantitative' />
            <column-instance column='[product]' derivation='None' name='[none:product:nk]' pivot='key' type='nominal' />
            <column-instance column='[sales]' derivation='Sum' name='[sum:sales:qk]' pivot='key' type='quantitative' />
          </datasource-dependencies>
          <aggregation value='true' />
        </view>
        <style><style-rule element='sibling-sentinel' /></style>
        <panes><pane><view><breakdown value='auto' /></view><mark class='Bar' /></pane></panes>
        <rows>[M7].[none:product:nk]</rows>
        <cols>[M7].[sum:sales:qk]</cols>
      </table>
      <simple-id uuid='00000000-0000-0000-0000-000000000011' />
    </worksheet>
    <worksheet name='Sheet 1' xmlns:user='http://www.tableausoftware.com/xml/user'>
      <table>
        <view>
          <datasources><datasource caption='M7' name='M7' /></datasources>
          <datasource-dependencies datasource='M7'>
            <column caption='Product' datatype='string' name='[product]' role='dimension' type='nominal' />
            <column caption='Sales' datatype='integer' name='[sales]' role='measure' type='quantitative' />
            <column-instance column='[product]' derivation='None' name='[none:product:nk]' pivot='key' type='nominal' />
            <column-instance column='[sales]' derivation='Sum' name='[sum:sales:qk]' pivot='key' type='quantitative' />
          </datasource-dependencies>
          <aggregation value='true' />
        </view>
        <style><style-rule element='target-sentinel' /></style>
        <panes><pane><view><breakdown value='auto' /></view><mark class='Bar' /></pane></panes>
        <rows>[M7].[none:product:nk]</rows>
        <cols>[M7].[sum:sales:qk]</cols>
      </table>
      <simple-id uuid='00000000-0000-0000-0000-000000000012' />
    </worksheet>
  </worksheets>
  <windows>
    <window class='worksheet' name='Sibling'><cards /><simple-id uuid='00000000-0000-0000-0000-000000000013' /></window>
    <window class='worksheet' name='Sheet 1'><cards /><simple-id uuid='00000000-0000-0000-0000-000000000014' /></window>
  </windows>
</workbook>`;
const M7_RETURNS_FILTER_WORKBOOK_XML = M7_WORKBOOK_XML.replace(
  "<column caption='Segment' name='[segment]' role='dimension' type='nominal' datatype='string' />",
  "<column caption='Regional Manager' name='[regional manager]' role='dimension' type='nominal' datatype='string' />",
);
const boundM7TopNContextFilterResult: BinderResult = {
  ...boundViaProposalResult,
  args: {
    template_name: 'ranking-ordered-bar',
    title: 'Top 10 Products',
    sheet_type: 'worksheet',
    template_parameters: { DATASOURCE: 'M7' },
    field_mapping: {
      Region: '[M7].[none:product:nk]',
      Sales: '[M7].[sum:sales:qk]',
    },
    top_n: 10,
    filters: [{ field: 'Region', context: true }],
  },
};
const boundM7TwoFilterResult: BinderResult = {
  ...boundM7TopNContextFilterResult,
  args: {
    ...boundM7TopNContextFilterResult.args,
    filters: [
      { field: 'Region', context: true },
      { field: 'Segment', values: ['Consumer'] },
    ],
  },
};
const boundWaterfallResult: BinderResult = {
  ...boundViaProposalResult,
  args: {
    template_name: 'part-to-whole-waterfall',
    title: 'P&amp;L Waterfall',
    sheet_type: 'worksheet',
    template_parameters: { DATASOURCE: 'PL' },
    field_mapping: {
      Profit: '[PL].[sum:amount:qk]',
      'Sub-Category': '[PL].[none:line_item:nk]',
    },
  },
};
const boundWaterfallWithSortResult: BinderResult = {
  ...boundWaterfallResult,
  args: {
    ...boundWaterfallResult.args,
    sort: { by: 'display_order', direction: 'asc' },
  },
};
const boundWaterfallWithAnchorResult: BinderResult = {
  ...boundWaterfallResult,
  args: {
    ...boundWaterfallResult.args,
    field_mapping: {
      ...boundWaterfallResult.args.field_mapping,
      'Anchor Category': '[PL].[none:category:nk]',
    },
  },
};
const badSortFieldEscalateResult: BinderResult = {
  status: 'escalate',
  reason: 'field-not-found',
  blockers: [
    {
      code: 'field-not-found',
      detail: 'no sort.by field named "Definitely Not A Field" in datasource(s)',
    },
  ],
  proposal: {
    ...sampleProposal,
    sort: { by: 'Definitely Not A Field', direction: 'desc' },
  },
};

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
  sessionRouteState.clear();
  vi.mocked(getWorkbookXmlModule.getWorkbookXml).mockReset();
  vi.mocked(binderModule.bindTemplate).mockReset();
  vi.mocked(classifyWorksheetReplaceTarget).mockReset();
  vi.mocked(workbookHasSheetNamed).mockReset();
  vi.mocked(validationRegistry.runValidation).mockReturnValue({ valid: true, issues: [] });
  vi.mocked(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).mockImplementation(
    mockedRuntimeCatalog,
  );
});

describe('bindTemplateTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
  });

  it('should create a tool instance with correct properties', async () => {
    const tool = getBindTemplateTool(new DesktopMcpServer());
    const paramsSchema = (await Provider.from(tool.paramsSchema)) as Record<string, z.ZodTypeAny>;
    expect(tool.name).toBe('bind-template');
    expect(tool.description).toBe('Bind a chart template to fields.');
    expect(paramsSchema).toMatchObject({
      session: expect.any(Object),
      ask: expect.any(Object),
      proposal: expect.any(Object),
      minConfidence: expect.any(Object),
      auto_apply: expect.any(Object),
      requireCompleteRequest: expect.any(Object),
      datasource: expect.any(Object),
      calcs: expect.any(Object),
    });
    expect(paramsSchema['session']!.description).toBe('Desktop PID; omit if pinned or sole.');
    expect(paramsSchema['target_worksheet']!.description).toBe('Sheet id/name; omit to add.');
    expect(paramsSchema['auto_apply']!.description).toBe('Apply now');
    expect(paramsSchema['requireCompleteRequest']!.description).toBe(
      'Prove full ask or decline, no writes',
    );
    expect(paramsSchema['datasource']!.description).toBe(
      'Internal datasource name or unique caption.',
    );
    expect(paramsSchema['calcs']!.description).toBe('Author fields.');
    expect(
      paramsSchema['calcs']!.safeParse([
        { caption: 'Margin', formula: '[Profit] / [Sales]', datatype: 'number' },
      ]).success,
    ).toBe(false);
    expect(
      paramsSchema['calcs']!.safeParse([
        { caption: 'Margin', formula: '[Profit] / [Sales]', role: 'attribute' },
      ]).success,
    ).toBe(false);
    for (const datatype of ['real', 'integer', 'string', 'boolean', 'date', 'datetime']) {
      expect(
        paramsSchema['calcs']!.safeParse([{ caption: 'Calc', formula: '1', datatype }]).success,
      ).toBe(true);
    }
    for (const role of ['measure', 'dimension']) {
      expect(
        paramsSchema['calcs']!.safeParse([{ caption: 'Calc', formula: '1', role }]).success,
      ).toBe(true);
    }
    expect(tool.annotations).toMatchObject({
      // NOT read-only / NOT idempotent: auto_apply + calcs[] mutate the live workbook.
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it('leads an unapplied bound result with an explicit NOT APPLIED receipt', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);

    const result = await getToolResult({ session: '1', ask: 'bar chart of Sales by Region' });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('bound');
    expect(body.args.template_name).toBe('bar-basic');
    expect(body.guidance).toBe(NOT_APPLIED_GUIDANCE);
    expect(body.guidance.startsWith(NOT_APPLIED_GUIDANCE)).toBe(true);
    expect(body.guidance).toContain('auto_apply:true');
    expect(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).toHaveBeenCalledWith({
      automaticOnly: true,
    });
  });

  it('replaces live legacy apply instructions with one exact auto-apply retry', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue({
      ...boundResult,
      apply_instruction: LEGACY_APPLY_INSTRUCTION,
      args: {
        ...boundResult.args,
        apply_instruction: LEGACY_APPLY_INSTRUCTION,
      },
    } as unknown as BinderResult);

    const result = await getToolResult({
      session: '1',
      ask: 'create a bar chart of Sales by Category',
      auto_apply: false,
    });

    invariant(result.content[0].type === 'text');
    const rendered = result.content[0].text;
    const body = JSON.parse(rendered);
    expect(body.status).toBe('bound');
    expect(body.guidance).toBe(NOT_APPLIED_GUIDANCE);
    expect(body.apply_instruction).toBeUndefined();
    expect(body.apply_hint).toBeUndefined();
    expect(body.args.apply_instruction).toBeUndefined();
    for (const unavailableName of FORBIDDEN_LEGACY_APPLY_DIALECT) {
      expect(rendered).not.toContain(unavailableName);
    }
  });

  it.each([
    ['propose', proposeResult],
    ['escalate', escalateResult],
  ])('does not serialize legacy apply instructions on a %s result', async (_status, outcome) => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue({
      ...outcome,
      apply_instruction: LEGACY_APPLY_INSTRUCTION,
      args: { apply_instruction: LEGACY_APPLY_INSTRUCTION },
    } as unknown as BinderResult);

    const result = await getToolResult({
      session: '1',
      ask: `create a ${_status} chart`,
      auto_apply: false,
    });

    invariant(result.content[0].type === 'text');
    const rendered = result.content[0].text;
    const body = JSON.parse(rendered);
    expect(body.status).toBe(_status);
    expect(body.apply_instruction).toBeUndefined();
    expect(body.args).toBeUndefined();
    for (const unavailableName of FORBIDDEN_LEGACY_APPLY_DIALECT) {
      expect(rendered).not.toContain(unavailableName);
    }
  });

  it('returns the standard MCP content-block envelope, not a bare JSON string', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);

    const result = await getToolResult({ session: '1', ask: 'bar chart of Sales by Region' });

    expect(result).toMatchObject({
      isError: false,
      content: [{ type: 'text', text: expect.any(String) }],
    });
    expect(result.content).toHaveLength(1);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toEqual({
      status: 'bound',
      used_llm: false,
      args: boundResult.args,
      guidance: NOT_APPLIED_GUIDANCE,
    });
  });

  it('round-trips raw waterfall slot IDs and preserves qualified mappings', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(P_AND_L_WORKBOOK_XML));
    const bookmark = readDataAsset('templates/part-to-whole-waterfall.tbm');
    invariant(bookmark);
    vi.mocked(validationRegistry.runValidation).mockReturnValue({ valid: true, issues: [] });
    const snapshot = createTemplateRuntimeSnapshot('part-to-whole-waterfall', bookmark);
    vi.mocked(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).mockReturnValueOnce(
      new Map([
        [
          snapshot.template,
          {
            snapshot,
            descriptor:
              runtimeTemplateCatalogModule.runtimeTemplateDescriptorFromSnapshot(snapshot),
          },
        ],
      ]),
    );
    const proposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: [
        { slot_id: 'field_base_1_sum', field: 'amount' },
        { slot_id: 'field_base_2', field: 'line_item' },
        { slot_id: 'field_base_1_none', field: 'amount' },
      ],
      confidence: 0.9,
    };
    vi.mocked(binderModule.bindTemplate).mockImplementation(async (args) => {
      expect(args.proposal).toEqual(proposal);
      expect(args.manifests.get('part-to-whole-waterfall')?.slots).toEqual(
        snapshot.descriptor.slots,
      );
      return {
        ...boundWaterfallWithSortResult,
        args: {
          ...boundWaterfallWithSortResult.args,
          field_mapping: {
            '{{field_base_1}}@sum': '[PL].[sum:amount:qk]',
            '{{field_base_2}}': '[PL].[none:line_item:nk]',
            '{{field_base_1}}@none': '[PL].[none:amount:qk]',
          },
        },
      };
    });

    const result = await getToolResult({
      session: 'puppet-round-trip',
      ask: 'P&L waterfall',
      proposal,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.args.field_mapping).toEqual({
      '{{field_base_1}}@sum': '[PL].[sum:amount:qk]',
      '{{field_base_2}}': '[PL].[none:line_item:nk]',
      '{{field_base_1}}@none': '[PL].[none:amount:qk]',
      'Anchor Category': '[PL].[none:category:nk]',
    });
    expect(body.warnings.join(' ')).toContain('auto-bound anchor_category');
  });

  it('binds explicit custom__template raw list-template slot IDs without automatic exposure', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(P_AND_L_WORKBOOK_XML));
    const bookmark = readDataAsset('templates/part-to-whole-waterfall.tbm');
    invariant(bookmark);
    vi.mocked(validationRegistry.runValidation).mockReturnValue({ valid: true, issues: [] });
    const snapshot = createTemplateRuntimeSnapshot('custom__template', bookmark);
    vi.mocked(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).mockReturnValue(
      new Map([
        [
          snapshot.template,
          {
            snapshot,
            descriptor:
              runtimeTemplateCatalogModule.runtimeTemplateDescriptorFromSnapshot(snapshot),
          },
        ],
      ]),
    );
    const proposal: BindingProposal & { confidence: number } = {
      template: 'custom__template',
      title: 'Custom',
      bindings: [
        { slot_id: 'field_base_1_sum', field: 'amount' },
        { slot_id: 'field_base_2', field: 'line_item' },
        { slot_id: 'field_base_1_none', field: 'amount' },
      ],
      confidence: 0.9,
    };
    const customBound: BinderResult = {
      ...boundWaterfallWithSortResult,
      args: {
        ...boundWaterfallWithSortResult.args,
        template_name: 'custom__template',
      },
    };
    vi.mocked(binderModule.bindTemplate).mockImplementation(async (args) => {
      if (args.proposal?.template === 'custom__template') {
        expect(args.proposal).toEqual(proposal);
        expect(args.manifests.get('custom__template')?.slots).toEqual(snapshot.descriptor.slots);
        return args.manifests.has('custom__template') ? customBound : tier2EscalateResult;
      }
      return args.manifests.has('custom__template') ? customBound : proposeResult;
    });

    const explicit = await getToolResult({
      session: 'custom-explicit',
      ask: 'use my custom template',
      proposal,
    });
    const automatic = await getToolResult({
      session: 'custom-automatic',
      ask: 'use my custom template',
    });

    invariant(explicit.content[0].type === 'text');
    invariant(automatic.content[0].type === 'text');
    expect(JSON.parse(explicit.content[0].text).status).toBe('bound');
    expect(JSON.parse(automatic.content[0].text).status).toBe('propose');
  });

  it('returns status "propose" (not an error) with next-step guidance (Call 1 miss)', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(proposeResult);

    const result = await getToolResult({ session: '1', ask: 'something weird' });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('propose');
    expect(body.decline_reason).toEqual(proposeResult.decline_reason);
    expect(body.output_schema).toEqual({ type: 'object' });
    expect(body.guidance).toContain('Call 2');
    expect(body.guidance).toContain('auto_apply:true');
    expect(body.guidance).toContain('Do not call other authoring tools between calls');
    expect(body.guidance).toContain('ask-user');
    expect(body.guidance).not.toContain('add-field');
    expect(body.guidance).not.toContain('build-and-apply-worksheet');
    expectStructuredBlock(result, {
      label: 'Supply proposal from call_2_contract to bind-template',
      kind: 'prefill',
    });
  });

  it('auto_apply=false returns the recommended ranking proposal without applying it', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(recommendedProposeResult);

    const result = await getToolResult({
      session: '1',
      ask: 'Show me our top customers.',
      auto_apply: false,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('propose');
    expect(body.applied).toBeUndefined();
    expect(body.llm_input.recommended).toEqual(recommendedProposeResult.llm_input.recommended);
    expect(body.call_2_contract.recommended).toEqual(
      recommendedProposeResult.llm_input.recommended,
    );
    expect(body.guidance).toContain('Call 2');
    expect(body.guidance).toContain('Sales');
    expect(body.guidance).toContain('top_n:10');
    expect(body.guidance).toContain('STATE this choice in your reply');
    expect(body.guidance).not.toContain('ask-user');
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('requires a call_2_contract proposal in the Call 1 nextAction label', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(proposeResult);

    const result = await getToolResult({ session: '1', ask: 'something weird' });

    expect(result.structuredContent?.nextAction).toEqual({
      label: 'Supply proposal from call_2_contract to bind-template',
      kind: 'prefill',
    });
    expect(result.structuredContent).not.toEqual({
      nextAction: {
        label: 'Resubmit bind-template with proposal and auto_apply:true',
        kind: 'prefill',
      },
    });
  });

  it('returns an exact Call-2 contract without choosing among compatible fields', async () => {
    const workbookWithTarget = P_AND_L_WORKBOOK_XML.replace(
      '</workbook>',
      "<worksheets><worksheet name='P&amp;L'/></worksheets></workbook>",
    );
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(workbookWithTarget));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(waterfallProposeResult);

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      target_worksheet: 'P&L',
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.call_2_contract).toEqual({
      tool: 'bind-template',
      arguments: {
        session: '1',
        ask: 'P&L waterfall',
        target_worksheet: 'P&L',
        auto_apply: true,
      },
      proposal_choices: [
        {
          template: 'part-to-whole-waterfall',
          slots: [
            {
              slot_id: 'profit',
              required: true,
              compatible_field_names: ['amount', 'budget'],
              conditional_field_options: [
                { name: 'line_item', requires_derivation: ['cnt', 'ctd'] },
                { name: 'category', requires_derivation: ['cnt', 'ctd'] },
              ],
            },
            {
              slot_id: 'sub_category',
              required: true,
              compatible_field_names: ['line_item', 'category'],
            },
            {
              slot_id: 'anchor_category',
              required: false,
              compatible_field_names: ['line_item', 'category'],
            },
          ],
        },
      ],
      proposal_requirements: {
        title: 'Choose a worksheet title.',
        confidence: 'Set a confidence from 0 to 1.',
        field_selection:
          'Choose an exact compatible_field_names value, or a conditional_field_options name with its required derivation; do not rename fields.',
      },
    });
    expect(body.call_2_contract.proposal_choices[0].slots[0].compatible_field_names).toHaveLength(
      2,
    );
    expect(body.call_2_contract.proposal_choices[0].slots[0]).not.toHaveProperty('field');
  });

  it.each(['Show COUNTD(Order ID) as a KPI.', 'Show Sales as a KPI.'])(
    'keeps count-only dimensions separate from ordinary quantitative fields: %s',
    async (ask) => {
      const countdProposeResult: BinderResult = {
        ...proposeResult,
        llm_input: {
          ask,
          candidate_templates: [
            {
              template: 'kpi-text',
              description: 'single KPI value',
              intent_keywords: ['kpi'],
              slots: [
                {
                  slot_id: 'field_base_1',
                  role: ['text'],
                  kind: 'quantitative',
                  required: true,
                  derivation: 'sum',
                },
              ],
            },
          ],
          fields: [
            { name: 'Order ID', role: 'dimension', type: 'nominal', datatype: 'string' },
            { name: 'Sales', role: 'measure', type: 'quantitative', datatype: 'real' },
          ],
        },
      };
      vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
      vi.mocked(binderModule.bindTemplate).mockResolvedValue(countdProposeResult);

      const result = await getToolResult({ session: `conditional-${ask.length}`, ask });

      invariant(result.content[0].type === 'text');
      const body = JSON.parse(result.content[0].text);
      expect(body.call_2_contract.proposal_choices[0].slots[0].compatible_field_names).toEqual([
        'Sales',
      ]);
      expect(body.call_2_contract.proposal_choices[0].slots[0].conditional_field_options).toEqual([
        { name: 'Order ID', requires_derivation: ['cnt', 'ctd'] },
      ]);
    },
  );

  it.each([
    { derivation: 'ctd', result: boundResult, expectedStatus: 'bound' },
    { derivation: 'cnt', result: boundResult, expectedStatus: 'bound' },
    { derivation: undefined, result: escalateResult, expectedStatus: 'escalate' },
    { derivation: 'sum', result: escalateResult, expectedStatus: 'escalate' },
  ] as const)(
    'admits a declared conditional field to validation with derivation $derivation',
    async ({ derivation, result: bindResult, expectedStatus }) => {
      const ask = 'Show orders as a KPI.';
      const proposal = {
        template: 'kpi-text',
        title: 'Orders',
        bindings: [
          {
            slot_id: 'field_base_1',
            field: 'Order ID',
            ...(derivation ? { derivation } : {}),
          },
        ],
        confidence: 0.9,
      } satisfies BindingProposal & { confidence: number };
      const countProposal: BinderResult = {
        ...proposeResult,
        llm_input: {
          ask,
          candidate_templates: [
            {
              template: 'kpi-text',
              description: 'single KPI value',
              intent_keywords: ['kpi'],
              slots: [
                {
                  slot_id: 'field_base_1',
                  role: ['text'],
                  kind: 'quantitative',
                  required: true,
                  derivation: 'sum',
                },
              ],
            },
          ],
          fields: [
            { name: 'Order ID', role: 'dimension', type: 'nominal', datatype: 'string' },
            { name: 'Sales', role: 'measure', type: 'quantitative', datatype: 'real' },
          ],
        },
      };
      const { getExecutor } = setupAutoApplyMocks({ bind: boundResult });
      vi.mocked(binderModule.bindTemplate)
        .mockResolvedValueOnce(countProposal)
        .mockResolvedValueOnce(bindResult);

      await getToolResult({
        session: `conditional-${derivation ?? 'omitted'}`,
        ask,
        getExecutor,
      });
      const call2 = await getToolResult({
        session: `conditional-${derivation ?? 'omitted'}`,
        ask,
        proposal,
        auto_apply: true,
        getExecutor,
      });

      invariant(call2.content[0].type === 'text');
      const body = JSON.parse(call2.content[0].text);
      expect(expectedStatus === 'bound' ? body.status : body.reason, JSON.stringify(body)).toBe(
        expectedStatus === 'bound' ? 'bound' : 'fallback_required',
      );
      expect(binderModule.bindTemplate).toHaveBeenCalledTimes(expectedStatus === 'bound' ? 3 : 2);
      expect(binderModule.bindTemplate).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ proposal }),
      );
    },
  );

  it('allows one ctd correction from a mistyped field to the exact conditional name', async () => {
    const ask = 'Show COUNTD(Order ID) as a KPI.';
    const countProposal: BinderResult = {
      ...proposeResult,
      llm_input: {
        ask,
        candidate_templates: [
          {
            template: 'kpi-text',
            description: 'single KPI value',
            intent_keywords: ['kpi'],
            slots: [
              {
                slot_id: 'field_base_1',
                role: ['text'],
                kind: 'quantitative',
                required: true,
                derivation: 'sum',
              },
            ],
          },
        ],
        fields: [
          { name: 'Order ID', role: 'dimension', type: 'nominal', datatype: 'string' },
          { name: 'Sales', role: 'measure', type: 'quantitative', datatype: 'real' },
        ],
      },
    };
    const mistyped = {
      template: 'kpi-text',
      title: 'Orders',
      bindings: [{ slot_id: 'field_base_1', field: 'OrderID', derivation: 'ctd' }],
      confidence: 0.9,
    } satisfies BindingProposal & { confidence: number };
    const corrected = {
      ...mistyped,
      bindings: [{ slot_id: 'field_base_1', field: 'Order ID', derivation: 'ctd' }],
    } satisfies BindingProposal & { confidence: number };
    const { getExecutor } = setupAutoApplyMocks({ bind: boundResult });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(countProposal)
      .mockResolvedValueOnce(boundResult);

    await getToolResult({ session: 'conditional-correction', ask, getExecutor });
    const rejected = await getToolResult({
      session: 'conditional-correction',
      ask,
      proposal: mistyped,
      auto_apply: true,
      getExecutor,
    });
    const accepted = await getToolResult({
      session: 'conditional-correction',
      ask,
      proposal: corrected,
      auto_apply: true,
      getExecutor,
    });

    invariant(rejected.content[0].type === 'text');
    expect(JSON.parse(rejected.content[0].text)).toMatchObject({
      reason: 'proposal_contract_mismatch',
      mismatches: [{ choices: ['Order ID', 'Sales'] }],
    });
    invariant(accepted.content[0].type === 'text');
    expect(JSON.parse(accepted.content[0].text).status).toBe('bound');
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(3);
    expect(binderModule.bindTemplate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ proposal: corrected }),
    );
  });

  it.each([
    {
      label: 'an unoffered KPI template',
      session: 'kpi-template-recovery',
      ask: 'Show Sales as a KPI.',
      proposal: {
        template: 'kpi-tile',
        title: 'Sales KPI',
        bindings: [{ slot_id: 'field_base_1', field: 'Sales' }],
        confidence: 0.9,
      },
      expectedGuidance:
        'Blocked before Desktop work: the proposal violates the retained call_2_contract. ' +
        'One corrected proposal may proceed: replace only proposal.template with one exact template-not-offered value from mismatches[].choices. ' +
        'Reuse call_2_contract.arguments unchanged. Preserve title, bindings, filters, sort, top_n, bin_size, template_parameters, and confidence unchanged.',
      nextActionLabel: 'Replace invalid template ID',
    },
    {
      label: 'an unoffered KPI template plus a wrong required filter value',
      session: 'kpi-template-filter-recovery',
      ask: 'Show Sales as a KPI where Region = East.',
      proposal: {
        template: 'kpi_single_metric',
        title: 'East Sales KPI',
        bindings: [{ slot_id: 'field_base_1', field: 'Sales' }],
        confidence: 0.9,
        filters: [{ field: 'Region', values: ['West'] }],
      },
      expectedGuidance:
        'Blocked before Desktop work: the proposal violates the retained call_2_contract. ' +
        'One corrected proposal may proceed: use exactly required_filter_fields once each with the exact required_filter_values, and replace proposal.template with one exact template-not-offered value from mismatches[].choices. ' +
        'Reuse call_2_contract.arguments unchanged. Preserve title, bindings, sort, top_n, bin_size, template_parameters, and confidence unchanged.',
      nextActionLabel: 'Correct required filters and template ID',
    },
  ] satisfies Array<{
    label: string;
    session: string;
    ask: string;
    proposal: BindingProposal & { confidence: number };
    expectedGuidance: string;
    nextActionLabel: string;
  }>)(
    'returns an exact correction for $label before Desktop work',
    async ({ session, ask, proposal, expectedGuidance, nextActionLabel }) => {
      const kpiProposeResult: BinderResult = {
        ...proposeResult,
        llm_input: {
          ask,
          candidate_templates: [
            {
              template: 'kpi-text',
              description: 'single KPI value',
              intent_keywords: ['kpi'],
              slots: [
                {
                  slot_id: 'field_base_1',
                  role: ['text'],
                  kind: 'quantitative',
                  required: true,
                  derivation: 'sum',
                },
              ],
            },
          ],
          fields: [
            { name: 'Region', role: 'dimension', type: 'nominal', datatype: 'string' },
            { name: 'Sales', role: 'measure', type: 'quantitative', datatype: 'real' },
          ],
        },
      };
      const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);
      vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(M7_WORKBOOK_XML));
      vi.mocked(binderModule.bindTemplate).mockResolvedValue(kpiProposeResult);

      await getToolResult({ session, ask, getExecutor });
      const rejected = await getToolResult({
        session,
        ask,
        proposal,
        auto_apply: true,
        getExecutor,
      });

      expect(rejected.isError).toBe(true);
      invariant(rejected.content[0].type === 'text');
      const body = JSON.parse(rejected.content[0].text);
      expect(body.call_2_contract.arguments).toEqual({ session, ask, auto_apply: true });
      expect(body.mismatches).toContainEqual({
        code: 'template-not-offered',
        template: proposal.template,
        choices: ['kpi-text'],
      });
      expect(body.guidance).toBe(expectedGuidance);
      expect(body.guidance).not.toContain('invalid bindings');
      expectStructuredBlock(rejected, { label: nextActionLabel, kind: 'prefill' });
      expect(getExecutor).toHaveBeenCalledTimes(1);
      expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
      expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    },
  );

  it('fails the exact filter parser closed before scanning an over-cap full schema', () => {
    const fields: SchemaField[] = Array.from(
      { length: MAX_CLASSIFIABLE_FIELDS + 1 },
      (_, index) => ({
        name: index === 0 ? 'Region' : `Field ${index}`,
        columnName: index === 0 ? '[Region]' : `[Field ${index}]`,
        role: 'dimension',
        type: 'nominal',
        datatype: 'string',
        datasource: 'Wide',
        isAggregated: false,
        column_ref: `[Wide].[none:Field ${index}:nk]`,
      }),
    );

    expect(
      extractExactFilterFieldNames('Show sales with a Region filter.', {
        datasource: 'Wide',
        fields,
      }),
    ).toBeNull();
  });

  it('retains exact requested filters in recovery and admits the same field set in any order', async () => {
    const ask = 'Show sales by Region with Region and Segment filters.';
    const proposal = {
      ...sampleProposal,
      filters: [
        { field: 'Segment', context: true },
        { field: 'Region', values: ['East'] },
      ],
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [M7_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundViaProposalResult);

    const call1 = await getToolResult({ session: 'required-filter-set', ask, getExecutor });
    invariant(call1.content[0].type === 'text');
    const contract = JSON.parse(call1.content[0].text).call_2_contract;

    expect(contract.required_filter_fields).toEqual(['Region', 'Segment']);
    expect(
      sessionRouteState.getBindRecovery('required-filter-set', normalizeAskForMatch(ask))
        ?.proposalContext?.required_filter_fields,
    ).toEqual(['Region', 'Segment']);

    const call2 = await getToolResult({
      session: 'required-filter-set',
      ask,
      proposal,
      auto_apply: true,
      getExecutor,
    });

    expect(call2.isError, JSON.stringify(call2)).toBe(false);
    expect(binderModule.bindTemplate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ proposal }),
    );
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('retains an explicit filter member and blocks Call 2 value substitution before Desktop work', async () => {
    const ask = 'Show sales by Product filtered to Region East.';
    const rejectedProposal = {
      ...sampleProposal,
      filters: [{ field: 'Region', values: ['West'] }],
    };
    const correctedProposal = {
      ...rejectedProposal,
      filters: [{ field: 'Region', values: ['East'], context: true }],
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [M7_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundViaProposalResult);

    const call1 = await getToolResult({ session: 'required-filter-member', ask, getExecutor });
    invariant(call1.content[0].type === 'text');
    expect(JSON.parse(call1.content[0].text).call_2_contract).toMatchObject({
      required_filter_fields: ['Region'],
      required_filter_values: [{ field: 'Region', values: ['East'] }],
    });

    const rejected = await getToolResult({
      session: 'required-filter-member',
      ask,
      proposal: rejectedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(rejected.isError).toBe(true);
    invariant(rejected.content[0].type === 'text');
    expect(JSON.parse(rejected.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'proposal_contract_mismatch',
      mismatches: [
        {
          code: 'required_filter_fields_mismatch',
          required_filter_values: [{ field: 'Region', values: ['East'] }],
          provided_filter_values: [{ field: 'Region', values: ['West'] }],
        },
      ],
    });
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();

    const corrected = await getToolResult({
      session: 'required-filter-member',
      ask,
      proposal: correctedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(corrected.isError, JSON.stringify(corrected)).toBe(false);
    expect(binderModule.bindTemplate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ proposal: correctedProposal }),
    );
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('blocks a direct proposal that drops the explicit Region = East member constraint', async () => {
    const ask = 'Show sales by Product where Region = East.';
    const proposal = { ...sampleProposal, filters: [{ field: 'Region' }] };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: 'direct-filter-member',
      ask,
      proposal,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'proposal_contract_mismatch',
      mismatches: [
        {
          code: 'required_filter_fields_mismatch',
          required_filter_values: [{ field: 'Region', values: ['East'] }],
          provided_filter_values: [{ field: 'Region' }],
        },
      ],
    });
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('fails closed before mutation when an unquoted multiword filter member cannot be proven', async () => {
    const ask = 'Show sales by Product filtered to Region New York.';
    const proposal = {
      ...sampleProposal,
      filters: [{ field: 'Region', values: ['New York'] }],
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: 'ambiguous-filter-member',
      ask,
      proposal,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'ambiguous_filter_intent',
    });
    expect(JSON.parse(result.content[0].text).guidance).toContain('quote multiword values');
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('does not let a recommended Call 1 bypass the exact required filter contract', async () => {
    const ask = 'Show sales by Region with Region and Segment filters.';
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: recommendedProposeResult,
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: 'recommended-filter-contract',
      ask,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'propose',
      call_2_contract: { required_filter_fields: ['Region', 'Segment'] },
    });
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('blocks a first-call direct proposal with missing exact filters before mutation and admits its correction', async () => {
    const ask = 'Show sales by Region with Region and Segment filters.';
    const rejectedProposal = { ...sampleProposal, filters: [{ field: 'Region' }] };
    const correctedProposal = {
      ...rejectedProposal,
      filters: [
        { field: 'Segment', values: ['Consumer'] },
        { field: 'Region', context: true },
      ],
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [M7_WORKBOOK_XML],
    });

    const rejected = await getToolResult({
      session: 'direct-filter-contract',
      ask,
      proposal: rejectedProposal,
      auto_apply: true,
      calcs: [{ caption: 'Margin', formula: '[Sales] / 2' }],
      getExecutor,
    });

    expect(rejected.isError).toBe(true);
    invariant(rejected.content[0].type === 'text');
    expect(JSON.parse(rejected.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'proposal_contract_mismatch',
      mismatches: [
        {
          code: 'required_filter_fields_mismatch',
          required_filter_fields: ['Region', 'Segment'],
          provided_filter_fields: ['Region'],
        },
      ],
      rejected_proposal: rejectedProposal,
    });
    expect(
      sessionRouteState.getBindRecovery('direct-filter-contract', normalizeAskForMatch(ask)),
    ).toBeUndefined();
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();

    const corrected = await getToolResult({
      session: 'direct-filter-contract',
      ask,
      proposal: correctedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(corrected.isError, JSON.stringify(corrected)).toBe(false);
    expect(binderModule.bindTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ proposal: correctedProposal }),
    );
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('blocks ambiguous explicit filter intent on a first-call direct proposal before mutation', async () => {
    const ask = 'Show sales by Region with Region or Segment filters.';
    const proposal = { ...sampleProposal, filters: [{ field: 'Region' }] };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: 'direct-ambiguous-filter',
      ask,
      proposal,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'ambiguous_filter_intent',
    });
    expect(JSON.parse(result.content[0].text)).not.toHaveProperty('call_2_contract');
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('blocks ordinary Call 1 duplicate-caption filter intent with qualified candidates before calc mutation', async () => {
    const ask = 'Show sales with a Region filter.';
    const workbookXml = `<?xml version='1.0'?><workbook><datasources>
      <datasource name='Orders'><column caption='Region' name='[region]' role='dimension' type='nominal' datatype='string' /></datasource>
      <datasource name='Returns'><column caption='Region' name='[region]' role='dimension' type='nominal' datatype='string' /></datasource>
    </datasources></workbook>`;
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: recommendedProposeResult,
      workbookReads: [workbookXml],
    });

    const result = await getToolResult({
      session: 'ordinary-duplicate-filter',
      ask,
      auto_apply: true,
      calcs: [{ caption: 'One', formula: '1' }],
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'ambiguous_filter_intent',
      blockers: [
        {
          code: 'ambiguous-field',
          candidates: [expect.stringContaining('[Orders].'), expect.stringContaining('[Returns].')],
        },
      ],
    });
    expect(JSON.parse(result.content[0].text).blockers[0].candidates).toHaveLength(2);
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('preserves first-call direct proposal filters when the ask has no explicit filter cue', async () => {
    const ask = 'Show sales by Region for returned orders only.';
    const proposal = { ...sampleProposal, filters: [{ field: 'Returned', values: ['Yes'] }] };
    const workbookXml = M7_WORKBOOK_XML.replace(
      "<column caption='Sales' name='[sales]' role='measure' type='quantitative' datatype='integer' />",
      "<column caption='Returned' name='[returned]' role='dimension' type='nominal' datatype='string' /><column caption='Sales' name='[sales]' role='measure' type='quantitative' datatype='integer' />",
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [workbookXml],
    });

    const result = await getToolResult({
      session: 'direct-no-filter-cue',
      ask,
      proposal,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError, JSON.stringify(result)).toBe(false);
    expect(binderModule.bindTemplate).toHaveBeenCalledWith(expect.objectContaining({ proposal }));
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      break: 'omits Segment',
      filters: [{ field: 'Region' }],
    },
    {
      break: 'adds Product',
      filters: [{ field: 'Region' }, { field: 'Segment' }, { field: 'Product' }],
    },
    {
      break: 'duplicates Segment',
      filters: [{ field: 'Region' }, { field: 'Segment' }, { field: 'Segment' }],
    },
    {
      break: 'changes Segment to Product',
      filters: [{ field: 'Region' }, { field: 'Product' }],
    },
  ])('blocks Call 2 before Desktop work when proposal.filters $break', async ({ filters }) => {
    const ask = 'Show sales by Region with Region and Segment filters.';
    const proposal = { ...sampleProposal, filters };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [M7_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(proposeResult);

    await getToolResult({ session: 'filter-contract-mismatch', ask, getExecutor });
    const call2 = await getToolResult({
      session: 'filter-contract-mismatch',
      ask,
      proposal,
      auto_apply: true,
      getExecutor,
    });

    expect(call2.isError).toBe(true);
    invariant(call2.content[0].type === 'text');
    expect(JSON.parse(call2.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'proposal_contract_mismatch',
      mismatches: [
        {
          code: 'required_filter_fields_mismatch',
          required_filter_fields: ['Region', 'Segment'],
          provided_filter_fields: filters.map((filter) => filter.field),
        },
      ],
      rejected_proposal: proposal,
    });
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('admits one exact filter-set correction while every other proposal field stays fixed', async () => {
    const ask = 'Show sales by Region with Region and Segment filters.';
    const rejectedProposal = { ...sampleProposal, filters: [{ field: 'Region' }] };
    const correctedProposal = {
      ...rejectedProposal,
      filters: [
        { field: 'Segment', values: ['Consumer'] },
        { field: 'Region', context: true },
      ],
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [M7_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundViaProposalResult);

    await getToolResult({ session: 'filter-set-correction', ask, getExecutor });
    const rejected = await getToolResult({
      session: 'filter-set-correction',
      ask,
      proposal: rejectedProposal,
      auto_apply: true,
      getExecutor,
    });
    const corrected = await getToolResult({
      session: 'filter-set-correction',
      ask,
      proposal: correctedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(rejected.isError).toBe(true);
    invariant(rejected.content[0].type === 'text');
    expect(JSON.parse(rejected.content[0].text).guidance).toContain(
      'One corrected proposal may proceed',
    );
    expect(JSON.parse(rejected.content[0].text).guidance).not.toContain('artifact fallback');
    expect(corrected.isError, JSON.stringify(corrected)).toBe(false);
    expect(binderModule.bindTemplate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ proposal: correctedProposal }),
    );
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('leaves filters unenforced when the ask has no explicit filter cue', async () => {
    const ask = 'Show sales by Region for returned orders only.';
    const proposal = { ...sampleProposal, filters: [{ field: 'Returned', values: ['Yes'] }] };
    const workbookXml = M7_WORKBOOK_XML.replace(
      "<column caption='Sales' name='[sales]' role='measure' type='quantitative' datatype='integer' />",
      "<column caption='Returned' name='[returned]' role='dimension' type='nominal' datatype='string' /><column caption='Sales' name='[sales]' role='measure' type='quantitative' datatype='integer' />",
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      workbookReads: [workbookXml],
    });
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(proposeResult);

    const call1 = await getToolResult({ session: 'no-filter-contract', ask, getExecutor });
    invariant(call1.content[0].type === 'text');
    expect(JSON.parse(call1.content[0].text).call_2_contract).not.toHaveProperty(
      'required_filter_fields',
    );

    const call2 = await getToolResult({
      session: 'no-filter-contract',
      ask,
      proposal,
      auto_apply: true,
      getExecutor,
    });

    expect(call2.isError, JSON.stringify(call2)).toBe(false);
    expect(getExecutor).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(3);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('fails closed before auto-apply when explicit filter intent is Region or Segment', async () => {
    const ask = 'Show sales by Region with Region or Segment filters.';
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: recommendedProposeResult,
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: 'ambiguous-filter-intent',
      ask,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'ambiguous_filter_intent',
    });
    expect(JSON.parse(result.content[0].text)).not.toHaveProperty('call_2_contract');
    expect(JSON.parse(result.content[0].text).guidance).toContain('ask-user');
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('returns a typed zero-write decline for ambiguous filter intent in complete-request mode', async () => {
    const ask = 'Show sales by Region with Region or Segment filters.';
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: recommendedProposeResult,
      workbookReads: [M7_WORKBOOK_XML],
    });
    const result = await getToolResult({
      session: 'complete-ambiguous-filter',
      ask,
      auto_apply: true,
      requireCompleteRequest: true,
      getExecutor,
    });
    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body).toMatchObject({
      status: 'blocked',
      reason: 'request_not_covered',
      applied: false,
      may_have_applied: false,
      writeAttempts: 0,
      requestCoverage: {
        version: 1,
        kind: 'declined',
        askSha256: createHash('sha256').update(ask, 'utf8').digest('hex'),
      },
    });
    expect(result.structuredContent).toMatchObject(body);
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it.each([
    {
      ask: 'Create a line chart of Sales by Order Date and delete the source.',
      bind: proposeResult,
    },
    {
      ask: 'Create a scatter plot of Sales and Profit by Region sorted by Missing.',
      bind: escalateResult,
    },
    {
      ask: 'Create a histogram of Sales with bins of 500.',
      bind: {
        ...boundResult,
        args: { ...boundResult.args, template_name: 'distribution-histogram' },
      },
    },
  ])(
    'declines an unproven complete request without any native write: $ask',
    async ({ ask, bind }) => {
      const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({ bind });
      const result = await getToolResult({
        session: 'complete-unproven',
        ask,
        auto_apply: true,
        requireCompleteRequest: true,
        getExecutor,
      });
      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        status: 'blocked',
        reason: 'request_not_covered',
        applied: false,
        may_have_applied: false,
        writeAttempts: 0,
        requestCoverage: { version: 1, kind: 'declined' },
      });
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      break: 'uses one caption from two datasources',
      ask: 'Show sales with a Region filter.',
      workbookXml: `<?xml version='1.0'?><workbook><datasources>
        <datasource name='Orders'><column caption='Region' name='[region]' role='dimension' type='nominal' datatype='string' /></datasource>
        <datasource name='Returns'><column caption='Region' name='[region]' role='dimension' type='nominal' datatype='string' /></datasource>
      </datasources></workbook>`,
    },
    {
      break: 'names more than five exact filter fields',
      ask: 'Show sales with F1, F2, F3, F4, F5, and F6 filters.',
      workbookXml: `<?xml version='1.0'?><workbook><datasources><datasource name='Wide'>
        ${['F1', 'F2', 'F3', 'F4', 'F5', 'F6']
          .map(
            (field) =>
              `<column caption='${field}' name='[${field}]' role='dimension' type='nominal' datatype='string' />`,
          )
          .join('')}
      </datasource></datasources></workbook>`,
    },
    {
      break: 'has a filter cue without an exact field',
      ask: 'Show sales with filters.',
      workbookXml: M7_WORKBOOK_XML,
    },
  ])('fails closed when explicit filter intent $break', async ({ ask, workbookXml }) => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: recommendedProposeResult,
      workbookReads: [workbookXml],
    });

    const result = await getToolResult({
      session: 'unretained-filter-intent',
      ask,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'ambiguous_filter_intent',
    });
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('rejects a Call-2 binding outside the retained contract before Desktop work and admits one binding-only correction', async () => {
    const ask = 'Show the top 10 products by sales with Region and Segment filters.';
    const proposalResult: BinderResult = {
      ...proposeResult,
      llm_input: {
        ask,
        candidate_templates: [
          {
            template: 'ranking-ordered-bar',
            description: 'Ordered bar',
            intent_keywords: ['ranking'],
            slots: [
              {
                slot_id: 'field_base_1',
                role: ['dimension'],
                kind: 'categorical',
                required: true,
              },
              {
                slot_id: 'field_base_2',
                role: ['measure'],
                kind: 'quantitative',
                required: true,
              },
            ],
          },
        ],
        fields: [
          { name: 'Product', role: 'dimension', type: 'nominal', datatype: 'string' },
          { name: 'Region', role: 'dimension', type: 'nominal', datatype: 'string' },
          { name: 'Segment', role: 'dimension', type: 'nominal', datatype: 'string' },
          { name: 'Sales', role: 'measure', type: 'quantitative', datatype: 'integer' },
          { name: 'Profit', role: 'measure', type: 'quantitative', datatype: 'integer' },
          { name: 'Margin', role: 'measure', type: 'quantitative', datatype: 'real' },
          { name: 'Quantity', role: 'measure', type: 'quantitative', datatype: 'integer' },
          { name: 'Revenue', role: 'measure', type: 'quantitative', datatype: 'real' },
          { name: 'Cost', role: 'measure', type: 'quantitative', datatype: 'real' },
          { name: 'Discount', role: 'measure', type: 'quantitative', datatype: 'real' },
        ],
      } as Extract<BinderResult, { status: 'propose' }>['llm_input'],
    };
    const rejectedProposal: BindingProposal & { confidence: number } = {
      template: 'ranking-ordered-bar',
      title: 'Top 10 Products',
      bindings: [
        { slot_id: 'field_base_1', field: 'Product' },
        { slot_id: 'field_base_2', field: 'Unknown Measure' },
      ],
      confidence: 0.9,
      sort: { by: 'Sales', direction: 'desc' },
      top_n: 10,
      filters: [{ field: 'Region', context: true }],
    };
    const correctedProposal: BindingProposal & { confidence: number } = {
      ...rejectedProposal,
      bindings: rejectedProposal.bindings.map((binding) =>
        binding.slot_id === 'field_base_2' ? { ...binding, field: 'Sales' } : binding,
      ),
      filters: [
        { field: 'Segment', values: ['Consumer'] },
        { field: 'Region', context: true },
      ],
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundM7TwoFilterResult,
      inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
      workbookReads: [M7_WORKBOOK_XML],
      structuralReadback: true,
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposalResult)
      .mockResolvedValueOnce(boundM7TwoFilterResult)
      .mockResolvedValueOnce(proposalResult);

    const call1 = await getToolResult({ session: 'contract-recovery', ask, getExecutor });
    invariant(call1.content[0].type === 'text');
    const retainedContract = JSON.parse(call1.content[0].text).call_2_contract;
    const rejected = await getToolResult({
      session: 'contract-recovery',
      ask,
      proposal: rejectedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(rejected.isError).toBe(true);
    invariant(rejected.content[0].type === 'text');
    expect(JSON.parse(rejected.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'proposal_contract_mismatch',
      mismatches: [
        {
          code: 'required_filter_fields_mismatch',
          template: 'ranking-ordered-bar',
          required_filter_fields: ['Region', 'Segment'],
          provided_filter_fields: ['Region'],
        },
        {
          code: 'field-not-compatible',
          template: 'ranking-ordered-bar',
          slot_id: 'field_base_2',
          field: 'Unknown Measure',
          choices: ['Sales', 'Profit', 'Margin', 'Quantity', 'Revenue'],
        },
      ],
      call_2_contract: retainedContract,
      rejected_proposal: rejectedProposal,
    });
    expect(JSON.parse(rejected.content[0].text).guidance).toContain(
      'use exactly required_filter_fields',
    );
    expect(JSON.parse(rejected.content[0].text).guidance).toContain(
      'repair only the invalid bindings',
    );
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);

    const corrected = await getToolResult({
      session: 'contract-recovery',
      ask,
      proposal: correctedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(corrected.isError, JSON.stringify(corrected)).toBe(false);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ proposal: correctedProposal }),
    );
  });

  it('stops for an ambiguous proposal filter with bounded candidates instead of losing the filter in fallback', async () => {
    const proposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: [
        { slot_id: 'profit', field: 'amount' },
        { slot_id: 'sub_category', field: 'line_item' },
      ],
      confidence: 0.9,
      filters: [{ field: 'Region', context: true }],
    };
    const filterEscalation: BinderResult = {
      status: 'escalate',
      reason: 'ambiguous-field',
      blockers: [
        {
          code: 'ambiguous-field',
          detail: 'filter field "Region" matches 2 fields; use one datasource-qualified field',
          candidates: ['[Orders].[none:Region:nk]', '[Returns].[none:Region:nk]'],
        },
      ],
      proposal,
    };
    const correctedProposal: BindingProposal & { confidence: number } = {
      ...proposal,
      filters: [{ field: '[Orders].[none:Region:nk]', context: true }],
    };
    const correctedFilterEscalation: BinderResult = {
      status: 'escalate',
      reason: 'ambiguous-field',
      blockers: [
        {
          code: 'ambiguous-field',
          detail: 'filter field "[Orders].[none:Region:nk]" still cannot be resolved uniquely',
          candidates: ['[Orders].[none:Region:nk]'],
        },
      ],
      proposal: correctedProposal,
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(waterfallProposeResult)
      .mockResolvedValueOnce(filterEscalation)
      .mockResolvedValueOnce(correctedFilterEscalation);

    const call1 = await getToolResult({
      session: 'ambiguous-filter',
      ask: 'P&L waterfall for Region',
      getExecutor,
    });
    invariant(call1.content[0].type === 'text');
    const retainedContract = JSON.parse(call1.content[0].text).call_2_contract;
    const result = await getToolResult({
      session: 'ambiguous-filter',
      ask: 'P&L waterfall for Region',
      proposal,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'proposal_filter_resolution_failed',
      blockers: filterEscalation.blockers,
      call_2_contract: retainedContract,
      rejected_proposal: proposal,
    });
    expect(JSON.parse(result.content[0].text).guidance).toContain('ask-user');
    expect(JSON.parse(result.content[0].text).guidance).toContain(
      'artifact fallback cannot preserve proposal.filters',
    );
    expect(JSON.parse(result.content[0].text).guidance).toContain('Do not guess with raw XML');
    expect(JSON.parse(result.content[0].text).guidance).toContain(
      'One changed corrected proposal may proceed',
    );
    expect(result.structuredContent?.nextAction).toEqual({
      label: 'Correct filter from bounded candidates',
      kind: 'prefill',
    });

    const corrected = await getToolResult({
      session: 'ambiguous-filter',
      ask: 'P&L waterfall for Region',
      proposal: correctedProposal,
      auto_apply: true,
      getExecutor,
    });
    expect(corrected.isError).toBe(true);
    invariant(corrected.content[0].type === 'text');
    const correctedBody = JSON.parse(corrected.content[0].text);
    expect(correctedBody).toMatchObject({
      status: 'blocked',
      reason: 'proposal_filter_resolution_failed',
      rejected_proposal: correctedProposal,
    });
    expect(correctedBody.guidance).toContain('correction allowance is exhausted');
    expect(corrected.structuredContent?.nextAction).toEqual({
      label: 'Ask user to resolve filter field',
      kind: 'prefill',
    });
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(3);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('blocks a filter correction that drops the unresolved filter before Desktop work', async () => {
    const ask = 'P&L waterfall for Region';
    const rejectedProposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: [
        { slot_id: 'profit', field: 'amount' },
        { slot_id: 'sub_category', field: 'line_item' },
      ],
      confidence: 0.9,
      filters: [{ field: 'Region', context: true }],
    };
    const filterEscalation: BinderResult = {
      status: 'escalate',
      reason: 'ambiguous-field',
      blockers: [
        {
          code: 'ambiguous-field',
          detail: 'filter field "Region" matches 2 fields; use one datasource-qualified field',
          candidates: ['[Orders].[none:Region:nk]', '[Returns].[none:Region:nk]'],
        },
      ],
      proposal: rejectedProposal,
    };
    const droppedFilterProposal = { ...rejectedProposal, filters: undefined };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(waterfallProposeResult)
      .mockResolvedValueOnce(filterEscalation)
      .mockResolvedValueOnce(boundWaterfallResult);

    await getToolResult({ session: 'filter-drop-correction', ask, getExecutor });
    await getToolResult({
      session: 'filter-drop-correction',
      ask,
      proposal: rejectedProposal,
      auto_apply: true,
      getExecutor,
    });
    const blocked = await getToolResult({
      session: 'filter-drop-correction',
      ask,
      proposal: droppedFilterProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    const blockedBody = JSON.parse(blocked.content[0].text);
    expect(blockedBody).toMatchObject({
      status: 'blocked',
      reason: 'proposal_filter_resolution_failed',
      rejected_proposal: {
        template: droppedFilterProposal.template,
        title: droppedFilterProposal.title,
        bindings: droppedFilterProposal.bindings,
        confidence: droppedFilterProposal.confidence,
      },
    });
    expect(blockedBody.rejected_proposal).not.toHaveProperty('filters');
    expect(getExecutor).toHaveBeenCalledTimes(2);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'a valid binding',
      mutate: (proposal: BindingProposal & { confidence: number }) => ({
        ...proposal,
        bindings: proposal.bindings.map((binding) =>
          binding.slot_id === 'sub_category' ? { ...binding, field: 'category' } : binding,
        ),
        filters: [{ field: '[Orders].[none:Region:nk]', context: true }],
      }),
    },
    {
      label: 'an unrelated modifier',
      mutate: (proposal: BindingProposal & { confidence: number }) => ({
        ...proposal,
        top_n: 5,
        filters: [{ field: '[Orders].[none:Region:nk]', context: true }],
      }),
    },
  ])('blocks a filter correction that changes $label before Desktop work', async ({ mutate }) => {
    const ask = 'P&L waterfall for Region';
    const rejectedProposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: [
        { slot_id: 'profit', field: 'amount' },
        { slot_id: 'sub_category', field: 'line_item' },
      ],
      confidence: 0.9,
      filters: [{ field: 'Region', context: true }],
    };
    const filterEscalation: BinderResult = {
      status: 'escalate',
      reason: 'ambiguous-field',
      blockers: [
        {
          code: 'ambiguous-field',
          detail: 'filter field "Region" matches 2 fields; use one datasource-qualified field',
          candidates: ['[Orders].[none:Region:nk]', '[Returns].[none:Region:nk]'],
        },
      ],
      proposal: rejectedProposal,
    };
    const changedProposal = mutate(rejectedProposal);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(waterfallProposeResult)
      .mockResolvedValueOnce(filterEscalation)
      .mockResolvedValueOnce(boundWaterfallResult);

    await getToolResult({
      session: `filter-change-${changedProposal.top_n ?? 'binding'}`,
      ask,
      getExecutor,
    });
    await getToolResult({
      session: `filter-change-${changedProposal.top_n ?? 'binding'}`,
      ask,
      proposal: rejectedProposal,
      auto_apply: true,
      getExecutor,
    });
    const blocked = await getToolResult({
      session: `filter-change-${changedProposal.top_n ?? 'binding'}`,
      ask,
      proposal: changedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    expect(JSON.parse(blocked.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'proposal_filter_resolution_failed',
      rejected_proposal: changedProposal,
    });
    expect(getExecutor).toHaveBeenCalledTimes(2);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'a valid binding',
      mutate: (proposal: BindingProposal & { confidence: number }) => ({
        ...proposal,
        bindings: proposal.bindings.map((binding) =>
          binding.slot_id === 'sub_category'
            ? { ...binding, field: 'category' }
            : { ...binding, field: 'amount' },
        ),
      }),
    },
    {
      label: 'an unrelated modifier',
      mutate: (proposal: BindingProposal & { confidence: number }) => ({
        ...proposal,
        bindings: proposal.bindings.map((binding) =>
          binding.slot_id === 'profit' ? { ...binding, field: 'amount' } : binding,
        ),
        top_n: 5,
      }),
    },
  ])('blocks a contract correction that changes $label before Desktop work', async ({ mutate }) => {
    const ask = 'P&L waterfall';
    const rejectedProposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: [
        { slot_id: 'profit', field: 'Revenue' },
        { slot_id: 'sub_category', field: 'line_item' },
      ],
      confidence: 0.9,
    };
    const changedProposal = mutate(rejectedProposal);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(waterfallProposeResult)
      .mockResolvedValueOnce(boundWaterfallResult);

    const session = `contract-change-${changedProposal.top_n ?? 'binding'}`;
    await getToolResult({ session, ask, getExecutor });
    await getToolResult({
      session,
      ask,
      proposal: rejectedProposal,
      auto_apply: true,
      getExecutor,
    });
    const blocked = await getToolResult({
      session,
      ask,
      proposal: changedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    expect(JSON.parse(blocked.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'proposal_contract_mismatch',
      rejected_proposal: changedProposal,
    });
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('keeps requiring the corrected proposal when target_worksheet is added after a real contract mismatch', async () => {
    const ask = 'P&L waterfall';
    const rejectedProposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: [
        { slot_id: 'profit', field: 'Revenue' },
        { slot_id: 'sub_category', field: 'line_item' },
      ],
      confidence: 0.9,
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(waterfallProposeResult)
      .mockResolvedValueOnce(boundWaterfallResult);

    await getToolResult({ session: 'target-correction-bypass', ask, getExecutor });
    await getToolResult({
      session: 'target-correction-bypass',
      ask,
      proposal: rejectedProposal,
      auto_apply: true,
      getExecutor,
    });
    const blocked = await getToolResult({
      session: 'target-correction-bypass',
      ask,
      target_worksheet: 'P&L Waterfall',
      auto_apply: true,
      getExecutor,
    });

    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    expect(JSON.parse(blocked.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'awaiting_proposal',
    });
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('caps contract mismatches from caller-controlled bindings at five', async () => {
    const ask = 'P&L waterfall';
    const proposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: Array.from({ length: 7 }, (_, index) => ({
        slot_id: `fabricated_${index}`,
        field: 'amount',
      })),
      confidence: 0.9,
    };
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(P_AND_L_WORKBOOK_XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(waterfallProposeResult);

    await getToolResult({ session: 'bounded-mismatches', ask, getExecutor });
    const rejected = await getToolResult({
      session: 'bounded-mismatches',
      ask,
      proposal,
      auto_apply: true,
      getExecutor,
    });

    invariant(rejected.content[0].type === 'text');
    const body = JSON.parse(rejected.content[0].text);
    expect(body.reason).toBe('proposal_contract_mismatch');
    expect(body.mismatches).toHaveLength(5);
    expect(body.mismatches.map((mismatch: { slot_id: string }) => mismatch.slot_id)).toEqual([
      'fabricated_0',
      'fabricated_1',
      'fabricated_2',
      'fabricated_3',
      'fabricated_4',
    ]);
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('exhausts the one preflight correction on a second invalid proposal without sending filters to artifact fallback', async () => {
    const ask = 'P&L waterfall for Region';
    const firstInvalid: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: [
        { slot_id: 'profit', field: 'Revenue' },
        { slot_id: 'sub_category', field: 'line_item' },
      ],
      confidence: 0.9,
      filters: [{ field: 'Region', context: true }],
    };
    const secondInvalid: BindingProposal & { confidence: number } = {
      ...firstInvalid,
      bindings: firstInvalid.bindings.map((binding) =>
        binding.slot_id === 'profit' ? { ...binding, field: 'Profit' } : binding,
      ),
    };
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(P_AND_L_WORKBOOK_XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(waterfallProposeResult);

    await getToolResult({ session: 'contract-exhausted', ask, getExecutor });
    await getToolResult({
      session: 'contract-exhausted',
      ask,
      proposal: firstInvalid,
      auto_apply: true,
      getExecutor,
    });
    const exhausted = await getToolResult({
      session: 'contract-exhausted',
      ask,
      proposal: secondInvalid,
      auto_apply: true,
      getExecutor,
    });

    expect(exhausted.isError).toBe(true);
    invariant(exhausted.content[0].type === 'text');
    const body = JSON.parse(exhausted.content[0].text);
    expect(body).toMatchObject({
      status: 'blocked',
      reason: 'proposal_contract_mismatch',
      rejected_proposal: secondInvalid,
    });
    expect(body.guidance).toContain('ask-user');
    expect(body.guidance).toContain('artifact fallback cannot preserve proposal.filters');
    expect(body.guidance).toContain('Do not guess with raw XML');
    expect(exhausted.structuredContent?.nextAction).toEqual({
      label: 'Ask user to resolve proposal',
      kind: 'prefill',
    });
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('keeps every runtime bindable slot kind reachable in the Call-2 contract', async () => {
    const manifests = [...runtimeDescriptors().values()];
    const llmInput = {
      ask: 'reachability probe',
      candidate_templates: manifests.map((manifest) => ({
        template: manifest.template,
        description: manifest.description,
        intent_keywords: manifest.intent_keywords,
        slots: manifest.slots
          .filter((slot) => slot.bindable)
          .map((slot) => ({
            slot_id: slot.slot_id,
            role: slot.role,
            kind: slot.kind,
            required: slot.required,
            ...(slot.temporal_from_string === true ? { temporal_from_string: true } : {}),
          })),
      })),
      // One nominal date dimension reaches categorical, temporal, and geo; one measure
      // reaches quantitative. Together they must cover every bindable manifest SlotKind.
      fields: [
        { name: 'Dimension', role: 'dimension', type: 'nominal', datatype: 'date' },
        { name: 'Measure', role: 'measure', type: 'quantitative', datatype: 'real' },
      ],
    } as Extract<BinderResult, { status: 'propose' }>['llm_input'];
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue({
      ...proposeResult,
      llm_input: llmInput,
    });

    const result = await getToolResult({ session: '1', ask: llmInput.ask });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    const choices = body.call_2_contract.proposal_choices as Array<{
      template: string;
      slots: Array<{ slot_id: string; compatible_field_names: string[] }>;
    }>;
    const choiceByTemplate = new Map(choices.map((choice) => [choice.template, choice]));
    const compatibilityCountsByKind = new Map<string, number[]>();
    for (const manifest of manifests) {
      const choice = choiceByTemplate.get(manifest.template);
      invariant(choice);
      for (const slot of manifest.slots.filter((candidate) => candidate.bindable)) {
        const contractSlot = choice.slots.find((candidate) => candidate.slot_id === slot.slot_id);
        invariant(contractSlot);
        const counts = compatibilityCountsByKind.get(slot.kind) ?? [];
        counts.push(contractSlot.compatible_field_names.length);
        compatibilityCountsByKind.set(slot.kind, counts);
      }
    }
    for (const [kind, counts] of compatibilityCountsByKind) {
      expect(
        counts.some((count) => count > 0),
        `bindable manifest slot kind '${kind}' must have a compatible Call-2 field`,
      ).toBe(true);
    }
  });

  it('keeps the ask-named dimension in a synonym-heavy Call-2 categorical slot', async () => {
    const schemaField = (
      name: string,
      role: 'dimension' | 'measure',
      type: 'nominal' | 'quantitative',
      datatype: 'string' | 'real',
    ): SchemaField => ({
      name,
      columnName: `[${name}]`,
      role,
      type,
      datatype,
      datasource: 'DS',
      isAggregated: false,
      column_ref: `[DS].[${name}]`,
    });
    const collisionWords = [
      'Booked',
      'Billed',
      'Contracted',
      'Deferred',
      'Domestic',
      'Enterprise',
      'Forecast',
      'Gross',
      'International',
      'Invoiced',
      'Net',
      'Online',
      'Partner',
      'Pipeline',
      'Projected',
      'Recurring',
      'Renewal',
      'Retail',
      'Services',
      'Subscription',
      'Total',
      'Wholesale',
    ];
    const fields = [
      ...collisionWords.map((word, index) =>
        schemaField(
          `${word} ${index % 2 === 0 ? 'Amount' : 'Sales'}`,
          'measure',
          'quantitative',
          'real',
        ),
      ),
      ...['Customer Segment', 'Customer Name', 'Product Category', 'Market', 'Region'].map((name) =>
        schemaField(name, 'dimension', 'nominal', 'string'),
      ),
    ];
    const manifest = runtimeDescriptors().get('ranking-ordered-bar');
    invariant(manifest);
    const llmInput = binderModule.buildLlmInput(
      'bar chart of revenue by Customer Segment',
      new Map([[manifest.template, manifest]]),
      { datasource: 'DS', fields },
    );
    const synonymHeavyPropose: BinderResult = {
      ...proposeResult,
      llm_input: llmInput,
    };
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(synonymHeavyPropose);

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of revenue by Customer Segment',
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    const categoricalSlotId = manifest.slots.find((slot) => slot.kind === 'categorical')?.slot_id;
    const categoricalSlot = body.call_2_contract.proposal_choices[0].slots.find(
      (slot: { slot_id: string }) => slot.slot_id === categoricalSlotId,
    );
    expect(categoricalSlot.compatible_field_names).toContain('Customer Segment');
    expect(categoricalSlot.compatible_field_names.length).toBeGreaterThan(0);
  });

  it.each([
    {
      label: 'fabricated template alias',
      proposal: {
        template: 'waterfall',
        title: 'P&L waterfall',
        bindings: [],
        confidence: 0.9,
      },
      escalation: {
        status: 'escalate',
        reason: 'template-not-found',
        blockers: [
          {
            code: 'template-not-found',
            detail: "template 'waterfall' was not found",
          },
        ],
      } satisfies BinderResult,
    },
    {
      label: 'fabricated slot names',
      proposal: {
        template: 'part-to-whole-waterfall',
        title: 'P&L waterfall',
        bindings: [
          { slot_id: 'steps', field: 'line_item' },
          { slot_id: 'measure', field: 'amount' },
          { slot_id: 'color', field: 'category' },
        ],
        confidence: 0.9,
      },
      escalation: {
        status: 'escalate',
        reason: 'kind-mismatch',
        blockers: [
          {
            code: 'kind-mismatch',
            slot_id: 'steps',
            detail: "binding names unknown slot_id 'steps'",
          },
        ],
      } satisfies BinderResult,
    },
  ])(
    'names the exact returned contract and cleanly escalates a Call-2 $label',
    { timeout: 30_000 },
    async ({ label, proposal, escalation }) => {
      vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(P_AND_L_WORKBOOK_XML));
      vi.mocked(binderModule.bindTemplate)
        .mockResolvedValueOnce(waterfallProposeResult)
        .mockResolvedValueOnce(escalation);

      const call1 = await getToolResult({ session: '1', ask: 'P&L waterfall' });
      invariant(call1.content[0].type === 'text');
      const call1Body = JSON.parse(call1.content[0].text);
      expect(call1Body.call_2_contract.proposal_choices[0]).toMatchObject({
        template: 'part-to-whole-waterfall',
        slots: [{ slot_id: 'profit' }, { slot_id: 'sub_category' }, { slot_id: 'anchor_category' }],
      });

      const call2 = await getToolResult({
        session: '1',
        ask: 'P&L waterfall',
        proposal,
      });
      expect(call2.isError).toBe(true);
      invariant(call2.content[0].type === 'text');
      const call2Body = JSON.parse(call2.content[0].text);
      expect(call2Body).toMatchObject({
        status: 'blocked',
        reason: 'proposal_contract_mismatch',
        call_2_contract: call1Body.call_2_contract,
        rejected_proposal: proposal,
      });
      expect(call2Body.guidance).toContain(
        label === 'fabricated template alias'
          ? 'replace only proposal.template'
          : 'Change only the invalid bindings',
      );
    },
  );

  it('returns status "escalate" as a normal outcome (isError false) with routed guidance (Call 2)', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(escalateResult);

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      proposal: sampleProposal,
    });

    // Escalate is a business outcome, NOT a tool error (the source set isError=true;
    // this repo reserves isError for the McpToolError funnel).
    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(body.guidance).toBe(
      'Escalated (field-not-found). No worksheet was produced. Blockers: ' +
        '[field-not-found] slot \'val\' No field named "Revenue".. Next: use the guarded ' +
        'artifact path: list-templates -> list-available-fields -> build-worksheets-from-templates -> ' +
        'apply-worksheet. This is a normal path, not a failure.',
    );
    expect(body.call_2_contract).toBeUndefined();
    expectStructuredBlock(result, {
      label: 'Use template artifact fallback',
      kind: 'prefill',
    });
    expect(body.status).toBe('escalate');
    expect(body.reason).toBe('field-not-found');
    expect(body.guidance).toContain('field-not-found');
    expect(body.guidance).not.toContain('bind-template again');
  });

  it('frames non-fast-path escalation as normal, profile-visible direct authoring', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(tier2EscalateResult);

    const result = await getToolResult({
      session: '1',
      ask: 'unsupported chart',
      proposal: sampleProposal,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('escalate');
    expect(body.guidance).toContain('No worksheet was produced');
    expect(body.guidance).toContain('list-templates');
    expect(body.guidance).toContain('list-available-fields');
    expect(body.guidance).toContain('build-worksheets-from-templates');
    expect(body.guidance).toContain('apply-worksheet');
    expect(body.guidance).toContain('This is a normal path, not a failure');
    expect(body.guidance).not.toContain('inject-template');
    expect(body.guidance).not.toContain('build-and-apply-worksheet');
    expect(body.guidance).not.toContain('manual chain');
  });

  it('passes proposal and minConfidence through to the binder (Call 2)', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      proposal: sampleProposal,
      minConfidence: 0.8,
    });

    expect(binderModule.bindTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        ask: 'bar chart of Sales by Region',
        workbookXml: XML,
        proposal: sampleProposal,
        minConfidence: 0.8,
      }),
    );
    expect(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).toHaveBeenCalledWith({
      additionalTemplates: [sampleProposal.template],
      automaticOnly: true,
    });
  });

  it('funnels a workbook-read failure through the McpToolError path (isError true)', async () => {
    const error = { type: 'unknown' as const, error: new Error('Network error') };
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Err(error));

    const result = await getToolResult({ session: '1', ask: 'bar chart of Sales by Region' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(new DesktopCommandExecutionError(error).message);
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
  });

  it('passes the abort signal to the workbook read', async () => {
    const spy = vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);
    const customSignal = new AbortController().signal;

    await getToolResult({ session: '1', ask: 'bar chart of Sales by Region', customSignal });

    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ signal: customSignal }));
  });

  it('rejects a proposal without confidence at the schema layer (floor bypass guard)', async () => {
    // The binder library skips its low-confidence floor when confidence is undefined,
    // so the TOOL schema must require it (matching PROPOSAL_OUTPUT_SCHEMA) or a
    // proposal could bypass the escalation entirely.
    const tool = getBindTemplateTool(new DesktopMcpServer());
    const schema = z.object(await Provider.from(tool.paramsSchema));
    const { confidence: _omitted, ...noConfidence } = sampleProposal;
    expect(
      schema.safeParse({ session: '1', ask: 'bar chart', proposal: noConfidence }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ session: '1', ask: 'bar chart', proposal: sampleProposal }).success,
    ).toBe(true);
  });

  it('rejects a proposal whose title exceeds 80 chars at the schema layer (library uses it verbatim)', async () => {
    // validateAndBuild copies proposal.title straight into InjectTemplateArgs on the
    // Call-2 path (no truncation), so the tool schema must enforce the library's
    // declared PROPOSAL_OUTPUT_SCHEMA.title.maxLength = 80.
    const tool = getBindTemplateTool(new DesktopMcpServer());
    const schema = z.object(await Provider.from(tool.paramsSchema));
    const longTitle = { ...sampleProposal, title: 'x'.repeat(81) };
    expect(schema.safeParse({ session: '1', ask: 'bar chart', proposal: longTitle }).success).toBe(
      false,
    );
    const maxTitle = { ...sampleProposal, title: 'x'.repeat(80) };
    expect(schema.safeParse({ session: '1', ask: 'bar chart', proposal: maxTitle }).success).toBe(
      true,
    );
  });

  it('sources template descriptors through the runtime TBM catalog seam', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);
    const base = mockedRuntimeCatalog().get('ranking-ordered-bar');
    invariant(base);
    const fakeDescriptor = { ...base.descriptor, template: 'seam-probe' };
    const fakeSnapshot = {
      ...base.snapshot,
      template: 'seam-probe',
      descriptor: { ...base.snapshot.descriptor, template: 'seam-probe' },
    };
    const listSpy = vi
      .mocked(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots)
      .mockReturnValue(
        new Map([['seam-probe', { descriptor: fakeDescriptor, snapshot: fakeSnapshot }]]),
      );

    await getToolResult({ session: '1', ask: 'bar chart of Sales by Region' });

    expect(listSpy).toHaveBeenCalledTimes(1);
    // The tool projects the descriptor (automaticDescriptor) before binding, so match the
    // seam-sourced template rather than the unprojected object.
    const { manifests } = vi.mocked(binderModule.bindTemplate).mock.calls[0][0];
    expect([...manifests.keys()]).toEqual(['seam-probe']);
    expect(manifests.get('seam-probe')).toMatchObject({ template: fakeDescriptor.template });
    expect(manifests.get('seam-probe')?.slots).toEqual(fakeDescriptor.slots);
  });
});

describe('bindTemplateTool bind recovery gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows exactly one proposal-bearing Call 2, then blocks Call 3 before Desktop work', async () => {
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(escalateResult);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);
    const ask = 'bar chart of Revenue by Region';

    const call1 = await getToolResult({ session: '1', ask, getExecutor });
    const call2 = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });
    const call3 = await getToolResult({
      session: '1',
      ask,
      proposal: changedProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(call1.isError).toBe(false);
    expect(call2.isError).toBe(true);
    expect(call3.isError).toBe(true);
    invariant(call2.content[0].type === 'text');
    invariant(call3.content[0].type === 'text');
    expect(JSON.parse(call2.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(JSON.parse(call2.content[0].text)).not.toHaveProperty('call_2_contract');
    expect(JSON.parse(call3.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(getExecutor).toHaveBeenCalledTimes(2);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
    const record = sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask));
    expect(record?.phase).toBe('terminal');
    expect(record?.attempts.map((attempt) => attempt.outcome)).toEqual(['propose', 'escalate']);
    expect(record?.attempts.map((attempt) => attempt.consumesRetryBudget)).toEqual([false, false]);
  });

  it('does not turn an unapplied proposal bind into a third bind call', async () => {
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundViaProposalResult);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);
    const ask = 'bar chart of Revenue by Region';

    await getToolResult({ session: '1', ask, getExecutor });
    const unappliedCall2 = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      auto_apply: false,
      getExecutor,
    });
    const call3 = await getToolResult({
      session: '1',
      ask,
      proposal: changedProposal,
      auto_apply: true,
      getExecutor,
    });

    invariant(unappliedCall2.content[0].type === 'text');
    invariant(call3.content[0].type === 'text');
    expect(JSON.parse(unappliedCall2.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(JSON.parse(call3.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(getExecutor).toHaveBeenCalledTimes(2);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
  });

  it('blocks a repeat proposal-absent call while awaiting the designed Call 2 proposal', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(proposeResult);

    await getToolResult({ session: '1', ask: 'something weird' });
    const blocked = await getToolResult({ session: '1', ask: 'something weird' });

    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    const body = JSON.parse(blocked.content[0].text);
    expect(body.status).toBe('blocked');
    expect(body.reason).toBe('awaiting_proposal');
    expect(body.guidance).toContain('previous llm_input');
    expectStructuredBlock(blocked, { label: 'Pick a proposal or ask user', kind: 'prefill' });
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('repeats actionable ambiguous-measure choices when a bare ask is resubmitted', async () => {
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(ambiguousGoalsProposeResult);
    const ask = 'symbol map of countries by goals scored';

    const proposed = await getToolResult({ session: '1', ask });
    const repeated = await getToolResult({ session: '1', ask });

    invariant(proposed.content[0].type === 'text');
    invariant(repeated.content[0].type === 'text');
    const proposedBody = JSON.parse(proposed.content[0].text);
    const repeatedBody = JSON.parse(repeated.content[0].text);
    expect(proposedBody.status).toBe('propose');
    expect(repeatedBody).toMatchObject({
      status: 'blocked',
      reason: 'awaiting_proposal',
      call_2_contract: proposedBody.call_2_contract,
    });
    expect(
      repeatedBody.call_2_contract.proposal_choices[0].slots.find(
        (slot: { slot_id: string }) => slot.slot_id === 'sales',
      ).compatible_field_names,
    ).toEqual(['Goals', 'Goals For', 'Goals Against', 'Goal Difference']);
    expect(
      repeatedBody.call_2_contract.proposal_choices[0].slots.find(
        (slot: { slot_id: string }) => slot.slot_id === 'sales',
      ).compatible_field_options,
    ).toEqual([
      { name: 'Goals', label: 'Goals (from players.csv)' },
      { name: 'Goals For', label: 'Goals For (from standings.csv)' },
      { name: 'Goals Against', label: 'Goals Against (from standings.csv)' },
    ]);
    expect(repeatedBody.guidance).toContain('Do not resubmit the bare ask');
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('terminates on the second consecutive bare resubmit with an actionable fallback', async () => {
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(ambiguousGoalsProposeResult);
    const ask = 'symbol map of countries by goals scored';

    const proposed = await getToolResult({ session: '1', ask });
    const firstBareResubmit = await getToolResult({ session: '1', ask, auto_apply: true });
    const terminal = await getToolResult({ session: '1', ask, auto_apply: true });

    invariant(proposed.content[0].type === 'text');
    invariant(firstBareResubmit.content[0].type === 'text');
    invariant(terminal.content[0].type === 'text');
    const proposedBody = JSON.parse(proposed.content[0].text);
    expect(JSON.parse(firstBareResubmit.content[0].text).reason).toBe('awaiting_proposal');
    expect(JSON.parse(terminal.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
      call_2_contract: proposedBody.call_2_contract,
    });
    expect(JSON.parse(terminal.content[0].text).guidance).toContain('list-templates');
    expectStructuredBlock(terminal, { label: 'Use template artifact fallback', kind: 'prefill' });
    expect(sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask))).toMatchObject({
      phase: 'terminal',
      consecutiveBareResubmitCount: 2,
    });
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('closes recovery after the one filled proposal does not bind', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(escalateResult);
    const ask = 'bar chart of Revenue by Region';
    const askKey = normalizeAskForMatch(ask);

    await getToolResult({ session: '1', ask });
    await getToolResult({ session: '1', ask, auto_apply: true });
    const corrected = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
    });

    invariant(corrected.content[0].type === 'text');
    expect(JSON.parse(corrected.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(sessionRouteState.getBindRecovery('1', askKey)?.consecutiveBareResubmitCount ?? 0).toBe(
      0,
    );

    const restartedBareResubmit = await getToolResult({ session: '1', ask, auto_apply: true });

    invariant(restartedBareResubmit.content[0].type === 'text');
    expect(JSON.parse(restartedBareResubmit.content[0].text).reason).toBe('fallback_required');
    expect(sessionRouteState.getBindRecovery('1', askKey)).toMatchObject({
      phase: 'terminal',
    });
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
  });

  it('declines requireCompleteRequest calls on an ask with an open recovery record without touching it', async () => {
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundResult);
    const ask = 'bar chart of Revenue by Region';
    const askKey = normalizeAskForMatch(ask);

    await getToolResult({ session: '1', ask });
    const before = sessionRouteState.getBindRecovery('1', askKey);
    expect(before?.phase).not.toBe('terminal');

    for (let i = 0; i < 2; i++) {
      const strict = await getToolResult({
        session: '1',
        ask,
        auto_apply: true,
        requireCompleteRequest: true,
      });
      invariant(strict.content[0].type === 'text');
      expect(JSON.parse(strict.content[0].text)).toMatchObject({
        status: 'blocked',
        reason: 'request_not_covered',
        writeAttempts: 0,
      });
      expect(sessionRouteState.getBindRecovery('1', askKey)).toBe(before);
    }
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);

    expect(sessionRouteState.getBindRecovery('1', askKey)?.consecutiveBareResubmitCount ?? 0).toBe(
      0,
    );
    await getToolResult({ session: '1', ask, proposal: sampleProposal, auto_apply: true });
    expect(vi.mocked(binderModule.bindTemplate).mock.calls.length).toBeGreaterThan(1);
  });

  it('keeps a concurrent terminal record when a complete-request bind declines after binding', async () => {
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    const ask = 'bar chart of Revenue by Region';
    const askKey = normalizeAskForMatch(ask);
    vi.mocked(binderModule.bindTemplate).mockImplementationOnce(async () => {
      const other = sessionRouteState.reserveBindRecoveryAdmission('1', askKey, {});
      sessionRouteState.recordBindRecoveryTerminal('1', askKey, {
        outcome: 'escalate',
        reservationId: other,
      });
      return boundResult;
    });

    const strict = await getToolResult({
      session: '1',
      ask,
      auto_apply: true,
      requireCompleteRequest: true,
    });

    invariant(strict.content[0].type === 'text');
    expect(JSON.parse(strict.content[0].text).reason).toBe('request_not_covered');
    expect(sessionRouteState.getBindRecovery('1', askKey)).toMatchObject({ phase: 'terminal' });
  });

  it('blocks a same-signature retry, including title-only and confidence-only changes', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(escalateResult);

    await getToolResult({ session: '1', ask: 'bar chart of Revenue by Region' });
    await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      proposal: sampleProposal,
    });
    const blocked = await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      proposal: sampleProposalTitleOnlyChange,
    });

    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    const body = JSON.parse(blocked.content[0].text);
    expect(body.status).toBe('blocked');
    expect(body.reason).toBe('fallback_required');
    expect(body.guidance).toContain('single structured bind correction');
    expectStructuredBlock(blocked, { label: 'Use template artifact fallback', kind: 'prefill' });
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
  });

  it('tells the agent to build a sorted bar when Call 2 hits the pie slice gate', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    const pieDetail =
      'pie slice field "State" has 56 distinct values, above the workable maximum of 12; keep "State" and build a sorted bar instead (template ranking-ordered-bar), and tell the user a pie with 56 slices is unreadable';
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce({
        ...proposeResult,
        decline_reason: { code: 'no_llm_validation_declined', detail: pieDetail },
      } as BinderResult)
      .mockResolvedValueOnce({
        status: 'escalate',
        reason: 'kind-mismatch',
        blockers: [
          {
            code: 'kind-mismatch',
            detail: pieDetail,
            pie_slice_gate: true,
            datasource: 'M7',
          },
          { code: 'kind-mismatch', detail: 'unrelated blocker' },
        ],
      });

    const call1 = await getToolResult({ session: '1', ask: 'pie chart of Sales by State' });
    invariant(call1.content[0].type === 'text');
    const call1Detail = JSON.parse(call1.content[0].text).decline_reason.detail;
    expect(call1Detail).toContain('"State"');
    expect(call1Detail).toContain('56');
    expect(call1Detail).toContain('sorted bar');

    const call2 = await getToolResult({
      session: '1',
      ask: 'pie chart of Sales by State',
      proposal: sampleProposal,
    });
    expect(call2.isError).toBe(true);
    invariant(call2.content[0].type === 'text');
    const body = JSON.parse(call2.content[0].text);
    expect(body.reason).toBe('fallback_required');
    expect(body.guidance).toContain('"State"');
    expect(body.guidance).toContain('56');
    expect(body.guidance).toContain('sorted bar');
    expect(body.guidance).toContain('ranking-ordered-bar');
    expect(body.guidance).not.toContain('unrelated blocker');
  });

  it('admits the offered ranking-ordered-bar as the Call 2 choice after the pie gate declines', async () => {
    const ask = 'pie chart of Sales by Region';
    const slots = (cat: string, val: string): any[] => [
      { slot_id: cat, role: ['dimension'], kind: 'categorical', required: true },
      { slot_id: val, role: ['measure'], kind: 'quantitative', required: true },
    ];
    const pieDeclined: BinderResult = {
      ...proposeResult,
      decline_reason: {
        code: 'no_llm_validation_declined',
        detail:
          'pie slice field "Region" has 56 distinct values; keep "Region" and build a sorted bar instead (template ranking-ordered-bar)',
      },
      llm_input: {
        ...(proposeResult as Extract<BinderResult, { status: 'propose' }>).llm_input,
        ask,
        candidate_templates: [
          {
            template: 'part-to-whole-pie-chart',
            description: 'Pie',
            intent_keywords: ['pie'],
            slots: slots('field_base_1', 'field_base_2'),
          },
          {
            template: 'ranking-ordered-bar',
            description: 'Ordered bar',
            intent_keywords: ['ranking'],
            slots: slots('field_base_1', 'field_base_2'),
          },
        ],
      } as Extract<BinderResult, { status: 'propose' }>['llm_input'],
    };
    const barProposal: BindingProposal & { confidence: number } = {
      template: 'ranking-ordered-bar',
      title: 'Sales by Region',
      bindings: [
        { slot_id: 'field_base_1', field: 'Region' },
        { slot_id: 'field_base_2', field: 'Sales' },
      ],
      confidence: 1,
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundM7TwoFilterResult,
      inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
      workbookReads: [M7_WORKBOOK_XML],
      structuralReadback: true,
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(pieDeclined)
      .mockResolvedValueOnce({
        ...boundM7TwoFilterResult,
        args: { ...(boundM7TwoFilterResult as any).args, filters: undefined },
      } as BinderResult);

    const call1 = await getToolResult({ session: 'pie-bar', ask, getExecutor });
    invariant(call1.content[0].type === 'text');
    const contract = JSON.parse(call1.content[0].text).call_2_contract;
    expect(contract.proposal_choices.map((c: any) => c.template)).toEqual([
      'part-to-whole-pie-chart',
      'ranking-ordered-bar',
    ]);
    const call2 = await getToolResult({
      session: 'pie-bar',
      ask,
      proposal: barProposal,
      auto_apply: true,
      getExecutor,
    });
    expect(call2.isError, JSON.stringify(call2)).toBe(false);
    invariant(call2.content[0].type === 'text');
    expect(call2.content[0].text).not.toContain('template-not-offered');
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  describe('keep_large_pie after the pie slice gate', () => {
    beforeEach(() => {
      vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    });
    const ask = 'pie chart of Sales by Region';
    const slots = (): any[] => [
      { slot_id: 'field_base_1', role: ['dimension'], kind: 'categorical', required: true },
      { slot_id: 'field_base_2', role: ['measure'], kind: 'quantitative', required: true },
    ];
    const pieDetail =
      'pie slice field "Region" has 49 distinct values, above the workable maximum of 12; tell the user a pie with 49 slices is hard to read and offer a sorted bar of "Region" (template ranking-ordered-bar)';
    const pieDeclined = (): BinderResult => ({
      ...proposeResult,
      decline_reason: { code: 'no_llm_validation_declined', detail: pieDetail },
      llm_input: {
        ...(proposeResult as Extract<BinderResult, { status: 'propose' }>).llm_input,
        ask,
        candidate_templates: [
          {
            template: 'part-to-whole-pie-chart',
            description: 'Pie',
            intent_keywords: ['pie'],
            slots: slots(),
          },
          {
            template: 'ranking-ordered-bar',
            description: 'Ordered bar',
            intent_keywords: ['ranking'],
            slots: slots(),
          },
        ],
      } as Extract<BinderResult, { status: 'propose' }>['llm_input'],
    });
    const pieOnlyEscalate: BinderResult = {
      status: 'escalate',
      reason: 'kind-mismatch',
      blockers: [
        {
          code: 'kind-mismatch',
          detail: pieDetail,
          pie_slice_gate: true,
          datasource: 'M7',
        },
      ],
    };
    const pieProposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-pie-chart',
      title: 'Sales by Region',
      bindings: [
        { slot_id: 'field_base_1', field: 'Region' },
        { slot_id: 'field_base_2', field: 'Sales' },
      ],
      confidence: 1,
    };
    const boundPie = (): BinderResult => ({
      ...boundM7TwoFilterResult,
      used_llm: true,
      args: {
        ...(boundM7TwoFilterResult as any).args,
        filters: undefined,
        template_name: 'part-to-whole-pie-chart',
      },
    });
    const setup = (): ReturnType<typeof setupAutoApplyMocks> => {
      const mocks = setupAutoApplyMocks({
        bind: boundPie(),
        inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
        workbookReads: [M7_WORKBOOK_XML],
        structuralReadback: true,
      });
      vi.mocked(binderModule.bindTemplate)
        .mockResolvedValueOnce(pieDeclined())
        .mockResolvedValueOnce(pieOnlyEscalate);
      return mocks;
    };

    it('warns and offers on the Call 2 pie block instead of ordering a rebuild', async () => {
      const { getExecutor, applyWorkbookDocument } = setup();
      await getToolResult({ session: 'pie-keep-1', ask, getExecutor });
      const call2 = await getToolResult({
        session: 'pie-keep-1',
        ask,
        proposal: pieProposal,
        auto_apply: true,
        getExecutor,
      });
      expect(call2.isError).toBe(true);
      invariant(call2.content[0].type === 'text');
      const body = JSON.parse(call2.content[0].text);
      expect(body.reason).toBe('pie_slice_limit');
      expect(body.guidance).toContain('49');
      expect(body.guidance).toContain('ranking-ordered-bar');
      expect(body.guidance).toContain('explicitly');
      expect(body.guidance).toContain('keep_large_pie:true');
      expect(body.guidance).not.toContain('Stop calling bind-template');
      expect(body.guidance).not.toContain('build-worksheets-from-templates');
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it('admits a same-proposal resubmit with keep_large_pie after the blocked Call 2, and applies', async () => {
      const { getExecutor, applyWorkbookDocument } = setup();
      await getToolResult({ session: 'pie-keep-2', ask, getExecutor });
      await getToolResult({
        session: 'pie-keep-2',
        ask,
        proposal: pieProposal,
        auto_apply: true,
        getExecutor,
      });
      const call3 = await getToolResult({
        session: 'pie-keep-2',
        ask,
        proposal: pieProposal,
        auto_apply: true,
        keep_large_pie: true,
        getExecutor,
      });
      expect(call3.isError, JSON.stringify(call3)).toBe(false);
      expect(vi.mocked(binderModule.bindTemplate).mock.calls[2]?.[0]).toMatchObject({
        proposal: pieProposal,
        keepLargePie: true,
      });
      expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['without the flag', pieProposal, undefined],
      [
        'with the flag on a different proposal',
        {
          ...pieProposal,
          bindings: [
            { slot_id: 'field_base_1', field: 'Region' },
            { slot_id: 'field_base_2', field: 'Profit' },
          ],
        },
        true,
      ],
    ] as const)('keeps blocking a resubmit %s', async (_label, proposal, keepLargePie) => {
      const { getExecutor, applyWorkbookDocument } = setup();
      const session = `pie-keep-${_label}`;
      await getToolResult({ session, ask, getExecutor });
      await getToolResult({ session, ask, proposal: pieProposal, auto_apply: true, getExecutor });
      const call3 = await getToolResult({
        session,
        ask,
        proposal: proposal as BindingProposal & { confidence: number },
        auto_apply: true,
        ...(keepLargePie ? { keep_large_pie: true } : {}),
        getExecutor,
      });
      expect(call3.isError).toBe(true);
      invariant(call3.content[0].type === 'text');
      const blocked = JSON.parse(call3.content[0].text);
      expect(blocked.status).toBe('blocked');
      expect(blocked.guidance).not.toContain('build-worksheets-from-templates');
      expect(blocked.guidance).toContain('keep_large_pie:true');
      expect(blocked.guidance).toContain('ranking-ordered-bar');
      expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it('keeps a direct first-call pie block non-terminal and admits the flagged resubmit', async () => {
      const { getExecutor, applyWorkbookDocument } = setupAutoApplyMocks({
        bind: boundPie(),
        inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
        workbookReads: [M7_WORKBOOK_XML],
        structuralReadback: true,
      });
      vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(pieOnlyEscalate);
      const session = 'pie-keep-direct';
      const blocked = await getToolResult({
        session,
        ask,
        proposal: pieProposal,
        auto_apply: true,
        getExecutor,
      });
      invariant(blocked.content[0].type === 'text');
      expect(JSON.parse(blocked.content[0].text).reason).toBe('pie_slice_limit');
      expect(sessionRouteState.getBindRecovery(session, normalizeAskForMatch(ask))).toMatchObject({
        phase: 'proposal-attempted',
        largePieConfirmation: { proposalSignature: proposalSignature(pieProposal) },
      });
      const kept = await getToolResult({
        session,
        ask,
        proposal: pieProposal,
        auto_apply: true,
        keep_large_pie: true,
        getExecutor,
      });
      expect(kept.isError, JSON.stringify(kept)).toBe(false);
      expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    });

    it('ignores keep_large_pie on a first Call 2 the server never blocked, then admits the flagged resubmit', async () => {
      const { getExecutor, applyWorkbookDocument } = setupAutoApplyMocks({
        bind: boundPie(),
        inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
        workbookReads: [M7_WORKBOOK_XML],
        structuralReadback: true,
      });
      // Mirrors the binder: the slice gate lifts only when keepLargePie reaches it.
      vi.mocked(binderModule.bindTemplate).mockImplementation(async (args) =>
        (args as { keepLargePie?: boolean }).keepLargePie === true ? boundPie() : pieOnlyEscalate,
      );
      const session = 'pie-keep-unearned';
      const first = await getToolResult({
        session,
        ask,
        proposal: pieProposal,
        auto_apply: true,
        keep_large_pie: true,
        getExecutor,
      });
      expect(first.isError).toBe(true);
      invariant(first.content[0].type === 'text');
      expect(JSON.parse(first.content[0].text).reason).toBe('pie_slice_limit');
      expect(vi.mocked(binderModule.bindTemplate).mock.calls[0]?.[0]).not.toHaveProperty(
        'keepLargePie',
      );
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
      expect(sessionRouteState.getBindRecovery(session, normalizeAskForMatch(ask))).toMatchObject({
        phase: 'proposal-attempted',
        largePieConfirmation: { proposalSignature: proposalSignature(pieProposal) },
      });
      const kept = await getToolResult({
        session,
        ask,
        proposal: pieProposal,
        auto_apply: true,
        keep_large_pie: true,
        getExecutor,
      });
      expect(kept.isError, JSON.stringify(kept)).toBe(false);
      expect(vi.mocked(binderModule.bindTemplate).mock.calls[1]?.[0]).toMatchObject({
        keepLargePie: true,
      });
      expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    });

    it('admits a confirmed resubmit that names the datasource, and applies', async () => {
      const { getExecutor, applyWorkbookDocument } = setup();
      const session = 'pie-keep-datasource';
      await getToolResult({ session, ask, getExecutor });
      await getToolResult({ session, ask, proposal: pieProposal, auto_apply: true, getExecutor });
      const call3 = await getToolResult({
        session,
        ask,
        proposal: pieProposal,
        auto_apply: true,
        keep_large_pie: true,
        datasource: 'M7',
        getExecutor,
      });
      expect(call3.isError, JSON.stringify(call3)).toBe(false);
      expect(vi.mocked(binderModule.bindTemplate).mock.calls[2]?.[0]).toMatchObject({
        proposal: pieProposal,
        keepLargePie: true,
      });
      expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    });

    describe('exits before the binder leave the confirmation intact', () => {
      const confirmed = (session: string, getExecutor: any): Promise<CallToolResult> =>
        getToolResult({
          session,
          ask,
          proposal: pieProposal,
          auto_apply: true,
          keep_large_pie: true,
          getExecutor,
        });

      it('replays a confirmed pie after getWorkbookXml fails', async () => {
        const { getExecutor, applyWorkbookDocument } = setup();
        const session = 'pie-keep-preflight-err';
        await getToolResult({ session, ask, getExecutor });
        await getToolResult({ session, ask, proposal: pieProposal, auto_apply: true, getExecutor });
        const read = vi.mocked(getWorkbookXmlModule.getWorkbookXml);
        const original = read.getMockImplementation()!;
        read.mockImplementationOnce(async () => Err('workbook read failed' as any));
        const failed = await confirmed(session, getExecutor);
        expect(failed.isError).toBe(true);
        read.mockImplementation(original);
        const retry = await confirmed(session, getExecutor);
        expect(retry.isError, JSON.stringify(retry)).toBe(false);
        expect(vi.mocked(binderModule.bindTemplate).mock.calls[2]?.[0]).toMatchObject({
          keepLargePie: true,
        });
        expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
      });

      it('replays a confirmed pie after getExecutor throws', async () => {
        const { getExecutor, applyWorkbookDocument } = setup();
        const session = 'pie-keep-executor-throw';
        await getToolResult({ session, ask, getExecutor });
        await getToolResult({ session, ask, proposal: pieProposal, auto_apply: true, getExecutor });
        getExecutor.mockRejectedValueOnce(new Error('desktop unavailable'));
        const failed = await confirmed(session, getExecutor);
        expect(failed.isError).toBe(true);
        const retry = await confirmed(session, getExecutor);
        expect(retry.isError, JSON.stringify(retry)).toBe(false);
        expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
      });

      it('lets an ordinary Call 2 retry after getWorkbookXml fails', async () => {
        const { getExecutor, applyWorkbookDocument } = setupAutoApplyMocks({
          bind: boundPie(),
          inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
          workbookReads: [M7_WORKBOOK_XML],
          structuralReadback: true,
        });
        vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(pieDeclined());
        const session = 'pie-keep-ordinary-call2';
        await getToolResult({ session, ask, getExecutor });
        const read = vi.mocked(getWorkbookXmlModule.getWorkbookXml);
        const original = read.getMockImplementation()!;
        read.mockImplementationOnce(async () => Err('workbook read failed' as any));
        const failed = await getToolResult({
          session,
          ask,
          proposal: pieProposal,
          auto_apply: true,
          getExecutor,
        });
        expect(failed.isError).toBe(true);
        read.mockImplementation(original);
        const retry = await getToolResult({
          session,
          ask,
          proposal: pieProposal,
          auto_apply: true,
          getExecutor,
        });
        expect(retry.isError, JSON.stringify(retry)).toBe(false);
        expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
      });

      it('blocks a concurrent duplicate of an in-flight confirmed call with the duplicate block', async () => {
        const { getExecutor, applyWorkbookDocument } = setup();
        const session = 'pie-keep-concurrent';
        await getToolResult({ session, ask, getExecutor });
        await getToolResult({ session, ask, proposal: pieProposal, auto_apply: true, getExecutor });
        // A datasource-scoped grant reserves after the workbook read, so pause at the binder.
        const bind = vi.mocked(binderModule.bindTemplate);
        let releaseBind!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseBind = resolve;
        });
        bind.mockImplementationOnce(async () => {
          await gate;
          return boundPie();
        });
        const bindCalls = bind.mock.calls.length;
        const inFlight = confirmed(session, getExecutor);
        await vi.waitFor(() => expect(bind).toHaveBeenCalledTimes(bindCalls + 1));
        const duplicate = await confirmed(session, getExecutor);
        expect(duplicate.isError).toBe(true);
        invariant(duplicate.content[0].type === 'text');
        const duplicateBody = JSON.parse(duplicate.content[0].text);
        expect(duplicateBody.reason).toBe('fallback_required');
        expect(duplicateBody.reason).not.toBe('pie_slice_limit');
        releaseBind();
        const done = await inFlight;
        expect(done.isError, JSON.stringify(done)).toBe(false);
        expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
      });
    });

    it('declines keep_large_pie under requireCompleteRequest without minting coverage', async () => {
      vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
      const result = await getToolResult({
        session: 'pie-keep-strict',
        ask,
        auto_apply: true,
        requireCompleteRequest: true,
        keep_large_pie: true,
      });
      invariant(result.content[0].type === 'text');
      const body = JSON.parse(result.content[0].text);
      expect(body.reason).toBe('request_not_covered');
      expect(body.requestCoverage.kind).toBe('declined');
      expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    });
  });

  it('keeps advisories on the applied auto-apply result', async () => {
    const advisory = 'slot cat has 80 distinct values in "Region" - a legibility hint';
    const { getExecutor } = setupAutoApplyMocks({
      bind: { ...(boundResult as any), advisories: [advisory] } as BinderResult,
    });
    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });
    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.advisories).toEqual([advisory]);
  });

  it('blocks an identical Call 2 retry when the admitted Call 2 fails before binding', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(proposeResult);
    const getExecutor = vi
      .fn<GetExecutor>()
      .mockResolvedValueOnce(executorStub)
      .mockRejectedValueOnce(new Error('desktop unavailable'))
      .mockResolvedValue(executorStub);

    await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      getExecutor,
    });
    const failed = await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      proposal: sampleProposal,
      getExecutor,
    });
    const blocked = await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      proposal: sampleProposalTitleOnlyChange,
      getExecutor,
    });

    expect(loggerModule.log).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Tool execution failed',
        level: 'error',
        logger: 'tool',
        data: expect.objectContaining({ message: 'desktop unavailable' }),
      }),
    );
    expect(failed.isError).toBe(true);
    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    const body = JSON.parse(blocked.content[0].text);
    expect(body.status).toBe('blocked');
    expect(body.reason).toBe('fallback_required');
    expect(getExecutor).toHaveBeenCalledTimes(2);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('blocks a same-signature Call 2 while the first admitted Call 2 is still in flight', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(escalateResult);
    let resolveExecutor!: (executor: object) => void;
    const pendingExecutor = new Promise<object>((resolve) => {
      resolveExecutor = resolve;
    });
    const getExecutor = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(pendingExecutor)
      .mockResolvedValue({});

    await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      getExecutor,
    });
    const inFlight = getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      proposal: sampleProposal,
      getExecutor,
    });
    await vi.waitFor(() => expect(getExecutor).toHaveBeenCalledTimes(2));

    const blocked = await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      proposal: sampleProposalTitleOnlyChange,
      getExecutor,
    });

    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    const blockedBody = JSON.parse(blocked.content[0].text);
    expect(blockedBody.status).toBe('blocked');
    expect(blockedBody.reason).toBe('fallback_required');
    expect(getExecutor).toHaveBeenCalledTimes(2);

    resolveExecutor({});
    const completed = await inFlight;
    invariant(completed.content[0].type === 'text');
    expect(JSON.parse(completed.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
  });

  it('admits only one concurrent proposal-bearing Call 2 across distinct signatures', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    let resolveFirstCall2!: (result: BinderResult) => void;
    const firstCall2Bind = new Promise<BinderResult>((resolve) => {
      resolveFirstCall2 = resolve;
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockImplementationOnce(() => firstCall2Bind);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);
    const ask = 'bar chart of Revenue by Region';
    const askKey = normalizeAskForMatch(ask);

    await getToolResult({ session: '1', ask, getExecutor });
    const firstCall2 = getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      getExecutor,
    });
    await vi.waitFor(() => expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2));
    const secondCall2 = getToolResult({
      session: '1',
      ask,
      proposal: changedProposal,
      getExecutor,
    });
    const secondCompleted = await secondCall2;
    resolveFirstCall2(escalateResult);
    const firstCompleted = await firstCall2;

    invariant(firstCompleted.content[0].type === 'text');
    invariant(secondCompleted.content[0].type === 'text');
    expect(JSON.parse(firstCompleted.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(JSON.parse(secondCompleted.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(getExecutor).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
    const record = sessionRouteState.getBindRecovery('1', askKey)!;
    expect(record.phase).toBe('terminal');
    expect(record.lastProposalSignature).toBe(proposalSignature(sampleProposal));
    expect(record.attempts).toMatchObject([
      { outcome: 'propose', consumesRetryBudget: false },
      { outcome: 'escalate', consumesRetryBudget: false },
    ]);
    expect(record.attempts.some((attempt) => attempt.outcome === undefined)).toBe(false);
    expect(record.attempts.map((attempt) => attempt.outcome)).toEqual(['propose', 'escalate']);
    expect(serializeRouteReceipt(sessionRouteState.get('1'))?.bind_attempts).toEqual({
      count: 2,
      outcomes: ['propose', 'escalate'],
      phase: 'terminal',
      retry_budget_consumed: 0,
    });
  });

  it('routes Tier-2 escalation straight to fallback and closes the retry path', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(tier2EscalateResult);

    await getToolResult({ session: '1', ask: 'unsupported chart' });
    const tier2 = await getToolResult({
      session: '1',
      ask: 'unsupported chart',
      proposal: sampleProposal,
    });
    const blocked = await getToolResult({
      session: '1',
      ask: 'unsupported chart',
      proposal: changedProposal,
    });

    invariant(tier2.content[0].type === 'text');
    const tier2Body = JSON.parse(tier2.content[0].text);
    expect(tier2Body).toMatchObject({ status: 'blocked', reason: 'fallback_required' });
    expect(tier2Body.guidance).toContain('build-worksheets-from-templates');
    expect(tier2Body.guidance).not.toContain('build-and-apply-worksheet');
    expect(tier2Body.guidance).not.toContain('corrected proposal');
    expect(blocked.isError).toBe(true);
    invariant(blocked.content[0].type === 'text');
    const blockedBody = JSON.parse(blocked.content[0].text);
    expect(blockedBody.status).toBe('blocked');
    expect(blockedBody.reason).toBe('fallback_required');
    expect(blockedBody.guidance).toContain('single structured bind correction');
    expectStructuredBlock(blocked, { label: 'Use template artifact fallback', kind: 'prefill' });
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
  });

  it('routes a first-call Tier-2 escalation to fallback and blocks repair before Desktop work', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(missingCountryEscalateResult);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);
    const ask = 'symbol map of Sales by State';

    const tier2 = await getToolResult({ session: '1', ask, getExecutor });
    const blockedRepair = await getToolResult({
      session: '1',
      ask,
      proposal: repairedCountryProposal,
      getExecutor,
    });

    invariant(tier2.content[0].type === 'text');
    invariant(blockedRepair.content[0].type === 'text');
    const tier2Body = JSON.parse(tier2.content[0].text);
    expect(tier2Body).toMatchObject({ status: 'escalate', reason: 'missing-required-slot' });
    expect(tier2Body.call_2_contract).toBeUndefined();
    expectStructuredBlock(tier2, { label: 'Use template artifact fallback', kind: 'prefill' });
    expect(blockedRepair.isError).toBe(true);
    expect(JSON.parse(blockedRepair.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask))).toMatchObject({
      phase: 'terminal',
    });
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('routes a recoverable escalation to fallback and blocks Call 2 before Desktop work', async () => {
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValueOnce(escalateResult);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);
    const ask = 'bar chart of Revenue by Region';

    const escalated = await getToolResult({ session: '1', ask, getExecutor });
    const blocked = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      getExecutor,
    });

    invariant(escalated.content[0].type === 'text');
    invariant(blocked.content[0].type === 'text');
    const escalatedBody = JSON.parse(escalated.content[0].text);
    expect(escalatedBody.status).toBe('escalate');
    expect(escalatedBody.call_2_contract).toBeUndefined();
    expect(escalatedBody.guidance).toContain('build-worksheets-from-templates');
    expect(escalatedBody.guidance).not.toContain('call bind-template again');
    expectStructuredBlock(escalated, {
      label: 'Use template artifact fallback',
      kind: 'prefill',
    });
    expect(blocked.isError).toBe(true);
    expect(JSON.parse(blocked.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(getExecutor).toHaveBeenCalledTimes(1);
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('clears the recovery record after a terminal bound result', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundResult);
    const ask = 'bar chart of Sales by Region';

    await getToolResult({ session: '1', ask, getExecutor });
    expect(sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask))?.phase).toBe(
      'awaiting-proposal',
    );

    const bound = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(bound.isError).toBe(false);
    invariant(bound.content[0].type === 'text');
    expect(JSON.parse(bound.content[0].text).status).toBe('bound');
    expect(sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask))).toBeUndefined();
  });

  it('keeps proposal-absent escalation terminal instead of awaiting a proposal', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(escalateResult);
    const ask = 'bar chart of Revenue by Region';

    const first = await getToolResult({ session: '1', ask });
    const second = await getToolResult({ session: '1', ask });

    invariant(first.content[0].type === 'text');
    invariant(second.content[0].type === 'text');
    expect(JSON.parse(first.content[0].text).status).toBe('escalate');
    const secondBody = JSON.parse(second.content[0].text);
    expect(secondBody).toMatchObject({ status: 'blocked', reason: 'fallback_required' });
    expect(sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask))?.phase).toBe(
      'terminal',
    );
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
  });

  it('asks the user to connect data instead of routing a no-data workbook to the artifact path', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(noDatasourceFieldsResult);

    const result = await getToolResult({ session: '1', ask: 'bar chart of Sales by Region' });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body).toMatchObject({ status: 'escalate', reason: 'no-datasource-fields' });
    expect(body.guidance).toContain('connect a datasource');
    expect(body.guidance).not.toContain('list-available-fields');
    expect(body.guidance).not.toContain('list-templates');
    expectStructuredBlock(result, { label: 'Ask the user to connect data', kind: 'prefill' });
  });

  it('binds the same ask normally once data is connected after a no-data escalation', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(noDatasourceFieldsResult)
      .mockResolvedValueOnce(escalateResult);
    const ask = 'bar chart of Sales by Region';

    await getToolResult({ session: '1', ask });
    expect(sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask))).toBeUndefined();

    const retry = await getToolResult({ session: '1', ask });
    invariant(retry.content[0].type === 'text');
    expect(JSON.parse(retry.content[0].text)).toMatchObject({
      status: 'escalate',
      reason: 'field-not-found',
    });
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
  });
});

async function getToolResult({
  session,
  ask,
  proposal,
  minConfidence,
  auto_apply,
  requireCompleteRequest,
  target_worksheet,
  datasource,
  calcs,
  skip_validation,
  keep_large_pie,
  allowSkipValidation,
  customSignal,
  getExecutor,
  progressToken,
  sendNotification,
}: {
  // Optional: omitted exercises session-default-when-unique resolution.
  session?: string;
  ask: string;
  // The tool schema requires confidence even though the library type leaves it optional.
  proposal?: BindingProposal & { confidence: number };
  minConfidence?: number;
  auto_apply?: boolean;
  requireCompleteRequest?: boolean;
  target_worksheet?: string;
  datasource?: string;
  calcs?: Array<{
    caption: string;
    formula: string;
    datatype?: string;
    role?: string;
  }>;
  skip_validation?: boolean;
  keep_large_pie?: boolean;
  allowSkipValidation?: boolean;
  customSignal?: AbortSignal;
  getExecutor?: TableauDesktopToolContext['getExecutor'];
  progressToken?: string | number;
  sendNotification?: TableauDesktopRequestHandlerExtra['sendNotification'];
}): Promise<CallToolResult> {
  const tool = getBindTemplateTool(new DesktopMcpServer());
  const callback = await Provider.from(tool.callback);

  const mockExecutor: TableauDesktopToolContext['getExecutor'] =
    getExecutor ?? vi.fn().mockResolvedValue({});
  const requestExtra = getMockRequestHandlerExtra();
  const extra = {
    ...requestExtra,
    config: {
      ...requestExtra.config,
      ...(allowSkipValidation !== undefined ? { allowSkipValidation } : {}),
    },
    getExecutor: mockExecutor,
    ...(progressToken !== undefined ? { _meta: { progressToken } } : {}),
    ...(sendNotification ? { sendNotification } : {}),
    ...(customSignal && { signal: customSignal }),
  };

  return (await callback(
    {
      session,
      ask,
      proposal,
      minConfidence,
      auto_apply,
      requireCompleteRequest,
      target_worksheet,
      datasource,
      calcs,
      skip_validation,
      keep_large_pie,
    } as any,
    extra,
  )) as CallToolResult;
}

function datasourceBlock(xml: string, datasourceName: string): string {
  let cursor = xml.indexOf('<datasource');
  while (cursor !== -1) {
    const openEnd = xml.indexOf('>', cursor) + 1;
    const openTag = xml.slice(cursor, openEnd);
    if (openTag.includes(`name='${datasourceName}'`)) {
      const closeEnd = xml.indexOf('</datasource>', openEnd) + '</datasource>'.length;
      return xml.slice(cursor, closeEnd);
    }
    cursor = xml.indexOf('<datasource', openEnd);
  }
  throw new Error(`missing datasource ${datasourceName}`);
}

const sheetIdFor = (name: string): string => `id-${name}`;

/**
 * Wire the auto-apply seams for one bind-template call. Returns the executor's
 * command/document spies and the `getExecutor` factory to hand
 * to {@link getToolResult}. Defaults reproduce a happy Call-1 bind of a fast-path
 * template whose inject succeeds and whose validated apply dispatches Ok.
 */
function setupAutoApplyMocks({
  bind = boundResult,
  fastPathEligible = true,
  inject = { ok: true as const, xml: '<workbook/>' },
  validationValid = true,
  dispatch = Ok({ command_id: 'cmd-1', status: 'completed', submitted_at: '', result: {} }),
  activationDispatch,
  workbookReads = [XML],
  structuralReadback = false,
}: {
  bind?: BinderResult;
  fastPathEligible?: boolean;
  inject?: { ok: true; xml: string; warnings?: string[] } | { ok: false; issues: string[] };
  validationValid?: boolean;
  dispatch?: ReturnType<typeof Ok> | ReturnType<typeof Err>;
  activationDispatch?: ReturnType<typeof Ok> | ReturnType<typeof Err>;
  workbookReads?: string[];
  structuralReadback?: boolean;
} = {}): {
  goToSheet: ReturnType<typeof vi.fn>;
  getWorkbook: ReturnType<typeof vi.fn>;
  applyWorkbookDocument: ReturnType<typeof vi.fn>;
  getWorkbookDocument: ReturnType<typeof vi.fn>;
  getWorksheetDiagnostics: ReturnType<typeof vi.fn>;
  getExecutor: Mock<GetExecutor>;
} {
  let liveXml = workbookReads[0] ?? XML;
  let workbookReadIndex = 0;
  vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockImplementation(async () => {
    if (workbookReadIndex < workbookReads.length) {
      liveXml = workbookReads[workbookReadIndex++];
    }
    return Ok(liveXml);
  });
  // The offered-bar dry bind lands on the stock SUM bar over Region and Sales, as the real binder does for a clean ask.
  vi.mocked(binderModule.bindTemplate).mockImplementation(async (args) =>
    bind.status === 'bound' &&
    bind.args.template_name === 'part-to-whole-pie-chart' &&
    args.ask.startsWith('sorted bar chart of ')
      ? { ...bind, args: { ...boundPieResult.args, template_name: 'ranking-ordered-bar' } }
      : bind,
  );
  const template = bind.status === 'bound' ? bind.args.template_name : 'bar-basic';
  const catalog = mockedRuntimeCatalog();
  const base = catalog.get(template) ?? catalog.get('ranking-ordered-bar');
  invariant(base);
  vi.mocked(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).mockReturnValue(
    new Map([
      [
        template,
        {
          snapshot: {
            ...base.snapshot,
            template,
            descriptor: { ...base.snapshot.descriptor, template },
          },
          descriptor: {
            ...base.descriptor,
            template,
            fast_path_eligible: fastPathEligible,
          },
        },
      ],
    ]),
  );
  vi.mocked(readTemplate).mockReturnValue('<template/>');
  vi.mocked(buildInjectedWorkbookXml).mockReturnValue(inject);
  vi.mocked(validationRegistry.runValidation).mockImplementation((xml) =>
    validationValid || xml !== (inject.ok ? inject.xml : '')
      ? { valid: true, issues: [] }
      : { valid: false, issues: [{ ruleId: 'r', severity: 'error', message: 'boom' }] },
  );

  const goToSheet = vi.fn().mockResolvedValue(activationDispatch ?? dispatch);
  const applyWorkbookDocument = vi.fn(async (xml: string) => {
    if (dispatch.isOk()) {
      liveXml = xml;
    }
    return dispatch;
  });
  const getWorkbookDocument = vi.fn(async () =>
    Ok({
      xml: liveXml,
      applicationVersion: undefined,
      xsdPayloadVersion: undefined,
    }),
  );
  const getWorkbook = vi.fn(async () =>
    Ok({
      title: 'wb',
      unsavedChanges: false,
      worksheets: [...liveXml.matchAll(/<worksheet name='([^']+)'/g)].map(([, name]) => ({
        id: sheetIdFor(name),
        name,
        hidden: false,
      })),
    }),
  );
  const getWorksheetDiagnostics = vi.fn(async (worksheetId: string) =>
    Ok({ worksheets: [{ worksheetId, status: 'complete', invalidFields: [] }] }),
  );
  const getExecutor = vi.fn<GetExecutor>().mockResolvedValue({
    desktopInstanceId: 'inst-test',
    goToSheet,
    getWorkbook,
    getWorkbookDocument,
    applyWorkbookDocument,
    getWorksheetDiagnostics,
    ...(structuralReadback ? perSheetReads() : {}),
  } as unknown as Awaited<ReturnType<GetExecutor>>);
  return {
    goToSheet,
    getWorkbook,
    applyWorkbookDocument,
    getWorkbookDocument,
    getWorksheetDiagnostics,
    getExecutor,
  };
}

function perSheetReads(): {
  listWorksheets: ReturnType<typeof vi.fn>;
  getWorksheetDocument: ReturnType<typeof vi.fn>;
} {
  const liveXml = (): ReturnType<typeof getWorkbookXmlModule.getWorkbookXml> =>
    getWorkbookXmlModule.getWorkbookXml({} as never);
  return {
    listWorksheets: vi.fn(async () =>
      (await liveXml()).map((xml) => ({
        worksheets: [...xml.matchAll(/<worksheet name='([^']+)'/g)].map(([, encoded]) => {
          const name = decodeXmlEntities(encoded);
          return { id: sheetIdFor(name), name, hidden: false };
        }),
      })),
    ),
    getWorksheetDocument: vi.fn(async (id: string) =>
      (await liveXml()).map((xml) => ({
        xml: extractSheetXml(xml, id.replace(/^id-/, '')) ?? '',
      })),
    ),
  };
}

function readbackExecutor(
  base: {
    goToSheet: ReturnType<typeof vi.fn>;
    getWorkbook: ReturnType<typeof vi.fn>;
    applyWorkbookDocument: ReturnType<typeof vi.fn>;
    getWorkbookDocument: ReturnType<typeof vi.fn>;
  },
  options: { fieldValidation?: ReturnType<typeof vi.fn> } = {},
): TableauDesktopToolContext['getExecutor'] {
  return vi.fn().mockResolvedValue({
    desktopInstanceId: 'inst-test',
    goToSheet: base.goToSheet,
    getWorkbook: base.getWorkbook,
    applyWorkbookDocument: base.applyWorkbookDocument,
    getWorkbookDocument: base.getWorkbookDocument,
    ...perSheetReads(),
    getWorksheetDiagnostics:
      options.fieldValidation ??
      vi.fn(async (worksheetId: string) =>
        Ok({ worksheets: [{ worksheetId, status: 'complete', invalidFields: [] }] }),
      ),
  });
}

function summaryRowsExecutor(
  base: {
    goToSheet: ReturnType<typeof vi.fn>;
    getWorkbook: ReturnType<typeof vi.fn>;
    applyWorkbookDocument: ReturnType<typeof vi.fn>;
    getWorkbookDocument: ReturnType<typeof vi.fn>;
  },
  summary:
    | { columns: Array<Record<string, unknown>>; rows: unknown[][] }
    | ReturnType<typeof Err>
    | 'pending',
  options: { worksheetName?: string; datasource?: string } = {},
): TableauDesktopToolContext['getExecutor'] {
  const getWorksheetSummaryData =
    summary === 'pending'
      ? vi.fn().mockReturnValue(new Promise(() => undefined))
      : 'isErr' in summary
        ? vi.fn().mockResolvedValue(summary)
        : vi
            .fn()
            .mockImplementation(async (_worksheetId: string, options: { maxRows: number }) =>
              Ok({ ...summary, rows: summary.rows.slice(0, options.maxRows) }),
            );
  return vi.fn().mockResolvedValue({
    desktopInstanceId: 'inst-test',
    goToSheet: base.goToSheet,
    getWorkbook: base.getWorkbook,
    applyWorkbookDocument: base.applyWorkbookDocument,
    getWorkbookDocument: base.getWorkbookDocument,
    listWorksheets: vi.fn().mockResolvedValue(
      Ok({
        worksheets: [
          {
            id: 'sheet-sales',
            name: options.worksheetName ?? 'Sales by Region',
            datasources: [options.datasource ?? 'superstore'],
          },
        ],
      }),
    ),
    getWorksheetDiagnostics: vi.fn(async (worksheetId: string) =>
      Ok({ worksheets: [{ worksheetId, status: 'complete', invalidFields: [] }] }),
    ),
    getWorksheetDocument: vi.fn(async () =>
      (await getWorkbookXmlModule.getWorkbookXml({} as never)).map((xml) => ({
        xml: extractSheetXml(xml, options.worksheetName ?? 'Sales by Region') ?? '',
      })),
    ),
    getWorksheetSummaryData,
    exportWorksheetImage: vi
      .fn()
      .mockResolvedValue(Ok({ imageBase64: 'cG5n', width: 1, height: 1 })),
  });
}

describe('bindTemplateTool auto_apply gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
  });

  it('auto_apply=false returns an honest unapplied bound result', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks();

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: false,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body).toEqual({
      status: 'bound',
      used_llm: false,
      args: boundResult.args,
      guidance: NOT_APPLIED_GUIDANCE,
    });
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('auto-applies a recommended ranking proposal in one call and discloses the default', async () => {
    const mocks = setupAutoApplyMocks({
      bind: recommendedProposeResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [RANKING_CONTEXT_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(recommendedProposeResult)
      .mockResolvedValueOnce(boundWithTopNResult);

    const result = await getToolResult({
      session: '1',
      ask: 'Show me our top customers.',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Customer Name', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
          { name: 'Profit', dataType: 'real' },
        ],
        rows: [['Acme', 100, -75000]],
      }),
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body).toMatchObject({
      status: 'bound',
      applied: true,
      applied_default: {
        measure: 'Sales',
        top_n: 10,
        reason: 'revenue-like measure; top-N defaults to 10',
        context_measures: ['Profit'],
      },
      summary_rows: {
        columns: [
          { name: 'Customer Name', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
          { name: 'Profit', dataType: 'real' },
        ],
        rows: [['Acme', 100, -75000]],
      },
      summary_rows_order: {
        status: 'unspecified',
        usableFor: 'value_readback',
        notUsableFor: 'visual_sort_verification',
      },
      summary_rows_scope: { target: 'worksheet', ignoreSelection: true },
    });
    expect(body.guidance).toContain('not the user’s stated choice');
    expect(body.guidance).toContain('Sales');
    expect(body.guidance).toContain('top 10');
    expect(body.guidance).toContain('change the measure or top_n');
    expect(body.guidance).toContain(
      'also quote notable values of the context measures for the top entries',
    );
    expect(result.structuredContent?.summary_rows_scope).toEqual(body.summary_rows_scope);
    expect(appliedXml(mocks.applyWorkbookDocument)).toContain(
      '<tooltip column="[Superstore].[sum:Profit:qk]"></tooltip>',
    );
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
    expect(binderModule.bindTemplate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        proposal: {
          template: 'bar-basic',
          title: 'Show me our top customers.',
          bindings: [
            { slot_id: 'cat', field: 'Region' },
            { slot_id: 'val', field: 'Sales' },
          ],
          confidence: 1,
          top_n: 10,
        },
      }),
    );
  });

  it('carries the context-measure default when an explicit Call-2 proposal lands on the recommended measure', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundWithTopNResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [RANKING_CONTEXT_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(boundWithTopNResult)
      .mockResolvedValueOnce(recommendedProposeResult);

    const result = await getToolResult({
      session: '1',
      ask: 'Show me our top customers.',
      auto_apply: true,
      proposal: {
        template: 'bar-basic',
        title: 'Show me our top customers.',
        bindings: [
          { slot_id: 'cat', field: 'Region' },
          { slot_id: 'val', field: 'Sales' },
        ],
        confidence: 1,
        top_n: 10,
      },
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Customer Name', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
          { name: 'Profit', dataType: 'real' },
        ],
        rows: [['Acme', 100, -75000]],
      }),
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body).toMatchObject({
      status: 'bound',
      applied: true,
      applied_default: {
        measure: 'Sales',
        context_measures: ['Profit'],
      },
      summary_rows_scope: { target: 'worksheet', ignoreSelection: true },
    });
    expect(appliedXml(mocks.applyWorkbookDocument)).toContain(
      '<tooltip column="[Superstore].[sum:Profit:qk]"></tooltip>',
    );
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
  });

  it('adds one currency caveat when a summed measure omits the currency dimension', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [CURRENCY_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [['West', 1200]],
      }),
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    const caveat =
      'Note: [Sales] is summed across [Currency Code] without conversion — state this assumption in one line.';
    expect(body.guidance).toContain(caveat);
    expect(body.guidance.match(/without conversion/g)).toHaveLength(1);
  });

  it('omits the currency caveat when the currency dimension is on color', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WITH_CURRENCY_COLOR_XML },
      workbookReads: [CURRENCY_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Currency Code', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [['West', 'USD', 1200]],
      }),
    });

    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).guidance).not.toContain('without conversion');
  });

  it('omits the currency caveat when the datasource has no currency dimension', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [RANKING_CONTEXT_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [['West', 1200]],
      }),
    });

    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).guidance).not.toContain('without conversion');
  });

  it('omits the currency caveat when the view has no summed measure', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WITH_AVERAGE_XML },
      workbookReads: [CURRENCY_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'average Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [['West', 1200]],
      }),
    });

    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).guidance).not.toContain('without conversion');
  });

  it('auto_apply=true on a standalone Call-1 bind applies then navigates by sheet id', async () => {
    const { goToSheet, applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.sheet_name).toBe('Sales by Region');
    expect(body.guidance.startsWith(NOT_APPLIED_GUIDANCE)).toBe(false);
    expect(typeof body.phase_ms.bind).toBe('number');
    expect(typeof body.phase_ms.inject).toBe('number');
    expect(typeof body.phase_ms.apply).toBe('number');
    // Response-shape trim: the applied:true fast-path drops the args echo — the
    // manual second call it enabled never happens on success.
    expect(body.args).toBeUndefined();

    expect(buildInjectedWorkbookXml).toHaveBeenCalledTimes(1);
    expect(buildInjectedWorkbookXml).toHaveBeenCalledWith(
      expect.objectContaining({
        workbookXml: XML,
        templateXml: expect.stringContaining('<worksheet'),
        title: 'Sales by Region',
        sheetType: 'worksheet',
        fieldMapping: { cat: '[Region]', val: '[Sales]' },
        applyNonce: expect.any(String),
      }),
    );
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    const primaryWindows = normalizeArray<ParsedWindow>(
      parseXML(appliedXmlAt(applyWorkbookDocument, 0)).workbook?.windows?.window,
    );
    expect(primaryWindows.find((window) => window['@_name'] === 'Old Sheet')).toMatchObject({
      '@_active': 'true',
      '@_maximized': 'true',
    });
    expect(
      primaryWindows.find((window) => window['@_name'] === 'Sales by Region'),
    ).not.toMatchObject({
      '@_active': 'true',
      '@_maximized': 'true',
    });
    expect(goToSheet).toHaveBeenCalledWith(sheetIdFor('Sales by Region'), expect.any(AbortSignal));
  });

  it('auto_apply=true validates the brand-new worksheet and reissues focus when the first goto does not land', async () => {
    const { goToSheet, applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    // One bind read, then one read per validated navigation pass: the first dispatches, the
    // second reads back, sees the goto did not land in this fixture, and reissues once.
    expect(vi.mocked(getWorkbookXmlModule.getWorkbookXml)).toHaveBeenCalledTimes(3);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    expect(goToSheet).toHaveBeenCalledTimes(2);
    expect(goToSheet).toHaveBeenCalledWith(sheetIdFor('Sales by Region'), expect.any(AbortSignal));
  });

  it('activation failure preserves applied:true but cannot mint terminal success without readback', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const logSpy = vi.spyOn(loggerModule, 'log').mockImplementation(() => undefined);
    const { goToSheet, applyWorkbookDocument, getWorksheetDiagnostics, getExecutor } =
      setupAutoApplyMocks({
        inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
        activationDispatch: Err({ type: 'command-timed-out', error: 'activation timeout' }),
      });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(
      JSON.stringify({
        status: 'bound',
        guidance:
          'Applied "Sales by Region" to the live workbook (bind 0ms, inject 0ms, apply 0ms). Post-apply state is uncertain: inspect live worksheet state with get-xml before any correction. Do NOT call bind-template again or replay apply.',
        applied: true,
        sheet_name: 'Sales by Region',
        phase_ms: { bind: 0, inject: 0, apply: 0 },
        verification: {
          ok: true,
          status: 'skipped',
          message:
            'this.executor.listWorksheets is not a function Static validation found no invalid used fields. Static validation checks fields used by the worksheet; it does not verify query execution or rendering.',
          findings: [
            {
              severity: 'warning',
              source: 'readback',
              message: 'this.executor.listWorksheets is not a function',
              reason: 'structural-readback-unavailable',
            },
          ],
        },
        summary_rows_error: 'activeExecutor.listWorksheets is not a function',
      }),
    );
    expect(result.structuredContent).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        data: expect.objectContaining({ sheetName: 'Sales by Region' }),
      }),
    );
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    expect(goToSheet).toHaveBeenCalledTimes(1);
    expect(getWorksheetDiagnostics).toHaveBeenCalledTimes(1);
    expect(getWorksheetDiagnostics).toHaveBeenCalledWith(
      'sheet-sales-by-region',
      expect.any(AbortSignal),
      'inst-test',
    );
  });

  it('uses inline workbook diagnostics for the bound worksheet without a redundant validation GET', async () => {
    const { getWorksheetDiagnostics, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      dispatch: Ok({
        command_id: 'cmd-inline-diagnostics',
        status: 'completed',
        submitted_at: '',
        result: {},
        diagnostics: {
          worksheets: [
            {
              worksheetId: 'sheet-sales-by-region',
              status: 'partial',
              invalidFields: [
                {
                  fieldName: '[none:Missing:nk]',
                  shelf: 'rows',
                  marksSpecificationId: 'marks-1',
                  encodingType: 'text',
                  reason: 'Field is unavailable.',
                },
              ],
              message: 'Some fields could not be checked.',
            },
          ],
        },
      }),
    });
    const executor = await getExecutor('1');
    executor.listWorksheets = vi.fn().mockResolvedValue(
      Ok({
        worksheets: [
          {
            id: 'sheet-sales-by-region',
            name: 'Sales by Region',
            hidden: false,
            isActiveSheet: true,
          },
          { id: 'sheet-decoy', name: 'Decoy', hidden: false, isActiveSheet: false },
        ],
      }),
    );
    executor.getWorksheetDocument = vi.fn().mockResolvedValue(
      Ok({
        xml: "<worksheet name='Sales by Region'><table /><simple-id uuid='sheet-sales-by-region' /></worksheet>",
      }),
    );

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body).toMatchObject({
      applied: true,
      verification: {
        ok: false,
        status: 'failed',
        findings: expect.arrayContaining([
          expect.objectContaining({
            source: 'used-field-validity',
            worksheetId: 'sheet-sales-by-region',
            fieldName: '[none:Missing:nk]',
          }),
          expect.objectContaining({ reason: 'diagnostics-partial', severity: 'warning' }),
        ]),
      },
    });
    expect(body.guidance).toContain('Do NOT call bind-template again or replay apply.');
    expect(getWorksheetDiagnostics).not.toHaveBeenCalled();
  });

  it('applied:true returns ONLY the trimmed fast-path shape (response-shape trim)', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
    // Keep only what a successful apply needs; drop args + the ~170-token
    // apply_instruction + apply_hint + used_llm (dead weight on the success fast path).
    expect(Object.keys(body).sort()).toEqual([
      'applied',
      'guidance',
      'phase_ms',
      'sheet_name',
      'status',
      'summary_rows_error',
      'verification',
    ]);
    expect(body.status).toBe('bound');
    expect(body.apply_instruction).toBeUndefined();
    expect(body.apply_hint).toBeUndefined();
    expect(body.used_llm).toBeUndefined();
    // A real clean readback appends the host receipt; budget that measured path rather than
    // passing because a mock omitted listWorksheets and silently skipped verification.
    expect(typeof body.guidance).toBe('string');
    expect(body.guidance).toContain('HOST VERIFICATION — verified');
    expect((body.guidance as string).length).toBeLessThan(400);
  });

  it('omits a capped live-shaped state preview whose global maximum is outside the first 20 rows', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const rows = Array.from({ length: 59 }, (_, index) => [
      'United States',
      `State ${index}`,
      30 + index / 10,
      -120 + index / 10,
      index * 1_000,
    ]);
    rows[0] = ['United States', 'New York', 40.7128, -74.006, 310876.271];
    rows[1] = ['United States', 'Texas', 31.9686, -99.9018, 170188.0458];
    rows[2] = ['United States', 'Washington', 47.4009, -121.4905, 138641.27];
    rows[58] = ['United States', 'California', 36.7783, -119.4179, 457687.6315];

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Country/Region', dataType: 'cstring' },
          { name: 'State/Province', dataType: 'cstring' },
          { name: 'Latitude (generated)', dataType: 'real' },
          { name: 'Longitude (generated)', dataType: 'real' },
          { name: 'SUM(Sales)', dataType: 'real' },
        ],
        rows,
      }),
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.sheet_name).toBe('Sales by Region');
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_order).toBeUndefined();
    expect(body.summary_rows_scope).toBeUndefined();
    expect(body.summary_rows_error).toContain('20-row preview limit');
    expect(body.truncated).toBe(true);
    expect(result.structuredContent?.summary_rows_scope).toBeUndefined();
  });

  it('omits truncated for exactly 20 source rows', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const rows = Array.from({ length: 20 }, (_, index) => [`Region ${index}`, index * 100]);
    const getExecutor = summaryRowsExecutor(mocks, {
      columns: [
        { name: 'Region', dataType: 'string' },
        { name: 'Sales', dataType: 'real' },
      ],
      rows,
    });
    const executor = await getExecutor('1');

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.summary_rows.rows).toEqual(rows);
    expect(body.summary_rows_order).toEqual({
      status: 'unspecified',
      usableFor: 'value_readback',
      notUsableFor: 'visual_sort_verification',
    });
    expect(body.summary_rows_scope).toEqual({ target: 'worksheet', ignoreSelection: true });
    expect(body.summary_rows_error).toBeUndefined();
    expect(body.truncated).toBeUndefined();
    expect(executor.getWorksheetSummaryData).toHaveBeenCalledTimes(1);
    expect(executor.exportWorksheetImage).not.toHaveBeenCalled();
  });

  it('omits summary rows when the serialized preview exceeds 2KB', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Narrative', dataType: 'string' },
        ],
        rows: Array.from({ length: 20 }, (_, index) => [`Region ${index}`, 'x'.repeat(400)]),
      }),
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_order).toBeUndefined();
    expect(body.summary_rows_scope).toBeUndefined();
    expect(body.summary_rows_error).toContain('2048-byte preview limit');
    expect(body.truncated).toBe(true);
  });

  it('omits summary rows when a cell exceeds the preview character limit', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Narrative', dataType: 'string' },
        ],
        rows: [['West', 'x'.repeat(1_000_000)]],
      }),
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_order).toBeUndefined();
    expect(body.summary_rows_scope).toBeUndefined();
    expect(body.summary_rows_error).toContain('256-character preview limit');
    expect(body.truncated).toBe(true);
  });

  it('omits a single row that still exceeds the summary_rows byte budget after cell clipping', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const columns = Array.from({ length: 10 }, (_, index) => ({
      name: `Narrative ${index}`,
      dataType: 'string',
    }));

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns,
        rows: [columns.map(() => 'x'.repeat(1_000_000))],
      }),
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_order).toBeUndefined();
    expect(body.summary_rows_scope).toBeUndefined();
    expect(body.summary_rows_error).toContain('2048-byte preview limit');
    expect(body.truncated).toBe(true);
  });

  it('treats zero summary rows as inconclusive without failing the bind', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const getExecutor = summaryRowsExecutor(mocks, { columns: [], rows: [] });
    const executor = await getExecutor('1');

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_scope).toBeUndefined();
    expect(body.summary_rows_error).toBe('empty readback — verify with get-summary-data');
    expect(body.guidance).toContain('Summary readback returned zero rows');
    expect(body.guidance).toContain('check the sheet');
    expect(body.guidance).not.toContain('no further tool calls');
    expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
    expect(executor.exportWorksheetImage).toHaveBeenCalledTimes(1);
    expect(executor.getWorksheetSummaryData).toHaveBeenCalledTimes(2);
  });

  it('materializes an initially empty summary and returns populated rows just below the deadline', async () => {
    vi.useFakeTimers();
    try {
      const mocks = setupAutoApplyMocks({
        inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      });
      const getExecutor = summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [['West', 1200]],
      });
      const executor = await getExecutor('1');
      vi.mocked(executor.getWorksheetSummaryData).mockResolvedValueOnce(
        Ok({ columns: [], rows: [] }),
      );
      vi.mocked(executor.exportWorksheetImage).mockImplementation(
        async (_worksheetId, _query, signal) => {
          await new Promise((resolve) => setTimeout(resolve, 1999));
          expect(signal.aborted).toBe(false);
          return Ok({ imageBase64: 'cG5n', width: 1, height: 1 });
        },
      );

      const resultPromise = getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        getExecutor,
      });
      await vi.advanceTimersByTimeAsync(1999);
      const result = await resultPromise;

      invariant(result.content[0].type === 'text');
      const body = JSON.parse(result.content[0].text);
      expect(body.applied).toBe(true);
      expect(body.summary_rows).toEqual({
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [['West', 1200]],
      });
      expect(body.summary_rows_error).toBeUndefined();
      expect(body.guidance).toContain('no further tool calls');
      expect(result.structuredContent?.nextAction).toMatchObject({ kind: 'done' });
      expect(executor.exportWorksheetImage).toHaveBeenCalledTimes(1);
      expect(executor.exportWorksheetImage).toHaveBeenCalledWith(
        'sheet-sales',
        { mimeType: 'image/png' },
        expect.any(AbortSignal),
      );
      expect(executor.getWorksheetSummaryData).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps bind success and reports the image failure when empty summary materialization fails', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const getExecutor = summaryRowsExecutor(mocks, { columns: [], rows: [] });
    const executor = await getExecutor('1');
    vi.mocked(executor.exportWorksheetImage).mockResolvedValue(
      Err({
        type: 'command-failed',
        error: {
          code: 'image-unavailable',
          message: 'worksheet image unavailable',
          recoverable: false,
        },
      }),
    );

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_error).toContain('worksheet image unavailable');
    expect(body.guidance).toContain('no further tool calls');
    expect(result.structuredContent?.nextAction).toMatchObject({ kind: 'done' });
    expect(executor.exportWorksheetImage).toHaveBeenCalledTimes(1);
    expect(executor.getWorksheetSummaryData).toHaveBeenCalledTimes(1);
  });

  it('keeps bind success and reports summary_rows_error when readback fails', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(
        mocks,
        Err({
          type: 'command-failed',
          error: { code: 'summary-unavailable', message: 'summary endpoint unavailable' },
        }),
      ),
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.sheet_name).toBe('Sales by Region');
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_error).toContain('summary endpoint unavailable');
    expect(body.guidance).toContain('no further tool calls');
    expect(result.structuredContent?.nextAction).toMatchObject({ kind: 'done' });
  });

  it('times out summary readback after 2s without failing a successful bind', async () => {
    vi.useFakeTimers();
    try {
      const mocks = setupAutoApplyMocks({
        inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      });
      const resultPromise = getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        getExecutor: summaryRowsExecutor(mocks, 'pending'),
      });

      await vi.advanceTimersByTimeAsync(2000);
      const result = await resultPromise;

      invariant(result.content[0].type === 'text');
      const body = JSON.parse(result.content[0].text);
      expect(body.applied).toBe(true);
      expect(body.summary_rows).toBeUndefined();
      expect(body.summary_rows_error).toBe('summary rows readback timed out after 2000ms');
      expect(body.guidance).toContain('Summary readback did not finish');
      expect(body.guidance).toContain('get-summary-data');
      expect(body.guidance).toContain(
        'Do NOT call bind-template again or replay apply just to retry summary readback.',
      );
      expect(body.guidance).not.toContain('no further tool calls');
      expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['resolve', 'reject'] as const)(
    'aborts a timed-out image read that later %ss and does not dispatch a summary retry',
    async (lateOutcome) => {
      vi.useFakeTimers();
      try {
        const mocks = setupAutoApplyMocks({
          inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
        });
        const getExecutor = summaryRowsExecutor(mocks, {
          columns: [
            { name: 'Region', dataType: 'string' },
            { name: 'Sales', dataType: 'real' },
          ],
          rows: [['West', 1200]],
        });
        const executor = await getExecutor('1');
        vi.mocked(executor.getWorksheetSummaryData).mockResolvedValueOnce(
          Ok({ columns: [], rows: [] }),
        );
        let finishImage = (): void => undefined;
        let imageSignal: AbortSignal | undefined;
        vi.mocked(executor.exportWorksheetImage).mockImplementation(
          async (_worksheetId, _query, signal) => {
            imageSignal = signal;
            await new Promise<void>((resolve, reject) => {
              finishImage = () =>
                lateOutcome === 'resolve'
                  ? resolve()
                  : reject(new Error('late image failure after summary deadline'));
            });
            return Ok({ imageBase64: 'cG5n', width: 1, height: 1 });
          },
        );

        let settled = false;
        const resultPromise = getToolResult({
          session: '1',
          ask: 'bar chart of Sales by Region',
          auto_apply: true,
          getExecutor,
        }).finally(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(executor.exportWorksheetImage).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        const result = await resultPromise;

        invariant(result.content[0].type === 'text');
        const body = JSON.parse(result.content[0].text);
        expect(body.applied).toBe(true);
        expect(body.summary_rows).toBeUndefined();
        expect(body.summary_rows_error).toBe('summary rows readback timed out after 2000ms');
        expect(body.guidance).toContain('Summary readback did not finish');
        expect(body.guidance).toContain('get-summary-data');
        expect(body.guidance).toContain(
          'Do NOT call bind-template again or replay apply just to retry summary readback.',
        );
        expect(body.guidance).not.toContain('no further tool calls');
        expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
        expect(imageSignal?.aborted).toBe(true);

        finishImage();
        await vi.advanceTimersByTimeAsync(0);
        expect(executor.getWorksheetSummaryData).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('aborts a timed-out summary retry after image materialization', async () => {
    vi.useFakeTimers();
    try {
      const mocks = setupAutoApplyMocks({
        inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      });
      const getExecutor = summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'Sales', dataType: 'real' },
        ],
        rows: [['West', 1200]],
      });
      const executor = await getExecutor('1');
      vi.mocked(executor.getWorksheetSummaryData)
        .mockResolvedValueOnce(Ok({ columns: [], rows: [] }))
        .mockReturnValueOnce(new Promise(() => undefined));

      const resultPromise = getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        getExecutor,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(executor.exportWorksheetImage).toHaveBeenCalledTimes(1);
      expect(executor.getWorksheetSummaryData).toHaveBeenCalledTimes(2);
      const retrySignal = vi.mocked(executor.getWorksheetSummaryData).mock.calls[1]?.[2];

      await vi.advanceTimersByTimeAsync(2000);
      const result = await resultPromise;

      invariant(result.content[0].type === 'text');
      const body = JSON.parse(result.content[0].text);
      expect(body.applied).toBe(true);
      expect(body.summary_rows).toBeUndefined();
      expect(body.summary_rows_error).toBe('summary rows readback timed out after 2000ms');
      expect(body.guidance).toContain('Summary readback did not finish');
      expect(body.guidance).toContain('get-summary-data');
      expect(body.guidance).toContain(
        'Do NOT call bind-template again or replay apply just to retry summary readback.',
      );
      expect(body.guidance).not.toContain('no further tool calls');
      expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
      expect(retrySignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('applied:true non-waterfall bind is terminal: guidance says done and nextAction.kind is "done"', async () => {
    // A completed auto-apply (symbol map, no unfilled re-bind slot) must carry a terminal
    // marker so the agent stops calling more tools instead of burning 100s
    // re-querying an already-rendered chart. The prose stop-clause works with today's host; the
    // structuredContent.nextAction{kind:'done'} is the durable machine contract.
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.guidance).toContain('no further tool calls');
    expectStructuredBlock(result, COMPLETE_BIND_NEXT_ACTION);
    // structuredContent lives on the envelope, not in the JSON body.
    expect(Object.keys(body).sort()).toEqual([
      'applied',
      'guidance',
      'phase_ms',
      'sheet_name',
      'status',
      'summary_rows_error',
      'verification',
    ]);
    expect(body.guidance).toContain('HOST VERIFICATION — verified');
    expect((body.guidance as string).length).toBeLessThan(400);
  });

  it('auto_apply=true applies a validated Call-2 proposal bind', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.used_llm).toBeUndefined();
    expect(buildInjectedWorkbookXml).toHaveBeenCalledTimes(1);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('completes the P&L propose to valid Call 2 to applied sequence', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(waterfallProposeResult)
      .mockResolvedValueOnce(boundWaterfallResult);
    const proposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-waterfall',
      title: 'P&L Waterfall',
      bindings: [
        { slot_id: 'profit', field: 'amount' },
        { slot_id: 'sub_category', field: 'line_item' },
        { slot_id: 'anchor_category', field: 'category' },
      ],
      confidence: 0.95,
      sort: { by: 'display_order', direction: 'asc' },
    };

    const call1 = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor,
    });
    const call2 = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      proposal,
      auto_apply: true,
      getExecutor,
    });

    invariant(call1.content[0].type === 'text');
    invariant(call2.content[0].type === 'text');
    expect(JSON.parse(call1.content[0].text).status).toBe('propose');
    expectStructuredBlock(call1, {
      label: 'Supply proposal from call_2_contract to bind-template',
      kind: 'prefill',
    });
    expect(JSON.parse(call2.content[0].text)).toMatchObject({
      status: 'bound',
      applied: true,
      sheet_name: 'P&L Waterfall',
    });
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('returns literal sheet_name and guidance after auto-applying an XML-escaped title', async () => {
    const escapedTitleResult: BinderResult = {
      ...boundResult,
      args: {
        ...boundResult.args,
        title: 'P&amp;L Waterfall: Revenue to Net Income',
      },
    };
    const { getExecutor } = setupAutoApplyMocks({ bind: escapedTitleResult });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of P&L',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.sheet_name).toBe('P&L Waterfall: Revenue to Net Income');
    expect(body.guidance).toContain('Applied "P&L Waterfall: Revenue to Net Income"');
    expect(body.guidance).not.toContain('P&amp;L');
    expect(body.args).toBeUndefined();
  });

  it('auto_apply=true splices proposal sort into the applied workbook XML', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWithSortResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region sorted descending',
      proposal: { ...sampleProposal, sort: { by: 'Sales', direction: 'desc' } },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(appliedXml(applyWorkbookDocument)).toContain(
      "<computed-sort column='[Superstore].[none:Region:nk]' direction='DESC' using='[Superstore].[sum:Sales:qk]' />",
    );
  });

  it('auto_apply=true keeps the waterfall built-in sort when no sort proposal is present', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(appliedXml(applyWorkbookDocument)).toContain(
      "<computed-sort column='[PL].[none:line_item:nk]' direction='DESC' using='[PL].[sum:amount:qk]' />",
    );
    expect(appliedXml(applyWorkbookDocument)).not.toContain('display_order');
  });

  it('auto-binds a category-like waterfall anchor instead of asking for a repair', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.warnings).toContain(
      'auto-bound anchor_category to "category" to exclude subtotal and total rows when present',
    );
    expect(body.guidance).not.toContain('proposal.bindings');
  });

  it('does not add waterfall anchor guidance when anchor_category is already bound', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallWithAnchorResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.guidance).not.toContain('anchor_category');
  });

  it('does not add waterfall anchor guidance without a category-like string dimension', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML_WITHOUT_CATEGORY],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.guidance).not.toContain('anchor_category');
  });

  it('adds waterfall default sort guidance only when sort is absent', async () => {
    const withoutSort = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
      structuralReadback: true,
    });

    const withoutSortResult = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor: withoutSort.getExecutor,
    });

    invariant(withoutSortResult.content[0].type === 'text');
    const withoutSortBody = JSON.parse(withoutSortResult.content[0].text);
    // Fixture has display_order → the specific, field-named order hint fires (routes to the bind).
    expect(withoutSortBody.guidance).toContain('Waterfall step order: schema has display_order');
    expect(withoutSortBody.guidance).toContain(
      'proposal.sort:{by:"display_order",direction:"asc"}',
    );

    vi.clearAllMocks();
    const withSort = setupAutoApplyMocks({
      bind: boundWaterfallWithSortResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
      structuralReadback: true,
    });

    const withSortResult = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor: withSort.getExecutor,
    });

    invariant(withSortResult.content[0].type === 'text');
    const withSortBody = JSON.parse(withSortResult.content[0].text);
    expect(withSortBody.guidance).not.toContain(
      'Waterfall default sort is DESC by the bound measure',
    );
  });

  it('does not add waterfall guidance for non-waterfall templates', async () => {
    const { getExecutor } = setupAutoApplyMocks();

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.guidance).not.toContain('anchor_category');
    expect(body.guidance).not.toContain('Waterfall default sort');
  });

  it('applied waterfall with an unfilled order slot still steers a re-bind and is NOT terminal', async () => {
    // WATERFALL GUARD (non-negotiable): a genuine unfilled sequence slot MUST still emit the
    // imperative re-bind steer and MUST NOT carry the terminal marker. A naive
    // blanket-terminate of every applied:true fails this test.
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.guidance).toContain('Waterfall step order: schema has display_order');
    expect(body.guidance).toContain('proposal.sort:{by:"display_order",direction:"asc"}');
    expect(body.guidance).not.toContain('no further tool calls');
    expect(result.structuredContent).toBeUndefined();
  });

  it('keeps the waterfall order correction when summary readback times out', async () => {
    vi.useFakeTimers();
    try {
      const mocks = setupAutoApplyMocks({
        bind: boundWaterfallResult,
        inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
        workbookReads: [P_AND_L_WORKBOOK_XML],
        structuralReadback: true,
      });
      const getExecutor = summaryRowsExecutor(mocks, 'pending');
      const executor = await getExecutor('1');
      executor.listWorksheets = vi.fn().mockResolvedValue(
        Ok({
          worksheets: [
            {
              id: 'sheet-p-and-l-waterfall',
              name: 'P&L Waterfall',
              datasources: ['PL'],
            },
          ],
        }),
      );

      const resultPromise = getToolResult({
        session: '1',
        ask: 'P&L waterfall',
        auto_apply: true,
        getExecutor,
      });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await resultPromise;

      invariant(result.content[0].type === 'text');
      const body = JSON.parse(result.content[0].text);
      expect(body.applied).toBe(true);
      expect(executor.getWorksheetSummaryData).toHaveBeenCalledTimes(1);
      expect(body.guidance).toContain('Waterfall step order: schema has display_order');
      expect(body.guidance).toContain('proposal.sort:{by:"display_order",direction:"asc"}');
      expect(body.guidance).toContain(
        'Do NOT call bind-template again or replay apply just to retry summary readback.',
      );
      expect(body.guidance).not.toContain('Do NOT call bind-template again or replay apply.');
      expect(body.guidance).not.toContain('no further tool calls');
      expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waterfall propose guidance exclusive to the structured Call-2 contract', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: waterfallProposeResult,
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('propose');
    const anchorSlot = body.call_2_contract.proposal_choices[0].slots.find(
      (slot: { slot_id: string }) => slot.slot_id === 'anchor_category',
    );
    expect(anchorSlot.compatible_field_names).toEqual(['line_item', 'category']);
    expect(anchorSlot).not.toHaveProperty('field');
    expect(body.guidance).not.toContain('Waterfall step order');
    expect(body.guidance).not.toContain('refine-worksheet');
  });

  it('does not append fallback sort guidance to a propose result', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: waterfallProposeResult,
      workbookReads: [P_AND_L_WORKBOOK_XML_WITHOUT_DISPLAY_ORDER],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.guidance).toContain('Call 2');
    expect(body.guidance).not.toContain('proposal.sort:{by:<field>');
    expect(body.guidance).not.toContain('Waterfall step order: schema has');
  });

  it('auto_apply=true replaces the waterfall built-in sort with a resolvable sort proposal', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallWithSortResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall in display_order',
      proposal: {
        ...sampleProposal,
        sort: { by: 'display_order', direction: 'asc' },
      },
      auto_apply: true,
      getExecutor,
    });

    const xml = appliedXml(applyWorkbookDocument);
    expect(result.isError).toBe(false);
    expect(xml).toContain(
      "<column datatype='integer' name='[display_order]' role='measure' type='quantitative' />",
    );
    expect(xml).toContain(
      "<column-instance column='[display_order]' derivation='Sum' name='[sum:display_order:qk]' pivot='key' type='quantitative' />",
    );
    expect(xml).toContain(
      "<computed-sort column='[PL].[none:line_item:nk]' direction='ASC' using='[PL].[sum:display_order:qk]' />",
    );
    expect(xml).not.toContain("direction='DESC' using='[PL].[sum:amount:qk]'");
  });

  it('auto_apply=true replaces the real injected waterfall computed-sort pair with a resolvable sort proposal', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallWithSortResult,
      inject: { ok: true, xml: REAL_INJECTED_WATERFALL_SORT_SHAPE_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall in display_order',
      proposal: {
        ...sampleProposal,
        sort: { by: 'display_order', direction: 'asc' },
      },
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    const xml = appliedXml(applyWorkbookDocument);
    expect(result.isError).toBe(false);
    expect(body.warnings).toContain(
      'auto-bound anchor_category to "category" to exclude subtotal and total rows when present',
    );
    expect(xml).toContain(
      "<computed-sort column='[PL].[none:line_item:nk]' direction='ASC' using='[PL].[sum:display_order:qk]' />",
    );
    expect(xml).not.toContain('using="[PL].[sum:amount:qk]"></computed-sort>');
  });

  it('auto_apply=true resolves the sort inside a bound datasource whose name needs XML escaping', async () => {
    const escapedName = 'Sales &amp; Ops';
    const rename = (xml: string): string =>
      xml
        .replaceAll("name='PL'", `name='${escapedName}'`)
        .replaceAll("datasource='PL'", `datasource='${escapedName}'`)
        .replaceAll('[PL]', `[${escapedName}]`);
    const workbookXml = rename(P_AND_L_WORKBOOK_XML).replace(
      '</datasources>',
      "<datasource name='Plan'><column name='[display_order]' role='measure' type='quantitative' datatype='integer' /></datasource></datasources>",
    );
    const bind: BinderResult = {
      ...boundWaterfallWithSortResult,
      args: {
        ...boundWaterfallWithSortResult.args,
        template_parameters: { DATASOURCE: escapedName },
        field_mapping: {
          Profit: `[${escapedName}].[sum:amount:qk]`,
          'Sub-Category': `[${escapedName}].[none:line_item:nk]`,
        },
      },
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind,
      inject: { ok: true, xml: rename(REAL_INJECTED_WATERFALL_SORT_SHAPE_XML) },
      workbookReads: [workbookXml],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall in display_order',
      proposal: { ...sampleProposal, sort: { by: 'display_order', direction: 'asc' } },
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(result.isError, JSON.stringify(body)).toBe(false);
    expect(body.warnings?.join(' ') ?? '').not.toContain('sort splice skipped');
    expect(appliedXml(applyWorkbookDocument)).toContain(
      `using='[${escapedName}].[sum:display_order:qk]'`,
    );
  });

  it('auto_apply=true keeps the waterfall built-in sort and warns when sort field is unresolvable', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWaterfallWithSortResult,
      inject: { ok: true, xml: INJECTED_WATERFALL_WORKBOOK_XML },
      workbookReads: [P_AND_L_WORKBOOK_XML_WITHOUT_DISPLAY_ORDER],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'P&L waterfall in display_order',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.warnings?.join(' ')).toContain('sort splice skipped');
    expect(appliedXml(applyWorkbookDocument)).toContain(
      "<computed-sort column='[PL].[none:line_item:nk]' direction='DESC' using='[PL].[sum:amount:qk]' />",
    );
  });

  describe('sort and filter dependencies', () => {
    const defaultSort =
      "<computed-sort column='[Superstore].[none:Region:nk]' direction='DESC' using='[Superstore].[sum:Sales:qk]' />";
    const block = "<datasource-dependencies datasource='Superstore'>";
    const close = '</datasource-dependencies>';
    const ranking = INJECTED_RANKING_WORKBOOK_XML.replace(
      '<aggregation',
      defaultSort + '\n          <aggregation',
    );
    const metric =
      "<column caption='Metric' datatype='real' name='[Calculation_42]' role='measure' type='quantitative'";
    const running = 'RUNNING_SUM(SUM([Sales]))';
    const ratio = 'SUM([Sales])/SUM([Profit])';
    const offset = (formula: string): string =>
      `<column caption='Offset' datatype='real' name='[Calculation_43]' role='measure' type='quantitative'><calculation class='tableau' formula='${formula}' /></column>`;

    async function bindField({
      formula = ratio,
      extra = '',
      sheet = ranking,
      field = 'Metric',
      filter = false,
      top_n,
      options = filter
        ? { filters: [{ field }] }
        : { sort: { by: field, direction: 'asc' as const }, top_n },
    }: {
      formula?: string;
      extra?: string;
      sheet?: string;
      field?: string;
      filter?: boolean;
      top_n?: number;
      options?: Partial<Pick<BindingProposal, 'sort' | 'filters' | 'top_n'>>;
    } = {}): Promise<{
      body: { warnings?: string[]; apply_error?: string };
      injected: string;
      sheetXml: string;
      columns: ParsedColumn[];
      instances: ParsedColumnInstance[];
    }> {
      const workbook = PIE_WORKBOOK_XML.replace(
        '</datasource>',
        `
        <column name='[Profit]' role='measure' type='quantitative' datatype='real' />
        ${metric}><calculation class='tableau' formula='${formula}' /></column>
        ${extra}
      </datasource>`,
      );
      const xml = workbook.replace('</workbook>', sheet.slice(sheet.indexOf('<worksheets>')));
      invariant(boundViaProposalResult.status === 'bound');
      const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
        bind: { ...boundViaProposalResult, args: { ...boundViaProposalResult.args, ...options } },
        inject: { ok: true, xml },
        workbookReads: [workbook],
      });
      const result = await getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        proposal: { ...sampleProposal, ...options },
        auto_apply: true,
        getExecutor,
      });
      invariant(result.content[0].type === 'text');
      const body = JSON.parse(result.content[0].text);
      const applied = applyWorkbookDocument.mock.calls.length
        ? appliedXml(applyWorkbookDocument)
        : '';
      const sheetXml = applied.slice(applied.indexOf('<worksheet '));
      const sheetData = applied
        ? normalizeArray(parseXML(applied).workbook?.worksheets?.worksheet)[0]
        : undefined;
      const target = normalizeArray(sheetData?.table?.view?.['datasource-dependencies']).find(
        (dep) => dep['@_datasource'] === 'Superstore',
      );
      return {
        body,
        injected: xml,
        sheetXml,
        columns: normalizeArray(target?.column),
        instances: normalizeArray(target?.['column-instance']),
      };
    }

    it.each([
      { kind: 'direct', field: 'Metric', sheet: ranking },
      { kind: 'indirect', field: 'Offset', sheet: ranking },
      {
        kind: 'bare',
        field: 'Metric',
        sheet: ranking.replace(
          block,
          block +
            metric +
            " /><column-instance column='[Calculation_42]' derivation='User' name='[usr:Calculation_42:qk]' pivot='key' type='quantitative' />",
        ),
      },
    ])('keeps the default sort for table calculations ($kind)', async ({ field, sheet }) => {
      const { body, sheetXml } = await bindField({
        formula: running,
        field,
        sheet,
        extra: offset('[Calculation_42]+1'),
      });
      expect(body.warnings ?? []).toContainEqual(
        expect.stringMatching(/sort splice failed: .*table calculation/),
      );
      expect(sheetXml).toContain(defaultSort);
      expect(sheetXml.match(/<computed-sort /g)).toHaveLength(1);
    });

    it.each(['sort', 'filter'])('reuses escaped declarations for %s', async (purpose) => {
      const column =
        "<column name='[A&amp;B]' role='measure' type='quantitative' datatype='real' />";
      const instance =
        "<column-instance column='[A&amp;B]' derivation='Sum' name='[sum:A&amp;B:qk]' pivot='key' type='quantitative' />";
      const { sheetXml, columns, instances } = await bindField({
        field: 'A&B',
        filter: purpose === 'filter',
        extra: column,
        sheet: ranking.replace(block, block + column + instance),
      });
      expect(columns.filter((col) => col['@_name'] === '[A&B]')).toHaveLength(1);
      expect(instances.filter((ci) => ci['@_name'] === '[sum:A&B:qk]')).toHaveLength(1);
      expect(sheetXml).toContain(
        purpose === 'sort'
          ? "using='[Superstore].[sum:A&amp;B:qk]'"
          : "column='[Superstore].[sum:A&amp;B:qk]'",
      );
    });

    it.each(['populated', 'empty'])(
      'declares a filter in the %s target after a foreign block',
      async (kind) => {
        const foreign = `<datasource-dependencies datasource='Other'>
            <column-instance column='[Sales]' name='[sum:Sales:qk]' />
          </datasource-dependencies>`;
        const sheet =
          kind === 'empty'
            ? ranking.replace(
                /<datasource-dependencies[\s\S]*?<\/datasource-dependencies>/,
                block + '</datasource-dependencies>',
              )
            : ranking;
        const { sheetXml } = await bindField({
          field: 'Profit',
          filter: true,
          sheet: sheet.replace(block, foreign + block),
        });
        expect(sheetXml).toContain(foreign);
        const target = sheetXml.split(block)[1].split('</datasource-dependencies>')[0];
        expect(target).toContain("name='[Profit]'");
        expect(target).toContain("name='[sum:Profit:qk]'");
      },
    );

    it.each(['missing', 'self-closing'])('refuses a %s target block', async (kind) => {
      const sheet = ranking.replace(
        block,
        (kind === 'missing' ? '' : "<datasource-dependencies datasource='Superstore' />") +
          "<datasource-dependencies datasource='Other'>",
      );
      const { body } = await bindField({ field: 'Profit', filter: true, sheet });
      expect(body.warnings ?? []).toContainEqual(
        'filter splice skipped: could not declare filter field "Profit" in datasource-dependencies',
      );
    });

    it('sorts by a workbook aggregate', async () => {
      const { sheetXml } = await bindField();
      expect(sheetXml).toContain("using='[Superstore].[usr:Calculation_42:qk]'");
    });

    it('copies the aggregate and its local inputs once', async () => {
      const { columns } = await bindField();
      expect(
        columns.find((col) => col['@_name'] === '[Calculation_42]')?.calculation?.['@_formula'],
      ).toBe(ratio);
      for (const name of ['[Sales]', '[Profit]', '[Calculation_42]']) {
        expect(columns.filter((col) => col['@_name'] === name)).toHaveLength(1);
      }
    });

    it('keeps a row calculation bare with top_n', async () => {
      const { sheetXml } = await bindField({
        formula: '[Sales]*[Parameters].[Scale]',
        sheet: ranking
          .replace(/<column caption='Sales'[^>]*\/>/, '')
          .replaceAll('[Sales]', '[Calculation_42]')
          .replaceAll('sum:Sales:', 'sum:Calculation_42:'),
        top_n: 3,
      });
      expect(sheetXml).toContain("using='[Superstore].[sum:Calculation_42:qk]'");
      expect(sheetXml).toContain("count='3'");
      expect(sheetXml).not.toContain('<calculation ');
    });

    it('preserves the top_n refusal for a User sort', async () => {
      const { body, sheetXml } = await bindField({ top_n: 3 });
      expect(body.apply_error).toBe(
        'top_n splice failed: the worksheet uses a calculated field (derivation="User"); Top-N over calcs is out of scope for this refinement.',
      );
      expect(sheetXml).toBe('');
    });

    it('round trips formula text without copying qualified inputs', async () => {
      const formula =
        'IF SUM([Sales]) &lt; 2 THEN &quot;A&amp;B&quot;&#10;ELSE &apos;C&apos; END + [Parameters].[Scale] + [Other].[Profit]';
      const { columns } = await bindField({
        formula,
        extra: "<column name='[Scale]' role='measure' type='quantitative' datatype='real' />",
      });
      expect(
        columns.find((col) => col['@_name'] === '[Calculation_42]')?.calculation?.['@_formula'],
      ).toBe(decodeXmlEntities(formula));
      expect(columns.map((col) => col['@_name'])).not.toContain('[Profit]');
      expect(columns.map((col) => col['@_name'])).not.toContain('[Scale]');
    });

    it.each([
      { kind: 'a backslash string', formula: 'IF MIN([Region]) = "\\" THEN [Calculation_42] END' },
      { kind: 'a U+2028 comment end', formula: 'MIN([Sales]) // note&#x2028;+ [Calculation_42]' },
      { kind: 'a U+0085 comment end', formula: 'MIN([Sales]) // note&#x85;+ [Calculation_42]' },
      { kind: 'a U+2029 comment end', formula: 'MIN([Sales]) // note&#x2029;+ [Calculation_42]' },
    ])('follows an input after $kind', async ({ formula }) => {
      const { body, sheetXml } = await bindField({
        formula: running,
        field: 'Offset',
        extra: offset(formula),
      });
      expect(body.warnings ?? []).toContainEqual(
        expect.stringMatching(/sort splice failed: .*table calculation/),
      );
      expect(sheetXml).toContain(defaultSort);
    });

    // The planner reads the sheet through a parser: raw line ends and tabs in an attribute are spaces.
    it.each([
      { kind: 'a raw LF', formula: 'MIN([Sales]) // x\n "&#10;+ [Calculation_42] // "' },
      { kind: 'a raw CR', formula: 'MIN([Sales]) // x\r "&#10;+ [Calculation_42] // "' },
      { kind: 'a raw CRLF', formula: 'MIN([Sales]) // x\r\n "&#10;+ [Calculation_42] // "' },
      { kind: 'a raw tab in a name', formula: 'MIN([Sales]) + [C\t42]', input: '[C 42]' },
      {
        kind: 'a reference that decodes to another',
        formula: 'MIN([Sales]) // &#x26;#10; "&#10;+ [Calculation_42] // "',
      },
    ])('follows an input in a sheet formula with $kind', async ({ formula, input }) => {
      const extra = input
        ? `<column caption='C' datatype='real' name='${input}' role='measure' type='quantitative'><calculation class='tableau' formula='${running}' /></column>`
        : '';
      const { body, sheetXml } = await bindField({
        formula: running,
        field: 'Offset',
        extra: offset('[Calculation_42]+1') + extra,
        sheet: ranking.replace(block, block + offset(formula)),
      });
      expect(body.warnings ?? []).toContainEqual(
        expect.stringMatching(/sort splice failed: .*table calculation/),
      );
      expect(sheetXml).toContain(defaultSort);
    });

    it.each([
      { kind: 'has a space', sheet: ranking.replace(/(<\/datasource-dependencies)>/, '$1 >') },
      {
        kind: 'has a commented copy before it',
        sheet: ranking.replace(block, `${block}<!-- ${close} -->`),
      },
      {
        kind: 'has a CDATA copy before it',
        sheet: ranking.replace(block, `${block}<![CDATA[${close}]]>`),
      },
      {
        kind: 'is followed by a commented one',
        sheet: ranking.replace(close, `${close}<!-- ${close} -->`),
      },
      {
        kind: 'is followed by one in CDATA',
        sheet: ranking.replace(close, `${close}<![CDATA[${close}]]>`),
      },
    ])('places a filter when the close tag $kind', async ({ sheet }) => {
      const { body, sheetXml } = await bindField({ field: 'Profit', filter: true, sheet });
      const live = sheetXml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
      const filter = live.indexOf(
        "<filter class='categorical' column='[Superstore].[sum:Profit:qk]'",
      );
      expect(body.warnings ?? []).toEqual([]);
      expect(filter).toBeGreaterThan(live.lastIndexOf('</datasource-dependencies'));
    });

    it('places a filter in the sheet view, not a pane view', async () => {
      const pane = "<view><breakdown value='auto' /></view>";
      const { body, sheetXml } = await bindField({
        field: 'Profit',
        filter: true,
        sheet: ranking.replace(
          pane,
          `<view>${block}<column-instance column='[Sales]' derivation='Sum' name='[sum:Sales:qk]' pivot='key' type='quantitative' />${close}<breakdown value='auto' /></view>`,
        ),
      });
      const filter = sheetXml.indexOf(
        "<filter class='categorical' column='[Superstore].[sum:Profit:qk]'",
      );
      expect(body.warnings ?? []).toEqual([]);
      expect(filter).toBeGreaterThan(-1);
      expect(filter).toBeLessThan(sheetXml.indexOf('<panes'));
    });

    it.each([
      { kind: 'a pane view', sheetView: (view: string) => view },
      { kind: 'a pane under a self-closed sheet view', sheetView: () => '<view />' },
    ])('refuses a filter whose datasource block is only in $kind', async ({ sheetView }) => {
      const sheetBlock = ranking.slice(
        ranking.indexOf(block),
        ranking.indexOf(close) + close.length,
      );
      const view = ranking.slice(
        ranking.indexOf('<view>'),
        ranking.indexOf('</view>') + '</view>'.length,
      );
      const parameters =
        "<datasource-dependencies datasource='Parameters'><column name='[P]' datatype='integer' role='measure' type='quantitative' /></datasource-dependencies>";
      const sheet = ranking
        .replace(view, sheetView(view.replace(sheetBlock, parameters)))
        .replace(
          "<view><breakdown value='auto' /></view>",
          `<view>${sheetBlock}<breakdown value='auto' /></view>`,
        );
      const { body } = await bindField({ field: 'Profit', filter: true, sheet });
      expect(body.warnings ?? []).toContainEqual(
        'filter splice skipped: could not declare filter field "Profit" in datasource-dependencies',
      );
    });

    it('places a filter after the last dependency block', async () => {
      const foreign = `<datasource-dependencies datasource='Other'>
            <column-instance column='[Sales]' name='[sum:Sales:qk]' />
          </datasource-dependencies>`;
      const { sheetXml } = await bindField({
        field: 'Profit',
        filter: true,
        sheet: ranking.replace(block, foreign + block),
      });
      const filter = sheetXml.indexOf(
        "<filter class='categorical' column='[Superstore].[sum:Profit:qk]'",
      );
      expect(filter).toBeGreaterThan(sheetXml.lastIndexOf('</datasource-dependencies>'));
    });

    it('replaces only the bare declaration when its close tag has a space', async () => {
      const keep =
        "<column name='[Keep]' role='measure' type='quantitative' datatype='real'></column>";
      const { columns } = await bindField({
        sheet: ranking.replace(block, block + metric + '></column >' + keep),
      });
      expect(columns.filter((col) => col['@_name'] === '[Keep]')).toHaveLength(1);
      const calcs = columns.filter((col) => col['@_name'] === '[Calculation_42]');
      expect(calcs).toHaveLength(1);
      expect(calcs[0].calculation?.['@_formula']).toBe(ratio);
    });

    const ampersandField = {
      field: 'A&B',
      filter: true,
      extra: "<column name='[A&amp;B]' role='dimension' type='nominal' datatype='string' />",
    };

    it('escapes the filter column in slices', async () => {
      const { sheetXml } = await bindField(ampersandField);
      expect(sheetXml).toContain('<column>[Superstore].[none:A&amp;B:nk]</column>');
      const worksheet = sheetXml.slice(0, sheetXml.indexOf('</worksheet>') + '</worksheet>'.length);
      const doc = new DOMParser({ onError: onErrorStopParsing }).parseFromString(
        worksheet,
        'text/xml',
      );
      expect(doc.getElementsByTagName('slices')[0].textContent).toBe('[Superstore].[none:A&B:nk]');
    });

    it('deduplicates slice columns with equivalent XML entities', async () => {
      const slices = '<slices><column>[Superstore].[none:A&#38;B:nk]</column></slices>';
      const { sheetXml } = await bindField({
        ...ampersandField,
        sheet: ranking.replace('<aggregation', slices + '<aggregation'),
      });
      expect(sheetXml).toContain("column='[Superstore].[none:A&amp;B:nk]'");
      expect(sheetXml).toContain(slices);
    });

    it('declares a filter in a target block whose close tag has a space', async () => {
      const foreign = `<datasource-dependencies datasource='Other'>
            <column-instance column='[Sales]' name='[sum:Sales:qk]' />
          </datasource-dependencies>`;
      const { sheetXml } = await bindField({
        field: 'Profit',
        filter: true,
        sheet: ranking.replace(
          /<datasource-dependencies[\s\S]*?<\/datasource-dependencies>/,
          block + '</datasource-dependencies >' + foreign,
        ),
      });
      expect(sheetXml).toContain(foreign);
      const target = sheetXml.split(block)[1].split('</datasource-dependencies')[0];
      expect(target).toContain("name='[Profit]'");
      expect(target).toContain("name='[sum:Profit:qk]'");
    });

    it('parses the workbook once for a sort and a filter', async () => {
      const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
      try {
        const { columns, injected } = await bindField({
          extra: offset('[Calculation_42]+1'),
          options: { sort: { by: 'Metric', direction: 'asc' }, filters: [{ field: 'Offset' }] },
        });
        for (const name of ['[Calculation_42]', '[Calculation_43]']) {
          expect(columns.filter((col) => col['@_name'] === name)).toHaveLength(1);
        }
        expect(parse.mock.calls.filter(([text]) => text === injected)).toHaveLength(1);
      } finally {
        parse.mockRestore();
      }
    });
  });

  it('auto_apply=true splices proposal top_n into the applied workbook XML', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWithTopNResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'top 10 regions by sales',
      proposal: { ...sampleProposal, top_n: 10 },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(appliedXml(applyWorkbookDocument)).toMatch(/function='end'\s+end='top'\s+count='10'/);
    expect(appliedXml(applyWorkbookDocument)).toContain(
      '<slices><column>[Superstore].[none:Region:nk]</column></slices>',
    );
  });

  it('auto_apply=true splices proposal sort and top_n together in one apply', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundWithSortAndTopNResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'top 10 regions by sales sorted descending',
      proposal: { ...sampleProposal, sort: { by: 'Sales', direction: 'desc' }, top_n: 10 },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    const xml = appliedXml(applyWorkbookDocument);
    expect(xml).toContain(
      "<computed-sort column='[Superstore].[none:Region:nk]' direction='DESC' using='[Superstore].[sum:Sales:qk]' />",
    );
    expect(xml).toMatch(/function='end'\s+end='top'\s+count='10'/);
  });

  it('splices a context Region filter AFTER top_n, declares its CI, adds it to <slices>, and shows a filter card', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundM7TopNContextFilterResult,
      inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'Show me the top 10 products by sales, and let me filter down to one region.',
      proposal: {
        ...sampleProposal,
        top_n: 10,
        filters: [{ field: 'Region', context: true }],
      },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const xml = appliedXml(applyWorkbookDocument);

    // (a) context='true' on the Region filter, enumerate-all interactive control (no member list).
    expect(xml).toContain(
      "<filter class='categorical' column='[M7].[none:region:nk]' context='true'>",
    );
    expect(xml).toMatch(
      /<filter class='categorical' column='\[M7\]\.\[none:region:nk\]' context='true'><groupfilter function='level-members' level='\[none:region:nk\]' user:ui-enumeration='all' \/><\/filter>/,
    );

    // (b) the Region CI declared in <datasource-dependencies> (column + column-instance).
    expect(xml).toContain(
      "<column datatype='string' name='[region]' role='dimension' type='nominal' />",
    );
    expect(xml).toContain(
      "<column-instance column='[region]' derivation='None' name='[none:region:nk]' pivot='key' type='nominal' />",
    );
    // ... and added to <slices> alongside the top-N product CI.
    expect(xml).toContain('<column>[M7].[none:region:nk]</column>');

    // (c) the shown <card type='filter'> in the sheet's window (filter_action_wired gate).
    expect(xml).toContain("<card mode='dropdown' param='[M7].[none:region:nk]' type='filter' />");

    // (d) planTopN still emits the top-N groupfilter on PRODUCT, unaffected by the region CI
    // (splice-after means planTopN never saw a second dimension → no ambiguity refusal).
    expect(xml).toMatch(/function='end'\s+end='top'\s+count='10'/);
    expect(xml).toContain("<filter class='categorical' column='[M7].[none:product:nk]'>");
  });

  it('a context filter with explicit member values emits an inclusive member union', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: {
        ...boundM7TopNContextFilterResult,
        args: {
          ...boundM7TopNContextFilterResult.args,
          filters: [
            {
              field: 'Region',
              values: ['Archive - DLM', 'FIREInfra', 'MCIS - Operations Team'],
              context: true,
            },
          ],
        },
      } as BinderResult,
      inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'top 10 products by sales in the East region',
      proposal: {
        ...sampleProposal,
        top_n: 10,
        filters: [
          {
            field: 'Region',
            values: ['Archive - DLM', 'FIREInfra', 'MCIS - Operations Team'],
            context: true,
          },
        ],
      },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const xml = appliedXml(applyWorkbookDocument);
    expect(xml).toContain(
      "<filter class='categorical' column='[M7].[none:region:nk]' context='true'>",
    );
    expect(xml).toContain(
      "<groupfilter function='member' level='[none:region:nk]' member='&quot;Archive - DLM&quot;' user:ui-enumeration='inclusive' user:ui-marker='enumerate' />",
    );
    expect(xml).toContain("member='&quot;FIREInfra&quot;'");
    expect(xml).toContain("member='&quot;MCIS - Operations Team&quot;'");
    // top-N unaffected.
    expect(xml).toMatch(/function='end'\s+end='top'\s+count='10'/);
  });

  it('leaves non-string categorical members unquoted', async () => {
    const integerRegionWorkbook = M7_WORKBOOK_XML.replace(
      "<column caption='Region' name='[region]' role='dimension' type='nominal' datatype='string' />",
      "<column caption='Region' name='[region]' role='dimension' type='ordinal' datatype='integer' />",
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: {
        ...boundM7TopNContextFilterResult,
        args: {
          ...boundM7TopNContextFilterResult.args,
          filters: [{ field: 'Region', values: ['42'], context: true }],
        },
      } as BinderResult,
      inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
      workbookReads: [integerRegionWorkbook],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'top 10 products by sales in region 42',
      proposal: {
        ...sampleProposal,
        top_n: 10,
        filters: [{ field: 'Region', values: ['42'], context: true }],
      },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const xml = appliedXml(applyWorkbookDocument);
    expect(xml).toContain("member='42'");
    expect(xml).not.toContain("member='&quot;42&quot;'");
  });

  it('escapes special characters in string categorical members', async () => {
    const values = ["O'Brien", 'A "quoted" member', 'Path\\Name', 'A&B <Team>', ''];
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: {
        ...boundM7TopNContextFilterResult,
        args: {
          ...boundM7TopNContextFilterResult.args,
          filters: [{ field: 'Region', values, context: true }],
        },
      } as BinderResult,
      inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'top 10 products by sales for exact region members',
      proposal: {
        ...sampleProposal,
        top_n: 10,
        filters: [{ field: 'Region', values, context: true }],
      },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const xml = appliedXml(applyWorkbookDocument);
    expect(xml).toContain("member='&quot;O&apos;Brien&quot;'");
    expect(xml).toContain("member='&quot;A \\&quot;quoted\\&quot; member&quot;'");
    expect(xml).toContain("member='&quot;Path\\\\Name&quot;'");
    expect(xml).toContain("member='&quot;A&amp;B &lt;Team&gt;&quot;'");
    expect(xml).toContain("member='&quot;&quot;'");
  });

  it('filter values holding replacement-string metacharacters reach the workbook verbatim', async () => {
    const values = ['US$', "a$'b", 'c$`d', 'e$$f'];
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: {
        ...boundM7TopNContextFilterResult,
        args: {
          ...boundM7TopNContextFilterResult.args,
          filters: [{ field: 'Region', values, context: true }],
        },
      } as BinderResult,
      inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: 'dollar-members',
      ask: 'top 10 products by sales for exact region members',
      proposal: {
        ...sampleProposal,
        top_n: 10,
        filters: [{ field: 'Region', values, context: true }],
      },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const xml = appliedXml(applyWorkbookDocument);
    expect(xml).toContain("member='&quot;US$&quot;'");
    expect(xml).toContain("member='&quot;a$&apos;b&quot;'");
    expect(xml).toContain("member='&quot;c$`d&quot;'");
    expect(xml).toContain("member='&quot;e$$f&quot;'");
    expect((xml.match(/<worksheet\b/g) ?? []).length).toBe(1);
  });

  it('shows the filter card for a field whose window already has a legend card for it', async () => {
    const legendXml = INJECTED_M7_RANKING_XML.replace(
      '<cards />',
      "<cards><edge name='right'><strip size='160'><card pane-specification-id='0' param='[M7].[none:region:nk]' type='color' /></strip></edge></cards>",
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: {
        ...boundM7TwoFilterResult,
        args: {
          ...boundM7TwoFilterResult.args,
          filters: [
            { field: 'Segment', values: ['Consumer'] },
            { field: 'Region', context: true },
          ],
        },
      } as BinderResult,
      inject: { ok: true, xml: legendXml },
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: 'legend-and-filter-card',
      ask: 'top 10 products by sales with Region and Segment filters',
      proposal: {
        ...sampleProposal,
        top_n: 10,
        filters: [
          { field: 'Segment', values: ['Consumer'] },
          { field: 'Region', context: true },
        ],
      },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const xml = appliedXml(applyWorkbookDocument);
    expect(xml).toContain("<card mode='dropdown' param='[M7].[none:region:nk]' type='filter' />");
    expect(xml).toContain("<card mode='dropdown' param='[M7].[none:segment:nk]' type='filter' />");
  });

  it('preserves two proposal filters, both slices and shown dropdown cards without losing the grouping shelf', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundM7TwoFilterResult,
      inject: { ok: true, xml: INJECTED_M7_RANKING_XML },
      workbookReads: [M7_WORKBOOK_XML],
    });

    const result = await getToolResult({
      session: 'two-filter-live-shape',
      ask: 'top 10 products by sales with Region and Segment filters',
      proposal: {
        ...sampleProposal,
        top_n: 10,
        filters: [
          { field: 'Region', context: true },
          { field: 'Segment', values: ['Consumer'] },
        ],
      },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const xml = appliedXml(applyWorkbookDocument);
    expect(xml).toContain(
      "<filter class='categorical' column='[M7].[none:region:nk]' context='true'>",
    );
    expect(xml).toContain("<filter class='categorical' column='[M7].[none:segment:nk]'>");
    expect(xml).toContain("member='&quot;Consumer&quot;'");
    expect(xml).toContain('<column>[M7].[none:region:nk]</column>');
    expect(xml).toContain('<column>[M7].[none:segment:nk]</column>');
    expect(xml).toContain("<card mode='dropdown' param='[M7].[none:region:nk]' type='filter' />");
    expect(xml).toContain("<card mode='dropdown' param='[M7].[none:segment:nk]' type='filter' />");
    expect(xml).toContain('<rows>[M7].[none:product:nk]</rows>');
  });

  it('keeps filter, sort, and top-N splices on the named target worksheet', async () => {
    const bind = {
      ...boundM7TopNContextFilterResult,
      args: {
        ...boundM7TopNContextFilterResult.args,
        sort: { by: 'Sales', direction: 'desc' },
        filters: [
          { field: 'Region', context: true },
          { field: 'Regional Manager', values: ['Taylor'] },
        ],
      },
    } as BinderResult;
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind,
      inject: { ok: true, xml: INJECTED_M7_TWO_WORKSHEET_XML },
      workbookReads: [M7_RETURNS_FILTER_WORKBOOK_XML],
    });
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');
    const siblingBefore = extractSheetXml(INJECTED_M7_TWO_WORKSHEET_XML, 'Sibling');
    const siblingWindowBefore = extractWorksheetWindowXml(INJECTED_M7_TWO_WORKSHEET_XML, 'Sibling');

    const result = await getToolResult({
      session: 'returns-filter-target',
      ask: 'top 10 products by sales with Region and Regional Manager filters',
      auto_apply: true,
      target_worksheet: 'Sheet 1',
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const xml = appliedXml(applyWorkbookDocument);
    expect(extractSheetXml(xml, 'Sibling')).toBe(siblingBefore);
    expect(extractWorksheetWindowXml(xml, 'Sibling')).toBe(siblingWindowBefore);
    const target = extractSheetXml(xml, 'Sheet 1');
    const targetWindow = extractWorksheetWindowXml(xml, 'Sheet 1');
    expect(target).toMatch(/<column\b[^>]*name="\[region\]"[^>]*role="dimension"/);
    expect(target).toMatch(
      /<column-instance\b[^>]*column="\[region\]"[^>]*name="\[none:region:nk\]"/,
    );
    expect(target).toMatch(
      /<column-instance\b[^>]*column="\[regional manager\]"[^>]*name="\[none:regional manager:nk\]"/,
    );
    expect(target).toContain('column="[M7].[none:region:nk]" context="true"');
    expect(target).toContain('column="[M7].[none:regional manager:nk]"');
    expect(target).toContain('<column>[M7].[none:region:nk]</column>');
    expect(target).toContain('<column>[M7].[none:regional manager:nk]</column>');
    expect(target).toContain('direction="DESC" using="[M7].[sum:sales:qk]"');
    expect(target).toContain('function="end" end="top" count="10"');
    expect(targetWindow).toContain('param="[M7].[none:region:nk]" type="filter"');
    expect(targetWindow).toContain('param="[M7].[none:regional manager:nk]" type="filter"');
  });

  it('bad sort.by escalation never reaches auto-apply', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks({
      bind: badSortFieldEscalateResult,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart sorted by definitely not a field',
      proposal: {
        ...sampleProposal,
        sort: { by: 'Definitely Not A Field', direction: 'desc' },
      },
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('escalate');
    expect(body.blockers[0].detail).toContain('Definitely Not A Field');
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('keeps NOT APPLIED first when calcs are authored but the bind is not applied', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [CALC_BASE_XML, CALC_READBACK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Margin by Region',
      calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('bound');
    expect(body.authored_calcs).toEqual(['Margin']);
    expect(body.guidance.startsWith(NOT_APPLIED_GUIDANCE)).toBe(true);
    expect(body.guidance).toContain('Calcs authored: Margin');
    expect(body.guidance).toContain('auto_apply:true');
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('authors inline calcs before binding and auto-applies against the readback workbook', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [CALC_BASE_XML, CALC_READBACK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Margin by Region',
      calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.authored_calcs).toEqual(['Margin']);
    expect(body.guidance).toContain('Calcs authored: Margin');
    expect(binderModule.bindTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ workbookXml: CALC_READBACK_XML }),
    );
    expect(buildInjectedWorkbookXml).toHaveBeenCalledWith(
      expect.objectContaining({ workbookXml: CALC_READBACK_XML }),
    );
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
  });

  it('authors live Insights KPI calcs and worksheet in one mutation', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const appliedKpiXml = CALC_READBACK_XML.replace(
      '</worksheets>',
      "<worksheet name='Period change — Sales' /></worksheets>",
    );
    const insightBoundResult: BinderResult = {
      ...boundResult,
      args: {
        ...boundResult.args,
        template_name: 'insights__kpi',
        title: 'Period change — Sales',
        template_parameters: {
          ...boundResult.args.template_parameters,
          METRIC_NAME: 'R&amp;amp;D Sales',
          VALUE_FORMAT: 'c&quot;$&quot;#,##0.0;-&quot;$&quot;#,##0.0',
        },
        field_mapping: {
          ...boundResult.args.field_mapping,
          '{{field_base_1}}': '[DS].[none:R&amp;amp;D:qk]',
        },
      },
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: insightBoundResult,
      // The first atomic readback still sees the pre-apply document; the poll must
      // wait for the combined calc + worksheet mutation to settle.
      workbookReads: [CALC_BASE_XML, CALC_BASE_XML, appliedKpiXml],
    });
    vi.mocked(buildInjectedWorkbookXml).mockImplementation(function () {
      return {
        ok: true,
        xml: appliedKpiXml,
      };
    });

    const result = await getToolResult({
      session: '1',
      ask: 'Period change — Sales',
      proposal: {
        ...sampleProposal,
        template: 'insights__kpi',
        title: 'Period change — Sales',
      },
      calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
      auto_apply: true,
      skip_validation: true,
      allowSkipValidation: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.authored_calcs).toEqual(['Margin']);
    expect(body.verification).toMatchObject({
      ok: true,
      status: 'skipped',
      findings: [expect.objectContaining({ reason: 'target-unresolved' })],
    });
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_error).toBeUndefined();
    expect(body.phase_ms).toEqual({
      bind: 0,
      inject: 0,
      apply: 0,
      readback: 0,
      summary: 0,
      total: 0,
    });
    expect(body.guidance).toContain('Calcs authored: Margin');
    expect(binderModule.bindTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ workbookXml: expect.stringContaining("caption='Margin'") }),
    );
    expect(buildInjectedWorkbookXml).toHaveBeenCalledWith(
      expect.objectContaining({
        workbookXml: expect.stringContaining("caption='Margin'"),
        templateParameters: expect.objectContaining({
          METRIC_NAME: 'R&amp;D Sales',
          VALUE_FORMAT: 'c"$"#,##0.0;-"$"#,##0.0',
        }),
        fieldMapping: expect.objectContaining({
          '{{field_base_1}}': '[DS].[none:R&amp;D:qk]',
        }),
      }),
    );
    expect(getWorkbookXmlModule.getWorkbookXml).toHaveBeenCalledTimes(3);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    expect(applyWorkbookDocument).toHaveBeenCalledWith(
      expect.stringMatching(/caption='Margin'[\s\S]*worksheet name='Period change — Sales'/),
      expect.anything(),
      { expectedInstanceId: 'inst-test' },
    );
  });

  it('atomically authors calcs for any trusted deterministic proposal', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const appliedBarXml = CALC_READBACK_XML.replace(
      '</worksheets>',
      "<worksheet name='Sales by Region' /></worksheets>",
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [CALC_BASE_XML, appliedBarXml],
    });
    vi.mocked(buildInjectedWorkbookXml).mockReturnValue({ ok: true, xml: appliedBarXml });

    const result = await getToolResult({
      session: '1',
      ask: 'Sales by Region',
      proposal: sampleProposal,
      calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
      auto_apply: true,
      skip_validation: true,
      allowSkipValidation: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.authored_calcs).toEqual(['Margin']);
    expect(body.verification).toMatchObject({
      ok: true,
      status: 'skipped',
      findings: [expect.objectContaining({ reason: 'target-unresolved' })],
    });
    expect(body.summary_rows).toBeUndefined();
    expect(body.summary_rows_error).toBeUndefined();
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('does not verify an atomic calc that only appears in a different datasource', async () => {
    vi.useFakeTimers();
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const intendedXml = MULTI_DATASOURCE_CALC_READBACK_XML.replace(
        '</worksheets>',
        "<worksheet name='Sales by Region' /></worksheets>",
      );
      const wrongDatasourceXml = MULTI_DATASOURCE_CALC_BASE_XML.replace(
        '</datasource>',
        `${INVENTORY_CALC_COLUMN_XML}</datasource>`,
      ).replace('</worksheets>', "<worksheet name='Sales by Region' /></worksheets>");
      const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
        workbookReads: [MULTI_DATASOURCE_CALC_BASE_XML, wrongDatasourceXml],
      });
      vi.mocked(buildInjectedWorkbookXml).mockReturnValue({ ok: true, xml: intendedXml });

      const resultPromise = getToolResult({
        session: '1',
        ask: 'Sales by Region',
        proposal: sampleProposal,
        datasource: 'Inventory',
        calcs: [{ caption: 'Double Quantity', formula: '[Quantity] * 2' }],
        auto_apply: true,
        skip_validation: true,
        allowSkipValidation: true,
        getExecutor,
      });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await resultPromise;

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        applied: false,
        may_have_applied: true,
        retry_safe: false,
        verification: {
          status: 'failed',
          message: expect.stringContaining('calculations were absent: Double Quantity'),
        },
      });
      expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a may-have-applied error when trusted verification is skipped', async () => {
    const appliedBarXml = CALC_BASE_XML.replace(
      '</worksheets>',
      "<worksheet name='Sales by Region'><table /></worksheet></worksheets>",
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [CALC_BASE_XML],
    });
    vi.mocked(buildInjectedWorkbookXml).mockReturnValue({ ok: true, xml: appliedBarXml });
    vi.mocked(getWorkbookXmlModule.getWorkbookXml)
      .mockResolvedValueOnce(Ok(CALC_BASE_XML))
      .mockResolvedValue(
        Err({ type: 'execute-command-error', error: { code: 'readback-failed' } } as any),
      );

    const result = await getToolResult({
      session: '1',
      ask: 'Sales by Region',
      proposal: sampleProposal,
      auto_apply: true,
      skip_validation: true,
      allowSkipValidation: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      applied: false,
      may_have_applied: true,
      retry_safe: false,
      sheet_name: 'Sales by Region',
      verification: { status: 'skipped' },
    });
    expect(JSON.parse(result.content[0].text)).not.toHaveProperty('completionEvidence');
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('returns a may-have-applied error when trusted verification fails', async () => {
    vi.useFakeTimers();
    try {
      const appliedBarXml = CALC_BASE_XML.replace(
        '</worksheets>',
        "<worksheet name='Sales by Region'><table /></worksheet></worksheets>",
      );
      const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
        workbookReads: [CALC_BASE_XML],
      });
      vi.mocked(buildInjectedWorkbookXml).mockReturnValue({ ok: true, xml: appliedBarXml });
      vi.mocked(getWorkbookXmlModule.getWorkbookXml)
        .mockResolvedValueOnce(Ok(CALC_BASE_XML))
        .mockResolvedValue(Ok(CALC_BASE_XML));

      const resultPromise = getToolResult({
        session: '1',
        ask: 'Sales by Region',
        proposal: sampleProposal,
        auto_apply: true,
        skip_validation: true,
        allowSkipValidation: true,
        getExecutor,
      });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await resultPromise;

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        applied: false,
        may_have_applied: true,
        retry_safe: false,
        sheet_name: 'Sales by Region',
        verification: { status: 'failed' },
      });
      expect(JSON.parse(result.content[0].text)).not.toHaveProperty('completionEvidence');
      expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not overwrite an unrelated worksheet that shares a deterministic KPI title', async () => {
    const key = 'a'.repeat(64);
    const existingWorkbook = CALC_BASE_XML.replace(
      '</worksheets>',
      "<worksheet name='Sales by Region'><table /></worksheet></worksheets>",
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [existingWorkbook],
    });
    vi.mocked(classifyWorksheetReplaceTarget).mockImplementation((_xml, name) =>
      name === 'Sales by Region' ? 'replaceable' : 'not-found',
    );
    vi.mocked(workbookHasSheetNamed).mockImplementation((_xml, name) => name === 'Sales by Region');
    vi.mocked(buildInjectedWorkbookXml).mockImplementation(({ title }) => ({
      ok: true,
      xml: existingWorkbook.replace(
        '</worksheets>',
        `<worksheet name='${title}'><table /></worksheet></worksheets>`,
      ),
    }));

    const result = await getToolResult({
      session: '1',
      ask: 'Sales by Region',
      auto_apply: true,
      skip_validation: true,
      proposal: {
        ...sampleProposal,
        template_parameters: { __TABLEAU_AGENT_IDEMPOTENCY_KEY__: key },
      },
      allowSkipValidation: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).sheet_name).toBe('Sales by Region (2)');
    const appliedXml = applyWorkbookDocument.mock.calls[0]?.[0] as string;
    expect(appliedXml).toMatch(/worksheet name=["']Sales by Region["']/);
    expect(appliedXml).toMatch(/worksheet\b[^>]*name=["']Sales by Region \(2\)["']/);
    expect(appliedXml).toMatch(new RegExp(`user:tableau-agent-idempotency-key=["']${key}["']`));
  });

  it('returns a matching deterministic worksheet without applying after Desktop strips its identity stamp', async () => {
    const key = 'c'.repeat(64);
    const existingWorksheet =
      "<worksheet name='Sales by Region'><table><view>" +
      "<datasource-dependencies datasource='Orders'>" +
      "<column datatype='string' name='[Region]' role='dimension' type='nominal' />" +
      "<column datatype='real' name='[Sales]' role='measure' type='quantitative' />" +
      '</datasource-dependencies></view></table></worksheet>';
    const existingWorkbook = CALC_BASE_XML.replace(
      "<worksheet name='Sheet 1' />",
      existingWorksheet,
    );
    const { getExecutor } = setupAutoApplyMocks({ workbookReads: [existingWorkbook] });
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('in-dashboard');
    vi.mocked(workbookHasSheetNamed).mockImplementation((_xml, name) => name === 'Sales by Region');
    vi.mocked(buildInjectedWorkbookXml).mockImplementation(({ title }) => ({
      ok: true,
      xml: existingWorkbook.replace(
        existingWorksheet,
        `<worksheet name='${title}'><table /></worksheet>`,
      ),
    }));

    const result = await getToolResult({
      session: '1',
      ask: 'Sales by Region',
      auto_apply: true,
      skip_validation: true,
      proposal: {
        ...sampleProposal,
        template_parameters: { __TABLEAU_AGENT_IDEMPOTENCY_KEY__: key },
      },
      allowSkipValidation: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      applied: false,
      reused: true,
      sheet_name: 'Sales by Region',
    });
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
  });

  it('reuses the hidden deterministic identity while keeping the visible title clean', async () => {
    const key = 'b'.repeat(64);
    const existingWorkbook = ensureUserNamespace(
      CALC_BASE_XML.replace(
        "<worksheet name='Sheet 1' />",
        `<worksheet name='Sales by Region' user:tableau-agent-idempotency-key='${key}'><table /></worksheet>`,
      ),
    );
    const { getExecutor } = setupAutoApplyMocks({ workbookReads: [existingWorkbook] });
    vi.mocked(classifyWorksheetReplaceTarget).mockImplementation((_xml, name) =>
      name === 'Sales by Region' ? 'replaceable' : 'not-found',
    );
    vi.mocked(workbookHasSheetNamed).mockImplementation((_xml, name) => name === 'Sales by Region');
    vi.mocked(buildInjectedWorkbookXml).mockImplementation(({ title }) => ({
      ok: true,
      xml: existingWorkbook.replace(
        /<worksheet name='Sales by Region'[^>]*><table \/><\/worksheet>/,
        `<worksheet name='${title}'><table /></worksheet>`,
      ),
    }));

    const result = await getToolResult({
      session: '1',
      ask: 'Sales by Region',
      auto_apply: true,
      skip_validation: true,
      proposal: {
        ...sampleProposal,
        template_parameters: { __TABLEAU_AGENT_IDEMPOTENCY_KEY__: key },
      },
      allowSkipValidation: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      applied: false,
      reused: true,
      sheet_name: 'Sales by Region',
    });
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
  });

  describe.each([
    { identity: 'stamped', stamped: true },
    { identity: 'stamp-stripped', stamped: false },
  ])('$identity deterministic worksheet with a pending calc', ({ stamped }) => {
    const marginProposal: BindingProposal & { confidence: number } = {
      ...sampleProposal,
      bindings: [
        { slot_id: 'cat', field: 'Region' },
        { slot_id: 'val', field: 'Margin' },
      ],
    };
    const marginBoundResult: BinderResult = {
      ...boundResult,
      args: {
        ...boundResult.args,
        field_mapping: {
          cat: '[Region]',
          val: '[Superstore].[usr:Calculation_1700000000000:qk]',
        },
      },
    };

    function existingMarginWorkbook(
      key: string,
      dashboardMember = false,
    ): {
      workbookXml: string;
      worksheetXml: string;
    } {
      const worksheetXml =
        `<worksheet name='Sales by Region'${
          stamped ? ` user:tableau-agent-idempotency-key='${key}'` : ''
        }><table><view><datasource-dependencies datasource='Superstore'>` +
        "<column caption='Region' datatype='string' name='[Region]' role='dimension' type='nominal' />" +
        "<column caption='Margin' datatype='real' name='[Calculation_1699999999999]' role='measure' type='quantitative' />" +
        '</datasource-dependencies></view>' +
        '<rows>[Superstore].[usr:Calculation_1699999999999:qk]</rows>' +
        "</table><simple-id uuid='sheet-sales-by-region' /></worksheet>";
      let workbookXml = ensureUserNamespace(
        CALC_BASE_XML.replace(
          "<column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
          "<column caption='Region' datatype='string' name='[Region]' role='dimension' type='nominal' />" +
            "<column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
        ).replace("<worksheet name='Sheet 1' />", worksheetXml),
      );
      if (dashboardMember) {
        workbookXml = workbookXml.replace(
          '</workbook>',
          "<dashboards><dashboard name='Overview'><zones><zone name='Sales by Region' /></zones></dashboard></dashboards></workbook>",
        );
      }
      return { workbookXml, worksheetXml };
    }

    it('applies the pending Margin calc and repaired worksheet when replacement is safe', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      const key = (stamped ? 'd' : 'e').repeat(64);
      const { workbookXml, worksheetXml } = existingMarginWorkbook(key);
      const { applyWorkbookDocument, getWorksheetDiagnostics, getExecutor } = setupAutoApplyMocks({
        bind: marginBoundResult,
        workbookReads: [workbookXml],
      });
      vi.mocked(classifyWorksheetReplaceTarget).mockImplementation((_xml, name) =>
        name === 'Sales by Region' ? 'replaceable' : 'not-found',
      );
      vi.mocked(workbookHasSheetNamed).mockImplementation(
        (_xml, name) => name === 'Sales by Region',
      );
      vi.mocked(buildInjectedWorkbookXml).mockImplementation(({ workbookXml, title }) => ({
        ok: true,
        xml: workbookXml.replace(
          worksheetXml,
          `<worksheet name='${title}'><table><view>` +
            "<datasource-dependencies datasource='Superstore'>" +
            "<column caption='Region' datatype='string' name='[Region]' role='dimension' type='nominal' />" +
            "<column caption='Margin' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative' />" +
            "<column-instance column='[Calculation_1700000000000]' derivation='User' name='[usr:Calculation_1700000000000:qk]' pivot='key' type='quantitative' />" +
            '</datasource-dependencies></view>' +
            '<rows>[Superstore].[usr:Calculation_1700000000000:qk]</rows>' +
            "</table><simple-id uuid='sheet-sales-by-region' /></worksheet>",
        ),
      }));

      const result = await getToolResult({
        session: '1',
        ask: 'Sales by Region',
        proposal: {
          ...marginProposal,
          template_parameters: { __TABLEAU_AGENT_IDEMPOTENCY_KEY__: key },
        },
        calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
        auto_apply: true,
        skip_validation: true,
        allowSkipValidation: true,
        getExecutor,
      });

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        applied: true,
        authored_calcs: ['Margin'],
        sheet_name: 'Sales by Region',
        verification: { ok: true, status: 'passed' },
      });
      expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
      const appliedXml = applyWorkbookDocument.mock.calls[0]?.[0] as string;
      expect(appliedXml).toMatch(
        /<column\b(?=[^>]*caption="Margin")(?=[^>]*name="\[Calculation_1700000000000\]")[^>]*>/,
      );
      expect(appliedXml).toContain('<rows>[Superstore].[usr:Calculation_1700000000000:qk]</rows>');
      expect(appliedXml).not.toContain('Calculation_1699999999999');
      expect(getWorksheetDiagnostics).toHaveBeenCalledOnce();
      expect(getWorksheetDiagnostics).toHaveBeenCalledWith(
        'sheet-sales-by-region',
        expect.any(AbortSignal),
        'inst-test',
      );
      expect(buildInjectedWorkbookXml).toHaveBeenCalledWith(
        expect.objectContaining({
          workbookXml: expect.stringContaining(CALC_COLUMN_XML),
          title: 'Sales by Region',
          fieldMapping: expect.objectContaining({
            val: '[Superstore].[usr:Calculation_1700000000000:qk]',
          }),
        }),
      );
    });

    it('refuses to lose the pending Margin calc or rebuild a dashboard member', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      const key = (stamped ? 'f' : '0').repeat(64);
      const { workbookXml } = existingMarginWorkbook(key, true);
      const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
        bind: marginBoundResult,
        workbookReads: [workbookXml],
      });
      vi.mocked(classifyWorksheetReplaceTarget).mockImplementation((_xml, name) =>
        name === 'Sales by Region' ? 'in-dashboard' : 'not-found',
      );
      vi.mocked(workbookHasSheetNamed).mockImplementation(
        (_xml, name) => name === 'Sales by Region',
      );

      const result = await getToolResult({
        session: '1',
        ask: 'Sales by Region',
        proposal: {
          ...marginProposal,
          template_parameters: { __TABLEAU_AGENT_IDEMPOTENCY_KEY__: key },
        },
        calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
        auto_apply: true,
        skip_validation: true,
        allowSkipValidation: true,
        getExecutor,
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });
  });

  it('keeps untrusted Insights KPI calc application on the ordinary two-apply path', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const insightBoundResult: BinderResult = {
      ...boundResult,
      args: {
        ...boundResult.args,
        template_name: 'insights__kpi',
        title: 'Period change — Sales',
      },
    };
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: insightBoundResult,
      workbookReads: [CALC_BASE_XML, CALC_READBACK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'Period change — Sales',
      proposal: {
        ...sampleProposal,
        template: 'insights__kpi',
        title: 'Period change — Sales',
      },
      calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
      auto_apply: true,
      skip_validation: true,
      allowSkipValidation: false,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
  });

  it('authors inline calcs in the requested datasource of a multi-datasource workbook', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [MULTI_DATASOURCE_CALC_BASE_XML, MULTI_DATASOURCE_CALC_READBACK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Double Quantity by Region',
      datasource: 'Inventory',
      calcs: [{ caption: 'Double Quantity', formula: '[Quantity] * 2' }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(applyWorkbookDocument.mock.calls[0]?.[0]).toContain(
      `<datasource name='Inventory'><column caption='Quantity' datatype='integer' name='[Quantity]' role='measure' type='quantitative' />${INVENTORY_CALC_COLUMN_XML}</datasource>`,
    );
    expect(binderModule.bindTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ workbookXml: MULTI_DATASOURCE_CALC_READBACK_XML }),
    );
  });

  it('resolves a unique datasource caption before authoring an inline calc', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [
        CAPTIONED_MULTI_DATASOURCE_CALC_BASE_XML,
        CAPTIONED_MULTI_DATASOURCE_CALC_READBACK_XML,
      ],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Double Quantity by Region',
      datasource: 'Inventory',
      calcs: [{ caption: 'Double Quantity', formula: '[Quantity] * 2' }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).authored_calcs).toEqual(['Double Quantity']);
    const calcApply = applyWorkbookDocument.mock.calls[0]?.[0] as string;
    expect(datasourceBlock(calcApply, 'federated.inventory')).toContain(CAPTIONED_CALC_COLUMN_XML);
    expect(datasourceBlock(calcApply, 'federated.orders')).not.toContain(CAPTIONED_CALC_COLUMN_XML);
    expect(calcApply).toContain("name='textscan.inventory'");
    expect(binderModule.bindTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ workbookXml: CAPTIONED_MULTI_DATASOURCE_CALC_READBACK_XML }),
    );
  });

  it('returns an actionable error when the requested calc datasource is absent', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [MULTI_DATASOURCE_CALC_BASE_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Double Quantity by Region',
      datasource: 'Missing Datasource',
      calcs: [{ caption: 'Double Quantity', formula: '[Quantity] * 2' }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      'datasource "Missing Datasource" not found or ambiguous in the workbook',
    );
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
  });

  it('resolves loose calc references and percent-formats a ratio in the same bind call', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const baseXml = CALC_BASE_XML.replace(
      "<column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
      [
        "<column caption='Sales' datatype='real' name='[sales_amount]' role='measure' type='quantitative' />",
        "<column caption='Gross Profit' datatype='real' name='[gross_profit]' role='measure' type='quantitative' />",
      ].join(''),
    );
    const calcXml =
      "<column caption='Gross Margin %' datatype='real' default-format='p0%' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='SUM([gross_profit]) / SUM([sales_amount])' /></column>";
    const readbackXml = baseXml.replace('</datasource>', `${calcXml}</datasource>`);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [baseXml, readbackXml],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'Show me gross margin %.',
      calcs: [
        {
          caption: 'Gross Margin %',
          formula: 'SUM([gross profit]) / SUM([Sales])',
        },
      ],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
    expect(applyWorkbookDocument.mock.calls[0]?.[0]).toContain(calcXml);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ workbookXml: readbackXml }),
    );
  });

  it('rejects an ambiguous loose calc reference with at most three candidates', async () => {
    const baseXml = CALC_BASE_XML.replace(
      '</datasource>',
      [
        "<column caption='Profit' datatype='real' name='[Profit]' role='measure' type='quantitative' />",
        "<column caption='Amount' datatype='real' name='[Amount]' role='measure' type='quantitative' />",
        "<column caption='Revenue Amount' datatype='real' name='[Revenue Amount]' role='measure' type='quantitative' />",
        "<column caption='Net Sales' datatype='real' name='[Net Sales]' role='measure' type='quantitative' />",
        '</datasource>',
      ].join(''),
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [baseXml],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'Show me gross margin %.',
      calcs: [{ caption: 'Gross Margin %', formula: '[Profit] / [Revenue]' }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      'field reference [Revenue] is ambiguous <one of: Sales, Amount, Revenue Amount>',
    );
    expect(result.content[0].text).not.toContain('Net Sales');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
  });

  it('keeps bracketed text inside quoted calc string literals untouched', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const formula = 'IF \'[Revenue]\' = "[Revenue]" THEN [Sales] END';
    const calcXml =
      "<column caption='Literal Brackets' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='IF &apos;[Revenue]&apos; = &quot;[Revenue]&quot; THEN [Sales] END' /></column>";
    const readbackXml = CALC_BASE_XML.replace('</datasource>', `${calcXml}</datasource>`);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [CALC_BASE_XML, readbackXml],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Literal Brackets',
      calcs: [{ caption: 'Literal Brackets', formula }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(applyWorkbookDocument.mock.calls[0]?.[0]).toContain(calcXml);
  });

  it('resolves a loose calc field reference containing an escaped closing bracket', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const baseXml = CALC_BASE_XML.replace(
      "<column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
      "<column caption='Rate] Value' datatype='real' name='[rate_value]' role='measure' type='quantitative' />",
    );
    const calcXml =
      "<column caption='Escaped Bracket Calc' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='SUM([rate_value])' /></column>";
    const readbackXml = baseXml.replace('</datasource>', `${calcXml}</datasource>`);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [baseXml, readbackXml],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Escaped Bracket Calc',
      calcs: [{ caption: 'Escaped Bracket Calc', formula: 'SUM([Rate]] Value])' }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(applyWorkbookDocument.mock.calls[0]?.[0]).toContain(calcXml);
    expect(applyWorkbookDocument.mock.calls[0]?.[0]).not.toContain('SUM([Rate]');
  });

  it('percent-formats only dividing calcs whose own caption is percent-like', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const percentCalcXml =
      "<column caption='Return %' datatype='real' default-format='p0%' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[Sales] / 100' /></column>";
    const averageCalcXml =
      "<column caption='Average Order Value' datatype='real' name='[Calculation_1700000000001]' role='measure' type='quantitative'><calculation class='tableau' formula='[Sales] / 2' /></column>";
    const readbackXml = CALC_BASE_XML.replace(
      '</datasource>',
      `${percentCalcXml}${averageCalcXml}</datasource>`,
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [CALC_BASE_XML, readbackXml],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'return % and average order value',
      calcs: [
        { caption: 'Return %', formula: '[Sales] / 100' },
        { caption: 'Average Order Value', formula: '[Sales] / 2' },
      ],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(applyWorkbookDocument.mock.calls[0]?.[0]).toContain(percentCalcXml);
    expect(applyWorkbookDocument.mock.calls[0]?.[0]).toContain(averageCalcXml);
  });

  it('rejects invalid inline calcs before any document load or bind', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      workbookReads: [CALC_BASE_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Margin by Region',
      calcs: [{ caption: 'Margin', formula: '   ' }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('calc "Margin": formula empty');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
  });

  it('auto_apply=true leaves a contested-revenue ranking proposal unchanged', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks({
      bind: contestedRevenueProposeResult,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'Show me our top customers.',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('propose');
    expect(body.applied).toBeUndefined();
    expect(body.llm_input).not.toHaveProperty('recommended');
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('auto_apply=true leaves a non-ranking proposal unchanged', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks({ bind: proposeResult });

    const result = await getToolResult({
      session: '1',
      ask: 'something weird',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('propose');
    expect(body.applied).toBeUndefined();
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(1);
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('reports authored calcs when the subsequent bind proposes', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: proposeResult,
      workbookReads: [CALC_BASE_XML, CALC_READBACK_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'something weird with Margin',
      calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('propose');
    expect(body.authored_calcs).toEqual(['Margin']);
    expect(body.guidance).toContain('Calcs authored: Margin. Bind outcome: propose.');
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
  });

  it('auto_apply=true leaves an escalate outcome unchanged (no apply)', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks({ bind: escalateResult });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Revenue by Region',
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('escalate');
    expect(body.applied).toBeUndefined();
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('auto_apply=true does NOT apply when the chosen manifest is not fast_path_eligible', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks({ fastPathEligible: false });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBeUndefined();
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('runs preflight validation BEFORE dispatching the apply (validated path)', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks();

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(validationRegistry.runValidation).toHaveBeenCalledTimes(2);
    expect(validationRegistry.runValidation).toHaveBeenCalledWith('<workbook/>', 'workbook');
    expect(validationRegistry.runValidation).toHaveBeenCalledWith(XML, 'workbook');
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    const validationOrder = vi.mocked(validationRegistry.runValidation).mock.invocationCallOrder[0];
    const dispatchOrder = applyWorkbookDocument.mock.invocationCallOrder[0];
    expect(validationOrder).toBeLessThan(dispatchOrder);
  });

  it('World Cup workbook repro: auto_apply ignores telemetry-only Parameter 1/Parameter 2 findings', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks();
    vi.mocked(validationRegistry.runValidation).mockReturnValue({
      valid: false,
      issues: [
        {
          ruleId: 'calc-field-names',
          severity: 'warning',
          message:
            'Non-standard internal name detected (telemetry only): [Parameter 1]. If this field works correctly in Tableau, this warning can be ignored.',
        },
        {
          ruleId: 'calc-field-names',
          severity: 'warning',
          message:
            'Non-standard internal name detected (telemetry only): [Parameter 2]. If this field works correctly in Tableau, this warning can be ignored.',
        },
      ],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'Bar chart of countries by Points, sorted descending',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.guidance).not.toContain('preflight validation failed');
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });
});

describe('bindTemplateTool auto_apply graceful fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
  });

  it('inject failure returns the bound args intact with applied:false + apply_error', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks({
      inject: { ok: false, issues: ['not well-formed'] },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(false);
    expect(body.apply_error).toContain('inject failed');
    expect(body.apply_error).toContain('not well-formed');
    // The bind is never lost, but recovery must reacquire raw field refs before rebuilding.
    expect(body.args).toEqual(boundResult.status === 'bound' ? boundResult.args : undefined);
    // Recovery treats the escaped binder args as evidence only: inspect live state and
    // reacquire raw refs before constructing a fresh guarded artifact.
    expect(String(body.guidance)).toContain('inspect live worksheet state');
    expect(String(body.guidance)).toContain('list-available-fields');
    expect(String(body.guidance)).toContain('RAW column_ref');
    expect(String(body.guidance)).not.toContain('returned args');
    expect(String(body.guidance)).not.toContain('inject-template');
    // Apply is not attempted once inject fails.
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('apply failure returns the bound args intact with applied:false + apply_error', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      dispatch: Err({ type: 'command-timed-out', error: 'Timeout' }),
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(false);
    expect(body.apply_error).toContain('apply failed');
    expect(body.args).toEqual(boundResult.status === 'bound' ? boundResult.args : undefined);
  });

  it.each([
    {
      label: 'invalid XML',
      error: { type: 'invalid-xml' } satisfies LoadWorkbookXmlError,
      description: 'invalid workbook content',
      retrySafe: true,
    },
    {
      label: 'validation failure',
      error: {
        type: 'validation-failed',
        issues: [{ ruleId: 'test-rule', severity: 'error', message: 'bad field reference' }],
      } satisfies LoadWorkbookXmlError,
      description: 'preflight validation failed: bad field reference',
      retrySafe: true,
    },
    {
      label: 'workbook drift',
      error: { type: 'workbook-drift' } satisfies LoadWorkbookXmlError,
      description: 'The workbook changed before the authoring write.',
      retrySafe: true,
    },
    {
      label: 'Desktop load rejection',
      error: {
        type: 'load-rejected',
        message: 'Qualified Name Parse Error',
      } satisfies LoadWorkbookXmlError,
      description: 'Tableau rejected the load: Qualified Name Parse Error',
      retrySafe: false,
    },
  ])(
    'reports $label with its dispatch-aware retry disposition',
    async ({ error, description, retrySafe }) => {
      const { getExecutor } = setupAutoApplyMocks();

      vi.mocked(loadWorkbookXmlModule.loadWorkbookXml).mockImplementationOnce(async () =>
        Err({ type: 'load-workbook-xml-error' as const, error }),
      );
      const result = await getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        getExecutor,
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        applied: false,
        apply_error: `apply failed: ${description}`,
        retry_safe: retrySafe,
      });
    },
  );

  it('preflight validation failure aborts the apply and falls back (no dispatch)', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks({ validationValid: false });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(false);
    expect(body.apply_error).toContain('preflight validation failed');
    // Preflight gates the dispatch — the invalid XML is never sent.
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('blocks a third bind after a pre-dispatch Call-2 apply failure', async () => {
    const { getExecutor } = setupAutoApplyMocks({ bind: boundViaProposalResult });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundViaProposalResult)
      .mockResolvedValueOnce(boundViaProposalResult);
    vi.mocked(buildInjectedWorkbookXml).mockReturnValueOnce({
      ok: false,
      issues: ['broken fragment'],
    });
    const ask = 'bar chart of Revenue by Region';

    await getToolResult({ session: '1', ask, auto_apply: true, getExecutor });
    const failed = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });
    const admittedRetry = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposalTitleOnlyChange,
      auto_apply: true,
      getExecutor,
    });
    const blockedRepeat = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(failed.isError).toBe(true);
    expect(admittedRetry.isError).toBe(true);
    invariant(admittedRetry.content[0].type === 'text');
    expect(JSON.parse(admittedRetry.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    invariant(blockedRepeat.content[0].type === 'text');
    expect(JSON.parse(blockedRepeat.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(3);
    expect(buildInjectedWorkbookXml).toHaveBeenCalledTimes(1);
  });

  it('blocks a third bind after workbook drift prevents Call-2 dispatch', async () => {
    const { applyWorkbookDocument, getWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
    });
    getWorkbookDocument.mockResolvedValue(
      Ok({
        xml: '<workbook changed="true"/>',
        applicationVersion: undefined,
        xsdPayloadVersion: undefined,
      }),
    );
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundViaProposalResult)
      .mockResolvedValueOnce(boundViaProposalResult);
    const ask = 'bar chart of Revenue by Region';

    await getToolResult({ session: '1', ask, auto_apply: true, getExecutor });
    const drifted = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });
    const admittedRetry = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposalTitleOnlyChange,
      auto_apply: true,
      getExecutor,
    });
    const blockedRepeat = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });

    expect(drifted.isError).toBe(true);
    invariant(drifted.content[0].type === 'text');
    expect(JSON.parse(drifted.content[0].text).apply_error).toContain(
      'The workbook changed before the authoring write.',
    );
    expect(admittedRetry.isError).toBe(true);
    invariant(admittedRetry.content[0].type === 'text');
    expect(JSON.parse(admittedRetry.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    invariant(blockedRepeat.content[0].type === 'text');
    expect(JSON.parse(blockedRepeat.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
    expect(buildInjectedWorkbookXml).toHaveBeenCalledTimes(1);
  });

  it('does not admit a same-signature retry after post-dispatch timeout', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundViaProposalResult,
      dispatch: Err({ type: 'command-timed-out', error: 'Timeout' }),
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(proposeResult)
      .mockResolvedValueOnce(boundViaProposalResult);
    const ask = 'bar chart of Revenue by Region';

    await getToolResult({ session: '1', ask, auto_apply: true, getExecutor });
    const failed = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposal,
      auto_apply: true,
      getExecutor,
    });
    const blockedRetry = await getToolResult({
      session: '1',
      ask,
      proposal: sampleProposalTitleOnlyChange,
      auto_apply: true,
      getExecutor,
    });

    expect(failed.isError).toBe(true);
    invariant(blockedRetry.content[0].type === 'text');
    expect(JSON.parse(blockedRetry.content[0].text)).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    // 3 = two user-visible calls plus the context-measure dry re-classify on the
    // bound Call-2 proposal (no-op: the base mock is already bound).
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(3);
  });
});

describe('bindTemplateTool session-default-when-unique', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
  });

  function mockInstances(pids: number[]): void {
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue(
      pids.map(
        (pid) => ({ pid }) as ReturnType<typeof externalDiscovery.discoverInstances>[number],
      ),
    );
  }

  it('resolves the session automatically when exactly one Desktop instance is running', async () => {
    mockInstances([4242]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);

    const result = await getToolResult({ ask: 'bar chart of Sales by Region', getExecutor });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).status).toBe('bound');
    // The single instance's pid becomes the resolved session.
    expect(getExecutor).toHaveBeenCalledWith('4242');
  });

  it('fails closed listing instances when 2+ Desktop instances are running', async () => {
    mockInstances([11, 22]);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);

    const result = await getToolResult({ ask: 'bar chart of Sales by Region', getExecutor });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Multiple Tableau Desktop instances are running');
    expect(result.content[0].text).toContain('11, 22');
    // Fail closed: never guess, never touch the workbook.
    expect(getExecutor).not.toHaveBeenCalled();
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
  });

  it('fails closed when no Desktop instance is running', async () => {
    mockInstances([]);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);

    const result = await getToolResult({ ask: 'bar chart of Sales by Region', getExecutor });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(new NoDesktopInstancesFoundError().message);
    expect(getExecutor).not.toHaveBeenCalled();
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
  });

  it('targets an explicit session that is one of the running instances', async () => {
    mockInstances([11, 22]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);

    const result = await getToolResult({
      session: '22',
      ask: 'bar chart of Sales by Region',
      getExecutor,
    });

    expect(result.isError).toBe(false);
    expect(getExecutor).toHaveBeenCalledWith('22');
  });

  it('rejects an explicit session that is not a running instance, naming the running pids', async () => {
    mockInstances([11, 22]);
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);

    const result = await getToolResult({
      session: '7',
      ask: 'bar chart of Sales by Region',
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('7');
    expect(result.content[0].text).toContain('list-instances');
    expect(getExecutor).not.toHaveBeenCalled();
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
  });
});

describe('bindTemplateTool auto_apply target_worksheet (stray-sheet class)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
  });

  it('applies onto the named existing sheet and navigates to it', async () => {
    const targetWorkbookXml = INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW.replace(
      /Sales by Region/g,
      'se-eval-scratch',
    );
    const { goToSheet, applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: targetWorkbookXml },
    });
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      target_worksheet: 'se-eval-scratch',
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.sheet_name).toBe('se-eval-scratch');
    expect(vi.mocked(buildInjectedWorkbookXml)).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'se-eval-scratch' }),
    );
    expect(vi.mocked(classifyWorksheetReplaceTarget)).toHaveBeenCalledWith(XML, 'se-eval-scratch');
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    // Naming a target sheet used to suppress navigation. It no longer does: the apply posts
    // the whole document, which moves the view on its own, so the sheet the call rewrote is
    // the sheet the user must land on.
    expect(goToSheet).toHaveBeenCalledWith(sheetIdFor('se-eval-scratch'), expect.any(AbortSignal));
  });

  it('resolves a target passed by id to its live name for the classify gate and the title', async () => {
    const targetWorkbookXml = INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW.replace(
      /Sales by Region/g,
      'se-eval-scratch',
    );
    const liveWorkbookXml =
      "<?xml version='1.0' encoding='utf-8'?><workbook><worksheets>" +
      "<worksheet name='se-eval-scratch'><table /><simple-id uuid='sheet-guid-1' /></worksheet>" +
      '</worksheets></workbook>';
    const { getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: targetWorkbookXml },
      workbookReads: [liveWorkbookXml],
    });
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      target_worksheet: 'sheet-guid-1',
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const resolved = JSON.parse(result.content[0].text);
    expect(resolved.applied).toBe(true);
    expect(resolved.sheet_name).toBe('se-eval-scratch');
    expect(vi.mocked(classifyWorksheetReplaceTarget)).toHaveBeenCalledWith(
      liveWorkbookXml,
      'se-eval-scratch',
    );
    expect(vi.mocked(buildInjectedWorkbookXml)).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'se-eval-scratch' }),
    );
  });

  it('unknown target fails closed BEFORE the bind even runs', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks();
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('not-found');

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      target_worksheet: 'No Such Sheet',
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('target_worksheet "No Such Sheet" not found');
    expect(result.content[0].text).toContain('get-sheets');
    expect(vi.mocked(binderModule.bindTemplate)).not.toHaveBeenCalled();
    expect(vi.mocked(buildInjectedWorkbookXml)).not.toHaveBeenCalled();
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('dashboard-member target is refused: in-place replace would corrupt the dashboard', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks();
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('in-dashboard');

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      target_worksheet: 'Dash Member',
      getExecutor,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('dashboard member sheet');
    expect(vi.mocked(binderModule.bindTemplate)).not.toHaveBeenCalled();
    expect(vi.mocked(buildInjectedWorkbookXml)).not.toHaveBeenCalled();
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('manual mode (no auto_apply): bound args echo carries the target title so the manual chain lands on it', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      target_worksheet: 'se-eval-scratch',
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('bound');
    expect(body.args.title).toBe('se-eval-scratch');
  });

  it('no target_worksheet: behavior unchanged, inject titled from the bound args', async () => {
    const { getExecutor } = setupAutoApplyMocks();

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.sheet_name).toBe('Sales by Region');
    expect(vi.mocked(classifyWorksheetReplaceTarget)).toHaveBeenCalledWith(XML, 'Sales by Region');
  });

  it('chooses a collision-free title when an omitted target already belongs to a dashboard', async () => {
    const { getExecutor } = setupAutoApplyMocks();
    vi.mocked(classifyWorksheetReplaceTarget).mockImplementation((_xml, name) =>
      name === 'Sales by Region' ? 'in-dashboard' : 'not-found',
    );

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.applied).toBe(true);
    expect(body.sheet_name).toBe('Sales by Region (2)');
    expect(vi.mocked(buildInjectedWorkbookXml)).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Sales by Region (2)' }),
    );
  });

  it('skips suffixed titles already owned by a dashboard or story', async () => {
    const { getExecutor } = setupAutoApplyMocks();
    vi.mocked(classifyWorksheetReplaceTarget).mockImplementation((_xml, name) =>
      name === 'Sales by Region' ? 'in-dashboard' : 'not-found',
    );
    vi.mocked(workbookHasSheetNamed).mockImplementation(
      (_xml, name) => name === 'Sales by Region (2)',
    );

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.sheet_name).toBe('Sales by Region (3)');
    expect(vi.mocked(buildInjectedWorkbookXml)).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Sales by Region (3)' }),
    );
  });

  it('chooses a new title when a dashboard or story owns the requested title', async () => {
    const { getExecutor } = setupAutoApplyMocks();
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('not-found');
    vi.mocked(workbookHasSheetNamed).mockImplementation((_xml, name) => name === 'Sales by Region');

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).sheet_name).toBe('Sales by Region (2)');
  });
});

describe('bindTemplateTool route-state recording', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    sessionRouteState.clear();
    vi.mocked(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).mockImplementation(
      mockedRuntimeCatalog,
    );
  });

  it('records classification and final bind outcome without gating later tools', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: false,
    });

    expect(result.isError).toBe(false);
    const state = sessionRouteState.get('1');
    expect(state?.current_ask).toMatchObject({
      ask: normalizeAskForMatch('bar chart of Sales by Region'),
      route: 'bind-first',
      shape: 'bind-first-template',
      template: 'ranking-ordered-bar',
      last_outcome: 'bound',
    });
    expect(typeof state?.current_ask?.ts).toBe('string');
  });

  it('does not leak route-state recording into the returned CallToolResult', async () => {
    const { goToSheet, getExecutor } = setupAutoApplyMocks();

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: false,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body).toEqual({
      status: 'bound',
      used_llm: false,
      args: boundResult.args,
      guidance: NOT_APPLIED_GUIDANCE,
    });
    expect(body.current_ask).toBeUndefined();
    expect(body.next_route).toBeUndefined();
    expect(buildInjectedWorkbookXml).not.toHaveBeenCalled();
    expect(goToSheet).not.toHaveBeenCalled();
  });

  it('a THROWN bind clears the pending ask so the gate cannot read "no bind attempt yet"', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockRejectedValue(new Error('binder exploded'));

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: false,
    });

    // The error path is unchanged (the tool reports the failure)...
    expect(result.isError).toBe(true);
    // ...and the classification recorded BEFORE the throw is gone: a bind WAS attempted,
    // so a pending "no bind attempt yet" record would let the scratch gate deflect a
    // second time for an ask the agent already tried.
    expect(sessionRouteState.get('1')?.current_ask).toBeUndefined();
  });

  it('a classification fault on a NEW ask clears a stale pending ask (no cross-ask leak)', async () => {
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(XML));
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(boundResult);

    // Seed pending ask A (never concluded).
    sessionRouteState.recordAskClassification('1', {
      ask: normalizeAskForMatch('ask A that is still pending'),
      route: 'bind-first',
      shape: 'bind-first-template',
      template: 'ranking-ordered-bar',
    });
    // Make classification throw for ask B (the route layer faulting mid-classification).
    vi.spyOn(routeSpecModule, 'classifyAskRoute').mockImplementation(() => {
      throw new TypeError('keywords is not iterable');
    });

    const result = await getToolResult({
      session: '1',
      ask: 'completely different ask B',
      auto_apply: false,
    });

    // Bind B still succeeds (fail-open)...
    expect(result.isError).toBe(false);
    // ...and pending ask A did NOT survive to mislead the scratch gate about ask B's turn.
    expect(sessionRouteState.get('1')?.current_ask).toBeUndefined();
  });
});

function appliedXml(applyWorkbookDocument: ReturnType<typeof vi.fn>): string {
  return appliedXmlAt(applyWorkbookDocument, 0);
}

function appliedXmlAt(applyWorkbookDocument: ReturnType<typeof vi.fn>, index: number): string {
  const [xml] = applyWorkbookDocument.mock.calls[index] ?? [];
  invariant(typeof xml === 'string');
  return xml;
}

// ── Duplicate-sheet reuse: the re-bind loop ───────────────────────────────────
// Measured on the full LangSmith census: 55.1% of production traces that call
// bind-template call it more than once, and across 105 consecutive pairs the target
// sheet differs in 3. The agent re-states ONE chart in new words rather than building
// different sheets — and because the binder titles a Call-1 sheet with the ask text
// itself, each rewording used to land as a duplicate sheet under a paraphrased name.
describe('bindTemplateTool duplicate-sheet reuse', () => {
  // Verbatim rewordings from eval trace 1010e827 (one MAU chart, six rewordings).
  const REWORDED_TITLES = [
    'line chart of monthly active users (mau) over the last 12 months, month on the x-axis',
    'line chart showing mau by month, one point per month value',
    'mau by month, ordered chronologically',
  ];

  function bindReturning(bind: BinderResult): void {
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(bind);
  }

  function retitled(title: string): BinderResult {
    invariant(boundResult.status === 'bound');
    return { ...boundResult, args: { ...boundResult.args, title } };
  }

  function body(result: CallToolResult): Record<string, unknown> {
    invariant(result.content[0].type === 'text');
    return JSON.parse(result.content[0].text);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');
  });

  it("reports Desktop's apply warnings, is not done, and still remembers the applied sheet", async () => {
    const warning = { code: 'node-dropped', message: 'Dropped an unknown <foo> node' };
    const { getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
      dispatch: Ok({
        command_id: 'cmd-1',
        status: 'completed',
        submitted_at: '',
        result: {},
        warnings: [warning],
      }),
    });
    const ask = 'bar chart of Sales by Region';

    const firstResult = await getToolResult({ session: '1', ask, auto_apply: true, getExecutor });
    const first = body(firstResult);

    expect(first.applied).toBe(true);
    expect(first.desktop_warnings).toEqual([warning]);
    expect(first.guidance).toContain('node-dropped: Dropped an unknown <foo> node');
    expect(first.guidance).not.toContain('no further tool calls');
    expect(first.guidance).not.toContain('waterfall');
    expect(firstResult.structuredContent?.nextAction).toMatchObject({ kind: 'prefill' });
    expect(firstResult.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });

    // A reworded ask collapses onto the remembered sheet: the warned apply was still recorded.
    const reworded = body(
      await getToolResult({
        session: '1',
        ask: 'Sales by Region as a bar chart',
        auto_apply: true,
        getExecutor,
      }),
    );
    expect(reworded.reused).toBe(true);
  });

  it('omits desktop_warnings when Desktop returned none', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
    });

    const first = body(
      await getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        getExecutor,
      }),
    );

    expect(first.applied).toBe(true);
    expect(first).not.toHaveProperty('desktop_warnings');
  });

  it('a repeated ask reuses the sheet, then its guided target rebuild applies', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
    });
    const ask = 'bar chart of Sales by Region';

    const first = body(
      await getToolResult({
        session: '1',
        ask,
        auto_apply: true,
        getExecutor,
      }),
    );
    expect(first.applied).toBe(true);
    expect(first.sheet_name).toBe('Sales by Region');

    // The same ask is deduplicated and guides the caller to rebuild the remembered sheet.
    const secondResult = await getToolResult({
      session: '1',
      ask,
      auto_apply: true,
      getExecutor,
    });
    const second = body(secondResult);

    expect(second.reused).toBe(true);
    expect(second.applied).toBe(false);
    expect(second.sheet_name).toBe('Sales by Region');
    expect(second.guidance).toContain('still present by name');
    expect(second.guidance).toContain('target_worksheet');
    expect(second.guidance).not.toContain('no further tool calls needed');
    expect(
      (secondResult.structuredContent as { nextAction: { kind: string; label: string } })
        .nextAction,
    ).toMatchObject({ kind: 'prefill', label: expect.stringContaining('Rebuild') });

    const thirdResult = await getToolResult({
      session: '1',
      ask,
      auto_apply: true,
      target_worksheet: 'Sales by Region',
      getExecutor,
    });
    const third = body(thirdResult);

    expect(thirdResult.content[0]).not.toMatchObject({
      type: 'text',
      text: expect.stringContaining('Blocked:'),
    });
    expect(third.applied).toBe(true);
    expect(third.reused).toBeUndefined();
    expect(buildInjectedWorkbookXml).toHaveBeenCalledTimes(2);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
    expect(sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask))).toBeUndefined();
  });

  it('eventually blocks repeated bare same-ask calls after a reuse hit', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
    });
    const ask = 'bar chart of Sales by Region';

    await getToolResult({ session: '1', ask, auto_apply: true, getExecutor });
    const reused = body(await getToolResult({ session: '1', ask, auto_apply: true, getExecutor }));
    const firstBareResubmit = body(
      await getToolResult({ session: '1', ask, auto_apply: true, getExecutor }),
    );
    const terminal = body(
      await getToolResult({ session: '1', ask, auto_apply: true, getExecutor }),
    );

    expect(reused.reused).toBe(true);
    expect(firstBareResubmit).toMatchObject({
      status: 'blocked',
      reason: 'awaiting_proposal',
    });
    expect(terminal).toMatchObject({
      status: 'blocked',
      reason: 'fallback_required',
    });
    expect(terminal.guidance).toContain('list-templates');
    expect(terminal.guidance).not.toContain('build-and-apply-worksheet');
    expect(sessionRouteState.getBindRecovery('1', normalizeAskForMatch(ask))).toMatchObject({
      phase: 'terminal',
      consecutiveBareResubmitCount: 2,
    });
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    expect(binderModule.bindTemplate).toHaveBeenCalledTimes(2);
  });

  it('reports calc writes honestly when the sheet itself is reused', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const workbookWithAppliedSheet = CALC_BASE_XML.replace(
      '</worksheets>',
      "<worksheet name='Sales by Region'><table /><simple-id uuid='sheet-sales-by-region' /></worksheet></worksheets>",
    );
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: workbookWithAppliedSheet },
      workbookReads: [CALC_BASE_XML],
      structuralReadback: true,
    });

    await getToolResult({
      session: '1',
      ask: REWORDED_TITLES[0],
      auto_apply: true,
      getExecutor,
    });
    bindReturning(retitled(REWORDED_TITLES[1]));
    const second = body(
      await getToolResult({
        session: '1',
        ask: REWORDED_TITLES[1],
        auto_apply: true,
        calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
        getExecutor,
      }),
    );

    const reuseReceipt = second.receipt as {
      did: string[];
      didNot: string[];
      unverified: string[];
    };
    expect(second.reused).toBe(true);
    expect(second.applied).toBe(false);
    expect(second.authored_calcs).toEqual(['Margin']);
    expect(reuseReceipt.did).toContain('authored calcs: Margin');
    expect(reuseReceipt.didNot).toContain(
      'apply the chart — the remembered sheet was reused; no second copy was created',
    );
    // One sheet apply plus one calc-document write; no duplicate sheet apply.
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
  });

  it('holds across a run of rewordings — the third and fourth restatement reuse too', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
    });

    await getToolResult({ session: '1', ask: REWORDED_TITLES[0], auto_apply: true, getExecutor });
    for (const title of REWORDED_TITLES.slice(1)) {
      bindReturning(retitled(title));
      const result = body(
        await getToolResult({ session: '1', ask: title, auto_apply: true, getExecutor }),
      );
      expect(result.reused).toBe(true);
    }
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('a second bind for a DIFFERENT chart is not reused — it applies normally', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
    });

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    invariant(boundResult.status === 'bound');
    bindReturning({
      ...boundResult,
      args: {
        ...boundResult.args,
        title: 'Profit by Category',
        field_mapping: { cat: '[Category]', val: '[Profit]' },
      },
    });
    const second = body(
      await getToolResult({
        session: '1',
        ask: 'bar chart of Profit by Category',
        auto_apply: true,
        getExecutor,
      }),
    );

    expect(second.reused).toBeUndefined();
    expect(second.applied).toBe(true);
    expect(second.sheet_name).toBe('Profit by Category');
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
  });

  it('a real refinement of the same chart still applies — adding a sort is not a repeat', async () => {
    // The ranking fixture carries the rows/cols the sort and top-N splices need.
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    bindReturning(boundWithSortResult);
    const second = body(
      await getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region sorted descending',
        auto_apply: true,
        getExecutor,
      }),
    );

    expect(second.reused).toBeUndefined();
    expect(second.applied).toBe(true);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);

    // And a top-N refinement on top of that is a third distinct sheet state.
    bindReturning(boundWithSortAndTopNResult);
    const third = body(
      await getToolResult({
        session: '1',
        ask: 'top 10 regions by Sales, sorted descending',
        auto_apply: true,
        getExecutor,
      }),
    );
    expect(third.reused).toBeUndefined();
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(3);
  });

  it('an explicit target_worksheet always applies, even for byte-identical args', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
    });

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    const second = body(
      await getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        target_worksheet: 'Sales by Region',
        getExecutor,
      }),
    );

    expect(second.reused).toBeUndefined();
    expect(second.applied).toBe(true);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
  });

  it('blocks an explicit target_worksheet rebuild after a terminal escalation', async () => {
    const ask = 'bar chart of Sales by Region';
    const askKey = normalizeAskForMatch(ask);
    sessionRouteState.recordBindRecoveryTerminal('1', askKey, { outcome: 'escalate' });
    const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);

    const blocked = body(
      await getToolResult({
        session: '1',
        ask,
        auto_apply: true,
        target_worksheet: 'Sales by Region',
        getExecutor,
      }),
    );

    expect(blocked).toMatchObject({ status: 'blocked', reason: 'fallback_required' });
    expect(getExecutor).not.toHaveBeenCalled();
    expect(getWorkbookXmlModule.getWorkbookXml).not.toHaveBeenCalled();
    expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    expect(sessionRouteState.getBindRecovery('1', askKey)?.phase).toBe('terminal');
  });

  it.each(['proposal-attempted', 'terminal'] as const)(
    'blocks an explicit target_worksheet rebuild after a %s Call 2',
    async (phase) => {
      const ask = 'bar chart of Sales by Region';
      const askKey = normalizeAskForMatch(ask);
      sessionRouteState.recordBindRecoveryAttempt('1', askKey, { outcome: 'propose' });
      const call2 = { outcome: 'escalate' as const, proposalSignature: 'call-2-signature' };
      if (phase === 'terminal') {
        sessionRouteState.recordBindRecoveryTerminal('1', askKey, call2);
      } else {
        sessionRouteState.recordBindRecoveryAttempt('1', askKey, call2);
      }
      const getExecutor = vi.fn<GetExecutor>().mockResolvedValue(executorStub);

      const blocked = body(
        await getToolResult({
          session: '1',
          ask,
          auto_apply: true,
          target_worksheet: 'Sales by Region',
          getExecutor,
        }),
      );

      expect(blocked).toMatchObject({ status: 'blocked', reason: 'fallback_required' });
      expect(getExecutor).not.toHaveBeenCalled();
      expect(getWorkbookXmlModule.getWorkbookXml).not.toHaveBeenCalled();
      expect(binderModule.bindTemplate).not.toHaveBeenCalled();
    },
  );

  it('rebuilds when the remembered sheet is no longer in the workbook', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
    });

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    // The user deleted the sheet in Desktop between the two calls.
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('not-found');
    const second = body(
      await getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        getExecutor,
      }),
    );

    expect(second.reused).toBeUndefined();
    expect(second.applied).toBe(true);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
  });

  it('does not leak across sessions', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
    });

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });
    const otherSession = body(
      await getToolResult({
        session: '2',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        getExecutor,
      }),
    );

    expect(otherSession.reused).toBeUndefined();
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(2);
  });

  it('remembers nothing when auto_apply did not apply', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
    });

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: false,
      getExecutor,
    });
    const second = body(
      await getToolResult({
        session: '1',
        ask: 'bar chart of Sales by Region',
        auto_apply: true,
        getExecutor,
      }),
    );

    expect(second.reused).toBeUndefined();
    expect(second.applied).toBe(true);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });
});

// A confident bind that applied cleanly, but whose ask asked for a color encoding the
// binder could not fill. This is the live flat-blue symbol map: correct dots, no color.
const boundWithUnfilledColorResult: BinderResult = {
  ...boundResult,
  encodings: { filled: ['size'], unfilled: ['color'] },
};

describe('bind-template — reports what it actually built', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
  });

  it('does NOT report done when a requested encoding went unfilled', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, warmer dots for more sales',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(body.applied).toBe(true);
    // The apply succeeded, so the sheet is real — but the tool must not call it complete.
    expect(result.structuredContent).not.toEqual({
      nextAction: { label: 'Chart complete — no further calls needed', kind: 'done' },
    });
    expect(
      (result.structuredContent as { nextAction: { kind: string } } | undefined)?.nextAction.kind,
    ).not.toBe('done');
    expect(body.guidance).not.toContain('no further tool calls');
  });

  it('keeps the unfilled-encoding next action and adds the warnings when Desktop also warned', async () => {
    const warning = { code: 'node-dropped', message: 'Dropped an unknown <foo> node' };
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
      dispatch: Ok({
        command_id: 'cmd-1',
        status: 'completed',
        submitted_at: '',
        result: {},
        warnings: [warning],
      }),
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, warmer dots for more sales',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const parsed = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(parsed.desktop_warnings).toEqual([warning]);
    expect(parsed.encodings).toEqual({ filled: ['size'], unfilled: ['color'] });
    const nextAction = (
      result.structuredContent as { nextAction: { kind: string; label: string } } | undefined
    )?.nextAction;
    expect(nextAction?.kind).toBe('prefill');
    expect(nextAction?.label).toContain('Add color');
    expect(parsed.guidance).toContain('node-dropped: Dropped an unknown <foo> node');
    expect(parsed.guidance).toContain('add-field');
  });

  it('names the missing encoding and the concrete next call', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, warmer dots for more sales',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
    const guidance = body.guidance as string;
    // Name the encoding that is missing...
    expect(guidance).toContain('color');
    // ...and the concrete call that fixes it, on THIS sheet.
    expect(guidance).toContain('add-field');
    expect(guidance).toContain("encodingType:'color'");
    expect(guidance).toContain('apply-worksheet');
    expect(guidance).toContain('Sales by Region');
    // The measured failure mode is the model re-wording the same ask at bind-template.
    expect(guidance).toContain('Do NOT call bind-template again');
    // The machine-readable half must point at the same action.
    expect(
      (result.structuredContent as { nextAction: { label: string } }).nextAction.label,
    ).toContain('apply-worksheet');
  });

  it('resolves one confidently named encoding field to its exact column ref', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
      workbookReads: [ENCODING_GUIDANCE_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of countries with size and color both encoding Goals For',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const guidance = JSON.parse(result.content[0].text).guidance as string;
    expect(guidance).toContain("encodingType:'color',columnRef:'[World Cup].[sum:goals_for:qk]'");
    expect(guidance).not.toContain('columnRef:<field>');
  });

  it('lists exact refs and captions when encoding field resolution is ambiguous', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
      workbookReads: [ENCODING_GUIDANCE_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of countries with color encoding Goals For and Goals',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const guidance = JSON.parse(result.content[0].text).guidance as string;
    expect(guidance).toContain('columnRef:<one of:');
    expect(guidance).toContain("'[World Cup].[sum:goals_for:qk]' ('Goals For')");
    expect(guidance).toContain("'[World Cup].[sum:goals:qk]' ('Goals')");
  });

  it('keeps the field placeholder when the ask names no encoding field candidate', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
      workbookReads: [ENCODING_GUIDANCE_XML],
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map with color intensity',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const guidance = JSON.parse(result.content[0].text).guidance as string;
    expect(guidance).toContain("encodingType:'color',columnRef:<field>");
    expect(guidance).not.toContain('columnRef:<one of:');
  });

  it('reports the filled and unfilled encodings in the body', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, warmer dots for more sales',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(body.encodings).toEqual({ filled: ['size'], unfilled: ['color'] });
  });

  it('a fully satisfied bind still reports done exactly as today (no regression)', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expectStructuredBlock(result, COMPLETE_BIND_NEXT_ACTION);
    expect(body.guidance).toContain('no further tool calls');
    // This fixture cannot serve summary rows, so the advisory failure is explicit.
    expect(Object.keys(body).sort()).toEqual([
      'applied',
      'guidance',
      'phase_ms',
      'sheet_name',
      'status',
      'summary_rows_error',
      'verification',
    ]);
    expect(body.encodings).toBeUndefined();
  });

  it('keeps the nextAction label legal when every encoding is unfilled', async () => {
    // nextAction labels throw above 60 chars, so the widest possible steer must still fit.
    const { getExecutor } = setupAutoApplyMocks({
      bind: {
        ...boundResult,
        encodings: { filled: [], unfilled: ['size', 'color', 'tooltip'] },
      },
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, bigger warmer dots, goals on hover',
      auto_apply: true,
      getExecutor,
    });

    expect(result.isError).toBe(false);
    const { label } = (result.structuredContent as { nextAction: { label: string } }).nextAction;
    expect(label.length).toBeLessThanOrEqual(60);
    expect(label).toContain('color');
  });

  it('chains every additional encoding edit through the previously returned worksheet file', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: {
        ...boundResult,
        encodings: { filled: [], unfilled: ['size', 'color', 'tooltip'] },
      },
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, bigger warmer dots, goals on hover',
      auto_apply: true,
      getExecutor,
    });

    invariant(result.content[0].type === 'text');
    const guidance = JSON.parse(result.content[0].text).guidance as string;
    expect(guidance).toContain(
      "add-field{worksheetName:'Sales by Region',target:'encoding',encodingType:'size'",
    );
    expect(guidance).toContain(
      "add-field{worksheetFile:<path returned by previous add-field>,target:'encoding',encodingType:'color'",
    );
    expect(guidance).toContain(
      "add-field{worksheetFile:<path returned by previous add-field>,target:'encoding',encodingType:'tooltip'",
    );
    expect(guidance).toContain(
      "apply-worksheet{worksheetName:'Sales by Region',worksheetFile:<path returned by previous add-field>}",
    );
  });
});

// ── An incomplete bind must not be remembered as an applied sheet ─────────────
// Two behaviours that are each correct alone combine into a wrong answer. An
// incomplete bind returns applied:true with a non-empty encodings.unfilled, and the
// duplicate-sheet reuse path remembers every applied:true bind and replays it as a
// terminal "already built" on the next reworded ask. Together they tell the agent a
// chart the binder itself called incomplete is finished, and the missing encoding is
// never filled.
describe('bindTemplateTool incomplete bind is not remembered as applied', () => {
  function body(result: CallToolResult): Record<string, unknown> {
    invariant(result.content[0].type === 'text');
    return JSON.parse(result.content[0].text);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');
  });

  it('marks a skipped requested sort incomplete after clean readback and does not remember it', async () => {
    invariant(boundWithSortResult.status === 'bound');
    const skippedSortBind: BinderResult = {
      ...boundWithSortResult,
      args: {
        ...boundWithSortResult.args,
        sort: { by: 'Missing Sales', direction: 'desc' },
      },
    };
    const mocks = setupAutoApplyMocks({
      bind: skippedSortBind,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region sorted by Missing Sales',
      proposal: { ...sampleProposal, sort: { by: 'Missing Sales', direction: 'desc' } },
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });
    const first = body(result);

    expect(first.warnings).toEqual([expect.stringContaining('sort splice skipped')]);
    expect(first.guidance).toContain('HOST VERIFICATION — verified');
    // No terminal marker plus no memory is the public contract produced by incomplete:true.
    expect(
      (result.structuredContent as { nextAction?: { kind: string } } | undefined)?.nextAction?.kind,
    ).not.toBe('done');
    expect(
      sessionRouteState.getAppliedSheet('1', appliedSheetSignature(skippedSortBind.args)),
    ).toBeUndefined();
  });

  it('surfaces a computed-sort drop from template rewriting as an incomplete warning', async () => {
    const warning = 'computed-sort dropped: [Superstore].[sum:Optional Sort:qk] did not resolve';
    const mocks = setupAutoApplyMocks({
      inject: {
        ok: true,
        xml: INJECTED_RANKING_WORKBOOK_XML,
        warnings: [warning],
      },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });
    const receipt = body(result);

    expect(receipt.warnings).toEqual([warning]);
    expect(
      (result.structuredContent as { nextAction?: { kind: string } } | undefined)?.nextAction?.kind,
    ).not.toBe('done');
  });

  it('a reworded re-bind after an incomplete bind is not reported as already built', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
    });

    const first = body(
      await getToolResult({
        session: '1',
        ask: 'symbol map of Sales by State, warmer dots for more sales',
        auto_apply: true,
        getExecutor,
      }),
    );
    expect(first.applied).toBe(true);
    expect((first.encodings as { unfilled: string[] }).unfilled).toEqual(['color']);

    // The same chart in new words with no target_worksheet: the exact re-bind the
    // duplicate-sheet reuse path is built to collapse.
    invariant(boundWithUnfilledColorResult.status === 'bound');
    const rewordedAsk = 'color the Sales by State dots by how much they sold';
    vi.mocked(binderModule.bindTemplate).mockResolvedValue({
      ...boundWithUnfilledColorResult,
      args: { ...boundWithUnfilledColorResult.args, title: rewordedAsk },
    });

    const secondResult = await getToolResult({
      session: '1',
      ask: rewordedAsk,
      auto_apply: true,
      getExecutor,
    });
    const second = body(secondResult);

    // Call 1 declared the chart incomplete, so nothing may now declare it finished.
    expect(second.reused).toBeUndefined();
    expect(second.guidance).not.toContain('already built');
    expect(second.guidance).not.toContain('no further tool calls needed');
    expect(
      (secondResult.structuredContent as { nextAction: { kind: string } } | undefined)?.nextAction
        .kind,
    ).not.toBe('done');
    // ...and the unfilled encoding is still named, so the steer survives the reword.
    expect(second.guidance).toContain('color');
  });

  it('a complete bind is still remembered — the reuse path is untouched', async () => {
    const { applyWorkbookDocument, getExecutor } = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_WORKBOOK_WITH_NEW_SHEET_WINDOW },
      structuralReadback: true,
    });

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });

    invariant(boundResult.status === 'bound');
    vi.mocked(binderModule.bindTemplate).mockResolvedValue({
      ...boundResult,
      args: { ...boundResult.args, title: 'Sales by Region, bars' },
    });
    const second = body(
      await getToolResult({
        session: '1',
        ask: 'Sales by Region, bars',
        auto_apply: true,
        getExecutor,
      }),
    );

    expect(second.reused).toBe(true);
    expect(second.guidance).toContain('still present by name');
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });
});

// ── The bind hot path verifies what it wrote (W-23447506) ────────────────────
// apply-worksheet and build-and-apply-worksheet re-read the sheet they just wrote and
// report what the host saw. bind-template applied through loadWorkbookXml, which has no
// readback, so "Applied ..." meant only "Desktop accepted a document". These tests pin the
// receipt to a real comparison: a clean readback earns a verified line, a dropped node
// loses the done marker, and an unreadable sheet adds nothing at all.
describe('bindTemplateTool host verification on the bind hot path', () => {
  function body(result: CallToolResult): Record<string, unknown> {
    invariant(result.content[0].type === 'text');
    return JSON.parse(result.content[0].text);
  }

  function terminalReceipt(result: CallToolResult): {
    did: string[];
    didNot: string[];
    unverified: string[];
  } {
    const nextAction = (
      result.structuredContent as
        | {
            nextAction?: {
              receipt?: { did: string[]; didNot: string[]; unverified: string[] };
            };
          }
        | undefined
    )?.nextAction;
    invariant(nextAction?.receipt);
    return nextAction.receipt;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');
  });

  it('carries exact-ask proof and typed caveats through a verified apply', async () => {
    const ask = 'bar chart of Sales by Region';
    const askSha256 = createHash('sha256').update(ask, 'utf8').digest('hex');
    const requestCoverage = {
      version: 1 as const,
      kind: 'complete_single_sheet_binding' as const,
      template: 'ranking-ordered-bar',
      askSha256,
    };
    const mocks = setupAutoApplyMocks({
      bind: {
        ...boundResult,
        args: { ...boundResult.args, template_name: 'ranking-ordered-bar' },
        encodings: { filled: [], unfilled: [] },
        requestCoverage,
      },
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [CURRENCY_WORKBOOK_XML],
    });
    const result = await getToolResult({
      session: 'complete-applied',
      ask,
      auto_apply: true,
      requireCompleteRequest: true,
      getExecutor: summaryRowsExecutor(mocks, {
        columns: [
          { name: 'Region', dataType: 'string' },
          { name: 'SUM(Sales)', dataType: 'real' },
        ],
        rows: [['West', 1200]],
      }),
    });
    expect(result.isError).toBe(false);
    const applied = body(result);
    expect(applied.applied).toBe(true);
    expect(applied.requestCoverage).toEqual(requestCoverage);
    expect(applied.completionEvidence).toMatchObject({
      version: 2,
      kind: 'single_sheet_apply',
      askSha256,
      coverage: 'complete_request',
      application: {
        status: 'applied',
        template: 'ranking-ordered-bar',
        sheetName: applied.sheet_name,
      },
      caveats: expect.arrayContaining(['unconverted_currency', 'query_render_unverified']),
    });
    expect(mocks.applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Boolean category', [[true, 1200]]],
    [
      'more than twenty preview rows',
      Array.from({ length: 21 }, (_, index) => [`R${index}`, index]),
    ],
  ])(
    'keeps settled complete-request proof when %s is in optional summary data',
    async (_label, rows) => {
      const ask = 'bar chart of Sales by Region';
      const requestCoverage = {
        version: 1 as const,
        kind: 'complete_single_sheet_binding' as const,
        template: 'ranking-ordered-bar',
        askSha256: createHash('sha256').update(ask, 'utf8').digest('hex'),
      };
      const mocks = setupAutoApplyMocks({
        bind: {
          ...boundResult,
          args: { ...boundResult.args, template_name: 'ranking-ordered-bar' },
          encodings: { filled: [], unfilled: [] },
          requestCoverage,
        },
        inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
        workbookReads: [CURRENCY_WORKBOOK_XML],
      });
      const result = await getToolResult({
        session: `completion-preview-${_label}`,
        ask,
        auto_apply: true,
        requireCompleteRequest: true,
        getExecutor: summaryRowsExecutor(mocks, {
          columns: [
            { name: 'Region', dataType: 'string' },
            { name: 'SUM(Sales)', dataType: 'real' },
          ],
          rows,
        }),
      });
      const applied = body(result);
      expect(applied.applied).toBe(true);
      expect(applied.completionEvidence).toMatchObject({
        version: 2,
        kind: 'single_sheet_apply',
        askSha256: requestCoverage.askSha256,
        coverage: 'complete_request',
        application: {
          status: 'applied',
          template: 'ranking-ordered-bar',
          sheetName: applied.sheet_name,
        },
      });
      expect((applied.completionEvidence as { caveats: string[] }).caveats).toEqual(
        rows.length > 20
          ? ['unconverted_currency', 'query_render_unverified', 'summary_preview_unavailable']
          : ['unconverted_currency', 'query_render_unverified'],
      );
      expect(mocks.applyWorkbookDocument).toHaveBeenCalledTimes(1);
    },
  );

  const SUMMARY_ROWS = {
    columns: [
      { name: 'Region', dataType: 'string' },
      { name: 'Sales', dataType: 'real' },
    ],
    rows: [['West', 10]],
  };

  function completeBar(ask: string): BinderResult {
    invariant(boundResult.status === 'bound');
    return {
      ...boundResult,
      args: { ...boundResult.args, template_name: 'ranking-ordered-bar' },
      encodings: { filled: [], unfilled: [] },
      requestCoverage: {
        version: 1,
        kind: 'complete_single_sheet_binding',
        template: 'ranking-ordered-bar',
        askSha256: createHash('sha256').update(ask, 'utf8').digest('hex'),
      },
    };
  }

  function orderedBar(): BinderResult {
    invariant(boundResult.status === 'bound');
    return {
      ...boundResult,
      args: { ...boundResult.args, template_name: 'ranking-ordered-bar' },
      encodings: { filled: [], unfilled: [] },
    };
  }

  it.each([
    ['advisories only', true, { advisories: ['slot cat has 80 distinct values in "Region"'] }],
    ['a genuine inject warning', false, { injectWarnings: ['dropped an encoding'] }],
  ] as const)(
    'complete-request verified apply with %s keeps completion evidence and done: %s',
    async (label, keeps, extra) => {
      const ask = 'bar chart of Sales by Region';
      const bind = completeBar(ask);
      invariant(bind.status === 'bound');
      const mocks = setupAutoApplyMocks({
        bind: 'advisories' in extra ? { ...bind, advisories: [...extra.advisories] } : bind,
        inject: {
          ok: true,
          xml: INJECTED_RANKING_WORKBOOK_XML,
          ...('injectWarnings' in extra ? { warnings: [...extra.injectWarnings] } : {}),
        },
        workbookReads: [CURRENCY_WORKBOOK_XML],
      });
      const result = await getToolResult({
        session: `completion-${label}`,
        ask,
        auto_apply: true,
        requireCompleteRequest: true,
        getExecutor: summaryRowsExecutor(mocks, SUMMARY_ROWS),
      });
      const applied = body(result);
      expect(applied.applied).toBe(true);
      expect(mocks.applyWorkbookDocument).toHaveBeenCalledTimes(1);
      if (keeps) {
        expect(applied.advisories).toEqual(['slot cat has 80 distinct values in "Region"']);
        expect(applied.completionEvidence).toMatchObject({ coverage: 'complete_request' });
        expect(result.structuredContent?.nextAction).toMatchObject({ kind: 'done' });
      } else {
        expect(applied.completionEvidence).toBeUndefined();
        expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
      }
    },
  );

  it('withholds complete-request evidence and keeps base guidance when the summary read returns zero rows', async () => {
    const ask = 'bar chart of Sales by Region';
    const mocks = setupAutoApplyMocks({
      bind: completeBar(ask),
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [CURRENCY_WORKBOOK_XML],
    });
    const result = await getToolResult({
      session: 'completion-empty-preview',
      ask,
      auto_apply: true,
      requireCompleteRequest: true,
      getExecutor: summaryRowsExecutor(mocks, { columns: [], rows: [] }),
    });
    const applied = body(result);
    expect(applied.applied).toBe(true);
    expect(applied.summary_rows).toBeUndefined();
    expect(applied.completionEvidence).toBeUndefined();
    expect(applied.guidance).toContain('Summary readback returned zero rows');
    expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
    expect(mocks.applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('keeps the summary_preview_unavailable caveat when the preview is missing for another reason', async () => {
    const ask = 'bar chart of Sales by Region';
    const mocks = setupAutoApplyMocks({
      bind: completeBar(ask),
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [CURRENCY_WORKBOOK_XML],
    });
    const result = await getToolResult({
      session: 'completion-preview-error',
      ask,
      auto_apply: true,
      requireCompleteRequest: true,
      getExecutor: summaryRowsExecutor(
        mocks,
        Err({ type: 'command-failed' as const, error: { code: 'x', message: 'unavailable' } }),
      ),
    });
    const applied = body(result);
    expect(applied.completionEvidence).toMatchObject({
      coverage: 'complete_request',
      caveats: expect.arrayContaining(['summary_preview_unavailable']),
    });
    expect(result.structuredContent?.nextAction).toMatchObject({ kind: 'done' });
  });

  it('does not mint applied_operation evidence or done on a zero-row summary in ordinary mode', async () => {
    const mocks = setupAutoApplyMocks({
      bind: orderedBar(),
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const result = await getToolResult({
      session: 'ordinary-empty-preview',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, { columns: [], rows: [] }),
    });
    const applied = body(result);
    expect(applied.applied).toBe(true);
    expect(applied.completionEvidence).toBeUndefined();
    expect(applied.guidance).toContain('Summary readback returned zero rows');
    expect(applied.guidance).not.toContain('no further tool calls');
    expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
  });

  it.each([
    ['ordinary mode', false],
    ['complete-request mode', true],
  ])(
    'does not mint evidence or done when the summary read times out in %s',
    async (_label, complete) => {
      vi.useFakeTimers();
      try {
        const ask = 'bar chart of Sales by Region';
        const mocks = setupAutoApplyMocks({
          bind: complete ? completeBar(ask) : orderedBar(),
          inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
          workbookReads: [CURRENCY_WORKBOOK_XML],
        });
        const resultPromise = getToolResult({
          session: `timeout-${complete}`,
          ask,
          auto_apply: true,
          ...(complete ? { requireCompleteRequest: true } : {}),
          getExecutor: summaryRowsExecutor(mocks, 'pending'),
        });
        await vi.advanceTimersByTimeAsync(2000);
        const result = await resultPromise;
        const applied = body(result);
        expect(applied.applied).toBe(true);
        expect(applied.completionEvidence).toBeUndefined();
        expect(applied.guidance).toContain('Summary readback did not finish');
        expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('withholds complete-request evidence and keeps base warning guidance when Desktop reports document warnings', async () => {
    const ask = 'bar chart of Sales by Region';
    const warning = { code: 'node-dropped', message: 'Dropped an unknown <foo> node' };
    const mocks = setupAutoApplyMocks({
      bind: completeBar(ask),
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [CURRENCY_WORKBOOK_XML],
      dispatch: Ok({
        command_id: 'cmd-1',
        status: 'completed',
        submitted_at: '',
        result: {},
        warnings: [warning],
      }),
    });
    const result = await getToolResult({
      session: 'completion-doc-warnings',
      ask,
      auto_apply: true,
      requireCompleteRequest: true,
      getExecutor: summaryRowsExecutor(mocks, SUMMARY_ROWS),
    });
    const applied = body(result);
    expect(applied.applied).toBe(true);
    expect(applied.completionEvidence).toBeUndefined();
    expect(applied.desktop_warnings).toEqual([warning]);
    expect(applied.guidance).toContain('node-dropped: Dropped an unknown <foo> node');
    expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
  });

  it('mints no applied_operation evidence for an ordinary histogram bind without an encoding report', async () => {
    invariant(boundResult.status === 'bound');
    const mocks = setupAutoApplyMocks({
      bind: {
        ...boundResult,
        args: { ...boundResult.args, template_name: 'distribution-histogram' },
      },
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const result = await getToolResult({
      session: 'ordinary-histogram',
      ask: 'histogram of Sales',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, SUMMARY_ROWS),
    });
    const applied = body(result);
    expect(applied.applied).toBe(true);
    expect(applied.completionEvidence).toBeUndefined();
  });

  it('does not let a declined requireCompleteRequest call block an ordinary bind of the same ask', async () => {
    const ask = 'bar chart of Sales by Region';
    const mocks = setupAutoApplyMocks({
      bind: orderedBar(),
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const declined = await getToolResult({
      session: 'decline-then-ordinary',
      ask,
      auto_apply: true,
      requireCompleteRequest: true,
      getExecutor: summaryRowsExecutor(mocks, SUMMARY_ROWS),
    });
    expect(body(declined)).toMatchObject({ status: 'blocked', reason: 'request_not_covered' });
    expect(mocks.applyWorkbookDocument).not.toHaveBeenCalled();

    const ordinary = await getToolResult({
      session: 'decline-then-ordinary',
      ask,
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, SUMMARY_ROWS),
    });
    expect(body(ordinary).applied).toBe(true);
    expect(mocks.applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])(
    'keeps the retained Revenue histogram answer honest when legacy warning=%s and invalid reference=%s',
    async (legacyBinWarning, invalidReference) => {
      const ask = 'Create a histogram chart of Revenue.';
      const datasource = 'federated.csv040059ff380b040059ff380b';
      const sourceWorkbook = `<?xml version='1.0'?><workbook><datasources><datasource name='${datasource}'><column caption='Revenue' name='[revenue]' role='measure' type='quantitative' datatype='integer' /></datasource></datasources><worksheets><worksheet name='se-eval-stage-probe' /></worksheets></workbook>`;
      const appliedWorkbook = sourceWorkbook.replace(
        '</worksheets>',
        `${invalidReference ? RETAINED_HISTOGRAM_WORKSHEET_XML.replace("formula='[revenue]'", "formula='[Definitely Missing]'") : RETAINED_HISTOGRAM_WORKSHEET_XML}</worksheets>`,
      );
      const requestCoverage = {
        version: 1 as const,
        kind: 'complete_single_sheet_binding' as const,
        template: 'distribution-histogram',
        askSha256: createHash('sha256').update(ask, 'utf8').digest('hex'),
      };
      const mocks = setupAutoApplyMocks({
        bind: {
          ...boundResult,
          args: {
            ...boundResult.args,
            template_name: 'distribution-histogram',
            title: ask,
            template_parameters: { DATASOURCE: datasource },
            field_mapping: {
              '{{field_base_1}}@cnt': `[${datasource}].[cnt:revenue:qk]`,
              '{{field_base_1}}@none': `[${datasource}].[none:revenue:qk]`,
            },
          },
          encodings: { filled: [], unfilled: [] },
          requestCoverage,
        },
        inject: { ok: true, xml: appliedWorkbook },
        workbookReads: [sourceWorkbook],
      });
      vi.mocked(validationRegistry.runValidation).mockImplementation((xml) => ({
        valid: true,
        issues: [
          ...calcFieldNamesRule.validate(xml),
          ...(legacyBinWarning && xml.includes("class='bin'")
            ? [
                {
                  ruleId: 'calc-field-names',
                  severity: 'warning' as const,
                  message: 'Legacy native-bin name heuristic warning',
                },
              ]
            : []),
        ],
      }));
      if (invalidReference) {
        expect(calcFieldNamesRule.validate(appliedWorkbook)).toEqual([
          expect.objectContaining({ ruleId: 'calc-field-names', severity: 'warning' }),
        ]);
      }
      const result = await getToolResult({
        session: invalidReference
          ? 'retained-histogram-missing-field'
          : legacyBinWarning
            ? 'retained-histogram-legacy-warning'
            : 'retained-histogram-fixed',
        ask,
        auto_apply: true,
        requireCompleteRequest: true,
        getExecutor: summaryRowsExecutor(
          mocks,
          {
            columns: [
              { name: 'revenue', dataType: 'integer' },
              { name: 'CNT(Revenue)', dataType: 'integer' },
            ],
            rows: [
              [3, 1],
              [2, 4],
              [1, 11],
              [0, 4],
            ],
          },
          { worksheetName: ask, datasource },
        ),
      });
      const applied = body(result);
      expect(applied.applied).toBe(true);
      expect(applied.requestCoverage).toEqual(requestCoverage);
      if (legacyBinWarning || invalidReference) {
        expect(applied.completionEvidence).toBeUndefined();
        expect(result.structuredContent?.nextAction).not.toMatchObject({ kind: 'done' });
        expect(applied.guidance).not.toContain('no further tool calls');
      } else {
        expect(applied.completionEvidence).toMatchObject({
          version: 2,
          kind: 'single_sheet_apply',
          askSha256: requestCoverage.askSha256,
          coverage: 'complete_request',
          application: {
            status: 'applied',
            template: 'distribution-histogram',
            sheetName: applied.sheet_name,
          },
          caveats: ['query_render_unverified'],
        });
        expect(result.structuredContent?.nextAction).toMatchObject({ kind: 'done' });
      }
      expect(mocks.applyWorkbookDocument).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['Currency Code', 'currency_code', true, 'line chart of Sales by Region'],
    ['Unit of Measure', 'unit', false, 'line chart of Sales by Region'],
    [
      'Currency Code',
      'currency_code',
      true,
      'line chart of Sales by Region and then create a dashboard',
    ],
  ])(
    'reports only typed facts for a settled ordinary line with %s in %s',
    async (unitCaption, unitColumn, recognizedCurrency, ask) => {
      const workbookXml = CURRENCY_WORKBOOK_XML.replace('Currency Code', unitCaption).replace(
        'currency_code',
        unitColumn,
      );
      const mocks = setupAutoApplyMocks({
        bind: {
          ...boundResult,
          args: { ...boundResult.args, template_name: 'trend-line-chart' },
          encodings: { filled: [], unfilled: [] },
        },
        inject: {
          ok: true,
          xml: INJECTED_RANKING_WORKBOOK_XML.replace(
            "<mark class='Bar' />",
            "<mark class='Line' />",
          ),
        },
        workbookReads: [workbookXml],
      });
      const result = await getToolResult({
        session: `ordinary-line-${unitColumn}`,
        ask,
        auto_apply: true,
        getExecutor: readbackExecutor(mocks),
      });
      const applied = body(result);
      expect(applied.applied).toBe(true);
      expect(result.structuredContent?.nextAction).toMatchObject({ kind: 'done' });
      expect(applied.guidance).toContain('without conversion');
      expect(applied.requestCoverage).toBeUndefined();
      expect(applied.completionEvidence).toEqual({
        version: 2,
        kind: 'single_sheet_apply',
        askSha256: createHash('sha256').update(ask, 'utf8').digest('hex'),
        coverage: 'applied_operation',
        application: {
          status: 'applied',
          template: 'trend-line-chart',
          sheetName: applied.sheet_name,
        },
        caveats: [
          ...(recognizedCurrency ? ['unconverted_currency'] : []),
          'query_render_unverified',
          'summary_preview_unavailable',
        ],
      });
      expect(result.structuredContent?.completionEvidence).toEqual(applied.completionEvidence);
      expect(mocks.applyWorkbookDocument).toHaveBeenCalledTimes(1);
    },
  );

  it('reports generic preparation, apply, and verification progress at the real boundaries', async () => {
    const mocks = setupAutoApplyMocks({ inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML } });
    const sendNotification = vi.fn(
      async (_notification: Parameters<TableauDesktopRequestHandlerExtra['sendNotification']>[0]) =>
        undefined,
    );

    await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
      progressToken: 'bind-1',
      sendNotification,
    });

    expect(sendNotification.mock.calls.map(([notification]) => notification)).toEqual([
      {
        method: 'notifications/progress',
        params: {
          progressToken: 'bind-1',
          progress: 1,
          total: 3,
          message: 'Preparing template',
        },
      },
      {
        method: 'notifications/progress',
        params: {
          progressToken: 'bind-1',
          progress: 2,
          total: 3,
          message: 'Applying workbook changes',
        },
      },
      {
        method: 'notifications/progress',
        params: {
          progressToken: 'bind-1',
          progress: 3,
          total: 3,
          message: 'Verifying workbook changes',
        },
      },
    ]);
    expect(sendNotification.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.applyWorkbookDocument.mock.invocationCallOrder[0],
    );
    expect(sendNotification.mock.invocationCallOrder[2]).toBeGreaterThan(
      mocks.applyWorkbookDocument.mock.invocationCallOrder[0],
    );
    expect(sendNotification.mock.invocationCallOrder[2]).toBeLessThan(
      vi.mocked(getWorkbookXmlModule.getWorkbookXml).mock.invocationCallOrder.at(-1)!,
    );
  });

  it('keeps a failed native validation read non-retryable and non-terminal', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks, {
        fieldValidation: vi.fn().mockResolvedValue(Err({ type: 'unknown', error: 'read failed' })),
      }),
    });

    const applied = body(result);
    expect(applied.verification).toMatchObject({
      status: 'skipped',
      findings: [expect.objectContaining({ reason: 'validation-read-failed' })],
    });
    expect(applied.guidance).toContain('Do NOT call bind-template again or replay apply.');
    expect(applied.completionEvidence).toBeUndefined();
    expect(result.structuredContent).toBeUndefined();
  });

  it('does not prescribe encoding edits when native validation is unreadable', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, warmer dots for more sales',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks, {
        fieldValidation: vi.fn().mockResolvedValue(Err({ type: 'unknown', error: 'read failed' })),
      }),
    });

    const applied = body(result);
    expect(applied.encodings).toEqual({ filled: ['size'], unfilled: ['color'] });
    expect(applied.guidance).toContain('Do NOT call bind-template again or replay apply.');
    expect(applied.guidance).not.toContain('add-field');
    expect(applied.guidance).not.toContain('apply-worksheet');
    expect(result.structuredContent).toBeUndefined();
  });

  it('surfaces native invalid used fields after a successful bind without replay guidance', async () => {
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks, {
        fieldValidation: vi.fn(async (worksheetId: string) =>
          Ok({
            worksheets: [
              {
                worksheetId,
                status: 'complete',
                invalidFields: [
                  {
                    fieldName: '[none:Missing:nk]',
                    shelf: 'rows',
                    marksSpecificationId: 'marks-1',
                    encodingType: 'text',
                    reason: 'Field is unavailable.',
                  },
                ],
              },
            ],
          }),
        ),
      }),
    });

    const applied = body(result);
    expect(applied.applied).toBe(true);
    expect(applied.verification).toMatchObject({
      ok: false,
      status: 'failed',
      findings: [
        expect.objectContaining({
          source: 'used-field-validity',
          fieldName: '[none:Missing:nk]',
        }),
      ],
    });
    expect(applied.guidance).not.toContain('Done — no further tool calls needed.');
    expect(applied.guidance).toContain('Do NOT call bind-template again or replay apply.');
    expect(result.structuredContent).toBeUndefined();
  });

  it('does not prescribe encoding edits when native validation finds invalid fields', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundWithUnfilledColorResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, warmer dots for more sales',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks, {
        fieldValidation: vi.fn(async (worksheetId: string) =>
          Ok({
            worksheets: [
              {
                worksheetId,
                status: 'complete',
                invalidFields: [
                  {
                    fieldName: '[none:Missing:nk]',
                    shelf: 'color',
                    marksSpecificationId: 'marks-1',
                    encodingType: 'color',
                    reason: 'Field is unavailable.',
                  },
                ],
              },
            ],
          }),
        ),
      }),
    });

    const applied = body(result);
    expect(applied.encodings).toEqual({ filled: ['size'], unfilled: ['color'] });
    expect(applied.guidance).toContain('Do NOT call bind-template again or replay apply.');
    expect(applied.guidance).not.toContain('add-field');
    expect(applied.guidance).not.toContain('apply-worksheet');
    expect(result.structuredContent).toBeUndefined();
  });

  it('a clean readback earns a verified host line', async () => {
    const mocks = setupAutoApplyMocks({ inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML } });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });
    const applied = body(result);

    expect(applied.applied).toBe(true);
    expect(terminalReceipt(result).unverified.join(' ')).toContain('query execution or rendering');
    expect(applied.guidance).toContain('HOST VERIFICATION — verified');
    expect(applied.guidance).toContain('readback clean');
    // The stop clause survives: a verified receipt must not re-open the re-bind spiral.
    expect(applied.guidance).toContain('Done — no further tool calls needed');
  });

  it('a session-fatal summary preview stops binding instead of returning a completed receipt', async () => {
    const mocks = setupAutoApplyMocks({ inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML } });
    const result = await getToolResult({
      session: 'fatal-bind-summary',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: summaryRowsExecutor(
        mocks,
        Err({
          type: 'command-failed',
          error: {
            code: 'E71AE512',
            message: 'Internal Error',
            recoverable: false,
          },
        }),
      ),
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('restart Tableau Desktop');
    expect(result.structuredContent).toBeUndefined();
    expect(mocks.applyWorkbookDocument).toHaveBeenCalledOnce();
  });

  it('a session-fatal bind apply returns restart guidance instead of a graceful fallback', async () => {
    const mocks = setupAutoApplyMocks({ inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML } });
    mocks.applyWorkbookDocument.mockResolvedValueOnce(
      Err({
        type: 'command-failed',
        error: {
          code: 'E71AE512',
          message: 'Internal Error',
          recoverable: false,
        },
      }),
    );
    const result = await getToolResult({
      session: 'fatal-bind-apply',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('restart Tableau Desktop');
    expect(JSON.stringify(result)).not.toContain('retry_safe');
    expect(result.structuredContent).toBeUndefined();
    expect(mocks.applyWorkbookDocument).toHaveBeenCalledOnce();
  });

  it('a session-fatal post-apply read stops binding without a skipped receipt or fallback guidance', async () => {
    const mocks = setupAutoApplyMocks({ inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML } });
    let read = 0;
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockImplementation(async () =>
      read++ === 0
        ? Ok(XML)
        : Err({
            type: 'command-failed',
            error: { code: 'E71AE512', message: 'Internal Error', recoverable: false },
          }),
    );
    const result = await getToolResult({
      session: 'fatal-bind-readback',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('restart Tableau Desktop');
    expect(JSON.stringify(result)).not.toContain('retry_safe');
    expect(result.structuredContent).toBeUndefined();
    expect(mocks.applyWorkbookDocument).toHaveBeenCalledOnce();
  });

  it('an unreadable post-apply workbook gives no completion evidence', async () => {
    const mocks = setupAutoApplyMocks({ inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML } });
    let read = 0;
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockImplementation(async () =>
      read++ === 0 ? Ok(XML) : Err({ type: 'unknown', error: 'workbook read failed' } as never),
    );

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });
    const applied = body(result);

    expect(applied.applied).toBe(true);
    expect(applied.verification).toMatchObject({ status: 'skipped' });
    expect(applied.completionEvidence).toBeUndefined();
  });

  it('a dropped node is reported and the bind is no longer terminal', async () => {
    const mocks = setupAutoApplyMocks({ inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML } });
    // Tableau accepted the document but rendered a different mark than the one we wrote.
    let read = 0;
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockImplementation(async () =>
      Ok(
        read++ === 0
          ? XML
          : INJECTED_RANKING_WORKBOOK_XML.replace(
              "<mark class='Bar' />",
              "<mark class='Circle' />",
            ),
      ),
    );

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });
    const applied = body(result);

    expect(applied.applied).toBe(true);
    expect(applied.guidance).toContain('HOST VERIFICATION — failed');
    expect(applied.guidance).toContain('verification failed (see findings)');
    expect(applied.guidance).not.toContain('Done — no further tool calls needed');
    expect(applied.completionEvidence).toBeUndefined();
    expect(
      (result.structuredContent as { nextAction?: { kind: string } } | undefined)?.nextAction?.kind,
    ).not.toBe('done');
  });

  it('an unreadable sheet requires live inspection and never retries the bind', async () => {
    // The default executor has no listWorksheets, so the readback cannot run at all.
    const mocks = setupAutoApplyMocks({
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    const getExecutor = vi.fn().mockResolvedValue({
      goToSheet: mocks.goToSheet,
      getWorkbook: mocks.getWorkbook,
      getWorkbookDocument: mocks.getWorkbookDocument,
      applyWorkbookDocument: mocks.applyWorkbookDocument,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });
    const applied = body(result);

    expect(applied.applied).toBe(true);
    expect(applied.guidance).not.toContain('HOST VERIFICATION');
    expect(applied.guidance).not.toContain('Done — no further tool calls needed');
    expect(applied.guidance).toContain('inspect live worksheet state');
    expect(applied.guidance).toContain('get-xml');
    expect(applied.guidance).toContain('Do NOT call bind-template again');
    expect(applied.completionEvidence).toBeUndefined();
    expect(
      (result.structuredContent as { nextAction?: { kind: string } } | undefined)?.nextAction?.kind,
    ).not.toBe('done');
  });

  it('does not claim all encodings were bound when no encoding analysis ran', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: { ...boundResult, encodings: undefined },
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region',
      auto_apply: true,
      getExecutor,
    });
    const receipt = terminalReceipt(result);

    expect(receipt.did).not.toContain('bound every encoding named in the binder encoding report');
    expect(receipt.unverified.join(' ')).toContain('encoding analysis did not run');
  });

  it('a complete encoding analysis earns the positive receipt and no did-not-run warning', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: { ...boundResult, encodings: { filled: ['size', 'color'], unfilled: [] } },
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      structuralReadback: true,
    });

    const result = await getToolResult({
      session: '1',
      ask: 'symbol map of Sales by State, sized and colored by Sales',
      auto_apply: true,
      getExecutor,
    });
    const receipt = terminalReceipt(result);

    expect(receipt.did).toContain('bound every encoding named in the binder encoding report');
    expect(receipt.unverified.join(' ')).not.toContain('encoding analysis did not run');
  });

  it('names a skipped splice warning as work left undone', async () => {
    const { getExecutor } = setupAutoApplyMocks({
      bind: {
        ...boundResult,
        args: {
          ...boundResult.args,
          filters: [{ field: 'Missing Region', context: true }],
        },
      } as BinderResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region for missing-region rows',
      auto_apply: true,
      getExecutor,
    });
    const applied = body(result);
    const warnings = applied.warnings as string[];

    expect(warnings).toEqual([expect.stringContaining('filter splice skipped')]);
    expect(applied.guidance).not.toContain('requested filter is ALREADY applied');
    // A skipped request cannot have a terminal receipt: its warning is the unfinished work.
    expect(applied.guidance).not.toContain('Done — no further tool calls needed');
    expect(
      (result.structuredContent as { nextAction?: { kind: string } } | undefined)?.nextAction?.kind,
    ).not.toBe('done');
  });

  it('a WARNING-severity dropped promised sort is incomplete and not terminal', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundWithSortResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    let read = 0;
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockImplementation(async () =>
      Ok(read++ === 0 ? XML : INJECTED_RANKING_WORKBOOK_XML),
    );

    const result = await getToolResult({
      session: '1',
      ask: 'bar chart of Sales by Region sorted descending',
      proposal: { ...sampleProposal, sort: { by: 'Sales', direction: 'desc' } },
      auto_apply: true,
      getExecutor: readbackExecutor(mocks),
    });
    const applied = body(result);

    expect(applied.guidance).toContain('HOST VERIFICATION — failed');
    expect(applied.guidance).toContain('<computed-sort');
    expect(applied.guidance).not.toContain('Done — no further tool calls needed');
    expect(
      (result.structuredContent as { nextAction?: { kind: string } } | undefined)?.nextAction?.kind,
    ).not.toBe('done');
  });
});

// ── A recoverable escalation hands over the candidate shortlist ───────────────
// Only `propose` may carry the single structured Call 2 contract. Every escalation sends the
// caller to the guarded artifact path and makes the same-ask bind recovery state terminal.
describe('bindTemplateTool escalation fallback', () => {
  const ESCALATE_WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <datasources>
    <datasource name='Superstore'>
      <column caption='Region' name='[Region]' role='dimension' type='nominal' datatype='string' />
      <column caption='Sales' name='[Sales]' role='measure' type='quantitative' datatype='real' />
    </datasource>
  </datasources>
</workbook>`;

  function body(result: CallToolResult): Record<string, unknown> {
    invariant(result.content[0].type === 'text');
    return JSON.parse(result.content[0].text);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockResolvedValue(Ok(ESCALATE_WORKBOOK_XML));
    vi.mocked(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).mockImplementation(
      mockedRuntimeCatalog,
    );
  });

  it('withholds a Call 2 contract on a recoverable escalation', async () => {
    vi.mocked(binderModule.bindTemplate).mockResolvedValue({
      status: 'escalate',
      reason: 'low-confidence',
      blockers: [{ code: 'low-confidence', detail: 'confidence 0.2 < min 0.6' }],
    });

    const escalated = body(
      await getToolResult({ session: '1', ask: 'bar chart of Sales by Region' }),
    );

    expect(escalated.call_2_contract).toBeUndefined();
    expect(escalated.guidance).not.toContain('call_2_contract');
    expect(escalated.guidance).not.toContain('bind-template again');
    expect(escalated.guidance).toContain('build-worksheets-from-templates');
  });

  it('withholds the contract on a Tier-2 escalation, whose next call is blocked anyway', async () => {
    vi.mocked(binderModule.bindTemplate).mockResolvedValue(tier2EscalateResult);

    const escalated = body(
      await getToolResult({ session: '1', ask: 'ou difference chart of Sales by Region' }),
    );

    expect(escalated.status).toBe('escalate');
    expect(escalated.call_2_contract).toBeUndefined();
    // Never advertise a payload that is not there.
    expect(escalated.guidance).not.toContain('call_2_contract.proposal_choices');
    expect(escalated.guidance).toContain('build-worksheets-from-templates');
    expect(escalated.guidance).not.toContain('build-and-apply-worksheet');
  });
});

describe('bindTemplateTool pie slice count after apply', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(externalDiscovery.discoverInstances).mockReturnValue([]);
  });

  const pieRows = (count: number): unknown[][] =>
    Array.from({ length: count }, (_, index) => [`Region ${index}`, index * 100]);
  const summaryColumns = [
    { name: 'Region', dataType: 'string' },
    { name: 'Sales', dataType: 'real' },
  ];

  async function applyPie(
    rows: unknown[][] | ReturnType<typeof Err> | 'pending',
    bind: BinderResult = boundPieResult,
    ask = 'pie chart of Sales by Region',
    requireCompleteRequest = false,
    workbook = PIE_WORKBOOK_XML,
  ): Promise<{ body: Record<string, any>; result: Awaited<ReturnType<typeof getToolResult>> }> {
    const mocks = setupAutoApplyMocks({
      bind,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [workbook],
    });
    const result = await getToolResult({
      session: '1',
      ask,
      auto_apply: true,
      ...(requireCompleteRequest ? { requireCompleteRequest: true } : {}),
      getExecutor: summaryRowsExecutor(
        mocks,
        Array.isArray(rows) ? { columns: summaryColumns, rows } : rows,
      ),
    });
    invariant(result.content[0].type === 'text');
    return { body: JSON.parse(result.content[0].text), result };
  }

  const PIE_ASK = 'pie chart of Sales by Region';
  const applyPieOn = (
    workbook: string,
  ): Promise<{ body: Record<string, any>; result: Awaited<ReturnType<typeof getToolResult>> }> =>
    applyPie(pieRows(13), boundPieResult, PIE_ASK, false, workbook);
  function expectUncertainPieGuidance(guidance: string, caption = 'Region'): void {
    expect(guidance).toContain(POST_APPLY_UNCERTAINTY_GUIDANCE);
    expect(guidance).toContain(`has 13 slices of ${caption}`);
    expect(guidance).toContain('A sorted bar would read better; offer it to the user.');
    expect(guidance).not.toContain('call bind-template with ask');
    expect(guidance).not.toContain('nothing more is needed');
    expect(guidance).not.toContain('already on the sheet');
  }
  const pieCoverage = {
    version: 1 as const,
    kind: 'complete_single_sheet_binding' as const,
    template: 'part-to-whole-pie-chart',
    askSha256: createHash('sha256').update(PIE_ASK, 'utf8').digest('hex'),
  };

  describe.each([
    ['plain', false],
    ['complete request', true],
  ])('evidence gating (%s)', (_label, complete) => {
    async function run(rows: number): Promise<{
      body: Record<string, any>;
      result: CallToolResult;
      remembered: unknown;
    }> {
      const mocks = setupAutoApplyMocks({
        bind: complete ? { ...boundPieResult, requestCoverage: pieCoverage } : boundPieResult,
        inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
        workbookReads: [PIE_WORKBOOK_XML],
      });
      sessionRouteState.clear();
      const result = await getToolResult({
        session: '1',
        ask: PIE_ASK,
        auto_apply: true,
        ...(complete ? { requireCompleteRequest: true } : {}),
        getExecutor: summaryRowsExecutor(mocks, {
          columns: summaryColumns,
          rows: pieRows(rows),
        }),
      });
      invariant(result.content[0].type === 'text');
      return {
        body: JSON.parse(result.content[0].text) as Record<string, any>,
        result,
        remembered: sessionRouteState.getAppliedSheet(
          '1',
          appliedSheetSignature(boundPieResult.args),
        ),
      };
    }

    it('12 rows: terminal success with evidence, done, and sheet memory', async () => {
      const { body, result, remembered } = await run(12);
      expect(body.pie_slice_warning).toBeUndefined();
      expect(body.guidance).not.toContain('slices of');
      expect(body.completionEvidence).toBeDefined();
      expect(result.structuredContent?.completionEvidence).toBeDefined();
      expect((result.structuredContent?.nextAction as { kind: string }).kind).toBe('done');
      expect(remembered).toBeDefined();
    });

    it.each([13, 21])(
      '%i rows: no evidence, not done, no sheet memory, offer in guidance',
      async (n) => {
        const { body, result, remembered } = await run(n);
        expect(body.applied).toBe(true);
        expect(body.completionEvidence).toBeUndefined();
        expect(result.structuredContent?.completionEvidence).toBeUndefined();
        expect(
          (result.structuredContent?.nextAction as { kind: string } | undefined)?.kind,
        ).not.toBe('done');
        expect(remembered).toBeUndefined();
        expect(body.pie_slice_warning).toEqual({
          field: 'Region',
          rows: n,
          max: 12,
          rows_exceed_preview: n > 20,
        });
        expect(body.guidance).toContain(
          `The pie is already on the sheet and has ${n > 20 ? 'more than 20' : n} slices of Region, above the workable maximum of 12.`,
        );
        expect(body.guidance).toContain(
          'A sorted bar of Sales by Region would read better. Offer to build it; only if the user says yes, call bind-template with ask "sorted bar chart of Sales by Region" and target_worksheet "Sales by Region".',
        );
        expect(body.guidance).toContain('If the user wants the pie, nothing more is needed.');
        expect(body.guidance).not.toContain('Do NOT call bind-template again');
      },
    );
  });

  it('falls back to a bare offer when captions do not resolve', async () => {
    const { body } = await applyPie(pieRows(13), {
      ...boundPieResult,
      args: {
        ...boundPieResult.args,
        field_mapping: {
          '{{field_base_1}}': '[Nope].[none:Missing:nk]',
          '{{field_base_2}}': '[Nope].[sum:Missing2:qk]',
        },
      },
    } as BinderResult);
    expect(body.pie_slice_warning.field).toBe('the slice field');
    expect(body.guidance).toContain('A sorted bar would read better; offer it to the user.');
    expect(body.guidance).not.toContain('call bind-template with ask');
  });

  it('does not touch a non-pie template with many rows', async () => {
    const { body, result } = await applyPie(pieRows(50), {
      ...boundResult,
      args: {
        ...boundResult.args,
        template_name: 'ranking-ordered-bar',
        field_mapping: {
          Region: '[Superstore].[none:Region:nk]',
          Sales: '[Superstore].[sum:Sales:qk]',
        },
      },
    } as BinderResult);
    expect(body.pie_slice_warning).toBeUndefined();
    expect(body.guidance).not.toContain('slices of');
    expect(result.structuredContent?.nextAction).toMatchObject({ kind: 'done' });
  });

  it('uncertain apply (readback unavailable): slice count and a bare offer only', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundPieResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [PIE_WORKBOOK_XML],
    });
    const base = summaryRowsExecutor(mocks, { columns: summaryColumns, rows: pieRows(13) });
    const executor = await base('1');
    executor.getWorksheetDiagnostics = vi
      .fn()
      .mockResolvedValue(Err({ type: 'command-timed-out', error: 'diagnostics timeout' }));
    const result = await getToolResult({
      session: '1',
      ask: PIE_ASK,
      auto_apply: true,
      getExecutor: vi.fn().mockResolvedValue(executor),
    });
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expectUncertainPieGuidance(body.guidance);
  });

  it('promise-failed apply (dropped mark): slice count and a bare offer only', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundPieResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
    });
    let read = 0;
    vi.spyOn(getWorkbookXmlModule, 'getWorkbookXml').mockImplementation(async () =>
      Ok(
        read++ === 0
          ? XML
          : INJECTED_RANKING_WORKBOOK_XML.replace(
              "<mark class='Bar' />",
              "<mark class='Circle' />",
            ),
      ),
    );
    const result = await getToolResult({
      session: '1',
      ask: PIE_ASK,
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, { columns: summaryColumns, rows: pieRows(13) }),
    });
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expectUncertainPieGuidance(body.guidance, 'the slice field');
  });

  it('unfilled encodings: drops the "nothing more is needed" line', async () => {
    const { body } = await applyPie(pieRows(13), {
      ...boundPieResult,
      encodings: { filled: [], unfilled: ['tooltip'] },
    });
    expect(body.guidance).toContain('slices of Region');
    expect(body.guidance).not.toContain('nothing more is needed');
    expect(body.guidance).not.toContain('call bind-template with ask');
  });

  it.each([
    ['a filter', { filters: [{ field: 'Region', values: ['Region 1'] }] }],
    ['a context filter', { filters: [{ field: 'Region', values: ['Region 1'], context: true }] }],
    ['top_n', { top_n: 5 }],
    [
      'an AVG derivation',
      {
        field_mapping: {
          '{{field_base_1}}': '[Superstore].[none:Region:nk]',
          '{{field_base_2}}': '[Superstore].[avg:Sales:qk]',
        },
      },
    ],
    [
      'a COUNT derivation',
      {
        field_mapping: {
          '{{field_base_1}}': '[Superstore].[none:Region:nk]',
          '{{field_base_2}}': '[Superstore].[cnt:Sales:qk]',
        },
      },
    ],
  ])('a pie with %s gets the generic offer, not a call that drops it', async (_label, extra) => {
    const { body } = await applyPie(pieRows(13), {
      ...boundPieResult,
      args: { ...boundPieResult.args, ...extra },
    } as BinderResult);
    expect(body.pie_slice_warning).toMatchObject({ field: 'Region', rows: 13 });
    expect(body.guidance).toContain('A sorted bar would read better; offer it to the user.');
    expect(body.guidance).not.toContain('call bind-template with ask');
  });

  it('a plain SUM unfiltered pie still gets the concrete bar call', async () => {
    const { body } = await applyPie(pieRows(13));
    expect(body.guidance).toContain(
      'call bind-template with ask "sorted bar chart of Sales by Region" and target_worksheet "Sales by Region".',
    );
  });

  async function applyFilteredPie(
    workbook: string,
    filterField: string,
  ): Promise<{ body: Record<string, any>; result: CallToolResult }> {
    const mocks = setupAutoApplyMocks({
      bind: {
        ...boundPieResult,
        args: { ...boundPieResult.args, filters: [{ field: filterField, values: ['A'] }] },
      },
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [workbook],
    });
    const result = await getToolResult({
      session: '1',
      ask: PIE_ASK,
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, { columns: summaryColumns, rows: pieRows(13) }),
    });
    invariant(result.content[0].type === 'text');
    return { body: JSON.parse(result.content[0].text), result };
  }

  it('a skipped filter suppresses "nothing more is needed" and withholds done', async () => {
    const { body, result } = await applyFilteredPie(PIE_WORKBOOK_XML, 'Segment');
    expect(body.warnings).toEqual(['filter splice skipped: no unique field named "Segment"']);
    expect(body.pie_slice_warning).toMatchObject({ rows: 13 });
    expect(body.guidance).toContain('slices of Region');
    expect(body.guidance).not.toContain('nothing more is needed');
    expect(body.completionEvidence).toBeUndefined();
    expect(result.structuredContent?.completionEvidence).toBeUndefined();
    expect((result.structuredContent?.nextAction as { kind: string } | undefined)?.kind).not.toBe(
      'done',
    );
  });

  it('an injector warning suppresses "nothing more is needed"', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundPieResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML, warnings: ['dropped x'] },
      workbookReads: [PIE_WORKBOOK_XML],
    });
    const result = await getToolResult({
      session: '1',
      ask: PIE_ASK,
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, { columns: summaryColumns, rows: pieRows(13) }),
    });
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.guidance).toContain('slices of Region');
    expect(body.guidance).not.toContain('nothing more is needed');
  });

  it('a binder warning suppresses "nothing more is needed"', async () => {
    const { body } = await applyPie(pieRows(13), {
      ...boundPieResult,
      warnings: ['avoid_when: pie with many slices'],
    } as BinderResult);
    expect(body.guidance).toContain('slices of Region');
    expect(body.guidance).not.toContain('nothing more is needed');
  });

  it('operation path: a currency caveat suppresses "nothing more is needed"', async () => {
    const { body } = await applyPieOn(CURRENCY_WORKBOOK_XML);
    expect(body.requestCoverage).toBeUndefined();
    expect(body.guidance).toContain('summed across [Currency Code] without conversion');
    expect(body.guidance).toContain('slices of Region');
    expect(body.guidance).not.toContain('nothing more is needed');
  });

  it('operation path: an applied tool default suppresses "nothing more is needed"', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundPieResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      // Profit resolves, so the context-measure garnish lands without adding a base warning.
      workbookReads: [
        PIE_WORKBOOK_XML.replace(
          '    </datasource>',
          "      <column caption='Profit' name='[Profit]' role='measure' type='quantitative' datatype='real' />\n    </datasource>",
        ),
      ],
    });
    vi.mocked(binderModule.bindTemplate)
      .mockResolvedValueOnce(recommendedProposeResult)
      .mockResolvedValueOnce(boundPieResult);
    const result = await getToolResult({
      session: '1',
      ask: PIE_ASK,
      auto_apply: true,
      getExecutor: summaryRowsExecutor(mocks, { columns: summaryColumns, rows: pieRows(13) }),
    });
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.requestCoverage).toBeUndefined();
    expect(body.applied_default).toMatchObject({ measure: 'Sales', context_measures: ['Profit'] });
    expect(body.warnings).toBeUndefined();
    expect(body.guidance).toContain('slices of Region');
    expect(body.guidance).not.toContain('nothing more is needed');
  });

  it('operation path: readback evidence (native invalid field) suppresses "nothing more is needed"', async () => {
    const mocks = setupAutoApplyMocks({
      bind: boundPieResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [PIE_WORKBOOK_XML],
    });
    const executor = await summaryRowsExecutor(mocks, {
      columns: summaryColumns,
      rows: pieRows(13),
    })('1');
    executor.getWorksheetDiagnostics = vi.fn(async (worksheetId: string) =>
      Ok({
        worksheets: [
          {
            worksheetId,
            status: 'complete',
            invalidFields: [
              {
                fieldName: '[none:Region:nk]',
                shelf: 'color',
                marksSpecificationId: 'marks-1',
                encodingType: 'color',
                reason: 'Field is unavailable.',
              },
            ],
          },
        ],
      }),
    ) as unknown as typeof executor.getWorksheetDiagnostics;
    const result = await getToolResult({
      session: '1',
      ask: PIE_ASK,
      auto_apply: true,
      getExecutor: vi.fn().mockResolvedValue(executor),
    });
    invariant(result.content[0].type === 'text');
    const body = JSON.parse(result.content[0].text);
    expect(body.requestCoverage).toBeUndefined();
    expect(body.guidance).toContain('Field verification failed after apply');
    expect(body.guidance).toContain('slices of');
    expect(body.guidance).not.toContain('nothing more is needed');
  });

  it('complete request: a pie-only withhold names the slice count, not a failed requirement', async () => {
    const { body } = await applyPie(
      pieRows(13),
      { ...boundPieResult, requestCoverage: pieCoverage },
      PIE_ASK,
      true,
    );
    expect(body.guidance).toContain(
      'Completion evidence was withheld only because of the pie slice count below.',
    );
    expect(body.guidance).not.toContain('did not satisfy every complete request');
    expect(body.guidance).toContain('If the user wants the pie, nothing more is needed.');
  });

  it('complete request: a pie plus another withhold reason keeps the generic withhold line', async () => {
    const { body } = await applyPie(
      pieRows(13),
      {
        ...boundPieResult,
        args: { ...boundPieResult.args, filters: [{ field: 'Segment', values: ['A'] }] },
        requestCoverage: pieCoverage,
      },
      PIE_ASK,
      true,
    );
    expect(body.guidance).toContain(
      'did not satisfy every complete request verification requirement',
    );
    expect(body.guidance).not.toContain('only because of the pie slice count');
    expect(body.guidance).not.toContain('nothing more is needed');
  });

  describe('keep_large_pie (user already chose the pie)', () => {
    const pieSlots = (): any[] => [
      { slot_id: 'field_base_1', role: ['dimension'], kind: 'categorical', required: true },
      { slot_id: 'field_base_2', role: ['measure'], kind: 'quantitative', required: true },
    ];
    const piePropose = (): BinderResult => ({
      ...proposeResult,
      llm_input: {
        ...(proposeResult as Extract<BinderResult, { status: 'propose' }>).llm_input,
        ask: PIE_ASK,
        candidate_templates: [
          {
            template: 'part-to-whole-pie-chart',
            description: 'Pie',
            intent_keywords: ['pie'],
            slots: pieSlots(),
          },
          {
            template: 'ranking-ordered-bar',
            description: 'Ordered bar',
            intent_keywords: ['ranking'],
            slots: pieSlots(),
          },
        ],
      } as Extract<BinderResult, { status: 'propose' }>['llm_input'],
    });
    const pieGateEscalate: BinderResult = {
      status: 'escalate',
      reason: 'kind-mismatch',
      blockers: [
        {
          code: 'kind-mismatch',
          detail:
            'pie slice field "Region" has 49 distinct values, above the workable maximum of 12',
          pie_slice_gate: true,
          datasource: 'Superstore',
        },
      ],
    };
    const pieProposal: BindingProposal & { confidence: number } = {
      template: 'part-to-whole-pie-chart',
      title: 'Sales by Region',
      bindings: [
        { slot_id: 'field_base_1', field: 'Region' },
        { slot_id: 'field_base_2', field: 'Sales' },
      ],
      confidence: 1,
    };

    function pieMocks(
      bind: BinderResult = boundPieResult,
    ): TableauDesktopToolContext['getExecutor'] {
      const mocks = setupAutoApplyMocks({
        bind,
        inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
        workbookReads: [PIE_WORKBOOK_XML],
      });
      sessionRouteState.clear();
      return summaryRowsExecutor(mocks, { columns: summaryColumns, rows: pieRows(13) });
    }

    function parse(result: CallToolResult): {
      body: Record<string, any>;
      result: CallToolResult;
      remembered: unknown;
    } {
      invariant(result.content[0].type === 'text');
      return {
        body: JSON.parse(result.content[0].text),
        result,
        remembered: sessionRouteState.getAppliedSheet(
          '1',
          appliedSheetSignature(boundPieResult.args),
        ),
      };
    }

    function expectPieWarnsAndNotDone({ body, result }: ReturnType<typeof parse>): void {
      expect(body.applied).toBe(true);
      expect(body.pie_slice_warning).toMatchObject({ rows: 13 });
      expect(body.completionEvidence).toBeUndefined();
      expect((result.structuredContent?.nextAction as { kind: string } | undefined)?.kind).not.toBe(
        'done',
      );
    }

    // Call 1 proposes, Call 2 hits the pie gate (grant), Call 3 resubmits with the flag.
    async function confirmedPie(
      bind: BinderResult = boundPieResult,
    ): Promise<ReturnType<typeof parse>> {
      const getExecutor = pieMocks(bind);
      vi.mocked(binderModule.bindTemplate)
        .mockResolvedValueOnce(piePropose())
        .mockResolvedValueOnce(pieGateEscalate)
        .mockResolvedValueOnce(bind);
      await getToolResult({ session: '1', ask: PIE_ASK, getExecutor });
      const blocked = await getToolResult({
        session: '1',
        ask: PIE_ASK,
        proposal: pieProposal,
        auto_apply: true,
        getExecutor,
      });
      invariant(blocked.content[0].type === 'text');
      expect(JSON.parse(blocked.content[0].text).reason).toBe('pie_slice_limit');
      return parse(
        await getToolResult({
          session: '1',
          ask: PIE_ASK,
          proposal: pieProposal,
          auto_apply: true,
          keep_large_pie: true,
          getExecutor,
        }),
      );
    }

    it('(a) confirmed via the gate: 13 rows apply with no warning, done and evidence mint', async () => {
      const { body, result, remembered } = await confirmedPie();
      expect(vi.mocked(binderModule.bindTemplate).mock.calls[2]?.[0]).toMatchObject({
        proposal: pieProposal,
        keepLargePie: true,
      });
      expect(body.applied).toBe(true);
      expect(body.pie_slice_warning).toBeUndefined();
      expect(body.guidance).not.toContain('slices of');
      expect(body.guidance).not.toContain('sorted bar');
      expect(body.completionEvidence).toMatchObject({ coverage: 'applied_operation' });
      expect(result.structuredContent?.completionEvidence).toBeDefined();
      expect((result.structuredContent?.nextAction as { kind: string }).kind).toBe('done');
      expect(remembered).toBeDefined();
    });

    it('(b) 13 rows without the flag: still warns and withholds done', async () => {
      const getExecutor = pieMocks();
      expectPieWarnsAndNotDone(
        parse(await getToolResult({ session: '1', ask: PIE_ASK, auto_apply: true, getExecutor })),
      );
    });

    it('(c) a confirmed pie with a skipped filter still withholds done', async () => {
      const { body, result } = await confirmedPie({
        ...boundPieResult,
        args: { ...boundPieResult.args, filters: [{ field: 'Segment', values: ['A'] }] },
      });
      expect(body.pie_slice_warning).toBeUndefined();
      expect(body.warnings).toEqual(['filter splice skipped: no unique field named "Segment"']);
      expect(body.completionEvidence).toBeUndefined();
      expect(result.structuredContent?.completionEvidence).toBeUndefined();
      expect((result.structuredContent?.nextAction as { kind: string } | undefined)?.kind).not.toBe(
        'done',
      );
    });

    it('(d) the flag on Call 1 with no proposal still warns', async () => {
      const getExecutor = pieMocks();
      expectPieWarnsAndNotDone(
        parse(
          await getToolResult({
            session: '1',
            ask: PIE_ASK,
            auto_apply: true,
            keep_large_pie: true,
            getExecutor,
          }),
        ),
      );
    });

    it('(e) the flag on a first Call 2 with no prior grant still warns', async () => {
      const getExecutor = pieMocks();
      vi.mocked(binderModule.bindTemplate)
        .mockResolvedValueOnce(piePropose())
        .mockResolvedValueOnce(boundPieResult);
      await getToolResult({ session: '1', ask: PIE_ASK, getExecutor });
      expectPieWarnsAndNotDone(
        parse(
          await getToolResult({
            session: '1',
            ask: PIE_ASK,
            proposal: pieProposal,
            auto_apply: true,
            keep_large_pie: true,
            getExecutor,
          }),
        ),
      );
    });
  });

  it('a clean pie with 13 rows keeps "nothing more is needed"', async () => {
    const { body } = await applyPie(pieRows(13));
    expect(body.guidance).toContain('If the user wants the pie, nothing more is needed.');
  });

  const boundBarResult: BinderResult = {
    ...boundResult,
    args: {
      ...boundResult.args,
      template_name: 'ranking-ordered-bar',
      field_mapping: {
        Region: '[Superstore].[none:Region:nk]',
        Sales: '[Superstore].[sum:Sales:qk]',
      },
    },
  } as BinderResult;

  function withBothTemplates(): void {
    const catalog = mockedRuntimeCatalog();
    vi.mocked(runtimeTemplateCatalogModule.loadRuntimeTemplateCatalogSnapshots).mockReturnValue(
      new Map([
        ['part-to-whole-pie-chart', catalog.get('part-to-whole-pie-chart')!],
        ['ranking-ordered-bar', catalog.get('ranking-ordered-bar')!],
      ]),
    );
  }

  async function reaskOutput(viaCall2: boolean): Promise<unknown> {
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');
    const mocks = setupAutoApplyMocks({
      bind: boundPieResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [PIE_WORKBOOK_XML],
    });
    const mocked = vi.mocked(binderModule.bindTemplate);
    if (viaCall2) {
      mocked.mockResolvedValueOnce(proposeResult).mockResolvedValue(boundPieResult);
    } else {
      mocked.mockResolvedValue(boundPieResult);
    }
    const getExecutor = summaryRowsExecutor(mocks, { columns: summaryColumns, rows: pieRows(13) });
    const ask = 'pie chart of Sales by Region';
    await getToolResult({ session: '1', ask, auto_apply: true, getExecutor });
    if (viaCall2) {
      await getToolResult({
        session: '1',
        ask,
        auto_apply: true,
        proposal: sampleProposal,
        getExecutor,
      });
    }
    const again = await getToolResult({ session: '1', ask, auto_apply: true, getExecutor });
    invariant(again.content[0].type === 'text');
    const out = JSON.parse(again.content[0].text);
    return { isError: again.isError, status: out.status, reason: out.reason, applied: out.applied };
  }

  async function guidedRebuildBody(viaCall2: boolean): Promise<Record<string, unknown>> {
    vi.mocked(classifyWorksheetReplaceTarget).mockReturnValue('replaceable');
    const mocks = setupAutoApplyMocks({
      bind: boundPieResult,
      inject: { ok: true, xml: INJECTED_RANKING_WORKBOOK_XML },
      workbookReads: [PIE_WORKBOOK_XML],
    });
    withBothTemplates();
    const mocked = vi.mocked(binderModule.bindTemplate);
    if (viaCall2) mocked.mockResolvedValueOnce(proposeResult);
    // Order: [propose], pie bind, [Call-2 dry re-classify], the offered-bar dry bind, the real rebuild.
    mocked.mockResolvedValueOnce(boundPieResult);
    if (viaCall2) mocked.mockResolvedValueOnce(boundBarResult);
    mocked.mockResolvedValueOnce(boundBarResult).mockResolvedValueOnce(boundBarResult);
    const getExecutor = summaryRowsExecutor(mocks, { columns: summaryColumns, rows: pieRows(13) });
    const ask = 'pie chart of Sales by Region';
    await getToolResult({ session: '1', ask, auto_apply: true, getExecutor });
    if (viaCall2) {
      await getToolResult({
        session: '1',
        ask,
        auto_apply: true,
        proposal: sampleProposal,
        getExecutor,
      });
    }
    const rebuild = await getToolResult({
      session: '1',
      ask: 'sorted bar chart of Sales by Region',
      auto_apply: true,
      target_worksheet: 'Sales by Region',
      getExecutor,
    });
    invariant(rebuild.content[0].type === 'text');
    expect(mocked).toHaveBeenCalledTimes(viaCall2 ? 5 : 3);
    return JSON.parse(rebuild.content[0].text);
  }

  it('7a: the offered sorted-bar rebuild is not blocked after a flagged Call-1 pie', async () => {
    const body = await guidedRebuildBody(false);
    expect(body.reason).toBeUndefined();
    expect(body.applied).toBe(true);
  });

  it('7b: the offered sorted-bar rebuild is not blocked after a flagged Call-2 pie', async () => {
    const body = await guidedRebuildBody(true);
    expect(body.reason).toBeUndefined();
    expect(body.applied).toBe(true);
  });

  it('known gap: re-asking the original pie ask after a flagged Call-1 pie', async () => {
    expect(await reaskOutput(false)).toMatchInlineSnapshot(`
      {
        "applied": undefined,
        "isError": true,
        "reason": "awaiting_proposal",
        "status": "blocked",
      }
    `);
  });

  it('known gap: re-asking the original pie ask after a flagged Call-2 pie', async () => {
    expect(await reaskOutput(true)).toMatchInlineSnapshot(`
      {
        "applied": undefined,
        "isError": true,
        "reason": "fallback_required",
        "status": "blocked",
      }
    `);
  });

  it('adds no flag when the summary read errors (known gap: unchecked)', async () => {
    const { body } = await applyPie(Err({ type: 'command-timed-out', error: 'boom' }));
    expect(body.pie_slice_warning).toBeUndefined();
    expect(body.summary_rows_error).toBeDefined();
  });
});
