import { CallToolResult } from '@modelcontextprotocol/server';

import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../params.js';
import { DesktopTool } from '../tool.js';
import { resolveDatasourceRef } from './resolveDatasourceRef.js';

const paramsSchema = {
  session: sessionParam(),
  datasourceId: objectIdParam('datasource', { min: 1 }),
};
const title = 'List Datasource Logical Tables';

export const getListDatasourceLogicalTablesTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const listDatasourceLogicalTables = new DesktopTool({
    server,
    name: 'list-datasource-logical-tables',
    title,
    description:
      "List a datasource's logical tables (id + caption), the input to get-datasource-underlying-data.",
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ session, datasourceId }, extra): Promise<CallToolResult> => {
      return await listDatasourceLogicalTables.logAndExecute({
        extra,
        args: { session, datasourceId },
        callback: async () => {
          const resolved = await resolveDatasourceRef({
            session,
            datasourceName: datasourceId,
            extra,
          });
          if (resolved.isErr()) {
            return resolved;
          }
          const resolvedDatasourceId = resolved.value.id;

          return await runExternalApiReadTool({
            session: resolved.value.resolvedSession,
            extra,
            callback: async (_executor, _signal, read) =>
              await read(
                'datasource logical tables',
                async (executor, signal) =>
                  await executor.listDatasourceLogicalTables(resolvedDatasourceId, signal),
              ),
          });
        },
      });
    },
  });

  return listDatasourceLogicalTables;
};
