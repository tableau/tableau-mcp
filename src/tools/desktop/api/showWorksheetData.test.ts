import type { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';
import { z } from 'zod';

import { createCallDeadline } from '../../../desktop/callDeadline.js';
import * as episodes from '../../../desktop/episode-events.js';
import * as discovery from '../../../desktop/externalApi/discovery.js';
import { makeExecutorMock } from '../../../desktop/externalApi/executor.mock.js';
import type { ExternalApiToolExecutor } from '../../../desktop/externalApi/externalApiToolExecutor.js';
import type { DataTable } from '../../../desktop/externalApi/types.js';
import { SessionManager } from '../../../desktop/session/sessionManager.js';
import * as sessionResolution from '../../../desktop/session/sessionResolution.js';
import { DesktopApiVersionTooOldError } from '../../../errors/mcpToolError.js';
import * as logger from '../../../logging/logger.js';
import { Provider } from '../../../utils/provider.js';
import { WORKSHEET_PREVIEW_MAX_ROWS } from '../../../utils/worksheetPreviewRows.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getShowWorksheetDataTool } from './showWorksheetData.js';

vi.mock('../../../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: () => false }),
}));

describe('show-worksheet-data', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const columns = [
    { name: 'Region', dataType: 'cstring' },
    { name: 'Year', dataType: 'integer' },
    { name: 'AGG(Rate)', dataType: 'real' },
    { name: 'SUM(Hours)', dataType: 'real' },
    { name: 'Category', dataType: 'cstring' },
    { name: 'SUM(Sales)', dataType: 'real' },
    { name: 'COUNT(Orders)', dataType: 'integer' },
  ];

  describe('optional refinement', () => {
    const xml = `<worksheet name="private-document"><table><view>
      <datasource-dependencies datasource="ds">
        <column-instance column="[Region]" name="[region]" derivation="None" type="nominal"/>
        <column-instance column="[Sales]" name="[sales]" derivation="Sum" type="quantitative"/>
      </datasource-dependencies></view><rows>[ds].[region]</rows></table></worksheet>`;

    async function launch(
      read: ReturnType<typeof vi.fn>,
      served = true,
      budgetMs = 5000,
    ): Promise<CallToolResult> {
      const executor = summaryExecutor({ columns, rows });
      Object.assign(executor, { getWorksheetDocument: read });
      vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('42'));
      const deadline = createCallDeadline({ budgetMs });
      const extra = {
        ...getMockRequestHandlerExtra(),
        deadline,
        signal: deadline.signal,
        getExecutor: async () => executor,
      };
      try {
        if (served) {
          vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
          vi.stubEnv('TOOL_PROFILE', 'full');
          vi.spyOn(discovery, 'discoverInstances').mockReturnValue([]);
          await extra.server.registerTools();
        }
        const callback = await Provider.from(
          getShowWorksheetDataTool(extra.server, () => '0234abcd').callback,
        );
        const result = await callback({ worksheet: 'Sales', maxRows: 3 }, extra);
        expect(executor.listWorksheets).toHaveBeenCalledTimes(1);
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toHaveProperty('rowCount', 3);
        return result;
      } finally {
        deadline.dispose();
      }
    }

    it('reads the resolved id with a bounded signal only when refine is served', async () => {
      const read = vi.fn().mockResolvedValue(Ok({ xml }));
      expect((await launch(read, false)).structuredContent).not.toHaveProperty('refine');
      expect(read).not.toHaveBeenCalled();
      const result = await launch(read);
      expect(read).toHaveBeenCalledWith('w1', expect.any(AbortSignal));
      expect(result.structuredContent).toHaveProperty('refine', {
        id: '0234abcd',
        target: { label: 'Region', ref: '[ds].[region]' },
        sortBy: [{ label: 'SUM(Sales)', ref: '[ds].[sales]' }],
        topN: { ok: true },
      });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(
          'Sort options for refine-worksheet (refine id 0234abcd): 1 SUM(Sales) ([ds].[sales]); target Region ([ds].[region]). Top 10: allowed.',
        ),
      });
    });

    it('reports an unavailable sort without dropping Top 10', async () => {
      const result = await launch(
        vi.fn().mockResolvedValue(Ok({ xml: xml.replace('[ds].[region]', '') })),
      );
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining('Sort: not available on this sheet. Top 10: allowed.'),
      });
    });

    it.each(['error', 'throw', 'malformed'])(
      'drops %s without logging the document',
      async (mode) => {
        const logs = vi.spyOn(logger, 'log').mockImplementation(() => {});
        const read = vi.fn().mockImplementation(async () => {
          if (mode === 'throw') throw new Error(xml);
          return mode === 'error'
            ? Err({ message: xml })
            : Ok({ xml: xml.replace('</table>', '') });
        });
        const result = await launch(read);
        expect(read).toHaveBeenCalledOnce();
        expect(result.structuredContent).not.toHaveProperty('refine');
        expect(
          JSON.stringify([result, logs.mock.calls], (_, value) =>
            value instanceof Error ? value.message : value,
          ),
        ).not.toContain('private-document');
      },
    );

    it('skips a document too large to parse inside the return margin', async () => {
      const pad = (length: number): string =>
        xml.replace('</worksheet>', `${' '.repeat(length - xml.length)}</worksheet>`);
      const under = await launch(vi.fn().mockResolvedValue(Ok({ xml: pad(1_000_000) })));
      expect(under.structuredContent).toHaveProperty('refine');
      const over = await launch(vi.fn().mockResolvedValue(Ok({ xml: pad(1_000_001) })));
      expect(over.structuredContent).not.toHaveProperty('refine');
    });

    it('skips the document when the call has too little time left', async () => {
      const read = vi.fn().mockResolvedValue(Ok({ xml }));
      expect((await launch(read)).structuredContent).toHaveProperty('refine');
      read.mockClear();
      expect((await launch(read, true, 100)).structuredContent).not.toHaveProperty('refine');
      expect(read).not.toHaveBeenCalled();
    });

    it('beats the outer deadline even if the document never resolves', async () => {
      vi.useFakeTimers();
      try {
        const read = vi.fn().mockReturnValue(new Promise(() => {}));
        const pending = launch(read);
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledOnce();
        await Promise.all([
          expect(pending).resolves.not.toHaveProperty('structuredContent.refine'),
          vi.advanceTimersByTimeAsync(5000),
        ]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  const layer = Array.from({ length: 36 }, (_, i) => [
    `Region-${i % 12}`,
    2022 + Math.floor(i / 12),
    0.125 + i / 100,
    300.5 + i,
    'Furniture',
    8400.75 + i,
    600 + i,
  ]);
  const rows = [...layer, ...[...layer].reverse()];

  function summaryExecutor(data: DataTable): ExternalApiToolExecutor {
    return makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(Ok({ worksheets: [{ id: 'w1', name: 'Sales' }] })),
      getWorksheetSummaryData: vi
        .fn()
        .mockImplementation(async (_id, { maxRows }) =>
          Ok({ columns: data.columns, rows: data.rows?.slice(0, maxRows) }),
        ),
    });
  }

  async function preview(data: DataTable, maxRows: number): Promise<CallToolResult> {
    const executor = summaryExecutor(data);
    vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('42'));
    const extra = {
      ...getMockRequestHandlerExtra(),
      getExecutor: vi.fn().mockResolvedValue(executor),
    };
    const callback = await Provider.from(getShowWorksheetDataTool(extra.server).callback);
    const result = await callback({ worksheet: 'Sales', maxRows }, extra);
    expect(executor.getWorksheetSummaryData).toHaveBeenCalledWith(
      'w1',
      { maxRows: 2 * maxRows + 1, ignoreSelection: true },
      extra.signal,
    );
    return result;
  }

  it('describes requests to show sheet data and excludes cell values from the response', () => {
    const tool = getShowWorksheetDataTool(getMockRequestHandlerExtra().server);
    expect(tool.description).toContain('show or see sheet data');
    expect(tool.description).toContain('not cell values');
  });

  it('requires a worksheet and bounds the number of rows', async () => {
    const tool = getShowWorksheetDataTool(getMockRequestHandlerExtra().server);
    const schema = z.object(await Provider.from(tool.paramsSchema));
    for (const input of [
      {},
      { worksheet: ' ' },
      { worksheet: 'Sales', maxRows: 0 },
      { worksheet: 'Sales', maxRows: WORKSHEET_PREVIEW_MAX_ROWS + 1 },
    ]) {
      expect(schema.safeParse(input).success).toBe(false);
    }
    expect(schema.safeParse({ worksheet: 'Sales' }).success).toBe(true);
    expect(
      schema.safeParse({ worksheet: 'Sales', maxRows: WORKSHEET_PREVIEW_MAX_ROWS }).success,
    ).toBe(true);
    expect(schema.shape.maxRows.description).toBe('Rows to preview. Default 200, maximum 500.');
  });

  it('lists the available sheets on a bad name without reading cells', async () => {
    const executor = makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(
        Ok({
          worksheets: [
            { id: 'w1', name: 'Sales' },
            { id: 'w2', name: 'Profit' },
          ],
        }),
      ),
      getWorksheetSummaryData: vi.fn().mockResolvedValue(Ok({ rows: [['private-cell']] })),
    });
    vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('42'));
    const extra = {
      ...getMockRequestHandlerExtra(),
      getExecutor: vi.fn().mockResolvedValue(executor),
    };
    const callback = await Provider.from(getShowWorksheetDataTool(extra.server).callback);
    const result = await callback({ worksheet: 'Slaes' }, extra);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      'Available worksheets: Sales (w1), Profit (w2)',
    );
    expect(executor.getWorksheetSummaryData).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('private-cell');
  });

  it('describes an empty sheet without promising rows or leaving a dangling separator', async () => {
    vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('42'));
    const executor = makeExecutorMock({
      listWorksheets: vi
        .fn()
        .mockResolvedValue(Ok({ worksheets: [{ id: 'w1', name: 'Sales', datasources: [] }] })),
    });
    const extra = {
      ...getMockRequestHandlerExtra(),
      getExecutor: vi.fn().mockResolvedValue(executor),
    };
    const callback = await Provider.from(getShowWorksheetDataTool(extra.server).callback);
    const result = await callback({ worksheet: 'Sales' }, extra);
    expect(result.content).toEqual([
      { type: 'text', text: 'Sales · 0 rows x 0 columns. No rows returned for this worksheet.' },
    ]);
    expect(JSON.stringify(result.content)).not.toContain('in the view');
    expect(result.structuredContent).toMatchObject({
      rowCount: 0,
      truncated: false,
      note: 'No rows returned for this worksheet.',
    });
  });

  it('preserves a typed error thrown when resolving the executor', async () => {
    vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('42'));
    const error = new DesktopApiVersionTooOldError({
      tool: 'show-worksheet-data',
      minApiVersion: '0.3.0',
      desktopApiVersion: '0.2.35',
      unservedTools: ['show-worksheet-data'],
    });
    const extra = {
      ...getMockRequestHandlerExtra(),
      getExecutor: vi.fn().mockRejectedValue(error),
    };
    const callback = await Provider.from(getShowWorksheetDataTool(extra.server).callback);
    const result = await callback({ worksheet: 'Sales' }, extra);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: error.getErrorText() }]);
  });

  it.each([
    { count: 1, limit: 1, truncated: false, text: '1 row x 1 column' },
    { count: 2, limit: 2, truncated: false, text: '2 rows x 1 column' },
    {
      count: 2,
      limit: 1,
      truncated: true,
      text: 'first 1 row (preview limit; the sheet may have more)',
    },
    {
      count: 3,
      limit: 2,
      truncated: true,
      text: 'first 2 rows (preview limit; the sheet may have more)',
    },
  ])(
    'distinguishes $count available from $limit requested',
    async ({ count, limit, truncated, text }) => {
      const result = await preview(
        {
          columns: [{ name: 'Amount' }],
          rows: Array.from({ length: count }, (_, i) => [`private-cell-${i}`]),
        },
        limit,
      );
      expect(result.structuredContent).toMatchObject({
        rowCount: limit,
        truncated,
        maxRows: limit,
      });
      expect(JSON.stringify(result.content)).not.toContain('in the view');
      expect(result.content).toEqual([
        { type: 'text', text: `Sales · ${text} · Amount. Call get-summary-data for values.` },
      ]);
      expect(JSON.stringify(result)).not.toContain('private-cell');
    },
  );

  it('counts each row once across two differently ordered mark layers', async () => {
    const result = await preview({ columns, rows }, 50);
    expect(result.structuredContent).toMatchObject({
      rowCount: 36,
      truncated: false,
      shape: '36 rows x 7 columns',
    });
    expect(result.structuredContent).toHaveProperty('repeatedRows', {
      copiesDropped: 36,
      timesEach: 2,
    });
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'Sales · 36 rows x 7 columns · Region, Year, AGG(Rate), SUM(Hours), Category, SUM(Sales), COUNT(Orders). Tableau returned every row exactly 2 times, usually one copy per mark layer (as on a dual-axis chart); the tool removed 36 copies. Call get-summary-data for values.',
      },
    ]);
    const serialized = JSON.stringify(result);
    for (const cell of new Set(layer.flat())) expect(serialized).not.toContain(String(cell));
  });

  it('limits the preview without claiming removals when the second layer is incomplete', async () => {
    const maxRows = 20;
    const result = await preview({ columns, rows }, maxRows);
    expect(result.structuredContent).toMatchObject({ rowCount: maxRows, truncated: true });
    expect(result.structuredContent).not.toHaveProperty('repeatedRows');
    expect(JSON.stringify(result.content)).toContain(
      `first ${maxRows} rows (preview limit; the sheet may have more)`,
    );
    expect(JSON.stringify(result.content)).not.toContain('removed');
  });

  it('reports interleaved copies kept inside the preview without suggesting a larger read', async () => {
    const result = await preview({ columns, rows: layer.flatMap((row) => [row, row]) }, 4);
    expect(result.structuredContent).toHaveProperty('repeatedRows', { copiesKept: 2 });
    const text = JSON.stringify(result.content);
    expect(text).toContain(
      '2 of the returned rows repeat an earlier row exactly (compared across every column the sheet returned). Check why before adding a column up.',
    );
    expect(text).not.toContain('Re-read');
    expect(text).not.toContain('1000');
  });

  it('leaves truncation unknown for columns without readable rows', async () => {
    const result = await preview({ columns: [{ name: 'Amount' }], rows: [] }, 3);
    expect(result.structuredContent).toMatchObject({ rowCount: 0, truncated: null });
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'Sales · 0 rows x 1 column (the sheet may have more) · Amount. No rows returned for this worksheet.',
      },
    ]);
  });

  it('logs the distinct row count and keeps repeated cells out of logs and events', async () => {
    vi.stubEnv('TABLEAU_DESKTOP_MCP_APPS', 'true');
    vi.stubEnv('TOOL_PROFILE', 'full');
    vi.spyOn(discovery, 'discoverInstances').mockReturnValue([]);
    vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('42'));
    vi.spyOn(SessionManager.prototype, 'getExecutor').mockResolvedValue(
      summaryExecutor({ columns, rows }),
    );
    const { server, signal } = getMockRequestHandlerExtra();
    await server.registerTools();
    const launch = vi
      .mocked(server.mcpServer.registerTool)
      .mock.calls.find(([name]) => name === 'show-worksheet-data')![2];
    const events = vi.spyOn(episodes, 'emitEpisodeEvent').mockResolvedValue(undefined);
    const errors = vi.spyOn(episodes, 'emitToolErrorEvent').mockResolvedValue(undefined);
    const logs = vi.spyOn(logger, 'log').mockImplementation(() => {});
    await launch(
      { worksheet: 'Sales', maxRows: 40 },
      {
        mcpReq: {
          signal,
          id: 1,
          method: 'tools/call',
          requestState: () => undefined,
          send: vi.fn(),
          notify: vi.fn(),
          log: vi.fn(),
          elicitInput: vi.fn(),
          requestSampling: vi.fn(),
        },
      },
    );
    expect(logs).toHaveBeenCalledWith({
      level: 'info',
      logger: 'DesktopMcpServer',
      message: expect.stringMatching(
        /^MCP Apps tool call \(model or view\): show-worksheet-data maxRows=40 rows=36 ms=\d+ ok$/,
      ),
    });
    expect(events.mock.calls.map(([, event]) => event.type)).toEqual(['tool_start', 'tool_end']);
    expect(errors).not.toHaveBeenCalled();
    expect(
      JSON.stringify([logs.mock.calls, events.mock.calls.map(([, event]) => event)]),
    ).not.toMatch(/Region-|Furniture/);
  });

  it.each(['success', 'error', 'throw'])(
    'keeps values out of results, logs and events on %s',
    async (mode) => {
      const secretCell = 'private-cell-672';
      const executor = makeExecutorMock({
        listWorksheets: vi
          .fn()
          .mockResolvedValue(
            Ok({ worksheets: [{ name: 'Sales', id: 'w1', datasources: [secretCell] }] }),
          ),
        getWorksheetSummaryData: vi.fn().mockImplementation(async () => {
          if (mode === 'throw') throw new Error(secretCell);
          if (mode === 'error') return Err({ message: secretCell, type: 'unknown' });
          return Ok({ columns: [{ name: 'Amount', extra: secretCell }], rows: [[secretCell]] });
        }),
      });
      vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('42'));
      const events = vi.spyOn(episodes, 'emitEpisodeEvent').mockResolvedValue(undefined);
      const errors = vi.spyOn(episodes, 'emitToolErrorEvent').mockResolvedValue(undefined);
      const logs = vi.spyOn(logger, 'log').mockImplementation(() => {});
      const extra = {
        ...getMockRequestHandlerExtra(),
        getExecutor: vi.fn().mockResolvedValue(executor),
      };
      const callback = await Provider.from(getShowWorksheetDataTool(extra.server).callback);
      const result = await callback(
        { worksheet: 'Sales', session: undefined, maxRows: undefined },
        extra,
      );
      expect(extra.getExecutor).toHaveBeenCalledWith('42');
      expect(result.isError).toBe(mode === 'success' ? undefined : true);
      if (mode === 'success') {
        expect(result.structuredContent).toEqual({
          session: '42',
          worksheet: { name: 'Sales', id: 'w1' },
          columns: ['Amount'],
          shape: '1 row x 1 column',
          truncated: false,
          note: 'Call get-summary-data for values.',
          rowCount: 1,
          maxRows: 200,
        });
        expect(JSON.stringify(result.content)).toContain('Call get-summary-data for values');
      }
      if (mode === 'error')
        expect(JSON.stringify(result.content)).toContain('wait before retrying');
      expect(
        JSON.stringify(
          [
            result,
            events.mock.calls.map(([, event]) => event),
            errors.mock.calls.map(([event]) => event.error),
            logs.mock.calls,
          ],
          (_key, value) =>
            value instanceof Error
              ? { ...value, message: value.message, stack: value.stack }
              : value,
        ),
      ).not.toContain(secretCell);
    },
  );
});
