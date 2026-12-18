import { Ok } from 'ts-results-es';

import { makeExecutorMock } from '../../../desktop/externalApi/executor.mock.js';
import { resolveSession } from '../../../desktop/session/sessionResolution.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getDatasourceUnderlyingDataTool } from './getDatasourceUnderlyingData.js';

vi.mock('../../../desktop/session/sessionResolution.js');

describe('get-datasource-underlying-data', () => {
  it.each([
    { maxRows: 2, cap: 2, available: 2, truncated: false },
    { maxRows: 2, cap: 2, available: 3, truncated: true },
    { maxRows: undefined, cap: 200, available: 201, truncated: true },
    { maxRows: 5000, cap: 1000, available: 1001, truncated: true },
    { maxRows: 2, cap: 2, available: 0, truncated: null },
  ])(
    'reports truncated=$truncated for $available rows with maxRows=$maxRows',
    async ({ maxRows, cap, available, truncated }) => {
      vi.mocked(resolveSession).mockReturnValue(Ok('999'));
      const columns = [{ name: 'Order', dataType: available ? 'integer' : 'time' }];
      const rows = Array.from({ length: available }, (_, index) => [index]);
      const executor = makeExecutorMock({
        listWorkbookDatasources: vi
          .fn()
          .mockResolvedValue(Ok({ datasources: [{ id: 'ds', name: 'Sales' }] })),
        listDatasourceLogicalTables: vi
          .fn()
          .mockResolvedValue(Ok({ tables: [{ id: 'orders', caption: 'Orders' }] })),
        getDatasourceLogicalTableData: vi.fn().mockResolvedValue(Ok({ columns, rows })),
      });
      const extra = getMockRequestHandlerExtra();
      vi.mocked(extra.getExecutor).mockResolvedValue(executor);
      const tool = getDatasourceUnderlyingDataTool(extra.server);
      const callback = await Provider.from(tool.callback);
      const result = await callback(
        { datasourceName: 'Sales', logicalTable: 'Orders', maxRows },
        extra,
      );

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        columns,
        rows: rows.slice(0, cap),
        maxRows: cap,
        truncated,
      });
      expect(executor.getDatasourceLogicalTableData).toHaveBeenCalledWith(
        'ds',
        'orders',
        { maxRows: cap + 1 },
        extra.signal,
      );
    },
  );
});
