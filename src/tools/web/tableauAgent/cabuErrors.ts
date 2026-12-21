import {
  McpToolError,
  TableauAgentBusyError,
  TableauAgentConversationNotFoundError,
  TableauAgentForbiddenError,
  TableauAgentNotEnabledError,
  TableauAgentNotLicensedError,
} from '../../../errors/mcpToolError.js';
import { isAxiosError } from '../../../utils/axios.js';

// CES's 403 for Tableau Agent being off: "CABU WAII functionality is disabled" (server flag) or
// "The Tableau Agent Dashboard site setting is not enabled for this site." (site setting).
const NOT_ENABLED_MESSAGES = ['functionality is disabled', 'site setting is not enabled'];
// CES's 403 when the site lacks the entitlement: "Tableau Agent is not licensed for this site."
const NOT_LICENSED_MESSAGE = 'is not licensed';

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
  const errorMsg = getErrorMsg(error.response.data);
  switch (error.response.status) {
    case 400:
      // CES answers an unknown or expired conversation with 400, not 404.
      return tool === 'ask' && errorMsg?.includes('Invalid conversationId')
        ? new TableauAgentConversationNotFoundError()
        : undefined;
    case 403:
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
function getErrorMsg(data: unknown): string | undefined {
  if (typeof data === 'object' && data !== null && 'errorMsg' in data) {
    return typeof data.errorMsg === 'string' ? data.errorMsg : undefined;
  }
  return typeof data === 'string' ? data : undefined;
}
