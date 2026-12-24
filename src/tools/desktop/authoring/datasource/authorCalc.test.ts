import { CallToolResult } from '@modelcontextprotocol/server';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Err, Ok } from 'ts-results-es';

import { makeExecutorMock } from '../../../../desktop/externalApi/executor.mock.js';
import { ExternalApiToolExecutor } from '../../../../desktop/externalApi/executorTypes.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import { getAuthorCalcTool } from './authorCalc.js';
import {
  authorCalculationsInWorkbook,
  authorCalculationsWithValidation,
  type CalcSpec,
  layerCalculationsByDependency,
  prepareCalculationsInWorkbook,
} from './authorCalcCore.js';

const BASE_XML = [
  "<?xml version='1.0' encoding='utf-8'?>",
  "<workbook version='18.1'>",
  '<datasources>',
  "<datasource name='Superstore'>",
  "<column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
  "<column caption='Region' datatype='string' name='[Region]' role='dimension' type='nominal' />",
  '</datasource>',
  '</datasources>',
  "<worksheets><worksheet name='Sheet 1' /></worksheets>",
  '</workbook>',
].join('');

const EMBEDDED_PUBLISHED_DATASOURCE =
  "<datasource name='Published Metadata'><column name='[ARR]' /></datasource>";
const PUBLISHED_BASE_XML = [
  "<?xml version='1.0' encoding='utf-8'?>",
  "<workbook version='18.1'><datasources><datasource name='Published'>",
  "<connection class='sqlproxy'><metadata-records><metadata-record><attributes><attribute>",
  `<![CDATA[${EMBEDDED_PUBLISHED_DATASOURCE}]]>`,
  '</attribute></attributes></metadata-record></metadata-records></connection>',
  "<column caption='ARR' datatype='integer' name='[ARR]' role='measure' type='quantitative' />",
  "</datasource></datasources><worksheets><worksheet name='Sheet 1' /></worksheets></workbook>",
].join('');

const LEGACY_NAMED_CONNECTION_XML = [
  "<?xml version='1.0' encoding='utf-8'?>",
  "<workbook version='18.1'><datasources>",
  "<datasource inline='true' name='Sample - Superstore'>",
  "<connection class='federated'><named-connections>",
  "<named-connection caption='Sample - Superstore' name='excel-direct.0oz123' />",
  '</named-connections></connection>',
  "<column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' />",
  '</datasource></datasources>',
  "<worksheets><worksheet name='Sheet 1' /></worksheets></workbook>",
].join('');

const MODERN_CAPTIONED_DATASOURCE_XML = [
  "<?xml version='1.0' encoding='utf-8'?>",
  "<workbook version='18.1'><datasources>",
  "<datasource caption='Orders' inline='true' name='federated.orders'>",
  "<connection class='federated'><named-connections>",
  "<named-connection caption='Orders' name='textscan.orders' />",
  '</named-connections></connection>',
  "<column caption='Sales' datatype='real' name='[sales]' role='measure' type='quantitative' />",
  '</datasource>',
  "<datasource caption='h6-gross-margin-calc' inline='true' name='federated.csv040059ff380b040059ff380b'>",
  "<connection class='federated'><named-connections>",
  "<named-connection caption='h6-gross-margin-calc' name='textscan.csv040059ff380b040059ff380b' />",
  '</named-connections></connection>',
  "<column caption='Quantity' datatype='integer' name='[quantity]' role='measure' type='quantitative' />",
  '</datasource></datasources>',
  "<worksheets><worksheet name='Sheet 1' /></worksheets></workbook>",
].join('');

const INTERNAL_NAME_CAPTION_COLLISION_XML = [
  "<?xml version='1.0' encoding='utf-8'?>",
  "<workbook version='18.1'><datasources>",
  "<datasource caption='Primary Orders' inline='true' name='federated.primary'>",
  "<connection class='federated'><named-connections>",
  "<named-connection caption='Primary Orders' name='textscan.primary' />",
  '</named-connections></connection>',
  "<column caption='Primary Sales' datatype='real' name='[primary_sales]' role='measure' type='quantitative' />",
  '</datasource>',
  "<datasource caption='federated.primary' inline='true' name='federated.secondary'>",
  "<connection class='federated'><named-connections>",
  "<named-connection caption='Secondary Orders' name='textscan.secondary' />",
  '</named-connections></connection>',
  "<column caption='Secondary Sales' datatype='real' name='[secondary_sales]' role='measure' type='quantitative' />",
  '</datasource></datasources>',
  "<worksheets><worksheet name='Sheet 1' /></worksheets></workbook>",
].join('');

