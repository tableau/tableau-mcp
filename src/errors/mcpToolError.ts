import { ZodiosError } from '@zodios/core';
import { Err } from 'ts-results-es';

import { formatZodError } from '../utils/formatZodError.js';
import { getExceptionMessage } from '../utils/getExceptionMessage.js';
import { EXTERNAL_API_ACCESS_HOW_TO_FIX } from './externalApiAccess.js';

export class McpToolError extends Error {
  readonly type: string;
  /**
   * Hand-assigned, never-reused sub-code for the generic buckets (args-validation, query-validation,
   * unknown, xml-*), surfaced as the `error_subtype` telemetry key. Undefined for the single-message
   * subclasses, whose `type` is already a unique analytical key. See src/errors/errorSubtypes.ts.
   */
  readonly subtype?: string;
  readonly statusCode: number;
  readonly internalStatusCode?: number;
  readonly internalError?: string;
  readonly internalErrorDetails?: string;

  constructor({
    type,
    subtype,
    message,
    statusCode,
    // internal error is any underlying error caused by dependencies
    internalStatusCode,
    internalError,
    internalErrorDetails,
  }: {
    type: string;
    subtype?: string;
    message: string;
    statusCode: number;
    internalStatusCode?: number;
    internalError?: string;
    internalErrorDetails?: string;
  }) {
    super(message);
    this.type = type;
    this.subtype = subtype;
    this.statusCode = statusCode;
    this.internalStatusCode = internalStatusCode;
    this.internalError = internalError;
    this.internalErrorDetails = internalErrorDetails;
  }

  getErrorText(): string {
    return this.message;
  }

  toErr(): Err<this> {
    return new Err(this);
  }
}

export class ArgsValidationError extends McpToolError {
  constructor(message: string, subtype?: string) {
    super({ type: 'args-validation', subtype, message, statusCode: 400 });
  }
}

// Thrown by paginated list tools when the requested `pageNumber` is beyond the
// reach of the tool's configured MAX_RESULT_LIMIT offset ceiling. Without this
// up-front guard the page would be fetched and then trimmed to zero items,
// surfacing a misleading "no results were found" message even though
// totalAvailable is non-zero. statusCode 400: the requested page is invalid for
// the current configuration.
export class PageExceedsLimitError extends McpToolError {
  constructor(message: string) {
    super({ type: 'page-exceeds-limit', message, statusCode: 400 });
  }
}

export class DatasourceNotAllowedError extends McpToolError {
  constructor(message: string) {
    super({ type: 'datasource-not-allowed', message, statusCode: 403 });
  }
}

// Thrown by the two-phase delete tools when a confirmed delete (`confirm: true`) is requested but the
// target resource is not carrying the pending-deletion tag. The tag is server-side state set by a
// prior, distinct preview call, so its presence — verified by a fresh re-fetch — is the authoritative
// proof that a preview actually ran. Unlike a caller-computable confirmation token, this gate cannot
// be bypassed by deriving a value: the caller has no way to mark the resource as pending deletion
// other than by running the preview phase. statusCode 409: a required precondition/state is missing.
export class PreviewNotRunError extends McpToolError {
  constructor(message: string) {
    super({ type: 'preview-not-run', message, statusCode: 409 });
  }
}

// Thrown by delete-content (preview AND confirm) when Admin Insights shows the workbook/datasource no
// longer meets the stale-content criteria — it was used within the threshold, or accessed on/after
// the cleanup batch's date (W-24311035). statusCode 409: the resource's state blocks the mutation.
export class ContentNotStaleError extends McpToolError {
  constructor(message: string) {
    super({ type: 'content-not-stale', message, statusCode: 409 });
  }
}

// Thrown by delete-content when the staleness precondition cannot be evaluated (Admin Insights
// unavailable, or the item is absent from the Site Content extract). The destructive gate fails
// CLOSED: missing data never authorizes a deletion.
export class StalenessUnverifiedError extends McpToolError {
  constructor(message: string) {
    super({ type: 'staleness-unverified', message, statusCode: 409 });
  }
}

