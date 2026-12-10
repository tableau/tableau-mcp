import { CallToolResult, RequestId } from '@modelcontextprotocol/server';

import { recordToolCall } from '../../activityLog/init.js';
import { getActivityLogObject, getToolCallTelemetryParameters } from '../../activityLog/objects.js';
import {
  ArgsValidationError,
  McpToolError,
  ZodiosValidationError,
} from '../../errors/mcpToolError.js';
import { log } from '../../logging/logger.js';
import { RouteSafetyError } from '../../sdks/routeSafety/core.js';
import { SiteRole } from '../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../server.web.js';
import {
  getConditionApiScopesForTool,
  getRequiredApiScopesForTool,
  getRequiredMcpScopesForTool,
  McpScope,
  TableauApiScope,
} from '../../server/oauth/scopes.js';
import { getAuthTypeForTelemetry } from '../../telemetry/authType.js';
import {
  getClientDisplayName,
  sanitizeClientIdForTelemetry,
} from '../../telemetry/clientDisplayName.js';
import { getTelemetryProvider } from '../../telemetry/init.js';
import { getProductTelemetry } from '../../telemetry/productTelemetry/telemetryForwarder.js';
import { getProtocolVersionForTelemetry } from '../../telemetry/protocolVersion.js';
import {
  buildAuthenticationErrorMessage,
  buildPermissionErrorMessage,
} from '../../utils/authErrorMessage.js';
import { getExceptionMessage } from '../../utils/getExceptionMessage.js';
import { getHttpStatus } from '../../utils/getHttpStatus.js';
import { redactSecretArgs } from '../../utils/redactSecretArgs.js';
import {
  TOOL_ERROR_CODE_META_KEY,
  TOOL_ERROR_SUBTYPE_META_KEY,
  TOOL_ERROR_TYPE_META_KEY,
} from '../../utils/toolErrorMeta.js';
import { getClientTelemetryFields, LogAndExecuteParams, Tool, ToolParams } from '../tool.js';
import { ToolParamsSchema } from '../toolContext.js';
import { RegistrationCondition } from './registrationConditions.js';
import { TableauWebRequestHandlerExtra, TableauWebToolCallback } from './toolContext.js';
import { WebToolName } from './toolName.js';

export type ToolRules = Record<string, boolean | undefined>;

/**
 * MCP App metadata for tools that provide interactive UI capabilities.
 *
 * MCP Apps extend standard MCP tools by registering additional resources
 * (HTML/JavaScript) that clients can render as interactive interfaces.
 */
export type AppDetails = {
  name: string;
  resourceUri: string;
  htmlPath: string;
  // Skip the plain-tool fallback entirely when the client can't render the app.
  hideWhenUnsupported?: boolean;
};

/**
 * Result wrapper for MCP App tools
 *
 * Tools that provide an MCP app (interactive UI) should return this structure
 * to ensure they provide both the data AND a URL for the app to display.
 *
 * @typeParam T - The actual data type your tool returns
 */
export type AppToolResult<T> = {
  /** The actual data/content returned by the tool */
  data: T;
  /** A URL that the MCP app can use (e.g., for embedding or navigation) */
  url: string;
};

export type ToolMeta = {
  ui?: {
    visibility?: Array<'model' | 'app'>;
  };
};

export type WebToolParams<Args extends undefined | ToolParamsSchema = undefined> = ToolParams<
  WebMcpServer,
  WebToolName,
  TableauWebRequestHandlerExtra,
  TableauWebToolCallback<Args>,
  Args
> & {
  /**
   * Lowest site role allowed to see this tool at registration time. Required: every tool must
   * declare its minimum. Use {@link SiteRole.VIEWER} for a tool with no role restriction — Viewer
   * is satisfied by every authenticated caller, so it is never enforced (see
   * {@link roleRequiresEnforcement}). When set above Viewer, the caller's site role must rank at or
   * above it in {@link SITE_ROLE_HIERARCHY} (see {@link siteRoleMeetsMinimum}) or the tool is not
   * registered for that caller.
   */
  minRequiredRole: SiteRole;
  registrationConditions?: ReadonlyArray<RegistrationCondition>;
} & (
    | {
        app?: AppDetails;
        meta?: never;
      }
    | {
        app?: never;
        meta?: ToolMeta;
      }
  );

export type ConstrainedResult<T> =
  | {
      type: 'success';
      result: T;
    }
  | {
      type: 'empty';
      message: string;
    }
  | {
      type: 'error';
      message: string;
      error?: Error;
    };