describe('authorCalcTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (vi.isMockFunction(Date.now)) {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it('splices an escaped calculation into the target datasource and verifies readback', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Profit & "Growth"',
        formula: 'IF [Sales] < 10 AND [Region] = \'West\' THEN "A & B" END',
      },
      readbackXml: withColumn(
        BASE_XML,
        "<column caption='Profit &amp; &quot;Growth&quot;' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='IF [Sales] &lt; 10 AND [Region] = &apos;West&apos; THEN &quot;A &amp; B&quot; END' /></column>",
      ),
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toEqual({
      calcName: '[Calculation_1700000000000]',
      caption: 'Profit & "Growth"',
      datasourceId: 'Superstore',
      hint: 'reference it by caption in a build-worksheets-from-templates fieldMapping (name the caption plus a chart shape)',
    });

    expect(appliedDocumentXml(applyWorkbookDocument)).toContain(
      "<column caption='Profit &amp; &quot;Growth&quot;' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='IF [Sales] &lt; 10 AND [Region] = &apos;West&apos; THEN &quot;A &amp; B&quot; END' /></column>",
    );
  });

  it('keeps a legacy friendly top-level datasource name instead of its nested connection id', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const calcXml =
      "<column caption='Double Sales' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[Sales] * 2' /></column>";
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Double Sales',
        formula: '[Sales] * 2',
        datasourceId: 'Sample - Superstore',
      },
      initialXml: LEGACY_NAMED_CONNECTION_XML,
      readbackXml: withColumnInDatasource(
        LEGACY_NAMED_CONNECTION_XML,
        'Sample - Superstore',
        calcXml,
      ),
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).datasourceId).toBe('Sample%20-%20Superstore');
    const appliedXml = appliedDocumentXml(applyWorkbookDocument);
    expect(datasourceBlock(appliedXml, 'Sample - Superstore')).toContain(calcXml);
    expect(JSON.parse(result.content[0].text).datasourceId).not.toBe('excel-direct.0oz123');
  });

  it('resolves a URL-encoded datasource id to its internal name', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const calcXml =
      "<column caption='Double Sales' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[Sales] * 2' /></column>";
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Double Sales',
        formula: '[Sales] * 2',
        datasourceId: encodeURIComponent('Sample - Superstore'),
      },
      initialXml: LEGACY_NAMED_CONNECTION_XML,
      readbackXml: withColumnInDatasource(
        LEGACY_NAMED_CONNECTION_XML,
        'Sample - Superstore',
        calcXml,
      ),
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).datasourceId).toBe('Sample%20-%20Superstore');
    expect(
      datasourceBlock(appliedDocumentXml(applyWorkbookDocument), 'Sample - Superstore'),
    ).toContain(calcXml);
  });

  it('resolves a unique visible datasource caption to its top-level internal name', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const calcXml =
      "<column caption='Double Quantity' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[quantity] * 2' /></column>";
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Double Quantity',
        formula: '[Quantity] * 2',
        datasourceId: 'h6-gross-margin-calc',
      },
      initialXml: MODERN_CAPTIONED_DATASOURCE_XML,
      readbackXml: withColumnInDatasource(
        MODERN_CAPTIONED_DATASOURCE_XML,
        'federated.csv040059ff380b040059ff380b',
        calcXml,
      ),
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).datasourceId).toBe(
      'federated.csv040059ff380b040059ff380b',
    );
    const appliedXml = appliedDocumentXml(applyWorkbookDocument);
    expect(datasourceBlock(appliedXml, 'federated.csv040059ff380b040059ff380b')).toContain(calcXml);
    expect(datasourceBlock(appliedXml, 'federated.orders')).not.toContain(calcXml);
    expect(JSON.parse(result.content[0].text).datasourceId).not.toBe(
      'textscan.csv040059ff380b040059ff380b',
    );
  });

  it('prefers an exact top-level internal name over a colliding datasource caption', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const calcXml =
      "<column caption='Double Primary Sales' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[primary_sales] * 2' /></column>";
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Double Primary Sales',
        formula: '[primary_sales] * 2',
        datasourceId: 'federated.primary',
      },
      initialXml: INTERNAL_NAME_CAPTION_COLLISION_XML,
      readbackXml: withColumnInDatasource(
        INTERNAL_NAME_CAPTION_COLLISION_XML,
        'federated.primary',
        calcXml,
      ),
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text).datasourceId).toBe('federated.primary');
    const appliedXml = appliedDocumentXml(applyWorkbookDocument);
    expect(datasourceBlock(appliedXml, 'federated.primary')).toContain(calcXml);
    expect(datasourceBlock(appliedXml, 'federated.secondary')).not.toContain(calcXml);
    expect(JSON.parse(result.content[0].text).datasourceId).not.toBe('textscan.primary');
  });

  it('rejects an ambiguous datasource caption before apply and lists internal choices', async () => {
    const duplicateCaptionXml = MODERN_CAPTIONED_DATASOURCE_XML.replace(
      "caption='Orders'",
      "caption='h6-gross-margin-calc'",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Double Quantity',
        formula: '[Quantity] * 2',
        datasourceId: 'h6-gross-margin-calc',
      },
      initialXml: duplicateCaptionXml,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('ambiguous');
    expect(result.content[0].text).toContain('federated.orders');
    expect(result.content[0].text).toContain('federated.csv040059ff380b040059ff380b');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('rejects calc readback from a different internal datasource', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const calcXml =
      "<column caption='Double Quantity' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[quantity] * 2' /></column>";
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Double Quantity',
        formula: '[Quantity] * 2',
        datasourceId: 'federated.csv040059ff380b040059ff380b',
      },
      initialXml: MODERN_CAPTIONED_DATASOURCE_XML,
      readbackXml: withColumnInDatasource(
        MODERN_CAPTIONED_DATASOURCE_XML,
        'federated.orders',
        calcXml,
      ),
    });

    expect(applyWorkbookDocument).toHaveBeenCalledOnce();
    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('did not apply');
  });

  it('rejects a caption collision before loading metadata', async () => {
    const xml = withColumn(
      BASE_XML,
      "<column caption='Profit' datatype='real' name='[Profit]' role='measure' type='quantitative' />",
    );

    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Profit', formula: '[Sales] * 0.2' },
      initialXml: xml,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      'caption collision — pick a new caption or use the existing field',
    );
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('splices legally into a REAL Desktop document (regression: relation columns + clones + build comment)', async () => {
    // Author-calc bugs were invisible to synthetic fixtures and cost a live run to find.
    // This replays the tool against a real saved document.
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const realXml = readFileSync(
      join(
        process.cwd(),
        'src',
        'tools',
        'desktop',
        'authoring',
        'datasource',
        '__fixtures__',
        'real-superstore-document.twb.xml',
      ),
      'utf8',
    );
    const calcXml =
      "<column caption='Replay Tier' datatype='string' name='[Calculation_1700000000000]' role='dimension' type='nominal'><calculation class='tableau' formula='IF SUM([Profit]) &gt; 0 THEN &apos;Top&apos; ELSE &apos;Bottom&apos; END' /></column>";
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Replay Tier',
        formula: "IF SUM([Profit]) > 0 THEN 'Top' ELSE 'Bottom' END",
        role: 'dimension',
        datatype: 'string',
      },
      initialXml: realXml,
      readbackXml: realXml.replace('</datasource>', `${calcXml}</datasource>`),
    });

    expect(result.isError).toBe(false);
    const loaded = appliedDocumentXml(applyWorkbookDocument);
    const at = loaded.indexOf("caption='Replay Tier'");
    expect(at).toBeGreaterThan(-1);
    // legal position: NOT inside <relation>…</relation>, and inside the first datasource
    const relStart = loaded.lastIndexOf('<relation', at);
    const relEnd = relStart === -1 ? -1 : loaded.indexOf('</relation>', relStart);
    expect(relStart === -1 || relEnd < at).toBe(true);
    expect(at).toBeLessThan(loaded.indexOf('</datasource>', at) + '</datasource>'.length);
    expect(at).toBeLessThan(loaded.indexOf('</datasources>'));
  });

  it('rejects a fabricated direct-calc field against a live-shaped workbook before dispatch', async () => {
    const realXml = readFileSync(
      join(
        process.cwd(),
        'src',
        'tools',
        'desktop',
        'authoring',
        'datasource',
        '__fixtures__',
        'real-superstore-document.twb.xml',
      ),
      'utf8',
    );

    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Unsafe Calc', formula: '[Fabricated] + [Sales]' },
      initialXml: realXml,
    });

    expect(result).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: expect.stringContaining('field reference [Fabricated] was not found'),
        },
      ],
    });
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it.each([
    {
      caption: '売上 2 倍',
      formula: '[売上] * 2',
      role: 'measure' as const,
      datatype: 'real' as const,
      encodedCaption: '&#22770;&#19978; 2 &#20493;',
    },
    {
      caption: '顧客名 敬称',
      formula: "[顧客名] + ' 様'",
      role: 'dimension' as const,
      datatype: 'string' as const,
      encodedCaption: '&#39015;&#23458;&#21517; &#25964;&#31216;',
    },
  ])(
    'authors $caption when the bundled Japanese Superstore fields use numeric character references without captions',
    async ({ caption, formula, role, datatype, encodedCaption }) => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      const japaneseXml = [
        "<?xml version='1.0' encoding='utf-8'?>",
        "<workbook version='18.1'><datasources>",
        "<datasource caption='&#12469;&#12531;&#12503;&#12523; - &#12473;&#12540;&#12497;&#12540;&#12473;&#12488;&#12450;' name='federated.10nnk8d1vgmw8q17yu76u06pnbcj'>",
        "<column datatype='real' name='[&#22770;&#19978;]' role='measure' type='quantitative' />",
        "<column datatype='string' name='[&#39015;&#23458;&#21517;]' role='dimension' type='nominal' />",
        '</datasource></datasources>',
        "<worksheets><worksheet name='Sheet 1' /></worksheets></workbook>",
      ].join('');
      const calcXml =
        `<column caption='${encodedCaption}' datatype='${datatype}' name='[Calculation_1700000000000]' role='${role}' type='${role === 'measure' ? 'quantitative' : 'nominal'}'>` +
        `<calculation class='tableau' formula='${formula.replaceAll("'", '&apos;')}' /></column>`;
      const { result, applyWorkbookDocument, validateDatasourceCalculatedField } =
        await getToolResult({
          args: { caption, formula, role, datatype },
          initialXml: japaneseXml,
          readbackXml: withColumn(japaneseXml, calcXml),
        });

      expect(result.isError).toBe(false);
      expect(validateDatasourceCalculatedField).toHaveBeenCalledWith(
        'federated.10nnk8d1vgmw8q17yu76u06pnbcj',
        { formula, caption },
        expect.anything(),
      );
      const appliedXml = appliedDocumentXml(applyWorkbookDocument);
      expect(appliedXml).toContain(`caption='${caption}'`);
      expect(appliedXml).toContain(`formula='${formula.replaceAll("'", '&apos;')}'`);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text)).toMatchObject({ caption });
    },
  );

  it('resolves sibling-calc caption references to internal names (live 2026-07-19: 5 of 6 layered calcs broken)', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const priorCalc =
      "<column caption='Member Profit' datatype='real' name='[Calculation_900]' role='measure' type='quantitative'><calculation class='tableau' formula='{ FIXED [Sub-Category] : SUM([Profit]) }' /></column>";
    const xml = BASE_XML.replace('</datasource>', `${priorCalc}</datasource>`);

    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'Top Threshold',
        formula: '{ FIXED : PERCENTILE([Member Profit], 0.80) }',
      },
      readbackXml: withColumn(
        xml,
        "<column caption='Top Threshold' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='{ FIXED : PERCENTILE([Calculation_900], 0.80) }' /></column>",
      ),
      initialXml: xml,
    });

    expect(result.isError).toBe(false);
    const loaded = appliedDocumentXml(applyWorkbookDocument);
    expect(loaded).toContain('PERCENTILE([Calculation_900], 0.80)');
    expect(loaded).not.toContain('PERCENTILE([Member Profit]');
    // base-field references (caption == name) stay untouched
    expect(loaded).toContain('{ FIXED [Sub-Category] : SUM([Profit]) }');
  });

  it('ignores worksheet-dependencies datasource clones (live 2026-07-19: splicing a clone is silently discarded)', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const xml = BASE_XML.replace(
      "<worksheets><worksheet name='Sheet 1' /></worksheets>",
      "<worksheets><worksheet name='Sheet 1'><table><view><datasources><datasource name='Superstore' /></datasources><datasource-dependencies datasource='Superstore'><column caption='Sales' datatype='real' name='[Sales]' role='measure' type='quantitative' /></datasource-dependencies></view></table></worksheet></worksheets>",
    );

    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Margin', formula: '[Sales] * 0.2' },
      initialXml: xml,
      readbackXml: withColumn(
        xml,
        "<column caption='Margin' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[Sales] * 0.2' /></column>",
      ),
    });

    expect(result.isError).toBe(false);
    // the splice must land INSIDE the top-level <datasources> block, before its close
    const loaded = appliedDocumentXml(applyWorkbookDocument);
    expect(loaded.indexOf("caption='Margin'")).toBeLessThan(loaded.indexOf('</datasources>'));
  });

  it('splices a calc after a published datasource CDATA payload and before the outer close', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const calcXml =
      "<column caption='ARR Plus Ten' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[ARR] + 10' /></column>";
    const readbackXml = PUBLISHED_BASE_XML.replace(
      '</datasource></datasources>',
      `${calcXml}</datasource></datasources>`,
    );

    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'ARR Plus Ten', formula: '[ARR] + 10' },
      initialXml: PUBLISHED_BASE_XML,
      readbackXml,
    });

    expect(result.isError).toBe(false);
    const loaded = appliedDocumentXml(applyWorkbookDocument);
    expect(loaded.slice(loaded.indexOf('<![CDATA[') + 9, loaded.indexOf(']]>'))).toBe(
      EMBEDDED_PUBLISHED_DATASOURCE,
    );
    expect(loaded.indexOf("caption='ARR Plus Ten'")).toBeGreaterThan(loaded.indexOf(']]>'));
    expect(loaded.indexOf("caption='ARR Plus Ten'")).toBeLessThan(
      loaded.lastIndexOf('</datasource>'),
    );
  });

  it('rejects a datasource name that exists only inside published metadata CDATA', async () => {
    const { result, applyWorkbookDocument } = await getToolResult({
      args: {
        caption: 'ARR Plus Ten',
        formula: '[ARR] + 10',
        datasourceId: 'Published Metadata',
      },
      initialXml: PUBLISHED_BASE_XML,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Datasource "Published Metadata" was not found');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('rejects multiple candidate datasources without a selector and lists them', async () => {
    const xml = BASE_XML.replace(
      '</datasources>',
      "<datasource name='Inventory'></datasource><datasource name='Parameters'></datasource></datasources>",
    );

    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Margin', formula: '[Sales] * 0.2' },
      initialXml: xml,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Multiple datasources found');
    expect(result.content[0].text).toContain('Superstore');
    expect(result.content[0].text).toContain('Inventory');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('errors when readback does not include the new column and caption', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_100);
    const { result } = await getToolResult({
      args: { caption: 'Margin', formula: '[Sales] * 0.2' },
      readbackXml: BASE_XML,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('load completed but did not apply');
  });

  it('surfaces guard rejection before loading metadata', async () => {
    const xmlWithoutWorksheet = BASE_XML.replace(
      "<worksheets><worksheet name='Sheet 1' /></worksheets>",
      '',
    );

    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Margin', formula: '[Sales] * 0.2' },
      initialXml: xmlWithoutWorksheet,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('at least one <datasource');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('avoids colliding with existing Calculation ids', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const xml = withColumn(
      BASE_XML,
      "<column caption='Existing' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative' />",
    );
    const readbackXml = withColumn(
      xml,
      "<column caption='Margin' datatype='real' name='[Calculation_1700000000001]' role='measure' type='quantitative'><calculation class='tableau' formula='[Sales] * 0.2' /></column>",
    );

    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Margin', formula: '[Sales] * 0.2' },
      initialXml: xml,
      readbackXml,
    });

    expect(result.isError).toBe(false);
    expect(appliedDocumentXml(applyWorkbookDocument)).toContain(
      "name='[Calculation_1700000000001]'",
    );
  });

  it('scopes loose field resolution to the selected target datasource', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const initialXml = [
      "<?xml version='1.0' encoding='utf-8'?>",
      "<workbook version='18.1'><datasources>",
      "<datasource name='Orders'>",
      "<column caption='Revenue' datatype='real' name='[revenue]' role='measure' type='quantitative' />",
      '</datasource>',
      "<datasource name='Inventory'>",
      "<column caption='Cost' datatype='real' name='[cost]' role='measure' type='quantitative' />",
      '</datasource>',
      "</datasources><worksheets><worksheet name='Sheet 1' /></worksheets></workbook>",
    ].join('');
    const calcXml =
      "<column caption='Scoped Calc' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[Revenue] + 1' /></column>";
    const readbackXml = initialXml.replace(
      "<column caption='Cost' datatype='real' name='[cost]' role='measure' type='quantitative' />",
      `<column caption='Cost' datatype='real' name='[cost]' role='measure' type='quantitative' />${calcXml}`,
    );
    const applyWorkbookDocument = vi
      .fn()
      .mockResolvedValue(new Ok({ command_id: 'apply-1', status: 'completed', result: null }));
    const executor = {
      start: vi.fn(),
      stop: vi.fn(),
      isAvailable: vi.fn(() => true),
      getWorkbookDocument: vi.fn().mockResolvedValue(
        new Ok({
          xml: readbackXml,
          applicationVersion: undefined,
          xsdPayloadVersion: undefined,
        }),
      ),
      applyWorkbookDocument,
    };

    const result = await authorCalculationsInWorkbook({
      workbookXml: initialXml,
      calcs: [{ caption: 'Scoped Calc', formula: '[Revenue] + 1' }],
      datasource: 'Inventory',
      resolveLooseReferences: true,
      executor: makeExecutorMock(executor),
      signal: new AbortController().signal,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected target-scoped field resolution to fail');
    expect(result.error.message).toContain('field reference [Revenue] was not found');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it.each([
    {
      commentKind: '//',
      formula: "// don't do this\n[Fabricated] + [Sales]",
    },
    {
      commentKind: '/* */',
      formula: "/* don't inspect [Comment Field] */\n[Fabricated] + [Sales]",
    },
  ])(
    'checks fabricated field references after an apostrophe in a $commentKind comment',
    async ({ formula }) => {
      const applyWorkbookDocument = vi
        .fn()
        .mockResolvedValue(new Ok({ command_id: 'apply-1', status: 'completed', result: null }));
      const executor = {
        start: vi.fn(),
        stop: vi.fn(),
        isAvailable: vi.fn(() => true),
        getWorkbookDocument: vi.fn().mockResolvedValue(
          new Ok({
            xml: BASE_XML,
            applicationVersion: undefined,
            xsdPayloadVersion: undefined,
          }),
        ),
        applyWorkbookDocument,
      };

      const result = await authorCalculationsInWorkbook({
        workbookXml: BASE_XML,
        calcs: [{ caption: 'Unsafe Calc', formula }],
        resolveLooseReferences: true,
        executor: makeExecutorMock(executor),
        signal: new AbortController().signal,
      });

      expect(result.isErr()).toBe(true);
      if (result.isOk()) throw new Error('expected fabricated field reference to fail');
      expect(result.error.message).toContain('field reference [Fabricated] was not found');
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    },
  );
});

type AuthorCalcArgs = {
  session?: string;
  caption: string;
  formula: string;
  role?: 'measure' | 'dimension';
  datatype?: 'real' | 'integer' | 'string' | 'boolean' | 'date' | 'datetime';
  datasourceId?: string;
};

async function getToolResult({
  args,
  initialXml = BASE_XML,
  readbackXml,
}: {
  args: AuthorCalcArgs;
  initialXml?: string;
  readbackXml?: string;
}): Promise<{
  result: CallToolResult;
  applyWorkbookDocument: ReturnType<typeof vi.fn>;
  validateDatasourceCalculatedField: ReturnType<typeof vi.fn>;
}> {
  const documents = [initialXml, initialXml, readbackXml ?? withColumn(initialXml, '')];
  let readCount = 0;
  const listWorkbookDatasources = vi.fn(async () => new Ok(datasourceList(initialXml)));
  const validateDatasourceCalculatedField = vi.fn(
    async () => new Ok({ isValid: true, errors: [] }),
  );
  const getWorkbookDocument = vi.fn(async () => {
    return new Ok({
      xml: documents[Math.min(readCount++, documents.length - 1)],
      applicationVersion: undefined,
      xsdPayloadVersion: undefined,
    });
  });
  const applyWorkbookDocument = vi.fn(async () => {
    return new Ok({ command_id: 'apply-1', status: 'completed', result: null });
  });

  const extra = {
    ...getMockRequestHandlerExtra(),
    getExecutor: vi.fn().mockResolvedValue({
      listWorkbookDatasources,
      validateDatasourceCalculatedField,
      getWorkbookDocument,
      applyWorkbookDocument,
    }),
  };
  const tool = getAuthorCalcTool(new DesktopMcpServer());
  const callback = await Provider.from(tool.callback);

  const result = await callback(
    {
      session: '12345',
      ...args,
      role: args.role ?? 'measure',
      datatype: args.datatype ?? 'real',
      datasourceId: args.datasourceId,
    },
    extra,
  );

  return { result, applyWorkbookDocument, validateDatasourceCalculatedField };
}

function datasourceList(xml: string): { datasources: Array<{ id: string; name: string }> } {
  const names = [...xml.matchAll(/<datasource\b[^>]*\bname='([^']*)'/g)].map((match) => match[1]);
  return { datasources: names.map((name) => ({ id: name, name })) };
}

describe('resolveCaptionReferencesForTest bracket escaping', () => {
  it('uses a stored name containing ] verbatim instead of escaping it twice', async () => {
    const { resolveCaptionReferencesForTest } = await import('./authorCalc.js');
    const resolved = resolveCaptionReferencesForTest(
      'SUM([Revenue & $])',
      "<datasource name='DS'><column caption='Revenue &amp; $' name='[Sales [USD]]]' /></datasource>",
    );
    expect(resolved).toBe('SUM([Sales [USD]]])');
  });
});

function withColumn(xml: string, column: string): string {
  return xml.replace('</datasource>', `${column}</datasource>`);
}

function withColumnInDatasource(xml: string, datasourceName: string, column: string): string {
  const block = datasourceBlock(xml, datasourceName);
  return xml.replace(block, block.replace('</datasource>', `${column}</datasource>`));
}

function datasourceBlock(xml: string, datasourceName: string): string {
  const openStart = xml.indexOf('<datasource');
  let cursor = openStart;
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

function appliedDocumentXml(applyWorkbookDocument: ReturnType<typeof vi.fn>): string {
  const [xml] = applyWorkbookDocument.mock.calls[0] ?? [];
  invariant(typeof xml === 'string');
  return xml;
}

describe('prepareCalculationsInWorkbook idempotency', () => {
  const existingCalc =
    "<column caption='Margin' datatype='real' name='[Calculation_900]' role='measure' type='quantitative'>" +
    "<calculation class='tableau' formula='[Sales] * 0.2' /></column>";

  it('reuses an identical caption/formula/type/role without editing the workbook', () => {
    const workbookXml = withColumn(BASE_XML, existingCalc);
    const result = prepareCalculationsInWorkbook({
      workbookXml,
      calcs: [{ caption: 'Margin', formula: '[Sales]  *  0.2' }],
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.workbookXml).toBe(workbookXml);
    expect(result.value.authoredCalcs).toEqual([]);
  });

  it.each(['&#10;', '&#xA;'])(
    'reuses a multiline calculation after Desktop encodes line breaks as %s',
    (lineBreak) => {
      const multilineCalc =
        "<column caption='Period Total' datatype='real' name='[Calculation_901]' role='measure' type='quantitative'>" +
        `<calculation class='tableau' formula='SUM(${lineBreak}  [Sales]${lineBreak})' /></column>`;
      const workbookXml = withColumn(BASE_XML, multilineCalc);
      const result = prepareCalculationsInWorkbook({
        workbookXml,
        calcs: [{ caption: 'Period Total', formula: 'SUM(\n  [Sales]\n)' }],
      });

      expect(result.isOk()).toBe(true);
      if (result.isErr()) return;
      expect(result.value.workbookXml).toBe(workbookXml);
      expect(result.value.authoredCalcs).toEqual([]);
    },
  );

  it.each([
    { existingDatatype: 'integer', requestedDatatype: 'real' as const },
    { existingDatatype: 'real', requestedDatatype: 'integer' as const },
  ])(
    'reuses an identical numeric measure when Desktop stores $existingDatatype and the caller requests $requestedDatatype',
    ({ existingDatatype, requestedDatatype }) => {
      const numericReadback = existingCalc.replace(
        "datatype='real'",
        `datatype='${existingDatatype}'`,
      );
      const workbookXml = withColumn(BASE_XML, numericReadback);
      const result = prepareCalculationsInWorkbook({
        workbookXml,
        calcs: [
          {
            caption: 'Margin',
            formula: '[Sales] * 0.2',
            datatype: requestedDatatype,
            role: 'measure',
          },
        ],
      });

      expect(result.isOk()).toBe(true);
      if (result.isErr()) return;
      expect(result.value.workbookXml).toBe(workbookXml);
      expect(result.value.authoredCalcs).toEqual([]);
    },
  );

  it.each([
    { existingDatatype: 'integer', requestedDatatype: 'string' as const },
    { existingDatatype: 'date', requestedDatatype: 'real' as const },
    { existingDatatype: 'boolean', requestedDatatype: 'integer' as const },
  ])(
    'rejects an identical formula when $existingDatatype and $requestedDatatype are not both numeric',
    ({ existingDatatype, requestedDatatype }) => {
      const incompatibleReadback = existingCalc.replace(
        "datatype='real'",
        `datatype='${existingDatatype}'`,
      );
      const result = prepareCalculationsInWorkbook({
        workbookXml: withColumn(BASE_XML, incompatibleReadback),
        calcs: [
          {
            caption: 'Margin',
            formula: '[Sales] * 0.2',
            datatype: requestedDatatype,
            role: 'measure',
          },
        ],
      });

      expect(result.isErr()).toBe(true);
      if (result.isOk()) return;
      expect(result.error.message).toContain('caption collision');
    },
  );

  it('does not treat integer and real as compatible for a dimension', () => {
    const integerDimension = existingCalc
      .replace("datatype='real'", "datatype='integer'")
      .replace("role='measure'", "role='dimension'");
    const result = prepareCalculationsInWorkbook({
      workbookXml: withColumn(BASE_XML, integerDimension),
      calcs: [
        {
          caption: 'Margin',
          formula: '[Sales] * 0.2',
          datatype: 'real',
          role: 'dimension',
        },
      ],
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error.message).toContain('caption collision');
  });

  it('still rejects the same caption when its role differs', () => {
    const result = prepareCalculationsInWorkbook({
      workbookXml: withColumn(BASE_XML, existingCalc),
      calcs: [
        {
          caption: 'Margin',
          formula: '[Sales] * 0.2',
          datatype: 'real',
          role: 'dimension',
        },
      ],
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error.message).toContain('caption collision');
  });

  it('still rejects the same caption when its formula differs', () => {
    const result = prepareCalculationsInWorkbook({
      workbookXml: withColumn(BASE_XML, existingCalc),
      calcs: [{ caption: 'Margin', formula: '[Sales] * 0.3' }],
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error.message).toContain('caption collision');
  });

  it('does not collapse meaningful whitespace inside a string literal', () => {
    const stringCalc =
      "<column caption='Bucket' datatype='string' name='[Calculation_901]' role='dimension' type='nominal'>" +
      "<calculation class='tableau' formula='IF [Region] = &quot;A  B&quot; THEN &quot;match&quot; END' /></column>";
    const result = prepareCalculationsInWorkbook({
      workbookXml: withColumn(BASE_XML, stringCalc),
      calcs: [
        {
          caption: 'Bucket',
          formula: 'IF [Region] = "A B" THEN "match" END',
          role: 'dimension',
          datatype: 'string',
        },
      ],
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error.message).toContain('caption collision');
  });

  it.each([
    {
      existing:
        "<calculation class='tableau' formula='IF [Region] = &quot;A\\&quot;  B&quot; THEN &quot;match&quot; END' />",
      requested: 'IF [Region] = "A\\" B" THEN "match" END',
    },
    {
      existing:
        '<calculation class="tableau" formula="IF [Region] = &apos;A\\&apos;  B&apos; THEN &apos;match&apos; END" />',
      requested: "IF [Region] = 'A\\' B' THEN 'match' END",
    },
  ])(
    'does not collapse literal whitespace after a backslash-escaped quote',
    ({ existing, requested }) => {
      const escapedQuoteCalc =
        "<column caption='Bucket' datatype='string' name='[Calculation_902]' role='dimension' type='nominal'>" +
        `${existing}</column>`;
      const result = prepareCalculationsInWorkbook({
        workbookXml: withColumn(BASE_XML, escapedQuoteCalc),
        calcs: [
          {
            caption: 'Bucket',
            formula: requested,
            role: 'dimension',
            datatype: 'string',
          },
        ],
      });

      expect(result.isErr()).toBe(true);
      if (result.isOk()) return;
      expect(result.error.message).toContain('caption collision');
    },
  );

  it('does not reuse a calculation when its default format differs', () => {
    const formattedCalc = existingCalc.replace(
      " type='quantitative'",
      " default-format='p0%' type='quantitative'",
    );
    const result = prepareCalculationsInWorkbook({
      workbookXml: withColumn(BASE_XML, formattedCalc),
      calcs: [{ caption: 'Margin', formula: '[Sales] * 0.2' }],
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error.message).toContain('caption collision');
  });
});

describe('layerCalculationsByDependency', () => {
  it('orders a linear A -> B -> C chain one calc per layer', () => {
    const { layers, cycleIndices } = layerCalculationsByDependency([
      { caption: 'A', formula: '[Sales]' },
      { caption: 'B', formula: '[A] + 1' },
      { caption: 'C', formula: '[B] + 1' },
    ]);

    expect(layers).toEqual([[0], [1], [2]]);
    expect(cycleIndices).toEqual([]);
  });

  it('places independent calcs in the same layer', () => {
    const { layers } = layerCalculationsByDependency([
      { caption: 'A', formula: '[Sales]' },
      { caption: 'B', formula: '[Region]' },
    ]);

    expect(layers).toEqual([[0, 1]]);
  });

  it('ignores a self-reference rather than treating it as a cycle', () => {
    const { layers, cycleIndices, dependencies } = layerCalculationsByDependency([
      { caption: 'A', formula: '[A] + 1' },
    ]);

    expect(dependencies[0].size).toBe(0);
    expect(layers).toEqual([[0]]);
    expect(cycleIndices).toEqual([]);
  });

  it('returns mutually-referencing calcs as cycle indices, not a layer', () => {
    const { layers, cycleIndices } = layerCalculationsByDependency([
      { caption: 'A', formula: '[B] + 1' },
      { caption: 'B', formula: '[A] + 1' },
    ]);

    expect(layers).toEqual([]);
    expect(cycleIndices).toEqual([0, 1]);
  });
});

describe('authorCalculationsWithValidation', () => {
  const existingMargin =
    "<column caption='Margin' datatype='real' name='[Calculation_900]' role='measure' type='quantitative'>" +
    "<calculation class='tableau' formula='[Sales] * 0.2' /></column>";

  const INVALID_MESSAGES = [
    'Cannot mix aggregate and non-aggregate arguments with this function.',
    'Cannot mix aggregate and non-aggregate arguments with this function.',
    "Cannot mix aggregate and non-aggregate comparisons or results in 'IF' expressions",
    'Cannot mix aggregate and non-aggregate arguments with this function.',
    'Cannot mix aggregate and non-aggregate arguments with this function.',
    "Cannot mix aggregate and non-aggregate comparisons or results in 'IF' expressions",
  ];
  const invalidResponse = new Ok({
    isValid: false,
    errors: INVALID_MESSAGES.map((message, index) => ({ position: index, length: 1, message })),
  });

  // These cases all resolve to a pre-apply verdict, so no getWorkbookDocument/apply mock is needed.
  function validationExecutor(validateResult: unknown): ExternalApiToolExecutor {
    return makeExecutorMock({
      listWorkbookDatasources: vi.fn().mockResolvedValue(new Ok(datasourceList(BASE_XML))),
      validateDatasourceCalculatedField: vi.fn().mockResolvedValue(validateResult),
    });
  }

  const spec = (caption: string, formula: string): CalcSpec => ({
    caption,
    formula,
    role: 'measure',
    datatype: 'real',
  });

  it('reuses an identical existing calc and authors nothing (no API call)', async () => {
    const executor = validationExecutor(undefined);
    const result = await authorCalculationsWithValidation({
      workbookXml: withColumn(BASE_XML, existingMargin),
      calcs: [spec('Margin', '[Sales]  *  0.2')],
      executor,
      signal: new AbortController().signal,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error('expected idempotent reuse to succeed');
    expect(result.value).toEqual([
      {
        status: 'created',
        caption: 'Margin',
        calcName: '[Calculation_900]',
        datasource: 'Superstore',
      },
    ]);
    expect(vi.mocked(executor.listWorkbookDatasources)).not.toHaveBeenCalled();
    expect(vi.mocked(executor.validateDatasourceCalculatedField)).not.toHaveBeenCalled();
  });

  it('rejects a caption collision when the existing formula differs, before any API call', async () => {
    const executor = validationExecutor(undefined);
    const result = await authorCalculationsWithValidation({
      workbookXml: withColumn(BASE_XML, existingMargin),
      calcs: [spec('Margin', '[Sales] * 0.3')],
      executor,
      signal: new AbortController().signal,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected caption collision');
    expect(result.error.message).toContain('caption collision');
    expect(vi.mocked(executor.listWorkbookDatasources)).not.toHaveBeenCalled();
    expect(vi.mocked(executor.validateDatasourceCalculatedField)).not.toHaveBeenCalled();
  });

  it('does not settle validated calc readback from a different datasource', async () => {
    vi.useFakeTimers();
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const calcXml =
        "<column caption='Double Quantity' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='[Quantity] * 2' /></column>";
      const wrongDatasourceReadback = withColumnInDatasource(
        MODERN_CAPTIONED_DATASOURCE_XML,
        'federated.orders',
        calcXml,
      );
      const getWorkbookDocument = vi
        .fn()
        .mockResolvedValueOnce(
          new Ok({
            xml: MODERN_CAPTIONED_DATASOURCE_XML,
            applicationVersion: undefined,
            xsdPayloadVersion: undefined,
          }),
        )
        .mockResolvedValue(
          new Ok({
            xml: wrongDatasourceReadback,
            applicationVersion: undefined,
            xsdPayloadVersion: undefined,
          }),
        );
      const executor = makeExecutorMock({
        listWorkbookDatasources: vi
          .fn()
          .mockResolvedValue(new Ok(datasourceList(MODERN_CAPTIONED_DATASOURCE_XML))),
        validateDatasourceCalculatedField: vi
          .fn()
          .mockResolvedValue(new Ok({ isValid: true, errors: [] })),
        getWorkbookDocument,
        applyWorkbookDocument: vi.fn().mockResolvedValue(
          new Ok({
            command_id: 'apply-1',
            status: 'completed',
            submitted_at: '',
            result: {},
          }),
        ),
      });

      const resultPromise = authorCalculationsWithValidation({
        workbookXml: MODERN_CAPTIONED_DATASOURCE_XML,
        datasource: 'federated.csv040059ff380b040059ff380b',
        calcs: [spec('Double Quantity', '[Quantity] * 2')],
        executor,
        signal: new AbortController().signal,
      });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await resultPromise;

      expect(result.isErr()).toBe(true);
      if (result.isOk()) throw new Error('wrong-datasource readback must not settle the calc');
      expect(result.error.message).toContain('did not apply');
      expect(vi.mocked(executor.applyWorkbookDocument)).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts the batch when the validate route fails (infra failure, not a verdict)', async () => {
    const executor = validationExecutor(
      new Err({
        type: 'command-failed',
        error: {
          code: 'awaiting-user',
          message: 'Tableau Desktop is showing a dialog',
          recoverable: true,
        },
      }),
    );
    const result = await authorCalculationsWithValidation({
      workbookXml: BASE_XML,
      calcs: [spec('New Calc', '[Sales] + 1')],
      executor,
      signal: new AbortController().signal,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected an infra abort');
    expect(result.error.type).toBe('desktop-command-execution-error');
    expect(result.error.message).toContain('Tableau Desktop is showing a dialog');
    expect(vi.mocked(executor.applyWorkbookDocument)).not.toHaveBeenCalled();
  });

  it('reports invalid-formula from the validator errors without authoring', async () => {
    const executor = validationExecutor(invalidResponse);
    const result = await authorCalculationsWithValidation({
      workbookXml: BASE_XML,
      calcs: [spec('depend', '[Sales] + 1')],
      executor,
      signal: new AbortController().signal,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr())
      throw new Error('an invalid formula is a per-calc verdict, not a batch error');
    const [outcome] = result.value;
    expect(outcome.status).toBe('failed');
    invariant(outcome.status === 'failed');
    expect(outcome.failure).toBe('invalid-formula');
    expect(outcome.message).toContain('Formula validation reported 6 error(s)');
    expect(outcome.message).toContain(
      'Cannot mix aggregate and non-aggregate arguments with this function.',
    );
    expect(vi.mocked(executor.applyWorkbookDocument)).not.toHaveBeenCalled();
  });

  it('cascades a failed calc to an in-batch dependent (never validates the dependent)', async () => {
    const executor = validationExecutor(invalidResponse);
    const result = await authorCalculationsWithValidation({
      workbookXml: BASE_XML,
      calcs: [spec('Base', '[Sales] + 1'), spec('Derived', '[Base] + 1')],
      executor,
      signal: new AbortController().signal,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error('per-calc failures stay in the outcome list');
    const [base, derived] = result.value;
    invariant(base.status === 'failed' && derived.status === 'failed');
    expect(base.failure).toBe('invalid-formula');
    expect(derived.failure).toBe('dependency-failed');
    expect(derived.message).toContain('depends on "Base"');
    // The dependent is short-circuited before its own validate call: Base is the only validation.
    expect(vi.mocked(executor.validateDatasourceCalculatedField)).toHaveBeenCalledOnce();
  });

  it('validates against the datasource id matching the internal datasource name', async () => {
    const executor = makeExecutorMock({
      listWorkbookDatasources: vi.fn().mockResolvedValue(
        new Ok({
          datasources: [
            { id: 'ds-other', name: 'Other', caption: 'Superstore' },
            { id: 'ds-superstore', name: 'Superstore' },
          ],
        }),
      ),
      validateDatasourceCalculatedField: vi.fn().mockResolvedValue(invalidResponse),
    });
    await authorCalculationsWithValidation({
      workbookXml: BASE_XML,
      calcs: [spec('New Calc', '[Sales] + 1')],
      executor,
      signal: new AbortController().signal,
    });

    expect(vi.mocked(executor.validateDatasourceCalculatedField)).toHaveBeenCalledWith(
      'ds-superstore',
      { formula: '[Sales] + 1', caption: 'New Calc' },
      expect.anything(),
    );
  });

  it('aborts before validate or apply when no workbook datasource matches the target', async () => {
    const executor = makeExecutorMock({
      listWorkbookDatasources: vi
        .fn()
        .mockResolvedValue(new Ok({ datasources: [{ id: 'ds-other', name: 'Other' }] })),
    });
    const result = await authorCalculationsWithValidation({
      workbookXml: BASE_XML,
      calcs: [spec('New Calc', '[Sales] + 1')],
      executor,
      signal: new AbortController().signal,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected an unresolved datasource id to abort');
    expect(result.error.type).toBe('args-validation');
    expect(result.error.message).toContain(
      'Datasource "Superstore" has no id in Tableau Desktop\'s datasource list.',
    );
    expect(vi.mocked(executor.validateDatasourceCalculatedField)).not.toHaveBeenCalled();
    expect(vi.mocked(executor.applyWorkbookDocument)).not.toHaveBeenCalled();
  });

  it('aborts before validate or apply when the datasource list cannot be read', async () => {
    const executor = makeExecutorMock({
      listWorkbookDatasources: vi
        .fn()
        .mockResolvedValue(new Err({ type: 'command-timed-out', error: 'timed out' })),
    });
    const result = await authorCalculationsWithValidation({
      workbookXml: BASE_XML,
      calcs: [spec('New Calc', '[Sales] + 1')],
      executor,
      signal: new AbortController().signal,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected a datasource read failure to abort');
    expect(result.error.type).toBe('desktop-command-execution-error');
    expect(vi.mocked(executor.validateDatasourceCalculatedField)).not.toHaveBeenCalled();
    expect(vi.mocked(executor.applyWorkbookDocument)).not.toHaveBeenCalled();
  });
});

describe('authorCalcTool parameter references by caption or internal name', () => {
  const PARAMETER_COLUMN =
    "<column caption='Target Sales' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='100' />";
  const PUBLISHED_PARAMETERS_DATASOURCE = `<datasource hasconnection='false' inline='true' name='Parameters' version='18.1'>${PARAMETER_COLUMN}</datasource>`;
  const withParameters = (xml: string, parameterColumns = PARAMETER_COLUMN): string =>
    xml.replace(
      '</datasources>',
      `${PUBLISHED_PARAMETERS_DATASOURCE.replace(PARAMETER_COLUMN, parameterColumns)}</datasources>`,
    );
  const PARAMETER_XML = withParameters(BASE_XML);

  const calcColumn = (caption: string, formula: string): string =>
    `<column caption='${caption}' datatype='real' name='[Calculation_1700000000000]' role='measure' type='quantitative'><calculation class='tableau' formula='${formula}' /></column>`;

  const validatedFormulas = (validate: ReturnType<typeof vi.fn>): string[] =>
    validate.mock.calls.map(([, request]) => request.formula);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  });

  it.each([
    ['caption', '[Sales] - [Target Sales]'],
    ['internal name', '[Sales] - [Parameter 1]'],
  ])(
    'resolves a parameter referenced by %s to [Parameters].[Parameter 1]',
    async (_label, formula) => {
      const stored = '[Sales] - [Parameters].[Parameter 1]';
      const { result, applyWorkbookDocument, validateDatasourceCalculatedField } =
        await getToolResult({
          args: { caption: 'Gap', formula },
          initialXml: PARAMETER_XML,
          readbackXml: withColumn(PARAMETER_XML, calcColumn('Gap', stored)),
        });

      expect(result.isError).toBe(false);
      expect(appliedDocumentXml(applyWorkbookDocument)).toContain(`formula='${stored}'`);
      const validated = validatedFormulas(validateDatasourceCalculatedField);
      expect(validated).toHaveLength(1);
      expect(validated[0]).toContain('[Parameters].[Parameter 1]');
      expect(validated[0]).not.toContain('[Target Sales]');
    },
  );

  it('still rejects a reference that is neither a field nor a parameter', async () => {
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Fabricated]' },
      initialXml: PARAMETER_XML,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('field reference [Fabricated] was not found');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('prefers a field over a parameter that shares its caption', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Target' datatype='real' name='[Target]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Target]' },
      initialXml: xml,
      readbackXml: withColumn(xml, calcColumn('Gap', '[Sales] - [Target]')),
    });

    expect(result.isError).toBe(false);
    const applied = appliedDocumentXml(applyWorkbookDocument);
    expect(applied).toContain("formula='[Sales] - [Target]'");
    expect(applied).not.toContain("formula='[Sales] - [Parameters].");
  });

  it('matches parameter captions case-insensitively across spaces and punctuation', async () => {
    const xml = withParameters(
      BASE_XML,
      "<column caption='Q3 Goal (USD)' datatype='real' name='[Parameter 7]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const stored = '[Sales] / [Parameters].[Parameter 7]';
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Pct', formula: '[Sales] / [q3 goal usd]' },
      initialXml: xml,
      readbackXml: withColumn(xml, calcColumn('Pct', stored)),
    });

    expect(result.isError).toBe(false);
    expect(appliedDocumentXml(applyWorkbookDocument)).toContain(`formula='${stored}'`);
  });

  it('resolves a parameter caption that only shares a synonym with real fields', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Profit' datatype='real' name='[Profit]' role='measure' type='quantitative' /><column caption='Profit Ratio' datatype='real' name='[Profit Ratio]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Profit Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const stored = '[Profit] - [Parameters].[Parameter 1]';
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Profit] - [Profit Target]' },
      initialXml: xml,
      readbackXml: withColumn(xml, calcColumn('Gap', stored)),
    });

    expect(result.isError).toBe(false);
    expect(appliedDocumentXml(applyWorkbookDocument)).toContain(`formula='${stored}'`);
  });

  it.each([
    [
      'a column without a caption',
      "<column datatype='real' name='[Target]' role='measure' type='quantitative' />",
    ],
    [
      'a metadata-only column',
      "<connection class='sqlproxy'><metadata-records><metadata-record class='column'><remote-name>Target</remote-name><local-name>[Target]</local-name><local-type>real</local-type><aggregation>Sum</aggregation></metadata-record></metadata-records></connection>",
    ],
  ])('prefers a field over a parameter caption when the field is %s', async (_label, column) => {
    const xml = withParameters(
      BASE_XML.replace('</datasource>', `${column}</datasource>`),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Target]' },
      initialXml: xml,
      readbackXml: withColumn(xml, calcColumn('Gap', '[Sales] - [Target]')),
    });

    expect(result.isError).toBe(false);
    expect(appliedDocumentXml(applyWorkbookDocument)).not.toContain('[Parameters].');
  });

  it('keeps real-name field ambiguity an error even when a parameter has the same caption', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Target' datatype='real' name='[Target]' role='measure' type='quantitative' /><column caption='target!' datatype='real' name='[Target2]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const { result, applyWorkbookDocument, validateDatasourceCalculatedField } =
      await getToolResult({
        args: { caption: 'Gap', formula: '[Sales] - [Target]' },
        initialXml: xml,
      });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('is ambiguous');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
    expect(validatedFormulas(validateDatasourceCalculatedField)).toHaveLength(0);
  });

  it('keeps plural-only field ambiguity an error even when a parameter has the exact caption', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Targets' datatype='real' name='[Targets]' role='measure' type='quantitative' /><column caption='Targets!' datatype='real' name='[Targets2]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Target]' },
      initialXml: xml,
    });
    expect(result.isError).toBe(true);
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('does not bind a parameter when a hidden column owns the name', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Target' datatype='real' hidden='true' name='[Target]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Target]' },
      initialXml: xml,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('was not found');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('does not bind a parameter when a set owns the name', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<group caption='Target' name='[Target Set]' name-style='unqualified' user:ui-builder='filter-group'><groupfilter function='member' level='[Region]' member='&quot;East&quot;' /></group></datasource>",
      ),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: 'IF [Target] THEN [Sales] END' },
      initialXml: xml,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('was not found');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('does not bind a parameter when two fields differ only in column name', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Goal A' datatype='real' name='[Target]' role='measure' type='quantitative' /><column caption='Goal B' datatype='real' name='[target_]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Target]' },
      initialXml: xml,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('is ambiguous');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('keeps ambiguity an error when fields match only through internal names', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Goal A' datatype='real' name='[Targets]' role='measure' type='quantitative' /><column caption='Goal B' datatype='real' name='[targets_]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Target]' },
      initialXml: xml,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('is ambiguous');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('binds a parameter whose caption matches a logical-table object column', async () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Orders' datatype='table' hidden='true' name='[__tableau_internal_object_id__].[Orders_ECFCA1FB690A41FE803BC071773BA862]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Orders' datatype='integer' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const stored = '[Sales] - [Parameters].[Parameter 1]';
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Orders]' },
      initialXml: xml,
      readbackXml: withColumn(xml, calcColumn('Gap', stored)),
    });

    expect(result.isError).toBe(false);
    expect(appliedDocumentXml(applyWorkbookDocument)).toContain(`formula='${stored}'`);
  });

  it('refuses a hidden-column name on the bind-template calc path', () => {
    const xml = withParameters(
      BASE_XML.replace(
        '</datasource>',
        "<column caption='Target' datatype='real' hidden='true' name='[Target]' role='measure' type='quantitative' /></datasource>",
      ),
      "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
    );
    const result = prepareCalculationsInWorkbook({
      workbookXml: xml,
      calcs: [{ caption: 'Gap', formula: '[Sales] - [Target]' }],
      resolveLooseReferences: true,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected refusal');
    expect(result.error.message).toContain('was not found');
  });

  it('refuses a parameter fallback when a later calc in the batch owns the name', () => {
    const result = prepareCalculationsInWorkbook({
      workbookXml: withParameters(
        BASE_XML,
        "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
      ),
      calcs: [
        { caption: 'Gap', formula: '[Sales] - [Target]' },
        { caption: 'Target', formula: 'SUM([Sales]) * 1.1' },
      ],
      resolveLooseReferences: true,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error('expected refusal');
    expect(result.error.message).toContain('was not found');
  });

  it('resolves a reference to an earlier calc in the batch, not the parameter', () => {
    const result = prepareCalculationsInWorkbook({
      workbookXml: withParameters(
        BASE_XML,
        "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
      ),
      calcs: [
        { caption: 'Target', formula: 'SUM([Sales]) * 1.1' },
        { caption: 'Gap', formula: '[Sales] - [Target]' },
      ],
      resolveLooseReferences: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error(result.error.message);
    expect(result.value.workbookXml).toContain("formula='[Sales] - [Calculation_1700000000000]'");
  });

  describe('plural-equivalent batch and hidden-column names block parameter fallback', () => {
    const targetsParameter =
      "<column caption='Targets' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />";

    it('refuses [Targets] when a later batch calc is named Target', () => {
      const result = prepareCalculationsInWorkbook({
        workbookXml: withParameters(BASE_XML, targetsParameter),
        calcs: [
          { caption: 'Gap', formula: '[Targets] * 2' },
          { caption: 'Target', formula: 'SUM([Sales])' },
        ],
        resolveLooseReferences: true,
      });

      expect(result.isErr()).toBe(true);
      if (result.isOk()) throw new Error('expected refusal');
      expect(result.error.message).toContain('field reference [Targets] was not found');
    });

    it('binds [Targets] to the earlier Target calc, and an identical retry reuses both', () => {
      const calcs = [
        { caption: 'Target', formula: 'SUM([Sales])' },
        { caption: 'Gap', formula: '[Targets] * 2' },
      ];
      const first = prepareCalculationsInWorkbook({
        workbookXml: withParameters(BASE_XML, targetsParameter),
        calcs,
        resolveLooseReferences: true,
      });

      expect(first.isOk()).toBe(true);
      if (first.isErr()) throw new Error(first.error.message);
      expect(first.value.workbookXml).toContain("formula='[Calculation_1700000000000] * 2'");
      expect(first.value.workbookXml).not.toContain('[Parameters].[Parameter 1] * 2');

      const retry = prepareCalculationsInWorkbook({
        workbookXml: first.value.workbookXml,
        calcs,
        resolveLooseReferences: true,
      });
      expect(retry.isOk()).toBe(true);
      if (retry.isErr()) throw new Error(retry.error.message);
      expect(retry.value.authoredCalcs).toEqual([]);
      expect(retry.value.workbookXml).toBe(first.value.workbookXml);
    });

    it('refuses a calc that references a parameter named like its own plural-equivalent caption', () => {
      const result = prepareCalculationsInWorkbook({
        workbookXml: withParameters(
          BASE_XML,
          "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
        ),
        calcs: [{ caption: 'Targets', formula: '[Target] * 2' }],
        resolveLooseReferences: true,
      });

      expect(result.isErr()).toBe(true);
      if (result.isOk()) throw new Error('expected refusal');
      expect(result.error.message).toContain('field reference [Target] was not found');
    });

    it('refuses [Targets] when a hidden datasource column is named Target', () => {
      const result = prepareCalculationsInWorkbook({
        workbookXml: withParameters(
          BASE_XML.replace(
            '</datasource>',
            "<column caption='Target' datatype='real' hidden='true' name='[Target]' role='measure' type='quantitative' /></datasource>",
          ),
          targetsParameter,
        ),
        calcs: [{ caption: 'Gap', formula: '[Sales] - [Targets]' }],
        resolveLooseReferences: true,
      });

      expect(result.isErr()).toBe(true);
      if (result.isOk()) throw new Error('expected refusal');
      expect(result.error.message).toContain('field reference [Targets] was not found');
    });

    it.each(['Target', 'Targets'])(
      'author-calc refuses a parameter fallback for a calc captioned %s',
      async (caption) => {
        const { result, applyWorkbookDocument } = await getToolResult({
          args: { caption, formula: '[Target] * 2' },
          initialXml: withParameters(
            BASE_XML,
            "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' />",
          ),
          readbackXml: BASE_XML,
        });

        expect(result.isError).toBe(true);
        invariant(result.content[0].type === 'text');
        expect(result.content[0].text).toContain('field reference [Target] was not found');
        expect(applyWorkbookDocument).not.toHaveBeenCalled();
      },
    );
  });

  it('reports parameters that match a reference equally', async () => {
    const xml = withParameters(
      BASE_XML,
      "<column caption='Top N' datatype='integer' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1' /><column caption='top-n' datatype='integer' name='[Parameter 2]' param-domain-type='any' role='measure' type='quantitative' value='2' />",
    );
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: '[Sales] - [Top N]' },
      initialXml: xml,
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('[Parameters].[Parameter 1] (Top N)');
    expect(result.content[0].text).toContain('[Parameters].[Parameter 2] (top-n)');
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it.each(['[Target Sales]', '[Parameter 1]'])(
    'treats an identical retry that references a parameter as %s as idempotent',
    async (reference) => {
      const xml = withColumn(
        PARAMETER_XML,
        calcColumn('Gap', '[Sales] - [Parameters].[Parameter 1]'),
      );
      const { result, applyWorkbookDocument, validateDatasourceCalculatedField } =
        await getToolResult({
          args: { caption: 'Gap', formula: `[Sales] - ${reference}` },
          initialXml: xml,
        });

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text).calcName).toBe('[Calculation_1700000000000]');
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
      expect(validatedFormulas(validateDatasourceCalculatedField)).toHaveLength(0);
    },
  );

  it('leaves an already qualified parameter reference unchanged', async () => {
    const stored = '[Sales] - [Parameters].[Parameter 1]';
    const { result, applyWorkbookDocument } = await getToolResult({
      args: { caption: 'Gap', formula: stored },
      initialXml: PARAMETER_XML,
      readbackXml: withColumn(PARAMETER_XML, calcColumn('Gap', stored)),
    });

    expect(result.isError).toBe(false);
    expect(appliedDocumentXml(applyWorkbookDocument)).toContain(`formula='${stored}'`);
  });

  it('resolves parameter references on the bind-template calc path', () => {
    const result = prepareCalculationsInWorkbook({
      workbookXml: PARAMETER_XML,
      calcs: [{ caption: 'Gap', formula: '[Sales] - [Target Sales] + [Parameter 1]' }],
      resolveLooseReferences: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error(result.error.message);
    expect(result.value.workbookXml).toContain(
      "formula='[Sales] - [Parameters].[Parameter 1] + [Parameters].[Parameter 1]'",
    );
  });

  describe('with the datasource-dependencies copy Desktop keeps once a calc references a parameter', () => {
    const DEPENDENCY_BLOCK =
      "<datasource-dependencies datasource='Parameters'><column caption='Target Sales' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='100'><calculation class='tableau' formula='100' /></column></datasource-dependencies>";
    const LIVE_XML = withParameters(
      BASE_XML.replace('</datasource>', `${DEPENDENCY_BLOCK}</datasource>`),
    );
    const stored = '[Sales] - [Parameters].[Parameter 1]';

    it.each(['[Parameter 1]', '[target sales]', '[Target Sales]'])(
      'resolves %s to [Parameters].[Parameter 1]',
      async (reference) => {
        const { result, applyWorkbookDocument } = await getToolResult({
          args: { caption: 'Gap', formula: `[Sales] - ${reference}` },
          initialXml: LIVE_XML,
          readbackXml: withColumn(LIVE_XML, calcColumn('Gap', stored)),
        });

        expect(result.isError).toBe(false);
        expect(appliedDocumentXml(applyWorkbookDocument)).toContain(`formula='${stored}'`);
      },
    );

    it('treats an identical retry as idempotent', async () => {
      const xml = withColumn(LIVE_XML, calcColumn('Gap', stored));
      const { result, applyWorkbookDocument } = await getToolResult({
        args: { caption: 'Gap', formula: '[Sales] - [Target Sales]' },
        initialXml: xml,
      });

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text).calcName).toBe('[Calculation_1700000000000]');
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it('still blocks when a hidden column of the real datasource owns the name', async () => {
      const xml = LIVE_XML.replace(
        '</datasource>',
        "<column caption='Target Sales' datatype='real' hidden='true' name='[Target]' role='measure' type='quantitative' /></datasource>",
      );
      const { result, applyWorkbookDocument } = await getToolResult({
        args: { caption: 'Gap', formula: '[Sales] - [Target Sales]' },
        initialXml: xml,
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('was not found');
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it('resolves the parameter on the bind-template calc path', () => {
      const result = prepareCalculationsInWorkbook({
        workbookXml: LIVE_XML,
        calcs: [{ caption: 'Gap', formula: '[Sales] - [Target Sales] + [Parameter 1]' }],
        resolveLooseReferences: true,
      });

      expect(result.isOk()).toBe(true);
      if (result.isErr()) throw new Error(result.error.message);
      expect(result.value.workbookXml).toContain(
        "formula='[Sales] - [Parameters].[Parameter 1] + [Parameters].[Parameter 1]'",
      );
    });

    it('still blocks when a self-closing dependency block precedes a hidden column that owns the name', async () => {
      const targetParameter =
        "<column caption='Target' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='1'><calculation class='tableau' formula='1' /></column>";
      const xml = withParameters(
        BASE_XML.replace(
          '</datasource>',
          `<datasource-dependencies datasource='Parameters' /><column caption='Target' datatype='real' hidden='true' name='[tgt]' role='measure' type='quantitative' /><datasource-dependencies datasource='Parameters'>${targetParameter}</datasource-dependencies></datasource>`,
        ),
        targetParameter,
      );
      const { result, applyWorkbookDocument } = await getToolResult({
        args: { caption: 'Gap', formula: '[Sales] - [Target]' },
        initialXml: xml,
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('was not found');
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    describe('when a referenced parameter shares a field caption (live 07-wb shape)', () => {
      const REVENUE_PARAMETERS =
        "<column caption='Target Revenue' datatype='real' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='5000000.0'><calculation class='tableau' formula='5000000.0' /></column><column caption='Revenue' datatype='real' name='[Parameter 2]' param-domain-type='any' role='measure' type='quantitative' value='1.0'><calculation class='tableau' formula='1.0' /></column>";
      const REVENUE_XML = withParameters(
        BASE_XML.replace(
          '</datasource>',
          `<column caption='Revenue' datatype='integer' name='[revenue]' role='measure' type='quantitative' /><datasource-dependencies datasource='Parameters'>${REVENUE_PARAMETERS}</datasource-dependencies></datasource>`,
        ),
        REVENUE_PARAMETERS,
      );

      it('resolves the field, not the parameter copy, for a new calc', async () => {
        const stored = 'SUM([revenue]) * 3';
        const { result, applyWorkbookDocument } = await getToolResult({
          args: { caption: 'Triple Rev', formula: 'SUM([Revenue]) * 3' },
          initialXml: REVENUE_XML,
          readbackXml: withColumn(REVENUE_XML, calcColumn('Triple Rev', stored)),
        });

        expect(result.isError).toBe(false);
        const appliedXml = appliedDocumentXml(applyWorkbookDocument);
        expect(appliedXml).toContain(`formula='${stored}'`);
        expect(appliedXml).not.toContain('[Parameter 2]) * 3');
      });

      it('treats an identical retry of a field calc as idempotent', async () => {
        const xml = withColumn(REVENUE_XML, calcColumn('Double Rev', 'SUM([revenue]) * 2'));
        const { result, applyWorkbookDocument } = await getToolResult({
          args: { caption: 'Double Rev', formula: 'SUM([Revenue]) * 2' },
          initialXml: xml,
        });

        expect(result.isError).toBe(false);
        invariant(result.content[0].type === 'text');
        expect(JSON.parse(result.content[0].text).calcName).toBe('[Calculation_1700000000000]');
        expect(applyWorkbookDocument).not.toHaveBeenCalled();
      });

      it('does not report a collision for a calc captioned like a referenced parameter', async () => {
        const stored = 'SUM([revenue]) * 1.1';
        const { result, applyWorkbookDocument } = await getToolResult({
          args: { caption: 'Target Revenue', formula: 'SUM([Revenue]) * 1.1' },
          initialXml: REVENUE_XML,
          readbackXml: withColumn(REVENUE_XML, calcColumn('Target Revenue', stored)),
        });

        expect(result.isError).toBe(false);
        expect(appliedDocumentXml(applyWorkbookDocument)).toContain(`formula='${stored}'`);
      });

      it('does not report a collision on the bind-template calc path either', () => {
        const result = prepareCalculationsInWorkbook({
          workbookXml: REVENUE_XML,
          calcs: [{ caption: 'Target Revenue', formula: 'SUM([Revenue]) * 1.1' }],
          resolveLooseReferences: true,
        });

        expect(result.isOk()).toBe(true);
        if (result.isErr()) throw new Error(result.error.message);
        expect(result.value.workbookXml).toContain("formula='SUM([revenue]) * 1.1'");
      });

      it('resolves the field on the bind-template calc path', () => {
        const result = prepareCalculationsInWorkbook({
          workbookXml: REVENUE_XML,
          calcs: [{ caption: 'Triple Rev', formula: 'SUM([Revenue]) * 3' }],
          resolveLooseReferences: true,
        });

        expect(result.isOk()).toBe(true);
        if (result.isErr()) throw new Error(result.error.message);
        expect(result.value.workbookXml).toContain("formula='SUM([revenue]) * 3'");
      });
    });
  });
});