// Thrown by delete-content / confirm-delete-content when a confirm names a cleanup batch older than
// PENDING_DELETION_MAX_AGE_DAYS. A marker left by a crashed or abandoned preview expires instead of
// authorizing a delete indefinitely; the marker itself is left in place for explicit cleanup.
// statusCode 409: the batch's state blocks the mutation.
export class CleanupBatchExpiredError extends McpToolError {
  constructor(message: string) {
    super({ type: 'cleanup-batch-expired', message, statusCode: 409 });
  }
}

export class FeatureDisabledError extends McpToolError {
  constructor(message: string) {
    super({ type: 'feature-disabled', message, statusCode: 404 });
  }
}

// Thrown before an external-JWT sign-in to a server outside the configured allowlist. The URL is a
// destination, not a credential, and naming it helps the model correct itself.
export class ServerNotAllowedError extends McpToolError {
  constructor(server: string) {
    super({
      type: 'server-not-allowed',
      message: `The Tableau server ${server} is not in this MCP server's configured server list.`,
      statusCode: 403,
    });
  }
}

// Thrown when a sign-in answers with a 3xx. Redirects are not followed, so credentials never reach a
// host other than the configured server. The target is reported as an origin only.
export class SignInRedirectedError extends McpToolError {
  constructor(server: string, target: string) {
    super({
      type: 'sign-in-redirected',
      message:
        `Sign-in to the Tableau server ${server} was redirected to ${target}. Redirects are not ` +
        'followed when signing in. Ask your administrator to ' +
        'configure the server by its final URL.',
      statusCode: 502,
    });
  }
}

// Thrown when query-datasource targets an embedded (workbook) datasource on a site where
// workbook-datasource querying isn't enabled. This is the EXPECTED response on non-enabled sites
// (opt-in per site), not a rare edge case, so the message names the site-admin opt-in. statusCode
// 403: an opt-in/permission gate, not a missing feature/endpoint.
export class WorkbookDatasourceNotEnabledError extends McpToolError {
  constructor() {
    super({
      type: 'workbook-datasource-not-enabled',
      message: 'Querying workbook data sources is not enabled on this Tableau site',
      statusCode: 403,
    });
  }

  override getErrorText(): string {
    return 'This data source is embedded in a workbook, and querying workbook (embedded) data sources is not enabled on this Tableau site. This capability is opt-in per site: a site administrator must enable it before this data source can be queried.';
  }
}

export class FlowNotAllowedError extends McpToolError {
  constructor(message: string) {
    super({ type: 'flow-not-allowed', message, statusCode: 403 });
  }
}

/** The flow-document endpoint requires Tableau Server 2026.3 or later. */
export class FlowDocumentVersionUnsupportedError extends McpToolError {
  constructor(serverVersion: string) {
    super({
      type: 'flow-document-version-unsupported',
      message: `describe-flow requires Tableau Server 2026.3 or later. The connected server is version ${serverVersion}. Upgrade Tableau Server to read flow designs; use get-flow for flow metadata in the meantime.`,
      statusCode: 501,
    });
  }
}

/**
 * The experimental flow-document REST API is not enabled on this server.
 *
 * The endpoint returns 403 with Tableau error code `403201` when its
 * `getFlowDocumentRestApi` feature flag is off. describe-flow maps ONLY that
 * specific code into this clearer, actionable error — any other 403 (insufficient
 * download permission, insufficient token scope, generic forbidden) is surfaced
 * as a {@link FlowDocumentForbiddenError} so a permission problem is never
 * misreported as a disabled API.
 */
export class FlowDocumentApiDisabledError extends McpToolError {
  constructor(message: string) {
    super({ type: 'flow-document-api-disabled', message, statusCode: 403 });
  }
}

/**
 * The caller is not authorized to download the requested flow's document.
 *
 * The flow-document endpoint also returns 403 for ordinary authorization
 * failures — the caller lacks permission to download the flow (the same
 * permission as downloading its `.tfl`/`.tflx` file in Tableau) or the token
 * lacks the `tableau:flows:download` scope. These are distinct from the
 * feature-flag-off case (Tableau error code `403201`), which maps to
 * {@link FlowDocumentApiDisabledError}.
 */
