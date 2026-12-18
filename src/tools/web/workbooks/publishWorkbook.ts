import { CallToolResult } from '@modelcontextprotocol/server';
import { readFile } from 'fs/promises';
import { basename } from 'path';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { getTenantLuids, type TenantIdentitySource } from '../../../blobStorage/tenantKey.js';
import { ArgsValidationError, McpToolError, UnknownError } from '../../../errors/mcpToolError.js';
import { isAuthoringAllowedForClient } from '../../../features/authoringAccess.js';
import { AUDIT_LOGGER, log } from '../../../logging/logger.js';
import { useRestApi } from '../../../restApiInstance.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import { parseTableauApiError } from '../../../sdks/tableau/tableauApiError.js';
import { GranteeCapability } from '../../../sdks/tableau/types/permissions.js';
import { PersonalSpace } from '../../../sdks/tableau/types/personalSpace.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { Workbook } from '../../../sdks/tableau/types/workbook.js';
import { ValidationIssue } from '../../../sdks/tableau/types/workbookValidation.js';
import { WebMcpServer } from '../../../server.web.js';
import {
  getScopeGrantChecker,
  PUBLISH_WORKBOOK_OVERWRITE_CHECK_API_SCOPE,
  PUBLISH_WORKBOOK_PERMISSIONS_API_SCOPE,
} from '../../../server/oauth/scopes.js';
import { getExceptionMessage } from '../../../utils/getExceptionMessage.js';
import { Provider } from '../../../utils/provider.js';
import { type BucketS3Config } from '../s3Client.js';
import { deleteStagedUpload } from '../stagedUpload.js';
import { WebTool } from '../tool.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';
import { assertProjectAllowedByBoundedContext } from '../utils/boundedContextUtils.js';
import {
  mapPersonalSpaceSiteDisabledError,
  notInPersonalSpaceError,
  resolvePersonalSpace,
} from '../utils/personalSpaceUtils.js';
import { getDefaultViewWebUrl } from '../utils/viewUrlUtils.js';
import {
  type PublishedDataSourceScan,
  scanPublishedDataSourceConnections,
} from './publishedDataSourceConnections.js';
import {
  getWorkbookFileType,
  type ResolvedWorkbook,
  resolveStagedWorkbookUpload,
} from './stagedWorkbookUpload.js';

const paramsSchema = {
  workbookUploadId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Staged workbook upload id returned by request-workbook-upload. Use this for hosted clients that cannot pass a local path. Each upload id can be published once.',
    ),
  workbookFilePath: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Path to a local TWB or TWBX workbook file on the MCP server filesystem. Only supported when staged S3 uploads are not configured.',
    ),
  name: z.string().min(1).describe('The name to give the published workbook.'),
  projectId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'The Tableau project LUID to publish into (use list-projects). Takes precedence over personalSpace.',
    ),
  personalSpace: z
    .boolean()
    .default(true)
    .describe(
      'Publish to your Personal Space when projectId is omitted. Defaults to true; set false to require projectId.',
    ),
  overwrite: z
    .boolean()
    .default(false)
    .describe(
      'Whether to overwrite an existing workbook with the same name in the selected destination. Defaults to false. If that workbook embeds an identity for its published data sources, see embedPublishedDataSourceCredentials.',
    ),
  embedPublishedDataSourceCredentials: z
    .boolean()
    .optional()
    .describe(
      'Embeds the publishing user\'s identity in every connection from this workbook to a published data source, like "Embed password" in Tableau Desktop. Anyone who can view the workbook then queries those data sources with the publishing user\'s permissions, even without access of their own; viewers who can also web edit the workbook or download full data can run their own queries that way. The embedding stays until the workbook is republished with this parameter set to false, or from Tableau Desktop without embedding. Does not embed database passwords. Set it to true only when the user explicitly asks, for example so that On Demand Access viewers of an embedded data app can see its data. When overwriting a workbook that already embeds an identity, the tool refuses the overwrite while this is unset: ask the user, then set true to embed your identity instead (replacing the existing one) or false to remove the embedding. Only available when the MCP server operator and a site administrator both enable PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED. Unset means false.',
    ),
};

