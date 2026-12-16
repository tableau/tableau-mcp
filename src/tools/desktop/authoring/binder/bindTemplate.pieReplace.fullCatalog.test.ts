import { Ok } from 'ts-results-es';

import { Config } from '../../../../config.desktop.js';
import type { ExternalApiToolExecutor } from '../../../../desktop/externalApi/externalApiToolExecutor.js';
import {
  extractSheetXml,
  listWorksheetRefs,
  resolveWorksheetRef,
} from '../../../../desktop/metadata/sheets.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import { getBindTemplateTool } from './bindTemplate.js';

const OTHER_SHEET = `<worksheet name='Untouched'>
      <table>
        <view>
          <datasources />
          <aggregation value='true' />
        </view>
        <style />
        <panes><pane><view><breakdown value='auto' /></view><mark class='Automatic' /></pane></panes>
        <rows />
        <cols />
      </table>
      <simple-id uuid='{00000000-0000-0000-0000-0000000000AA}' />
    </worksheet>`;

const WORKSHEET_NAME = /<worksheet\b[^>]*\bname=['"]([^'"]+)['"]/g;
const worksheetNames = (xml: string): string[] =>
  [...xml.matchAll(WORKSHEET_NAME)].map((m) => m[1]);

const WORKBOOK_XML = `<?xml version='1.0' encoding='utf-8'?>
<workbook>
  <datasources>
    <datasource name='Superstore'>
      <column caption='Region' name='[Region]' role='dimension' type='nominal' datatype='string' />
      <column caption='Sales' name='[Sales]' role='measure' type='quantitative' datatype='real' />
    </datasource>
  </datasources>
  <worksheets>
    ${OTHER_SHEET}
  </worksheets>
  <windows>
    <window class='worksheet' name='Untouched' />
  </windows>
</workbook>`;

describe('bind-template offered sorted-bar replacement on the full template catalog', () => {
  beforeEach(() => {
    vi.stubEnv('TABLEAU_DESKTOP_SESSION_ID', '7');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const makeHarness = (
    workbook: string,
    datasources: string[],
    measureNames: string[],
  ): { call: (args: Record<string, unknown>) => Promise<any>; live: () => string } => {
    let liveXml = workbook;
    const executor = {
      desktopInstanceId: 'inst-test',
      applyWorkbookDocument: vi.fn(async (xml: string) => {
        liveXml = xml;
        return Ok({ command_id: 'apply', status: 'completed', submitted_at: '', result: {} });
      }),
      getWorkbookDocument: vi.fn(async () =>
        Ok({ xml: liveXml, applicationVersion: undefined, xsdPayloadVersion: undefined }),
      ),
      listWorksheets: vi.fn(async () =>
        Ok({
          worksheets: worksheetNames(liveXml).map((name) => ({
            id: listWorksheetRefs(liveXml).find((ref) => ref.name === name)?.id ?? `id-${name}`,
            name,
            datasources,
          })),
        }),
      ),
      getWorksheetDiagnostics: vi.fn(async (worksheetId: string) =>
        Ok({ worksheets: [{ worksheetId, status: 'complete', invalidFields: [] }] }),
      ),
      getWorksheetDocument: vi.fn(async (id: string) =>
        Ok({
          xml:
            extractSheetXml(
              liveXml,
              resolveWorksheetRef(liveXml, id.replace(/^id-/, ''))?.name ?? '',
            ) ?? '',
        }),
      ),
      getWorksheetSummaryData: vi.fn(async (_id: string, options: { maxRows: number }) =>
        Ok({
          columns: [
            { name: 'Region', dataType: 'string' },
            { name: measureNames[0], dataType: 'real' },
          ],
          rows: Array.from({ length: 13 }, (_, i) => [`Region ${i}`, i * 10]).slice(
            0,
            options.maxRows,
          ),
        }),
      ),
    };
    const extra = {
      ...getMockRequestHandlerExtra(),
      config: new Config(),
      getExecutor: vi.fn(async () => executor as unknown as ExternalApiToolExecutor),
    };
    const call = async (args: Record<string, unknown>): Promise<any> => {
      const callback = await Provider.from(getBindTemplateTool(new DesktopMcpServer()).callback);
      const result = await callback({ session: '7', autoApply: true, ...args } as any, extra);
      invariant(result.content[0].type === 'text');
      return JSON.parse(result.content[0].text);
    };
    return { call, live: () => liveXml };
  };

  const ds = (name: string, columns: string): string =>
    `<datasource name='${name}'>${columns}</datasource>`;
  const dim =
    "<column caption='Region' name='[Region]' role='dimension' type='nominal' datatype='string' />";
  const meas = (name: string, caption?: string): string =>
    `<column ${caption ? `caption='${caption}' ` : ''}name='[${name}]' role='measure' type='quantitative' datatype='real' />`;
  const wb = (...sources: string[]): string =>
    WORKBOOK_XML.replace(
      /<datasources>[\s\S]*<\/datasources>/,
      `<datasources>${sources.join('')}</datasources>`,
    );

  it('a Call-2 pie still gets the concrete offer, and following it rebuilds the same fields', async () => {
    const h = makeHarness(
      wb(ds('Superstore', `${dim}${meas('Sales')}`)),
      ['Superstore'],
      ['Sales'],
    );
    const body = await h.call({
      ask: 'full catalog pie',
      proposal: {
        template: 'part-to-whole-pie-chart',
        title: 'pie',
        confidence: 0.9,
        bindings: [
          { slotId: 'field_base_1', field: '[Superstore].[none:Region:nk]' },
          { slotId: 'field_base_2', field: '[Superstore].[sum:Sales:qk]' },
        ],
      },
    });
    expect(body).toMatchObject({ applied: true, pieSliceWarning: { rows: 13 } });
    const m = /call bind-template with ask "([^"]+)" and worksheetId "([^"]+)"/.exec(body.guidance);
    invariant(m, body.guidance);
    expect(m[2]).toBe(body.worksheetId);
    const bar = await h.call({ ask: m[1], worksheetId: m[2] });
    expect(bar).toMatchObject({ applied: true, sheetName: body.sheetName });
    const sheet = extractSheetXml(h.live(), body.sheetName);
    expect(sheet).toMatch(/<rows>\[Superstore\]\.\[none:Region:nk\]<\/rows>/);
    expect(sheet).toMatch(/<cols>\[Superstore\]\.\[sum:Sales:qk\]<\/cols>/);
  });

  it('a pie on a measure captioned "Top 5 Sales" gets the plain offer, never a call that adds top_n', async () => {
    const h = makeHarness(
      wb(ds('Superstore', `${dim}${meas('Metric', 'Top 5 Sales')}`)),
      ['Superstore'],
      ['Metric'],
    );
    const body = await h.call({
      ask: 'top5 caption pie',
      proposal: {
        template: 'part-to-whole-pie-chart',
        title: 'pie',
        confidence: 0.9,
        bindings: [
          { slotId: 'field_base_1', field: '[Superstore].[none:Region:nk]' },
          { slotId: 'field_base_2', field: '[Superstore].[sum:Metric:qk]' },
        ],
      },
    });
    expect(body).toMatchObject({ applied: true, pieSliceWarning: { rows: 13 } });
    const offer = /call bind-template with ask "([^"]+)" and worksheetId "([^"]+)"/.exec(
      body.guidance,
    );
    expect(offer, body.guidance).toBeNull();
    expect(body.guidance).toContain('A sorted bar would read better; offer it to the user.');
  });
});