/**
 * The default success serializer of WebTool.logAndExecute (used when a tool passes no
 * `getSuccessResult`): the result as JSON text. Exported so a custom `getSuccessResult` that only
 * adds to the default (e.g. appApprovalSuccessResult's `_meta`) delegates to it instead of
 * re-implementing it, and cannot silently diverge when the default changes.
 */
export function defaultSuccessResult(result: unknown): CallToolResult {
  return {
    isError: false,
    content: [{ type: 'text', text: JSON.stringify(result) }],
  };
}

/**
 * The parameters the logAndExecute method
 *
 * @typeParam T - The type of the result the tool's implementation returns
 * @typeParam Args - The schema of the tool's parameters
 */
export type WebToolLogAndExecuteParams<
  T,
  Args extends undefined | ToolParamsSchema,
> = LogAndExecuteParams<T, WebMcpServer, TableauWebRequestHandlerExtra, Args> & {
  // A function that constrains the success result of the tool
  constrainSuccessResult: (result: T) => ConstrainedResult<T> | Promise<ConstrainedResult<T>>;
  // Extra fields for the tool_call `parameters` JSON, read from a successful result
  getTelemetryExtras?: (result: T) => Record<string, string>;
};

export class WebTool<Args extends undefined | ToolParamsSchema = undefined> extends Tool<
  WebMcpServer,
  WebToolName,
  TableauWebRequestHandlerExtra,
  TableauWebToolCallback<Args>,
  Args
