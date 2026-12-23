import { CallToolRequestSchema } from '@modelcontextprotocol/core';
import type { Request } from 'express';

import { isRequestHeaderVariable } from '../overridableConfig.js';
import { isWebToolName, WebToolName } from '../tools/web/toolName.js';

export const X_TABLEAU_MCP_CONFIG_HEADER = 'x-tableau-mcp-config';

export function getCookie(req: Request, cookieName: string): string {
  const cookieValue = req.cookies?.[cookieName];
  return cookieValue?.toString() ?? '';
}

export function getHeader(req: Request, headerName: string): string {
  const headerValue = req.headers[headerName];
  return headerValue?.toString() ?? '';
}

/**
 * Parses the request override header into a record
 * that maps request overridable variables to their override values.
 */
export function getRequestOverridesFromHeader(
  requestOverrideHeader: string,
): Record<string, string> {
  const requestOverrides: Record<string, string> = {};
  if (!requestOverrideHeader) {
    return requestOverrides;
  }

  requestOverrideHeader.split('&').forEach((overrideString) => {
    const [key, value] = overrideString.split('=');
    if (isRequestHeaderVariable(key)) {
      if (value === undefined) {
        throw new Error(
          `'${X_TABLEAU_MCP_CONFIG_HEADER}' header does not provide a value for '${key}'`,
        );
      }
      requestOverrides[key] = value;
    } else {
      throw new Error(`'${X_TABLEAU_MCP_CONFIG_HEADER}' header is invalid`);
    }
  });

  return requestOverrides;
}

/**
 * The request-override key a client sets to `false` when it can't render MCP-Apps cards.
 */
export const MCP_APPS_RENDERABLE_OVERRIDE = 'MCP_APPS_RENDERABLE';

/**
 * Reads `MCP_APPS_RENDERABLE` from the `X-Tableau-MCP-Config` header value. Downgrade-only: returns
 * `false` only when the header holds the literal `MCP_APPS_RENDERABLE=false`, and `undefined` for
 * any other value (`true`, empty, junk) or when the key is absent. A header can therefore only send
 * a client to the text/token flow, never into an approval panel.
 *
 * Unlike {@link getRequestOverridesFromHeader} this never throws. It runs when the server is built,
 * before any tool call, and a malformed header must not stop the client from connecting. Tool
 * calls still parse the full header and reject a malformed one as before.
 *
 * Not subject to `ALLOWED_REQUEST_OVERRIDES` (see `headerOnlyRequestVariables`): it can only switch
 * the client to the flow the server already uses when the `mcp-apps` flag is off, and it changes no
 * data scope or limit.
 */
export function getMcpAppsRenderableOverride(requestOverrideHeader: string): false | undefined {
  if (!requestOverrideHeader) {
    return undefined;
  }
  for (const overrideString of requestOverrideHeader.split('&')) {
    const separator = overrideString.indexOf('=');
    if (separator === -1) continue;
    const key = overrideString.slice(0, separator);
    const value = overrideString.slice(separator + 1);
    if (key === MCP_APPS_RENDERABLE_OVERRIDE && value === 'false') {
      return false;
    }
  }
  return undefined;
}

/**
 * Extract tool name from a JSON-RPC request body.
 */
export function getToolNameFromRequestBody(body: unknown): WebToolName | undefined {
  const callToolRequestResult = CallToolRequestSchema.safeParse(body);

  if (callToolRequestResult.success) {
    const { name } = callToolRequestResult.data.params;
    if (isWebToolName(name)) {
      return name;
    }
  }
  return undefined;
}