export class FlowDocumentForbiddenError extends McpToolError {
  constructor(message: string) {
    super({ type: 'flow-document-forbidden', message, statusCode: 403 });
  }
}

/**
 * No flow document could be downloaded for the requested flow.
 *
 * The endpoint returns 404 when the flow does not exist, is not visible to the
 * caller, or has no stored file on the FileServer (e.g. a metadata-only seeded flow).
 */
export class FlowDocumentNotFoundError extends McpToolError {
  constructor(message: string) {
    super({ type: 'flow-document-not-found', message, statusCode: 404 });
  }
}

export class PulseDisabledError extends McpToolError {
  constructor() {
    super({ type: 'pulse-disabled', message: 'Pulse is disabled', statusCode: 400 });
  }

  override getErrorText(): string {
    return 'Pulse is disabled on this Tableau Cloud site. To enable Pulse, please see the instructions at https://help.tableau.com/current/online/en-us/pulse_set_up.htm.';
  }
}

export class PulseInsightsDisabledError extends McpToolError {
  constructor() {
    super({
      type: 'pulse-insights-disabled',
      message: 'Pulse AI insights are disabled',
      statusCode: 403,
    });
  }

  override getErrorText(): string {
    return 'AI-powered Pulse insights are not enabled on this Tableau Cloud site. This feature requires Tableau+ to be enabled by a site administrator.';
  }
}

export class PulseNotAvailableError extends McpToolError {
  constructor() {
    super({
      type: 'tableau-server',
      message: 'Pulse not available on Tableau Server',
      statusCode: 404,
    });
  }

  override getErrorText(): string {
    return 'Pulse is not available on Tableau Server. Consider disabling the Pulse MCP tools in your client or removing them using the EXCLUDE_TOOLS environment variable. To enable Pulse on your Tableau Cloud site, please see the instructions at https://help.tableau.com/current/online/en-us/pulse_set_up.htm.';
  }
}

export class QueryValidationError extends McpToolError {
  constructor(message: string, subtype?: string) {
    super({ type: 'query-validation', subtype, message, statusCode: 400 });
  }
}

export class PulseInsightsApiError extends McpToolError {
  constructor(message: string, statusCode: number, errorCode?: string, details?: string) {
    super({
      type: 'pulse-insights-api-error',
      message,
      statusCode,
      internalStatusCode: statusCode,
      internalError: errorCode,
      internalErrorDetails: details,
    });
  }
}

export class EmbedTokenNotAvailableError extends McpToolError {
  constructor() {
    super({
      type: 'embed-token-not-available',
      message: 'Failed to get an embed token for the current authentication configuration.',
      statusCode: 500,
    });
  }
}

// Site/user LUIDs come from our own session handling, so a missing or invalid one is a server fault.
export class TenantUnavailableError extends McpToolError {
  constructor() {
    super({
      type: 'tenant-unavailable',
      message:
        "Internal error: the server couldn't determine the signed-in Tableau site and user for this request. This isn't caused by the tool's arguments, and retrying won't help.",
      statusCode: 500,
    });
  }
}

export class ViewNotAllowedError extends McpToolError {
  constructor(message: string) {
    super({ type: 'view-not-allowed', message, statusCode: 403 });
  }
}

export class ViewSheetNotFoundError extends McpToolError {
  constructor(message: string) {
    super({ type: 'view-sheet-not-found', message, statusCode: 404 });
  }
}

export class CustomViewNotAllowedError extends McpToolError {
  constructor(message: string) {
    super({ type: 'custom-view-not-allowed', message, statusCode: 403 });
  }
}

export class WorkbookNotAllowedError extends McpToolError {
  constructor(message: string) {
    super({ type: 'workbook-not-allowed', message, statusCode: 403 });
  }
}

export class ProjectNotAllowedError extends McpToolError {
  constructor(message: string) {
    super({ type: 'project-not-allowed', message, statusCode: 403 });
  }
}

export class WorkbookNotFoundError extends McpToolError {
  constructor(message: string) {
    super({ type: 'workbook-not-found', message, statusCode: 404 });
  }
}

