import { RestApi } from '../../../sdks/tableau/restApi.js';
import { getHttpStatus } from '../../../utils/getHttpStatus.js';

export type WorkbookConnectionLookup =
  | { status: 'workbook-not-found' }
  | { status: 'no-connection'; datasourceName: string }
  | {
      status: 'found';
      datasourceName: string;
      /** The name CES needs to resolve the connection; may differ from `datasourceName`. */
      connectionName: string;
      connectionDatasourceIds: Array<string>;
    };

/**
 * Finds a workbook's connections to a published data source. CES matches them by the
 * connection's exact name, and reports the matched connection's `datasource.id` back as
 * `vdsDatasourceLuid`.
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
  // Some workbooks name the connection "<name> | Project : <project>" instead of "<name>".
  const connectionNames = new Set([datasourceName]);
  if (datasource.project?.name) {
    connectionNames.add(`${datasourceName} | Project : ${datasource.project.name}`);
  }
  const matches = connections.flatMap(({ datasource: connectionDatasource }) =>
    connectionDatasource?.name && connectionNames.has(connectionDatasource.name)
      ? [{ id: connectionDatasource.id, name: connectionDatasource.name }]
      : [],
  );
  const [firstMatch] = matches;
  return firstMatch
    ? {
        status: 'found',
        datasourceName,
        connectionName: firstMatch.name,
        connectionDatasourceIds: matches.map(({ id }) => id),
      }
    : { status: 'no-connection', datasourceName };
}
