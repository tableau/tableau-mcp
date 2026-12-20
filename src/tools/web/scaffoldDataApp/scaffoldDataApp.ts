import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { datappNameSchema } from '../../../dataApps/dataAppName.js';
import { isAuthoringAllowedForClient } from '../../../features/authoringAccess.js';
import { getFeatureGate } from '../../../features/init.js';
import { useRestApi } from '../../../restApiInstance.js';
import { ProductVersion } from '../../../sdks/tableau/types/serverInfo.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { SCAFFOLD_DATA_APP_API_SCOPES } from '../../../server/oauth/scopes.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { isDataAppVersionSupported } from './dataAppVersion.js';
import { createDataAppWorkspace, DataAppWorkspaceResult } from './dataAppWorkspaceStore.js';

const paramsSchema = {
  datappName: datappNameSchema.describe(
    'Name for the new data app. Used verbatim as the workspace folder name, the workbook (.twb) filename, and the extension display name, and slugified into the extension package id. Letters, digits, spaces, dot, underscore, and hyphen only; no path separators.',
  ),
};

export const getScaffoldDataAppTool = (
  server: WebMcpServer,
  productVersion: ProductVersion,
): WebTool<typeof paramsSchema> => {
  const scaffoldDataAppTool = new WebTool({
    server,
    name: 'scaffold-data-app',
    minRequiredRole: SiteRole.EXPLORER_CAN_PUBLISH,
    description:
      "Scaffolds a new Tableau data app workspace: a starter Tableau viz (worksheet) extension that queries a published datasource live via the Extensions API. Provide `datappName`; the tool derives the package id and display name and returns a workspace (a workbook plus an extension package containing index.html and a src/app.js starter you author the query and visualization into, and a manifest.json). Both output modes return the same static, un-substituted template zip plus a `postUnzip` plan describing the identity edits/renames to apply after unzipping; they differ only in transport. If S3 storage is configured, the zip is served as a presigned `s3URL` (download it first). Otherwise a local `filePath` to the zip is returned (skip the download). In both cases the client unzips and applies `postUnzip` to finalize. The result's `template` says which starter the zip holds: `sdk` (includes the data app library: app-manifest.json plus data-app.js / data-app-tableau.js, used through createDataApp) or `legacy` (servers without data app SDK support: no library; app.js queries with the Extensions API directly). The tool requires a successful allowed-origins lookup and includes `allowedOrigins` in every successful result — the site's external allowed-origins allow-list — so you can align the app's outbound fetch and CSP targets with what the Tableau host will permit. This tool only scaffolds and names the app — it does not wire a datasource, author query logic, build, publish, or embed data.",
    paramsSchema,
    annotations: {
      title: 'Scaffold Data App',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    disabled: new Provider(async () => {
      const flagOn = await getFeatureGate().isFeatureEnabled('data-apps');
      const versionAllowed = isDataAppVersionSupported(productVersion);
      return !(flagOn && versionAllowed && (await isAuthoringAllowedForClient(server.clientId)));
    }),
    callback: async ({ datappName }, extra): Promise<CallToolResult> => {
      return await scaffoldDataAppTool.logAndExecute<DataAppWorkspaceResult>({
        extra,
        args: { datappName },
        callback: async () => {
          // Read the required site policy before preparing or uploading the workspace.
          // Failures propagate through the standard tool error handler.
          const allowedOrigins = await useRestApi({
            ...extra,
            jwtScopes: SCAFFOLD_DATA_APP_API_SCOPES,
            callback: (restApi) =>
              restApi.packagesMethods.getAllowedOrigins({ siteId: restApi.siteId }),
          });

          return await createDataAppWorkspace({
            datappName,
            productVersion,
            allowedOrigins,
            config: extra.config,
          });
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });
    },
  });

  return scaffoldDataAppTool;
};
