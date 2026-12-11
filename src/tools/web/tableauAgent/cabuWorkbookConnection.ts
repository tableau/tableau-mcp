import { RestApi } from '../../../sdks/tableau/restApi.js';
import { getHttpStatus } from '../../../utils/getHttpStatus.js';

export type WorkbookConnectionLookup =
  | { status: 'workbook-not-found' }
  | { status: 'no-connection'; datasourceName: string }
  | { status: 'found'; datasourceName: string; connectionDatasourceIds: Array<string> };

/**
 * Finds a workbook's connections to a published data source. CES matches them by the data
 * source's name, and reports the matched connection's `datasource.id` back as `vdsDatasourceLuid`.
 */
export async function findWorkbookConnections({
  restApi,
  datasourceLuid,
  workbookLuid,
}: {
  restApi: RestApi;
  datasourceLuid: string;
  workbookLuid: string;
}): Promise<WorkbookConnectionLookup> {
  const [datasource, connections] = await Promise.all([
    restApi.datasourcesMethods.queryDatasource({
      siteId: restApi.siteId,
      datasourceId: datasourceLuid,
    }),
    restApi.workbooksMethods
      .queryWorkbookConnections({ siteId: restApi.siteId, workbookId: workbookLuid })
      .catch((error: unknown) => {
        if (error instanceof Error && getHttpStatus(error) === '404') {
          return undefined;
        }
        throw error;
      }),
  ]);
  if (!connections) {
    return { status: 'workbook-not-found' };
  }

  const datasourceName = datasource.name;
  const connectionDatasourceIds = connections.flatMap((connection) =>
    connection.datasource?.name === datasourceName ? [connection.datasource.id] : [],
  );
  return connectionDatasourceIds.length
    ? { status: 'found', datasourceName, connectionDatasourceIds }
    : { status: 'no-connection', datasourceName };
}