> {
  requiredApiScopes: ReadonlyArray<TableauApiScope>;
  requiredMcpScopes: ReadonlyArray<McpScope>;
  requiredConditionApiScopes: ReadonlyArray<TableauApiScope>;
  minRequiredRole: SiteRole;
  registrationConditions: ReadonlyArray<RegistrationCondition>;
  app?: AppDetails;
  meta?: ToolMeta;

  constructor({
    server,
    name,
    description,
    paramsSchema,
    annotations,
    callback,
    disabled,
    minRequiredRole,
    registrationConditions,
    app,
    meta,
  }: WebToolParams<Args>) {
    super({ server, name, description, paramsSchema, annotations, callback, disabled });

    this.requiredApiScopes = getRequiredApiScopesForTool(name as WebToolName);
    this.requiredMcpScopes = getRequiredMcpScopesForTool(name as WebToolName);
    this.requiredConditionApiScopes = Array.from(getConditionApiScopesForTool(name as WebToolName));
    this.minRequiredRole = minRequiredRole;
    this.registrationConditions = registrationConditions ?? [];
    this.app = app;
    this.meta = meta;
  }

  async logAndExecute<T>({
    extra,
    args,
    callback,
    getSuccessResult,
    constrainSuccessResult,
    getTelemetryExtras,
  }: WebToolLogAndExecuteParams<T, Args>): Promise<CallToolResult> {
    const { config, requestId, sessionId, tableauAuthInfo } = extra;
    const username = tableauAuthInfo?.username;
    let telemetryExtras: Record<string, string> | undefined;

    // The OAuth client_id (a CIMD URL) is carried on tableauAuthInfo only for the Bearer auth path.
    // Embedded OAuth normalizes tableauAuthInfo to 'X-Tableau-Auth' (see accessTokenValidator), but
    // the MCP-level authInfo still carries the client id, so fall back to it. The raw value is
    // sanitized/bounded before it reaches telemetry (see sanitizeClientIdForTelemetry).
    const oauthClientId =
      (tableauAuthInfo?.type === 'Bearer' ? tableauAuthInfo.clientId : undefined) ??
      extra.authInfo?.clientId;

    this.notifyInvocation({ requestId, args, username });
    log(
      {
        message: `Tool ${this.name} invoked: requestId=${requestId}, args=${JSON.stringify(redactSecretArgs(args))}`,
        level: 'debug',
        logger: 'tool',
        tool_name: this.name,
        request_id: requestId.toString(),
      },
      extra,
    );

    const productTelemetryForwarder = getProductTelemetry();

    let success = false;
    let errorCode = ''; // HTTP status category: "4xx", "5xx", or empty for successful calls
    // McpToolError's stable `type` slug, mirroring the desktop path. The human-readable message is
    // never sent: it can carry customer data (field names, datasource content).
    let errorType = '';
    // Fine-grained, stable sub-code for the generic buckets; also PII-free.
    let errorSubtype = '';
    let toolResult: CallToolResult | undefined;

    try {
      const result = await callback();
      if (result.isOk()) {
        const constrainedResult = await constrainSuccessResult(result.value);

        if (constrainedResult.type !== 'success') {
          // Constrained result is either 'empty' or 'error'
          const isError = constrainedResult.type === 'error';
          success = !isError;
          if (isError) {
            if (constrainedResult.error instanceof McpToolError) {
              errorType = constrainedResult.error.type;
              errorSubtype = constrainedResult.error.subtype ?? '';
            } else {
              errorType = 'unknown';
            }
            if (constrainedResult.error) {
              errorCode = getHttpStatus(constrainedResult.error);
            }
          }
          toolResult = {
            isError,
            content: [{ type: 'text', text: constrainedResult.message }],
          };
          return toolResult;
        }

        success = true;
        try {
          telemetryExtras = getTelemetryExtras?.(constrainedResult.result);
        } catch {
          telemetryExtras = undefined;
        }
        toolResult = getSuccessResult
          ? getSuccessResult(constrainedResult.result)
          : defaultSuccessResult(constrainedResult.result);
        return toolResult;
      }

      // Handle error result - extract actual HTTP status if available
      errorCode = getHttpStatus(result.error);
      errorType = result.error.type;

      if (result.error instanceof ZodiosValidationError) {
        toolResult = getErrorResult(requestId, result.error);
        return toolResult;
      }

      errorType = result.error.type;
      errorSubtype = result.error.subtype ?? '';
      toolResult = {
        isError: true,
        content: [{ type: 'text', text: result.error.getErrorText() }],
      };
      return toolResult;
    } catch (error) {
      // A route-safety rejection (a `pathParam` schema, `assertLuid` / `buildRestPath` in a raw
      // call, the Zodios path-param plugin or the axios URL interceptor) means an unsafe ID reached
      // the SDK layer: surface it to the client as an args-validation error, not an unknown 500,
      // and log it at warning level as a security signal. Every one of those throws
      // `RouteSafetyError`, whose message names the parameter but never echoes the payload.
      if (error instanceof RouteSafetyError) {
        const argsError = new ArgsValidationError(error.message);
        errorCode = getHttpStatus(argsError);
        errorType = argsError.type;
        log(
          {
            message: `Tool ${this.name} rejected an unsafe REST route: ${error.message}`,
            level: 'warning',
            logger: 'tool',
            tool_name: this.name,
            request_id: requestId.toString(),
          },
          extra,
        );
        toolResult = { isError: true, content: [{ type: 'text', text: argsError.getErrorText() }] };
        return toolResult;
      }
      if (error instanceof Error) {
        errorCode = getHttpStatus(error); // Default to 500 if no HTTP status can be determined
      }
      if (error instanceof McpToolError) {
        errorType = error.type;
      }
      if (!errorCode) {
        errorCode = '500'; // Default to 500 if no HTTP status can be determined
      }
      // Typed errors normally return as an Err; a thrown one is rare but still carries its slug.
      // Everything else is an untyped failure.
      if (error instanceof McpToolError) {
        errorType = error.type;
        errorSubtype = error.subtype ?? '';
      } else {
        errorType = 'unknown';
      }
      log(
        {
          message: 'Tool execution failed',
          level: 'error',
          logger: 'tool',
          tool_name: this.name,
          request_id: requestId.toString(),
          data: error,
        },
        extra,
      );

      // A raw REST 401/403 is thrown here rather than returned as a typed Err — e.g. a bad/expired
      // PAT rejected at sign-in, or an OAuth token that is valid at the gateway but rejected by
      // Tableau REST. Left alone it surfaces as a bare "Request failed with status code 401", which
      // the model paraphrases into a misleading "feature not configured" message (W-23757363).
      // Classify it into clear, self-explanatory guidance naming the targeted site + pod. This is
      // the shared web-server path used by every auth mode (PAT, OAuth, direct-trust, UAT,
      // passthrough). Typed McpToolErrors already carry curated messages, so they pass through
      // unchanged.
      const authErrorMessage =
        error instanceof McpToolError ? undefined : getAuthErrorMessage(errorCode, extra);
      toolResult = authErrorMessage
        ? { isError: true, content: [{ type: 'text', text: authErrorMessage }] }
        : getErrorResult(requestId, error);
      return toolResult;
    } finally {
      // Surface the stable error slug on the result's _meta so app-only consumers (the MCP app's
      // record-event path) can forward the slug to telemetry instead of the raw error text. Also
      // carries the HTTP status code so the app can fold it into the untyped ('unknown') bucket,
      // where the bare slug carries no signal (e.g. 'unknown/500').
      if (toolResult?.isError && errorType) {
        toolResult._meta = {
          ...toolResult._meta,
          [TOOL_ERROR_TYPE_META_KEY]: errorType,
          ...(errorSubtype ? { [TOOL_ERROR_SUBTYPE_META_KEY]: errorSubtype } : {}),
          ...(errorCode ? { [TOOL_ERROR_CODE_META_KEY]: errorCode } : {}),
        };
      }

      const sanitizedClientId = sanitizeClientIdForTelemetry(oauthClientId);
      const clientName = getClientDisplayName(oauthClientId);
      const object = getActivityLogObject(this.name, args);
      productTelemetryForwarder.send('tool_call', {
        mcp_protocol_version: getProtocolVersionForTelemetry(extra),
        tool_name: this.name,
        ...getClientTelemetryFields(this.server),
        request_id: requestId.toString(),
        session_id: sessionId ?? '',
        site_luid: extra.getSiteLuid(),
        user_luid: extra.getUserLuid(),
        success,
        error_code: errorCode,
        // Stable McpToolError.type slug only (e.g. 'query-validation'), PII redacted. Only populated
        // for genuine error results (isError: true); empty on success and on the
        // ZodiosValidationError passthrough (isError: false).
        error_message: toolResult?.isError ? errorType || 'unknown' : '',
        // Fine-grained, stable sub-code for the generic buckets (e.g. 'filter-value-invalid');
        // empty when the error carries none or isn't an error. Also PII redacted.
        error_subtype: toolResult?.isError ? errorSubtype : '',
        oauth_client_id: sanitizedClientId,
        oauth_client_display_name: clientName ?? sanitizedClientId,
        auth_type: getAuthTypeForTelemetry(config, tableauAuthInfo),
        parameters: getToolCallTelemetryParameters(object, telemetryExtras),
      });
      // Read after the callback because sign-in inside it sets the LUIDs. The ZodiosValidationError
      // passthrough isn't a success for telemetry, but the client did get its data.
      recordToolCall({
        toolName: this.name,
        siteLuid: extra.getSiteLuid(),
        userLuid: extra.getUserLuid(),
        success: success || toolResult?.isError === false,
        errorCode,
        oauthClientId: sanitizedClientId,
        clientName,
        userAgent: extra.requestInfo?.headers.get('user-agent') ?? undefined,
        mcpRequestId: requestId.toString(),
        object: getActivityLogObject(this.name, args),
      });
      // Record custom metric for this tool call
      const telemetry = getTelemetryProvider();
      telemetry.recordMetric('mcp.tool.calls', 1, {
        tool_name: this.name,
        request_id: requestId.toString(),
        error_code: errorCode,
      });
    }
  }
}

