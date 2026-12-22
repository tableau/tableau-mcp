import {
  McpToolError,
  TableauAgentBusyError,
  TableauAgentConversationNotFoundError,
  TableauAgentEmbeddedDatasourceUnresolvedError,
  TableauAgentForbiddenError,
  TableauAgentNotEnabledError,
  TableauAgentNotLicensedError,
  TableauAgentRlsBlockedError,
  TableauAgentWorkbookDatasourcesNotEnabledError,
} from '../../../errors/mcpToolError.js';
import { isAxiosError } from '../../../utils/axios.js';

// CES's 403 for Tableau Agent being off: "CABU WAII functionality is disabled" (server flag) or
// "The Tableau Agent Dashboard site setting is not enabled for this site." (site setting).
const NOT_ENABLED_MESSAGES = ['functionality is disabled', 'site setting is not enabled'];
// CES's 403 when the site lacks the entitlement: "Tableau Agent is not licensed for this site."
const NOT_LICENSED_MESSAGE = 'is not licensed';
// CES's 400 when the site can't use embedded data sources without a VizQL session:
// "400 A vizql session is required for workbook datasources."
const WORKBOOK_DATASOURCES_NOT_ENABLED_MESSAGE =
  'vizql session is required for workbook datasources';
// CES's 403 (errorCode WORKBOOK_AUTHORIZATION_ERROR) when no workbook connection has the name.
const EMBEDDED_DATASOURCE_UNRESOLVED_MESSAGE =
  'No workbook connection matches a requested datasource';
// The errorCode of CES's 403 when its row-level-security scan blocks the workbook.
const RLS_BLOCKED_ERROR_CODE = 'WORKBOOK_RLS_BLOCKED';
// The same block reported as a stream `error_code`, which CES suffixes differently.
export const RLS_BLOCKED_STREAM_ERROR_CODE = 'WORKBOOK_RLS_BLOCKED_ERROR';

/**
 * Turns a CES error status into a typed error that tells the client how to recover. Without
 * this, `WebTool` reports a raw 403 or 404 as a generic sign-in or not-found problem.
 */
export function asTableauAgentError(
  error: unknown,
  { tool }: { tool: 'start' | 'ask' },
): McpToolError | undefined {
  if (!isAxiosError(error) || !error.response) {
    return undefined;
  }
  const { errorMsg, errorCode } = getErrorBody(error.response.data);
  switch (error.response.status) {
    case 400:
      if (errorMsg?.includes(WORKBOOK_DATASOURCES_NOT_ENABLED_MESSAGE)) {
        return new TableauAgentWorkbookDatasourcesNotEnabledError();
      }
      // CES answers an unknown or expired conversation with 400, not 404.
      return tool === 'ask' && errorMsg?.includes('Invalid conversationId')
        ? new TableauAgentConversationNotFoundError()
        : undefined;
    case 403:
      // The stream re-checks the verdict stored at start, so ask can get this 403 too.
      if (errorCode === RLS_BLOCKED_ERROR_CODE) {
        return new TableauAgentRlsBlockedError(errorMsg);
      }
      if (errorMsg?.includes(EMBEDDED_DATASOURCE_UNRESOLVED_MESSAGE)) {
        return new TableauAgentEmbeddedDatasourceUnresolvedError();
      }
      if (errorMsg?.includes(NOT_LICENSED_MESSAGE)) {
        return new TableauAgentNotLicensedError();
      }
      return errorMsg && NOT_ENABLED_MESSAGES.some((message) => errorMsg.includes(message))
        ? new TableauAgentNotEnabledError()
        : new TableauAgentForbiddenError(errorMsg);
    case 404:
      // Start-conversation's 404s are about its inputs, which WebTool already reports well.
      return tool === 'ask' ? new TableauAgentConversationNotFoundError() : undefined;
    case 429:
      return new TableauAgentBusyError();
    default:
      return undefined;
  }
}

/** CES's error body is `{ errorId, errorMsg, errorCode, ... }`. */
function getErrorBody(data: unknown): { errorMsg?: string; errorCode?: string } {
  if (typeof data === 'string') {
    return { errorMsg: data };
  }
  if (typeof data !== 'object' || data === null) {
    return {};
  }
  const field = (key: string): string | undefined =>
    key in data && typeof (data as Record<string, unknown>)[key] === 'string'
      ? ((data as Record<string, unknown>)[key] as string)
      : undefined;
  return { errorMsg: field('errorMsg'), errorCode: field('errorCode') };
}