export class WorksheetNotFoundError extends McpToolError {
  constructor(message: string) {
    super({ type: 'worksheet-not-found', message, statusCode: 404 });
  }
}

export class ZodiosValidationError extends McpToolError {
  constructor(error: ZodiosError) {
    super({
      type: 'zodios-error',
      message: error.message,
      statusCode: 400,
      internalError: error.data?.toString(),
      internalErrorDetails: formatZodError(error.cause),
    });
  }
}

export class McpSiteSettingsUnavailableError extends McpToolError {
  constructor(message: string, statusCode: number) {
    super({ type: 'mcp-site-settings-unavailable', message, statusCode });
  }
}

export class ServiceUnavailableError extends McpToolError {
  constructor(message: string) {
    super({ type: 'service-unavailable', message, statusCode: 503 });
  }
}

export class UnknownError extends McpToolError {
  constructor(message: string, statusCode = 500, subtype?: string) {
    super({ type: 'unknown', subtype, message, statusCode });
  }
}

export class DesktopApiVersionTooOldError extends McpToolError {
  constructor({
    tool,
    minApiVersion,
    desktopApiVersion,
    unservedTools,
  }: {
    tool: string;
    minApiVersion: string;
    desktopApiVersion: string;
    unservedTools: string[];
  }) {
    super({
      type: 'desktop-api-version-too-old',
      message:
        `${tool} needs External Client API version ${minApiVersion} or later, but this Tableau Desktop serves ${desktopApiVersion}. ` +
        `Tools this Desktop cannot run: ${unservedTools.join(', ')}. ` +
        'Do not call these tools again in this session. Continue with other tools if they can do what the user asked. ' +
        'If none can, tell the user it needs a newer Tableau Desktop.',
      statusCode: 501,
    });
  }
}

export class NoDesktopInstancesFoundError extends McpToolError {
  constructor() {
    super({
      type: 'no-desktop-instances-found',
      message: [
        'No running Tableau Desktop instances found.',
        'Make sure:',
        '  1. Tableau Desktop is running',
        `  2. External Client API access is turned on. ${EXTERNAL_API_ACCESS_HOW_TO_FIX}`,
        '  3. This Tableau Desktop version supports the External Client API',
        '  4. The External Client API discovery file exists in the expected location',
      ].join('\n'),
      statusCode: 404,
    });
  }
}

/**
 * A signed confirmation / approval token cannot be issued because the request carries no
 * authenticated site or user identity to bind it to (fail closed: an unbound token would not
 * identify who it was issued to).
 */
export class ConfirmationIdentityMissingError extends McpToolError {
  constructor() {
    super({
      type: 'confirmation-identity-missing',
      message:
        'Cannot issue a confirmation token without an authenticated site and user identity. ' +
        'Reconnect with an authenticated Tableau user and run the preview again.',
      statusCode: 401,
    });
  }
}

/**
 * The pre-state read behind a signed confirmation / approval token (e.g. a flow's newest runs, an
 * extract-refresh task's current schedule) was refused by Tableau with a 401/403. The usual cause is
 * an OAuth token consented before the tool started requiring that read's scope, so the message
 * names the scope(s) and tells the user to reconnect. Fail closed: no token is issued and nothing is
 * mutated; there is deliberately no fallback to a token without pre-state. The HTTP status of the
 * refused read is kept (401 or 403) so telemetry still classifies it as an auth failure.
 */
export class ConfirmationPreStateForbiddenError extends McpToolError {
  readonly requiredScopes: ReadonlyArray<string>;

  constructor({
    description,
    requiredScopes,
    statusCode,
    cause,
  }: {
    /** What could not be read, e.g. "this flow's recent runs". */
    description: string;
    requiredScopes: ReadonlyArray<string>;
    statusCode: 401 | 403;
    cause?: string;
  }) {
    const scopeList = requiredScopes.join(' and ');
    super({
      type: 'confirmation-pre-state-forbidden',
      message:
        `Could not read ${description} to prepare the confirmation (requires ${scopeList}). ` +
        'Nothing was changed and no confirmation token was issued. Reconnect Tableau to grant ' +
        `${requiredScopes.length > 1 ? 'these scopes' : 'this scope'}, then run the preview again. ` +
        'If the scope is already granted, your Tableau permissions may not allow this read; if your ' +
        'organization limits Tableau access, this tool may be intentionally unavailable.',
      statusCode,
      internalStatusCode: statusCode,
      internalError: cause,
    });
    this.requiredScopes = requiredScopes;
  }
}