export type PublishWorkbookResult =
  | {
      status: 'published';
      data: Workbook;
      url: string;
      warnings: ValidationFinding[];
      // Configured grantee rules, not effective user access; returned modes remain unchanged.
      // Absent for Personal Space or a failed permissions read.
      permissions?: GranteeCapability[];
      permissionsNote?: string;
      // Servers that the publish asked Tableau to embed the publisher's identity for. Tableau rejects
      // the publish when a published data source connection matches none of them, so a successful
      // publish embedded all of them. Present only when embedPublishedDataSourceCredentials was true.
      embeddedCredentialsForServers?: string[];
    }
  | {
      status: 'invalid';
      errors: ValidationFinding[];
      warnings: ValidationFinding[];
    };

type ValidationFinding = {
  severity: string;
  message: string;
  line?: number;
  column?: number;
  elementName: string;
};

export const getPublishWorkbookTool = (server: WebMcpServer): WebTool<typeof paramsSchema> => {
  const tool = new WebTool<typeof paramsSchema>({
    server,
    name: 'publish-workbook',
    minRequiredRole: SiteRole.EXPLORER_CAN_PUBLISH,
    description: [
      'Publishes a TWB or TWBX workbook from a local file path or staged upload id to Tableau. ' +
        'Provide projectId to choose the target project (use list-projects to discover IDs). Without projectId, publishes to your Personal Space unless personalSpace is false, which requires projectId. ' +
        'TWB workbooks are validated up front and uploaded only when validation succeeds, with any blocking errors returned instead of publishing. TWBX workbooks are uploaded directly and validated by Tableau as part of publishing, since Tableau cannot pre-validate extracts packaged inside a TWBX.',
      'Project publishes also return the workbook permission rules (configured rules, not effective access) in permissions, or permissionsNote if that optional read fails.',
      "Set embedPublishedDataSourceCredentials only when the user asks to embed their identity for the workbook's published data sources. Overwriting a workbook that has such an embedding is refused until that parameter is set.",
    ].join('\n\n'),
    paramsSchema,
    annotations: {
      title: 'Publish Workbook',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    disabled: new Provider(async () => !(await isAuthoringAllowedForClient(server.clientId))),
    callback: async (args, extra): Promise<CallToolResult> => {
      const {
        workbookUploadId,
        workbookFilePath,
        name,
        projectId,
        personalSpace,
        overwrite = false,
        embedPublishedDataSourceCredentials,
      } = args;
      const embedRequested = embedPublishedDataSourceCredentials === true;
      return await tool.logAndExecute<PublishWorkbookResult>({
        extra,
        args: {
          workbookUploadId: workbookUploadId ? '<redacted>' : undefined,
          workbookFilePath: workbookFilePath ? '<redacted>' : undefined,
          name,
          projectId,
          personalSpace,
          overwrite,
          embedPublishedDataSourceCredentials,
        },
        callback: async () => {
          // projectId always wins. Without it, publish to Personal Space unless opted out.
          const usePersonalSpace = projectId === undefined && personalSpace !== false;
          if (projectId === undefined && !usePersonalSpace) {
            throw new ArgsValidationError('projectId is required to publish a workbook.');
          }
          assertMinimumRestApiVersionSupported();
          const configWithOverrides = await extra.getConfigWithOverrides();
          const embedAllowed =
            configWithOverrides.publishEmbedPublishedDataSourceCredentialsEnabled;
          if (embedRequested && !embedAllowed) {
            throw new ArgsValidationError(
              "embedPublishedDataSourceCredentials is not enabled for this site. The MCP server operator must set PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED=true, and a site administrator must set the same key to true in the site's MCP settings.",
            );
          }
          // Only an explicit projectId is gated by the bounded-context allow-list. The
          // personalSpace path resolves the caller's own Personal Space, which an operator's
          // "publish only into these shared projects" allow-list is not meant to block
          // (intentional, confirmed asymmetry — do not make symmetric).
          if (projectId !== undefined) {
            assertProjectAllowedByBoundedContext(projectId, configWithOverrides.boundedContext);
          }

          // Overwriting without embed="true" makes Tableau drop the embedded identity, so require an
          // explicit choice when the workbook being replaced has one. The workbook can still change
          // between this check and the publish; the check guards against mistakes, not races.
          if (overwrite && embedPublishedDataSourceCredentials === undefined) {
            const check = await checkExistingWorkbookEmbedding({
              extra,
              name,
              projectId,
              usePersonalSpace,
            });
            if (check.state !== 'no') {
              throw new ArgsValidationError(overwriteRefusalMessage(name, check, embedAllowed));
            }
          }

          const result = await useRestApi<Result<PublishWorkbookResult, McpToolError>>({
            ...extra,
            jwtScopes: tool.requiredApiScopes,
            callback: async (restApi) => {
              // Resolve Personal Space up front when explicitly selected so a read-only or
              // unresolvable space fails before uploading anything.
              let personalSpaceTarget: PersonalSpace | undefined;
              if (usePersonalSpace) {
                const resolvedPersonalSpace = await resolvePersonalSpace(restApi, 'publish');
                if (resolvedPersonalSpace.isErr()) {
                  return resolvedPersonalSpace;
                }
                personalSpaceTarget = resolvedPersonalSpace.value;
              }

              const tenant: TenantIdentitySource = extra;
              const resolvedWorkbookInput = await resolveWorkbookInput({
                config: extra.config.bucketS3,
                workbookUploadId,
                workbookFilePath,
                tenant,
              });
              if (resolvedWorkbookInput.isErr()) {
                return resolvedWorkbookInput;
              }
              const resolvedWorkbookFile = resolvedWorkbookInput.value;
              const fileType = getWorkbookFileType(resolvedWorkbookFile.fileName);
              if (!fileType) {
                throw new UnknownError(
                  `Resolved workbook file "${resolvedWorkbookFile.fileName}" is neither a .twb nor a .twbx file.`,
                );
              }

              const scan = embedRequested
                ? scanPublishedDataSourceConnections(fileType, resolvedWorkbookFile.bytes)
                : undefined;
              const embedCredentialsForServers = scan?.servers ?? [];

              const outcome =
                fileType === 'twb'
                  ? await validateAndUploadTwb({ restApi, resolvedWorkbookFile })
                  : await uploadTwbx({ restApi, resolvedWorkbookFile });

              if (outcome.status === 'invalid') {
                return new Ok({
                  status: 'invalid' as const,
                  errors: outcome.errors,
                  warnings: outcome.warnings,
                });
              }

              const destination =
                personalSpaceTarget !== undefined
                  ? { location: personalSpaceTarget.luid }
                  : { projectId };

              let publishedWorkbook: Workbook;
              try {
                publishedWorkbook = await restApi.workbooksMethods.publishWorkbook({
                  siteId: restApi.siteId,
                  uploadSessionId: outcome.uploadSessionId,
                  name,
                  workbookType: fileType,
                  ...destination,
                  overwrite,
                  ...(embedCredentialsForServers.length > 0 ? { embedCredentialsForServers } : {}),
                });
              } catch (error) {
                if (embedCredentialsForServers.length > 0) {
                  emitEmbedCredentialsAudit(extra, {
                    workbook: { name, projectId, personalSpace: personalSpaceTarget !== undefined },
                    servers: embedCredentialsForServers,
                    // Without a Tableau error response (e.g. a timeout), the publish may still have
                    // been committed.
                    result: parseTableauApiError(error) ? 'failed' : 'unknown',
                  });
                }
                const mapped =
                  (personalSpaceTarget !== undefined
                    ? mapPersonalSpaceSiteDisabledError(error, 'publish')
                    : null) ?? mapPublishWorkbookError(error);
                if (mapped) {
                  return mapped.toErr();
                }
                throw error;
              }

              if (embedCredentialsForServers.length > 0) {
                emitEmbedCredentialsAudit(extra, {
                  workbook: {
                    id: publishedWorkbook.id,
                    name: publishedWorkbook.name,
                    projectId: publishedWorkbook.project?.id,
                    personalSpace: personalSpaceTarget !== undefined,
                  },
                  servers: embedCredentialsForServers,
                  result: 'completed',
                });
              }

              await deleteStagedUpload(
                resolvedWorkbookFile.stagedKey,
                extra.config.bucketS3,
                'publish-workbook',
              );

              if (personalSpaceTarget !== undefined) {
                const notInPersonalSpace = notInPersonalSpaceError(publishedWorkbook, 'publish');
                if (notInPersonalSpace) {
                  return notInPersonalSpace.toErr();
                }
              }

              const url =
                getDefaultViewWebUrl(publishedWorkbook, extra.config.server, extra.getSiteName()) ??
                publishedWorkbook.webpageUrl ??
                '';

              return new Ok({
                status: 'published' as const,
                data: publishedWorkbook,
                url,
                warnings: scan ? [...outcome.warnings, ...embedWarnings(scan)] : outcome.warnings,
                ...(scan ? { embeddedCredentialsForServers: embedCredentialsForServers } : {}),
              });
            },
          });

          // Disclose the workbook's permission rules for project publishes only. Personal-space
          // content has no shareable grantees. Runs after the publish session has signed out: a
          // second sign-in with the same PAT can invalidate a still-open first session.
          // Best-effort: a permissions-read failure must not fail an already-completed publish.
          if (usePersonalSpace || result.isErr() || result.value.status !== 'published') {
            return result;
          }
          const published = result.value;

          // The permissions read is OPTIONAL: it bypasses the tool's mandatory-scope middleware
          // check (the scope is not in requiredApiScopes), so honor the same OAuth consent boundary
          // here. When the caller didn't grant the optional scope, skipping the read is the expected
          // path — not a failure. Log it and return the published workbook so a withheld optional
          // scope never breaks an already-completed publish.
          if (await isOptionalApiScopeWithheld(extra, PUBLISH_WORKBOOK_PERMISSIONS_API_SCOPE)) {
            log({
              message: `publish-workbook: optional scope ${PUBLISH_WORKBOOK_PERMISSIONS_API_SCOPE} not granted; skipping the workbook permissions read and returning the published workbook`,
              level: 'info',
              logger: 'publish-workbook',
            });
            return new Ok({
              ...published,
              permissionsNote: `Published successfully, but the workbook permission rules were not retrieved because the optional ${PUBLISH_WORKBOOK_PERMISSIONS_API_SCOPE} scope was not granted.`,
            });
          }

          // Best-effort: a permissions-read failure must not fail an already-completed publish.
          try {
            const permissions = await useRestApi({
              ...extra,
              jwtScopes: [PUBLISH_WORKBOOK_PERMISSIONS_API_SCOPE],
              callback: async (permissionsApi) =>
                permissionsApi.workbooksMethods.queryWorkbookPermissions({
                  siteId: permissionsApi.siteId,
                  workbookId: published.data.id,
                }),
            });
            return new Ok({ ...published, permissions });
          } catch (error) {
            log({
              message: 'publish-workbook: failed to fetch workbook permissions (best-effort)',
              level: 'warning',
              logger: 'publish-workbook',
              data: getExceptionMessage(error),
            });
            return new Ok({
              ...published,
              permissionsNote:
                'Published successfully, but the workbook permission rules could not be retrieved.',
            });
          }
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
        getTelemetryExtras: (result): Record<string, string> =>
          result.status === 'published'
            ? { object_type: 'workbook', object_luid: result.data.id }
            : {},
        getSuccessResult: (result) => ({
          isError: false,
          structuredContent: result,
          content: [{ type: 'text', text: JSON.stringify(result) }],
        }),
      });
    },
  });

  return tool;
};

/**
 * Whether the caller withheld an optional Tableau API scope under enforced OAuth scopes. Optional
 * scopes are not in requiredApiScopes, so the tool's scope middleware does not check them.
 */
async function isOptionalApiScopeWithheld(
  extra: TableauWebRequestHandlerExtra,
  scope: string,
): Promise<boolean> {
  // A passthrough token's scopes are not visible here (authInfo.scopes is always empty), so leave
  // the decision to Tableau, which returns 403 for a missing scope.
  if (extra.tableauAuthInfo?.type === 'Passthrough') {
    return false;
  }
  if (
    (extra.authInfo === undefined && extra.tableauAuthInfo === undefined) ||
    !extra.config.oauth.enforceScopes ||
    !extra.config.oauth.advertiseApiScopes
  ) {
    return false;
  }
  // A group scope that covers it counts as granting it, as in the middleware.
  const isGranted = await getScopeGrantChecker(extra.authInfo?.scopes ?? []);
  return !isGranted(scope);
}

// The largest page Query Workbooks for Site allows.
const OVERWRITE_CHECK_PAGE_SIZE = 1000;

type EmbeddingCheck = { state: 'yes' } | { state: 'no' } | { state: 'unknown'; reason?: string };

/**
 * Whether the workbook named `name` in the publish destination embeds an identity in a connection
 * to a published data source. Runs in its own REST session with the optional overwrite-check scope,
 * so a missing scope cannot block a plain publish. Anything it cannot confirm is 'unknown'.
 */
async function checkExistingWorkbookEmbedding({
  extra,
  name,
  projectId,
  usePersonalSpace,
}: {
  extra: TableauWebRequestHandlerExtra;
  name: string;
  projectId: string | undefined;
  usePersonalSpace: boolean;
}): Promise<EmbeddingCheck> {
  if (await isOptionalApiScopeWithheld(extra, PUBLISH_WORKBOOK_OVERWRITE_CHECK_API_SCOPE)) {
    return {
      state: 'unknown',
      reason: `the optional ${PUBLISH_WORKBOOK_OVERWRITE_CHECK_API_SCOPE} scope was not granted`,
    };
  }
  // A comma separates expressions in a REST filter, so such a name cannot be looked up.
  if (name.includes(',')) {
    return { state: 'unknown', reason: 'the workbook name contains a comma' };
  }
  try {
    return await useRestApi({
      ...extra,
      jwtScopes: [PUBLISH_WORKBOOK_OVERWRITE_CHECK_API_SCOPE, 'tableau:projects:read'],
      callback: async (restApi): Promise<EmbeddingCheck> => {
        let destinationId = projectId;
        if (usePersonalSpace) {
          const personalSpace = await resolvePersonalSpace(restApi, 'publish');
          if (personalSpace.isErr()) {
            // The publish session resolves Personal Space again and reports this error; returning
            // 'unknown' here would hide it behind a less useful message.
            return { state: 'no' };
          }
          destinationId = personalSpace.value.luid;
        }
        const { pagination, workbooks } = await restApi.workbooksMethods.queryWorkbooksForSite({
          siteId: restApi.siteId,
          filter: `name:eq:${name}`,
          pageSize: OVERWRITE_CHECK_PAGE_SIZE,
        });
        // Personal Space workbooks have a location but no project; Query Workbooks for Site returns
        // location on current versions. A workbook with neither cannot be placed.
        const existing = workbooks.find((workbook) =>
          usePersonalSpace
            ? workbook.location?.id === destinationId
            : workbook.project?.id === destinationId,
        );
        if (!existing) {
          const incomplete =
            pagination.totalAvailable > workbooks.length ||
            workbooks.some(
              (workbook) => workbook.project === undefined && workbook.location === undefined,
            );
          return incomplete ? { state: 'unknown' } : { state: 'no' };
        }
        const connections = await restApi.workbooksMethods.queryWorkbookConnectionEmbedStates({
          siteId: restApi.siteId,
          workbookId: existing.id,
        });
        if (
          connections.some(
            (connection) => connection.type === 'sqlproxy' && connection.embedPassword === true,
          )
        ) {
          return { state: 'yes' };
        }
        // A connection without a type might be a published data source.
        return connections.some(
          (connection) =>
            connection.type === undefined ||
            (connection.type === 'sqlproxy' && connection.embedPassword === undefined),
        )
          ? { state: 'unknown' }
          : { state: 'no' };
      },
    });
  } catch (error) {
    log({
      message: 'publish-workbook: could not check the workbook being overwritten for embedding',
      level: 'warning',
      logger: 'publish-workbook',
      data: getExceptionMessage(error),
    });
    return { state: 'unknown' };
  }
}

/**
 * Error text for an overwrite that would remove, or might remove, an embedded identity. It tells the
 * agent to ask the user, because either choice changes who can see the workbook's data.
 */
function overwriteRefusalMessage(
  name: string,
  check: Exclude<EmbeddingCheck, { state: 'no' }>,
  embedAllowed: boolean,
): string {
  const consequence =
    'Overwriting without an embedding removes it, and viewers without their own Tableau account (such as On Demand Access users) lose access to the data.';
  const finding =
    check.state === 'yes'
      ? `The workbook "${name}" that this publish overwrites embeds an identity, possibly another user's, for its published data sources. ${consequence}`
      : `Could not check whether the workbook "${name}" that this publish overwrites embeds an identity for its published data sources${check.reason ? `, because ${check.reason}` : ''}. If it does: ${consequence}`;
  const choice = embedAllowed
    ? 'Ask the user which they want: set embedPublishedDataSourceCredentials to true to embed your identity instead (viewers then query with your permissions), or to false to remove the embedding.'
    : 'This MCP server cannot embed an identity on this site, because embedPublishedDataSourceCredentials is not enabled for it. Tell the user; to keep an embedding, they can republish from Tableau Desktop with "Embed password", or ask the MCP server operator and a site administrator to enable PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED. Set embedPublishedDataSourceCredentials to false only if the user agrees to remove the embedding.';
  return `${finding} ${choice} Do not choose for the user.`;
}

function embedWarnings(scan: PublishedDataSourceScan): ValidationFinding[] {
  const warnings: ValidationFinding[] = [];
  if (scan.connectionsWithoutServer > 0) {
    warnings.push({
      severity: 'WARNING',
      message: `${scan.connectionsWithoutServer} connection(s) to published data sources have no server address, so no credentials were embedded for them.`,
      elementName: 'connection',
    });
  } else if (scan.servers.length === 0) {
    warnings.push({
      severity: 'WARNING',
      message:
        'embedPublishedDataSourceCredentials was set, but the workbook has no connections to published data sources, so no credentials were embedded.',
      elementName: 'connection',
    });
  }
  return warnings;
}

/**
 * Embedding widens who can query the workbook's published data sources, so record every publish
 * request that asks Tableau to embed, on the audit logger, which ignores LOG_LEVEL (see AUDIT_LOGGER).
 */
function emitEmbedCredentialsAudit(
  extra: TableauWebRequestHandlerExtra,
  details: {
    workbook: { id?: string; name: string; projectId?: string; personalSpace: boolean };
    servers: string[];
    result: 'completed' | 'failed' | 'unknown';
  },
): void {
  log({
    message: 'publish-embed-credentials-audit',
    level: 'notice',
    logger: AUDIT_LOGGER,
    data: {
      timestamp: new Date().toISOString(),
      tool: 'publish-workbook',
      actor: {
        username: extra.tableauAuthInfo?.username,
        userLuid: extra.getUserLuid(),
        siteLuid: extra.getSiteLuid(),
        siteName: extra.getSiteName(),
        clientId: extra.authInfo?.clientId,
      },
      ...details,
    },
  });
}

type ValidationOutcome =
  | { status: 'invalid'; errors: ValidationFinding[]; warnings: ValidationFinding[] }
  | { status: 'valid'; warnings: ValidationFinding[]; uploadSessionId: string };

async function validateAndUploadTwb({
  restApi,
  resolvedWorkbookFile,
}: {
  restApi: RestApi;
  resolvedWorkbookFile: ResolvedWorkbook;
}): Promise<ValidationOutcome> {
  const validation = await restApi.workbooksMethods.validateWorkbookAndUpload({
    siteId: restApi.siteId,
    filename: resolvedWorkbookFile.fileName,
    workbook: resolvedWorkbookFile.bytes,
  });

  const errors = (validation.errors ?? []).map(toValidationFinding);
  const warnings = (validation.warnings ?? []).map(toValidationFinding);

  if (errors.length > 0) {
    return { status: 'invalid', errors, warnings };
  }

  if (!validation.uploadId) {
    throw new UnknownError(
      'Tableau validation succeeded but did not return an uploadId to publish.',
    );
  }

  return { status: 'valid', warnings, uploadSessionId: validation.uploadId };
}

/**
 * Tableau's TWB-only validate endpoint cannot resolve extracts embedded in a TWBX package -
 * it only sees the inner .twb XML, whose data source paths only exist inside the zip. TWBX
 * files are uploaded directly and validated by Tableau as part of publishing instead.
 */
async function uploadTwbx({
  restApi,
  resolvedWorkbookFile,
}: {
  restApi: RestApi;
  resolvedWorkbookFile: ResolvedWorkbook;
}): Promise<ValidationOutcome> {
  const uploadSessionId = await restApi.publishingMethods.uploadFileInChunks({
    siteId: restApi.siteId,
    filename: resolvedWorkbookFile.fileName,
    content: resolvedWorkbookFile.bytes,
  });

  return { status: 'valid', warnings: [], uploadSessionId };
}

async function resolveWorkbookInput({
  config,
  workbookUploadId,
  workbookFilePath,
  tenant,
}: {
  config: BucketS3Config & { enabled: boolean };
  workbookUploadId?: string;
  workbookFilePath?: string;
  tenant: TenantIdentitySource;
}): Promise<Result<ResolvedWorkbook, McpToolError>> {
  if (workbookUploadId && workbookFilePath) {
    throw new ArgsValidationError('Provide either workbookFilePath or workbookUploadId, not both.');
  }

  if (workbookFilePath) {
    if (config.enabled) {
      throw new ArgsValidationError(
        'workbookFilePath is only supported when staged S3 uploads are not configured. Call request-workbook-upload first and pass workbookUploadId.',
      );
    }
    return new Ok(await resolveLocalWorkbookFile(workbookFilePath));
  }

  if (!workbookUploadId) {
    throw new ArgsValidationError(
      'Either workbookFilePath or workbookUploadId must be provided. For local MCP servers, pass workbookFilePath. For hosted clients, call request-workbook-upload first and pass workbookUploadId.',
    );
  }
  if (!config.enabled) {
    throw new UnknownError(
      'MCP_S3_BUCKET must be configured before publishing staged workbook uploads.',
    );
  }
  const tenantLuids = getTenantLuids(tenant);
  if (tenantLuids.isErr()) {
    return tenantLuids;
  }
  return new Ok(
    await resolveStagedWorkbookUpload({ workbookUploadId, config, tenant: tenantLuids.value }),
  );
}

async function resolveLocalWorkbookFile(workbookFilePath: string): Promise<ResolvedWorkbook> {
  const fileName = basename(workbookFilePath);
  if (!getWorkbookFileType(fileName)) {
    throw new ArgsValidationError('workbookFilePath must point to a .twb or .twbx file.');
  }

  const bytes = await readFile(workbookFilePath);
  if (bytes.byteLength === 0) {
    throw new ArgsValidationError('workbookFilePath must not point to an empty workbook file.');
  }

  return { fileName, bytes };
}

function assertMinimumRestApiVersionSupported(): void {
  if (!RestApi.versionIsAtLeast('3.29')) {
    throw new UnknownError(
      `publish-workbook requires Tableau REST API version 3.29 or later (Tableau Server 2026.2+). The connected server is using REST API version ${RestApi.version}.`,
    );
  }
}

// Guidance per documented Publish Workbook error code. Some codes cover several conditions, so
// Tableau's own summary/detail is always appended to tell them apart.
// https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_publishing.htm#publish_workbook
const publishErrorGuidance: Record<string, string> = {
  '400000': 'The publish request was malformed or did not include the uploaded workbook.',
  '400008': 'The publish request contained an invalid true/false value.',
  '400011': 'Tableau could not publish the workbook. Check that the workbook file is valid.',
  '400020': 'The workbook file name must end in .twb or .twbx.',
  '400035': 'The uploaded workbook is missing or is not a .twb or .twbx file.',
  '403007':
    'Tableau refused the publish. You may lack publish permission on the project, a workbook with this name may already exist (set overwrite to true to replace it), or a data source the workbook uses could not be reached.',
  '403008': 'The site does not have enough storage for this workbook.',
  '403130':
    'A workbook with this name already exists. Set overwrite to true to replace it, or choose a different name.',
  '403131': 'Another publish of this workbook is already in progress. Wait and retry.',
  '403132':
    'Tableau could not connect to a data source the workbook uses. Check its connection credentials and that it is reachable from Tableau.',
  '404005': 'The project was not found. Use list-projects to find a valid projectId.',
  '404006':
    'overwrite was true but no workbook with this name exists. Retry with overwrite set to false.',
  '404015': 'The upload session was not found or has expired. Retry publish-workbook.',
};

// Axios's own message ("Request failed with status code 400") drops Tableau's reason, which the
// model needs to correct the publish. 5xx and body-less errors keep the generic path.
function mapPublishWorkbookError(error: unknown): McpToolError | null {
  const parsed = parseTableauApiError(error);
  if (!parsed || parsed.status < 400 || parsed.status >= 500) {
    return null;
  }

  const guidance =
    (parsed.code && publishErrorGuidance[parsed.code]) || 'Tableau rejected the workbook publish.';
  const reason = [parsed.summary, parsed.detail].filter(Boolean).join(': ');
  const tableauError = reason
    ? ` Tableau error${parsed.code ? ` ${parsed.code}` : ''}: ${reason}`
    : '';

  return new McpToolError({
    type: 'publish-rejected',
    message: sanitizeFindingText(`${guidance}${tableauError}`, 2_000),
    statusCode: parsed.status,
  });
}

function toValidationFinding(issue: ValidationIssue): ValidationFinding {
  return {
    severity: sanitizeFindingText(issue.severity, 100),
    message: sanitizeFindingText(issue.message, 2_000),
    line: issue.line,
    column: issue.column,
    elementName: sanitizeFindingText(issue.elementName, 255),
  };
}

function sanitizeFindingText(value: string, maxLength: number): string {
  return Array.from(value)
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint < 32 || codePoint === 127 ? ' ' : character;
    })
    .join('')
    .slice(0, maxLength);
}
