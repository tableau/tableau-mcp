import { Err, Ok } from 'ts-results-es';
import { z } from 'zod';

import * as episodes from '../../../desktop/episode-events.js';
import { makeExecutorMock } from '../../../desktop/externalApi/executor.mock.js';
import * as sessionResolution from '../../../desktop/session/sessionResolution.js';
import { DesktopApiVersionTooOldError } from '../../../errors/mcpToolError.js';
import * as logger from '../../../logging/logger.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getShowWorksheetDataTool } from './showWorksheetData.js';

describe('show-worksheet-data', () => {
  afterEach(() => vi.restoreAllMocks());

  it('requires a worksheet and bounds the number of rows', async () => {
    const tool = getShowWorksheetDataTool(getMockRequestHandlerExtra().server);
    const schema = z.object(await Provider.from(tool.paramsSchema));
    for (const input of [
      {},
      { worksheet: ' ' },
      { worksheet: 'Sales', maxRows: 0 },
      { worksheet: 'Sales', maxRows: 51 },
    ]) {
      expect(schema.safeParse(input).success).toBe(false);
    }
    expect(schema.safeParse({ worksheet: 'Sales' }).success).toBe(true);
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
      const executor = makeExecutorMock({
        listWorksheets: vi
          .fn()
          .mockResolvedValue(Ok({ worksheets: [{ id: 'w1', name: 'Sales' }] })),
        getWorksheetSummaryData: vi.fn().mockResolvedValue(
          Ok({
            columns: [{ name: 'Amount' }],
            rows: Array.from({ length: count }, () => ['private-cell']),
          }),
        ),
      });
      vi.spyOn(sessionResolution, 'resolveSession').mockReturnValue(Ok('42'));
      const extra = {
        ...getMockRequestHandlerExtra(),
        getExecutor: vi.fn().mockResolvedValue(executor),
      };
      const callback = await Provider.from(getShowWorksheetDataTool(extra.server).callback);
      const result = await callback({ worksheet: 'Sales', maxRows: limit }, extra);
      expect(executor.getWorksheetSummaryData).toHaveBeenCalledWith(
        'w1',
        { maxRows: limit + 1, ignoreSelection: true },
        extra.signal,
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
          maxRows: 20,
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
