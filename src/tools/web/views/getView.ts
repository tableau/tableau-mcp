import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { ViewNotAllowedError } from '../../../errors/mcpToolError.js';
import { log } from '../../../logging/logger.js';
import { useRestApi } from '../../../restApiInstance.js';
import { luidSchema } from '../../../sdks/routeSafety/ids.js';
import {
  getViewLineageByLuid,
  getViewLineageQuery,
  mergeViewLineage,
} from '../../../sdks/tableau/methods/lineageUtils.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { View } from '../../../sdks/tableau/types/view.js';
import { WebMcpServer } from '../../../server.web.js';
import { getTableauPublicUrl } from '../../../server/tableauEndpoints.js';
import { getExceptionMessage } from '../../../utils/getExceptionMessage.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { WebTool } from '../tool.js';
import { constructViewWebUrl } from '../utils/viewUrlUtils.js';

const paramsSchema = {
  viewId: luidSchema,
};

export const getGetViewTool = (server: WebMcpServer): WebTool<typeof paramsSchema> => {
  const getViewTool = new WebTool({
    server,
    name: 'get-view',
    minRequiredRole: SiteRole.VIEWER,
    description:
      'Retrieves information about the specified view, including upstream datasources, workbook information, project details, owner, tags, and usage statistics. Returns facts only, NO visual output: to display the view use render-interactive-viz (interactive) or get-view-image (static image).',
    paramsSchema,
    annotations: {
      title: 'Get View',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ viewId }, extra): Promise<CallToolResult> => {
      const configWithOverrides = await extra.getConfigWithOverrides();

      return await getViewTool.logAndExecute<{ data: View; url: string }>({
        extra,
        args: { viewId },
        callback: async () => {
          const isViewAllowedResult = await resourceAccessChecker.isViewAllowed({
            viewId,
            extra,
          });

          if (!isViewAllowedResult.allowed) {
            return new ViewNotAllowedError(isViewAllowedResult.message).toErr();
          }

          const view = await useRestApi({
            ...extra,
            jwtScopes: getViewTool.requiredApiScopes,
            callback: async (restApi) => {
              // Notice that we already have the view if it had been allowed by a project scope.
              const view =
                isViewAllowedResult.content ??
                (await restApi.viewsMethods.getView({
                  viewId,
                  siteId: restApi.siteId,
                  includeUsageStatistics: true,
                }));

              if (configWithOverrides.disableMetadataApiRequests) {
                return view;
              }

              try {
                const response = await restApi.metadataMethods.graphql(
                  getViewLineageQuery([view.id]),
                );
                return mergeViewLineage(
                  [view],
                  getViewLineageByLuid(response),
                  configWithOverrides.boundedContext.datasourceIds,
                )[0];
              } catch (error) {
                log(
                  {
                    message: `Failed to enrich view ${view.id} with lineage metadata`,
                    level: 'warning',
                    logger: 'lineage',
                    data: getExceptionMessage(error),
                  },
                  extra,
                );
                return view;
              }
            },
          });

          const url = constructViewWebUrl(
            getTableauPublicUrl(extra.config, extra.tableauAuthInfo?.server),
            extra.getSiteName(),
            view.contentUrl,
          );
          return new Ok({
            data: view,
            url,
          });
        },
        constrainSuccessResult: (result) => ({
          type: 'success',
          result,
        }),
      });
    },
  });

  return getViewTool;
};
