import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';
import { z } from 'zod';

import { QueryValidationSubtype } from '../../../errors/errorSubtypes.js';
import {
  ArgsValidationError,
  DatasourceNotAllowedError,
  FeatureDisabledError,
  QueryValidationError,
  WorkbookDatasourceNotEnabledError,
  ZodiosValidationError,
} from '../../../errors/mcpToolError.js';
import { useRestApi } from '../../../restApiInstance.js';
import { luidSchema } from '../../../sdks/routeSafety/ids.js';
import {
  Datasource,
  QueryOutput,
  QueryRequest,
  querySchema,
} from '../../../sdks/tableau/apis/vizqlDataServiceApi.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import { ProductVersion } from '../../../sdks/tableau/types/serverInfo.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { getExceptionMessage } from '../../../utils/getExceptionMessage.js';
import { getResultForTableauVersion } from '../../../utils/isTableauVersionAtLeast.js';
import { Provider } from '../../../utils/provider.js';
import { buildTruncationInfo, MAX_INT32, TruncationReason } from '../_lib/truncation.js';
import {
  getEmbeddedDatasourceVersionHint,
  getVizqlDataServiceDisabledError,
} from '../getVizqlDataServiceDisabledError.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { ToolRules, WebTool } from '../tool.js';
import { compactQueryDatasourceSchema } from './compactQueryDatasourceSchema.js';
import { getDatasourceCredentials } from './datasourceCredentials.js';
import { queryDatasourceToolDescription20253 } from './descriptions/queryDescription.2025.3.js';
import { queryDatasourceToolDescription20261 } from './descriptions/queryDescription.2026.1.js';
import {
  queryDatasourceToolDescription20263,
  queryDatasourceToolSummary20263,
} from './descriptions/queryDescription.2026.3.js';
import { queryDatasourceToolDescription } from './descriptions/queryDescription.js';
import { handleQueryDatasourceError } from './queryDatasourceErrorHandler.js';
import { validateQuery } from './queryDatasourceValidator.js';
import {
  datasourceEnvelopeSchema,
  IgnoredRequestPropertyWarning,
  KNOWN_OPTION_KEYS,
  KNOWN_TOP_LEVEL_KEYS,
  queryOptionsArgSchema,
  resolveQueryRequestArgs,
} from './resolveQueryRequestArgs.js';
import {
  ContextFilterWarning,
  validateContextFilters,
} from './validators/validateContextFilters.js';
import { validateFilterValues } from './validators/validateFilterValues.js';
import { validateQueryAgainstDatasourceMetadata } from './validators/validateQueryAgainstDatasourceMetadata.js';