export class AdminOnlyError extends McpToolError {
  constructor(message: string) {
    super({ type: 'admin-only', message, statusCode: 403 });
  }
}

export class AdminInsightsUnavailableError extends McpToolError {
  constructor(message: string) {
    super({ type: 'admin-insights-unavailable', message, statusCode: 404 });
  }
}

export class FileReadError extends McpToolError {
  constructor(error: unknown) {
    super({
      type: 'file-read-error',
      message: `Failed to read file: ${getExceptionMessage(error)}. Make sure the file exists and is readable.`,
      statusCode: 500,
    });
  }
}

export class FileNotFoundError extends McpToolError {
  constructor(filePath: string) {
    super({
      type: 'file-not-found',
      message: `File not found: ${filePath}. Make sure the path was returned from the appropriate get-*-xml tool.`,
      statusCode: 404,
    });
  }
}

export class XmlModificationError extends McpToolError {
  constructor(message: string, subtype?: string) {
    super({ type: 'xml-modification-error', subtype, message, statusCode: 422 });
  }
}

/**
 * Refuse to apply a cache file whose instance fingerprint does not match the current
 * Desktop session (cross-instance cache bleed). `message` carries the recovery recipe.
 */
export class CacheSessionMismatchError extends McpToolError {
  constructor(message: string) {
    super({ type: 'cache-session-mismatch', message, statusCode: 409 });
  }
}

export class XmlValidationError extends McpToolError {
  constructor(errors: string[]) {
    const errorList = errors.map((e, i) => `${i + 1}. ${e}`).join('\n');
    super({
      type: 'xml-validation-error',
      message: `Modified XML failed validation with ${errors.length} error(s):\n\n${errorList}\n\nThis is likely a bug in the MCP. Please report this issue.`,
      statusCode: 422,
    });
  }
}

export class DataAppTemplateUnavailableError extends McpToolError {
  constructor(message: string) {
    super({ type: 'data-app-template-unavailable', message, statusCode: 500 });
  }
}

/** Tableau Agent reported an `error` event, or finished without an answer. */
export class TableauAgentResponseError extends McpToolError {
  constructor(errorCode?: string, errorDetails?: string) {
    super({
      type: 'tableau-agent-response-error',
      message: [
        'Tableau Agent could not answer this question.',
        errorCode ? `Error code: ${errorCode}.` : undefined,
        errorDetails,
        'Tell the user Tableau Agent could not answer. You may rephrase the question and ask again.',
      ]
        .filter(Boolean)
        .join(' '),
      statusCode: 502,
      internalError: errorCode,
      internalErrorDetails: errorDetails,
    });
  }
}

/**
 * Tableau Agent's answer stream ended, or ran out of time, before its terminal `complete` or
 * `error` event. Tableau Agent may still be working, so a retry would ask the question twice.
 */
export class TableauAgentStreamIncompleteError extends McpToolError {
  constructor() {
    super({
      type: 'tableau-agent-stream-incomplete',
      message:
        'Tableau Agent did not finish answering in time, or the connection dropped. Do not retry automatically: Tableau Agent may still be working on the question. Tell the user the request timed out.',
      statusCode: 504,
    });
  }
}

/** A 403 from Tableau Agent other than "not enabled for this site". */
export class TableauAgentForbiddenError extends McpToolError {
  constructor(errorMsg?: string) {
    super({
      type: 'tableau-agent-forbidden',
      message:
        'Tableau Agent refused the request (HTTP 403). The sign-in may be missing a scope Tableau Agent needs, the user may lack permission on the data source or workbook, or the conversation may belong to another user. Do not retry with the same input. Tell the user Tableau Agent refused the request.',
      statusCode: 403,
      internalErrorDetails: errorMsg,
    });
  }
}

