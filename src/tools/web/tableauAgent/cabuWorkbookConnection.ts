import { RestApi } from '../../../sdks/tableau/restApi.js';
import { DataSource } from '../../../sdks/tableau/types/dataSource.js';
import { WorkbookConnection } from '../../../sdks/tableau/types/workbook.js';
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
    queryConnectionsOrUndefined(restApi, workbookLuid),
  ]);
  return matchWorkbookConnections(datasource, connections);
}

/** `findWorkbookConnections` for a data source and connections the caller already fetched. */
export function matchWorkbookConnections(
  datasource: Pick<DataSource, 'name' | 'project'>,
  connections: Array<WorkbookConnection> | undefined,
): WorkbookConnectionLookup {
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

export type EmbeddedConnectionLookup =
  | { status: 'workbook-not-found' }
  | { status: 'no-match'; availableNames: Array<string> }
  /** `someExcluded`: the name is also used by a data source INCLUDE_DATASOURCE_IDS excludes. */
  | { status: 'ambiguous'; someExcluded: boolean }
  | { status: 'found'; datasourceLuid: string };

/**
 * Finds the workbook connection named `name`. CES resolves an embedded data source by this exact
 * name and drops a name that two data sources share, so both cases are reported here instead.
 */
export async function findEmbeddedConnection({
  restApi,
  workbookLuid,
  name,
  allowedDatasourceIds,
}: {
  restApi: RestApi;
  workbookLuid: string;
  name: string;
  /**
   * INCLUDE_DATASOURCE_IDS. A no-match lists only names it allows, as `get-workbook` does, and a
   * name it excludes entirely is a no-match.
   */
  allowedDatasourceIds?: Set<string> | null;
}): Promise<EmbeddedConnectionLookup> {
  const connections = await queryConnectionsOrUndefined(restApi, workbookLuid);
  if (!connections) {
    return { status: 'workbook-not-found' };
  }

  // A data source with several connections (e.g. a join of two files) repeats its LUID.
  const luidsByName = new Map<string, Set<string>>();
  for (const { datasource } of connections) {
    if (datasource?.name) {
      const luids = luidsByName.get(datasource.name) ?? new Set();
      luids.add(datasource.id);
      luidsByName.set(datasource.name, luids);
    }
  }

  const isAllowed = (luid: string): boolean =>
    !allowedDatasourceIds || allowedDatasourceIds.has(luid);
  const luids = [...(luidsByName.get(name) ?? [])];
  // A name whose data sources are all outside INCLUDE_DATASOURCE_IDS is reported like an unknown
  // name, and a shared name's error doesn't count the excluded ones (`someExcluded`), so an error
  // never confirms an excluded data source exists or reveals its LUID.
  if (!luids.some(isAllowed)) {
    const availableNames = [...luidsByName]
      .filter(([, nameLuids]) => [...nameLuids].some(isAllowed))
      .map(([availableName]) => availableName);
    return { status: 'no-match', availableNames };
  }
  if (luids.length > 1) {
    return { status: 'ambiguous', someExcluded: !luids.every(isAllowed) };
  }
  return { status: 'found', datasourceLuid: luids[0] };
}

/** The data source IDs of the workbook's connections, or `undefined` when the workbook doesn't exist. */
export async function getWorkbookConnectionDatasourceIds(
  restApi: RestApi,
  workbookLuid: string,
): Promise<Set<string> | undefined> {
  const connections = await queryConnectionsOrUndefined(restApi, workbookLuid);
  return connections && new Set(connections.flatMap(({ datasource }) => datasource?.id ?? []));
}

export async function queryConnectionsOrUndefined(
  restApi: RestApi,
  workbookLuid: string,
): Promise<Array<WorkbookConnection> | undefined> {
  try {
    return await restApi.workbooksMethods.queryWorkbookConnections({
      siteId: restApi.siteId,
      workbookId: workbookLuid,
    });
  } catch (error) {
    if (error instanceof Error && getHttpStatus(error) === '404') {
      return undefined;
    }
    throw error;
  }
}