const paramsSchema = {
  datasourceLuid: luidSchema
    .optional()
    .describe('The data source LUID. Required unless datasource.datasourceLuid is given.'),
  workbookLuid: luidSchema
    .optional()
    .describe(
      'Required to access an embedded (workbook) data source: the LUID of the workbook it belongs to, e.g. the workbook LUID passed to get-workbook. Omit for published data sources.',
    ),
  query: querySchema,
  interpretFieldCaptionsAsFieldNames: z
    .boolean()
    .optional()
    .describe(
      "Set true to query using exact fieldName and parameterName values from get-datasource-metadata. Use this for duplicate display names, choosing the intended logical table. Use internal names consistently for existing fields and parameters, including bracketed references inside calculation expressions; do not invent names. A new ad hoc calculation's fieldCaption remains a caller-chosen output label. Omit or set false to use display captions.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    // VDS's rowLimit width is unverified; keep limit + 1 within int32.
    .max(MAX_INT32 - 1)
    .optional()
    .describe(
      "Max rows to return. When a row limit applies (this or a server cap), mcp.resultInfo.truncated says whether more rows matched; truncationReason 'admin-cap' means a server cap cut them — narrow filters or aggregate.",
    ),
  datasource: datasourceEnvelopeSchema
    .optional()
    .describe(
      'The datasource object of a VDS QueryRequest, accepted as-is. Only datasourceLuid is used. connections is ignored: credentials come from the server configuration.',
    ),
  options: queryOptionsArgSchema
    .optional()
    .describe(
      'The options object of a VDS QueryRequest, accepted as-is. rowLimit acts like limit (the smaller wins). The tool always sets returnFormat, debug, and returnServerSentEvents itself.',
    ),
};

// Passthrough keeps unknown keys so resolveQueryRequestArgs can name them in one error, and so
// hidden arguments on the caption tier reach the runtime version guard.
const fieldNameParamsSchema = z.object(paramsSchema).passthrough();
const captionParamsSchema = fieldNameParamsSchema
  .omit({ interpretFieldCaptionsAsFieldNames: true })
  .passthrough();
const instructionsParamsSchema = fieldNameParamsSchema.extend({
  datasourceLuid: paramsSchema.datasourceLuid.describe(
    'The data source LUID. For a query, required unless datasource.datasourceLuid is given. Optional for instructions.',
  ),
  action: z
    .literal('instructions')
    .optional()
    .describe('Set to read the query instructions. Omit it when sending a query.'),
  query: querySchema.optional().describe('Required when action is omitted.'),
});
type QueryDatasourceArgs = z.output<typeof instructionsParamsSchema>;
type QueryDatasourceParamsSchema = z.ZodType<
  QueryDatasourceArgs,
  z.input<typeof instructionsParamsSchema>
>;

type QueryDatasourceResult = QueryOutput & {
  mcp?: {
    warnings?: Array<ContextFilterWarning | IgnoredRequestPropertyWarning>;
    resultInfo?: {
      returnedCount: number;
      truncated: boolean;
      truncationReason?: TruncationReason;
    };
  };
};

export const getQueryDatasourceTool = (
  server: WebMcpServer,
  productVersion: ProductVersion,
): WebTool<QueryDatasourceParamsSchema> => {
  const rules = getQueryDatasourceRules(productVersion);
  const guide = getResultForTableauVersion<{ full: string; summary?: string }>({
    productVersion,
    mappings: {
      '2026.3.0': {
        full: queryDatasourceToolDescription20263,
        summary: queryDatasourceToolSummary20263,
      },
      '2026.1.0': { full: queryDatasourceToolDescription20261 },
      '2025.3.0': { full: queryDatasourceToolDescription20253 },
      default: { full: queryDatasourceToolDescription },
    },
  });
  const summary = server.ownsMcpServer ? guide.summary : undefined;
  const queryDatasourceTool = new WebTool<QueryDatasourceParamsSchema>({
    server,
    name: 'query-datasource',
    minRequiredRole: SiteRole.VIEWER,
    description: new Provider(() => summary ?? guide.full),
    paramsSchema: new Provider(() => {
      if (summary) return instructionsParamsSchema;
      return rules.fieldNamesAreUnavailable ? captionParamsSchema : fieldNameParamsSchema;
    }),
    compactInputSchema: compactQueryDatasourceSchema,
    annotations: {
      title: 'Query Datasource',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (args, extra): Promise<CallToolResult> => {
      if (summary && args.action === 'instructions') {
        return queryDatasourceTool.logAndExecute<string>({
          extra,
          args: { action: 'instructions' },
          callback: async () =>
            Object.keys(args).every((key) => key === 'action' || key === 'datasourceLuid')
              ? new Ok(guide.full)
              : new ArgsValidationError(
                  'Send {"action":"instructions"} alone or with datasourceLuid, without a query or other fields.',
                ).toErr(),
          constrainSuccessResult: (result) => ({ type: 'success', result }),
          getSuccessResult: (text) => ({ isError: false, content: [{ type: 'text', text }] }),
        });
      }
      const { getConfigWithOverrides } = extra;
      const { workbookLuid, query } = args;
      return await queryDatasourceTool.logAndExecute<QueryDatasourceResult>({
        extra,
        args: redactArgsForLogging(args),
        callback: async () => {
          if (query === undefined) {
            return new ArgsValidationError('A query is required when action is omitted.').toErr();
          }
          const resolvedArgs = resolveQueryRequestArgs(args, rules);
          if (resolvedArgs.isErr()) {
            return new ArgsValidationError(resolvedArgs.error).toErr();
          }
          const {
            datasourceLuid,
            limit,
            interpretFieldCaptionsAsFieldNames,
            forwardedOptions,
            warnings: ignoredPropertyWarnings,
          } = resolvedArgs.value;

          if (interpretFieldCaptionsAsFieldNames && rules.fieldNamesAreUnavailable) {
            return new ArgsValidationError(
              'Querying by internal field names requires Tableau 2025.3 or later. Omit interpretFieldCaptionsAsFieldNames or set it to false and use display captions on this server.',
            ).toErr();
          }
          try {
            validateQuery({ datasourceLuid, query, rules });
          } catch (error) {
            return new ArgsValidationError(getExceptionMessage(error)).toErr();
          }
          const configWithOverrides = await getConfigWithOverrides();
          const isDatasourceAllowedResult = await resourceAccessChecker.isDatasourceAllowed({
            datasourceLuid,
            workbookLuid,
            supportsWorkbookLuid: true,
            extra,
          });

          if (!isDatasourceAllowedResult.allowed) {
            return new DatasourceNotAllowedError(isDatasourceAllowedResult.message).toErr();
          }

          // Built from the resolved LUID only; the caller's datasource object is never forwarded.
          const datasource: Datasource = { datasourceLuid };
          const maxResultLimit = configWithOverrides.getMaxResultLimit(queryDatasourceTool.name);
          const rowLimit = maxResultLimit
            ? Math.min(maxResultLimit, limit ?? MAX_INT32 - 1)
            : limit;

          // The extra row tells "exactly rowLimit rows" apart from "more rows matched".
          const options: QueryRequest['options'] = {
            returnFormat: 'OBJECTS',
            debug: true,
            ...forwardedOptions,
            disaggregate: forwardedOptions.disaggregate ?? false,
            ...(interpretFieldCaptionsAsFieldNames
              ? { interpretFieldCaptionsAsFieldNames: true }
              : {}),
            ...(rules.dontSpecifyRowLimits || rowLimit === undefined
              ? {}
              : { rowLimit: rowLimit + 1 }),
          };

          const credentials = getDatasourceCredentials(datasourceLuid);
          if (credentials) {
            datasource.connections = credentials;
          }

          const queryRequest = {
            datasource,
            query,
            options,
          };

          return await useRestApi({
            ...extra,
            jwtScopes: queryDatasourceTool.requiredApiScopes,
            callback: async (restApi) => {
              if (!configWithOverrides.disableQueryDatasourceValidationRequests) {
                // Validate query against metadata. A requested new session opens here, before the
                // filter-value queries; the final query sends it again in case this read failed.
                const metadataValidationResult = await validateQueryAgainstDatasourceMetadata(
                  query,
                  restApi.vizqlDataServiceMethods,
                  datasource,
                  interpretFieldCaptionsAsFieldNames,
                  {
                    bypassMetadataCache: forwardedOptions.bypassMetadataCache,
                    withNewSession: forwardedOptions.withNewSession,
                  },
                );

                if (metadataValidationResult.isErr()) {
                  const errors = metadataValidationResult.error;
                  const errorMessage = errors.map((error) => error.message).join('\n\n');
                  return new QueryValidationError(
                    errorMessage,
                    QueryValidationSubtype.MetadataMismatch,
                  ).toErr();
                }

                // Validate filters values for SET and MATCH filters
                const filterValidationResult = await validateFilterValues(
                  server,
                  query,
                  restApi.vizqlDataServiceMethods,
                  datasource,
                  interpretFieldCaptionsAsFieldNames,
                );

                if (filterValidationResult.isErr()) {
                  const errors = filterValidationResult.error;
                  const errorMessage = errors.map((error) => error.message).join(', ');
                  return new QueryValidationError(
                    errorMessage,
                    QueryValidationSubtype.FilterValueInvalid,
                  ).toErr();
                }
              }

              const warnings = [...ignoredPropertyWarnings, ...validateContextFilters(query)];

              const result = await restApi.vizqlDataServiceMethods.queryDatasource(queryRequest);
              if (result.isErr()) {
                const vdsError = result.error;
                if (vdsError.type === 'feature-disabled') {
                  // Any 404 from the VDS query endpoint maps to feature-disabled. On REST API < 3.30
                  // that 404 can instead mean the target is an embedded datasource (unsupported below
                  // 3.30), so append a hedged hint — the base "enable VDS via TSM" text stays correct
                  // for a genuinely-disabled VDS.
                  const message = RestApi.versionIsAtLeast('3.30')
                    ? getVizqlDataServiceDisabledError()
                    : `${getVizqlDataServiceDisabledError()} ${getEmbeddedDatasourceVersionHint()}`;
                  return new FeatureDisabledError(message).toErr();
                }
                if (vdsError.type === 'workbook-datasource-not-enabled') {
                  return new WorkbookDatasourceNotEnabledError().toErr();
                }
                if (vdsError.type === 'zodios-error') {
                  return new ZodiosValidationError(vdsError.error).toErr();
                }
                return Err(
                  handleQueryDatasourceError(
                    'tableau-error',
                    vdsError.message,
                    vdsError.httpStatus,
                    vdsError.errorCode,
                  ),
                );
              }

              let resultInfo: NonNullable<QueryDatasourceResult['mcp']>['resultInfo'];
              if (rowLimit) {
                const data = result.value.data;
                const truncatedByLimit = !!data && data.length > rowLimit;
                if (data && truncatedByLimit) {
                  data.length = rowLimit;
                }

                resultInfo = {
                  returnedCount: data?.length ?? 0,
                  ...buildTruncationInfo({
                    truncatedByLimit,
                    maxResultLimit,
                    llmLimit: limit,
                    effectiveLimit: rowLimit,
                  }),
                };
              }

              if (warnings.length > 0 || resultInfo) {
                return new Ok({
                  ...result.value,
                  mcp: {
                    ...(warnings.length > 0 && { warnings }),
                    ...(resultInfo && { resultInfo }),
                  },
                });
              }

              return result;
            },
          });
        },
        constrainSuccessResult: (queryOutput) => {
          return {
            type: 'success',
            result: queryOutput,
          };
        },
      });
    },
  });

  return queryDatasourceTool;
};

const LOGGABLE_DATASOURCE_KEYS: ReadonlySet<string> = new Set([
  'datasourceLuid',
  'workbookDatasourceId',
]);

// Logged args feed debug logs, invocation notifications, and activity telemetry, which don't mask
// passwords. Logging runs before resolveQueryRequestArgs rejects unknown keys, so a key outside the
// allowlist keeps its name but its value is redacted, at every level.
function redactArgsForLogging(args: QueryDatasourceArgs): QueryDatasourceArgs {
  const { datasource, options } = args;
  // The result is only logged, so casting the redacted values back to the args type is safe.
  return {
    ...redactValuesExcept(args, KNOWN_TOP_LEVEL_KEYS),
    // The activity log reads the top-level datasourceLuid.
    datasourceLuid: args.datasourceLuid ?? datasource?.datasourceLuid,
    ...(datasource && { datasource: redactValuesExcept(datasource, LOGGABLE_DATASOURCE_KEYS) }),
    ...(options && { options: redactValuesExcept(options, KNOWN_OPTION_KEYS) }),
  } as QueryDatasourceArgs;
}

function redactValuesExcept(
  object: Record<string, unknown>,
  keysToKeep: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(object).map(([key, value]) => [key, keysToKeep.has(key) ? value : '[redacted]']),
  );
}

function getQueryDatasourceRules(productVersion: ProductVersion): ToolRules {
  return getResultForTableauVersion<ToolRules>({
    productVersion,
    mappings: {
      '2026.2.0': {},
      '2026.1.0': {
        restrictWithNewSession: true,
      },
      '2025.3.0': {
        dontSpecifyRowLimits: true,
        restrictFunctionsAndCalculationsInFilters: true,
        restrictConditionFilters: true,
        restrictWithNewSession: true,
      },
      default: {
        dontSpecifyRowLimits: true,
        restrictFunctionsAndCalculationsInFilters: true,
        fieldNamesAreUnavailable: true,
        restrictConditionFilters: true,
        restrictTableCalculations: true,
        restrictBypassMetadataCache: true,
        restrictWithNewSession: true,
      },
    },
  });
}