/** CES answers 404 on an ask when it has no usable context for the conversation. */
export class TableauAgentConversationNotFoundError extends McpToolError {
  constructor() {
    super({
      type: 'tableau-agent-conversation-not-found',
      message:
        'Tableau Agent no longer has this conversation; it may have expired. Start a new one with tableau-agent-start-conversation, then ask the question again with the conversationToken it returns.',
      statusCode: 404,
    });
  }
}

export class TableauAgentBusyError extends McpToolError {
  constructor() {
    super({
      type: 'tableau-agent-busy',
      message: 'Tableau Agent is busy (HTTP 429). Wait a moment, then try again.',
      statusCode: 429,
    });
  }
}

/**
 * CES answers 403 with a recognisable message when Tableau Agent is off for the site, by site
 * setting or by server-side feature flag.
 */
export class TableauAgentNotEnabledError extends McpToolError {
  constructor() {
    super({
      type: 'tableau-agent-not-enabled',
      message: 'Tableau Agent is not enabled for this Tableau site',
      statusCode: 403,
    });
  }

  override getErrorText(): string {
    return 'Tableau Agent is not enabled for this Tableau site; a site administrator must turn it on before these tools can be used. Do not retry. Tell the user Tableau Agent is unavailable on this site, and offer to answer with `get-datasource-metadata` and `query-datasource` instead.';
  }
}

/**
 * CES answers 403 with a recognisable message when the site lacks the Tableau AI entitlement.
 * Kept apart from {@link TableauAgentNotEnabledError} because an admin toggle can't fix it.
 */
export class TableauAgentNotLicensedError extends McpToolError {
  constructor() {
    super({
      type: 'tableau-agent-not-licensed',
      message: 'Tableau Agent is not licensed for this Tableau site',
      statusCode: 403,
    });
  }

  override getErrorText(): string {
    return 'Tableau Agent is not licensed for this Tableau site; the site needs a Tableau license that includes Tableau Agent before these tools can be used. Do not retry. Tell the user Tableau Agent is unavailable on this site, and offer to answer with `get-datasource-metadata` and `query-datasource` instead.';
  }
}

/**
 * CES answers 400 "A vizql session is required for workbook datasources." when the site can't use
 * Tableau Agent on a workbook's embedded data source without a VizQL session, which these tools
 * never have.
 */
export class TableauAgentWorkbookDatasourcesNotEnabledError extends McpToolError {
  constructor() {
    super({
      type: 'tableau-agent-workbook-datasources-not-enabled',
      message:
        "Tableau Agent can't use data sources embedded in a workbook on this Tableau site. Do not retry with the same input. If the workbook is built on a published data source, start the conversation with that data source's datasourceLuid instead; otherwise tell the user Tableau Agent can't use this workbook's data, and offer to answer with `get-datasource-metadata` and `query-datasource` instead.",
      statusCode: 400,
    });
  }
}

/**
 * CES answers 403 `WORKBOOK_RLS_BLOCKED` when the workbook filters rows by user (row-level
 * security) or by a passthrough function, or when CES could not check that it doesn't.
 */
export class TableauAgentRlsBlockedError extends McpToolError {
  constructor(errorMsg?: string) {
    super({
      type: 'tableau-agent-rls-blocked',
      message:
        "Tableau Agent can't use this workbook: it may filter data by user (row-level security), and Tableau Agent only answers about workbooks it can confirm don't. Do not retry with the same workbook. Tell the user Tableau Agent can't use this workbook's data.",
      statusCode: 403,
      internalErrorDetails: errorMsg,
    });
  }
}

/** CES answers 403 when no connection of the workbook has the embedded data source's name. */
export class TableauAgentEmbeddedDatasourceUnresolvedError extends McpToolError {
  constructor() {
    super({
      type: 'tableau-agent-embedded-datasource-unresolved',
      message:
        "Tableau Agent found no data source with that name in the workbook. embeddedDatasourceName must exactly match the name of one of the workbook's data sources, as `get-workbook` lists it. Check the name, then start the conversation again.",
      statusCode: 400,
    });
  }
}
