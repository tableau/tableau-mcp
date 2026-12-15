import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import { getConfig } from '../../../config.js';
import { ViewNotAllowedError, WorkbookNotAllowedError } from '../../../errors/mcpToolError.js';
import { getFeatureGate } from '../../../features/init.js';
import { useRestApi } from '../../../restApiInstance.js';
import { luidSchema } from '../../../sdks/routeSafety/ids.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { getTableauPublicUrl } from '../../../server/tableauEndpoints.js';
import { Provider } from '../../../utils/provider.js';
import { getAppConfig } from '../../../web/apps/appConfig.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { AppToolResult, WebTool } from '../tool.js';
import { constructViewWebUrl, getDefaultViewWebUrl } from '../utils/viewUrlUtils.js';

const paramsSchema = {
  luid: luidSchema.describe(
    'The LUID of the workbook or view to render as an interactive embedded viz.',
  ),
  objectType: z
    .enum(['workbook', 'view'])
    .describe('Whether the luid refers to a "workbook" or a "view".'),
};

type RenderInteractiveVizResult = { luid: string; objectType: 'workbook' | 'view'; name: string };

export const getRenderInteractiveVizTool = (server: WebMcpServer): WebTool<typeof paramsSchema> => {
  const config = getConfig();

  const renderInteractiveVizTool = new WebTool({
    server,
    name: 'render-interactive-viz',
    minRequiredRole: SiteRole.VIEWER,
    description:
      'Renders a workbook or view (identified by luid, objectType "workbook" or "view") as a live, interactive Tableau embed the user can explore — filter, drill down, hover, and change selections in place. Use whenever the user wants to see, open, or interact with a view, dashboard, workbook, or viz (e.g. "show me the view", "show me the workbook", "open this dashboard", "let me explore this"). This is the default for any request to display a viz. Returns an interactive embed, NOT a static image — for a fixed image snapshot (screenshot, PNG/PDF, thumbnail) use get-view-image instead.',
    paramsSchema,
    annotations: {
      title: 'Render Interactive Viz',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    app: { ...getAppConfig('render-interactive-viz'), hideWhenUnsupported: true },
    disabled: new Provider(
      async () =>
        !(await getFeatureGate().isFeatureEnabled('mcp-apps')) ||
        !(await getFeatureGate().isFeatureEnabled('interactive-viz')) ||
        config.auth === 'pat' ||
        config.auth === 'passthrough' ||
        (config.auth === 'oauth' && config.oauth.embeddedAuthzServer),
    ),
    callback: async ({ luid, objectType }, extra): Promise<CallToolResult> => {
      return await renderInteractiveVizTool.logAndExecute<
        AppToolResult<RenderInteractiveVizResult>
      >({
        extra,
        args: { luid, objectType },
        callback: async () => {
          if (objectType === 'view') {
            const isViewAllowedResult = await resourceAccessChecker.isViewAllowed({
              viewId: luid,
              extra,
            });

            if (!isViewAllowedResult.allowed) {
              return new ViewNotAllowedError(isViewAllowedResult.message).toErr();
            }

            const view = await useRestApi({
              ...extra,
              jwtScopes: renderInteractiveVizTool.requiredApiScopes,
              callback: async (restApi) => {
                return (
                  isViewAllowedResult.content ??
                  (await restApi.viewsMethods.getView({
                    viewId: luid,
                    siteId: restApi.siteId,
                    includeUsageStatistics: false,
                  }))
                );
              },
            });

            const url = constructViewWebUrl(
              getTableauPublicUrl(extra.config, extra.tableauAuthInfo?.server),
              extra.getSiteName(),
              view.contentUrl,
            );

            return new Ok({ data: { luid, objectType, name: view.name }, url });
          }

          // objectType === 'workbook'
          const isWorkbookAllowedResult = await resourceAccessChecker.isWorkbookAllowed({
            workbookId: luid,
            extra,
          });

          if (!isWorkbookAllowedResult.allowed) {
            return new WorkbookNotAllowedError(isWorkbookAllowedResult.message).toErr();
          }

          const workbook = await useRestApi({
            ...extra,
            jwtScopes: renderInteractiveVizTool.requiredApiScopes,
            callback: async (restApi) => {
              return (
                isWorkbookAllowedResult.content ??
                (await restApi.workbooksMethods.getWorkbook({
                  workbookId: luid,
                  siteId: restApi.siteId,
                }))
              );
            },
          });

          const url =
            getDefaultViewWebUrl(
              workbook,
              getTableauPublicUrl(extra.config, extra.tableauAuthInfo?.server),
              extra.getSiteName(),
            ) ??
            workbook.webpageUrl ??
            '';

          return new Ok({ data: { luid, objectType, name: workbook.name }, url });
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });
    },
  });

  return renderInteractiveVizTool;
};