/**
 * Maps a downstream HTTP status to shared, self-explanatory auth guidance (W-23757363). Returns a
 * clear message for 401 (authentication) and 403 (permission), naming the targeted site + pod so a
 * misconfigured/unauthenticated server in a multi-server setup is unmistakable; returns undefined
 * for every other status so the caller falls back to the generic error result.
 *
 * Site + pod are read from sources that exist for BOTH transports: `getSiteName()` resolves to the
 * OAuth token's site name or `config.siteName` (PAT/direct-trust), and the pod comes from
 * `config.server` or the OAuth auth info's server.
 */
function getAuthErrorMessage(
  errorCode: string,
  extra: TableauWebRequestHandlerExtra,
): string | undefined {
  if (errorCode !== '401' && errorCode !== '403') {
    return undefined;
  }

  const site = extra.getSiteName();
  const server = extra.config.server || extra.tableauAuthInfo?.server;
  return errorCode === '401'
    ? buildAuthenticationErrorMessage({ site, server })
    : buildPermissionErrorMessage({ site, server });
}

function getErrorResult(requestId: RequestId, error: unknown): CallToolResult {
  if (error instanceof ZodiosValidationError) {
    // Schema validation errors on otherwise successful API calls will not return an "error" result to the MCP client.
    // We instead return the full response from the API with a data quality warning message
    // that mentions why the schema validation failed.
    // This should make it so users don't get "stuck" when our schemas are too strict or wrong.
    // The only con is that the full response from the API might be larger than normal
    // since a successful schema validation "trims" the response down to the shape of the schema.
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            data: error.internalError,
            warning: error.internalErrorDetails,
          }),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `requestId: ${requestId}, error: ${getExceptionMessage(error)}`,
      },
    ],
  };
}
