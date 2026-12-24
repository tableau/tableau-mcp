import { isInitializeRequest } from '@modelcontextprotocol/server';
import { NextFunction, RequestHandler, Response } from 'express';

import { getConfig } from '../../config.js';
import { isMcpWildcardScopeEnabled } from '../../features/mcpWildcardScope.js';
import { isScopeGroupingsEnabled } from '../../features/scopeGroupings.js';
import { log } from '../../logging/logger.js';
import {
  OAUTH_AUTH_CHALLENGE_GUIDANCE,
  OAUTH_INSUFFICIENT_SCOPE_GUIDANCE,
} from '../../utils/authErrorMessage.js';
import { getScopeToolNameFromRequestBody } from '../requestUtils.js';
import { AccessTokenValidator } from './accessTokenValidator.js';
import {
  collapseGroupScopes,
  collapseMcpScopes,
  formatScopes,
  getRequiredApiScopesForTool,
  getRequiredMcpScopesForTool,
  getScopeGrantChecker,
  getSupportedApiScopes,
  getSupportedMcpScopes,
  MCP_SITE_SETTINGS_READ_SCOPE,
} from './scopes.js';
import { isSiteSettingsScopeRequired } from './siteSettingsScope.js';
import { AuthenticatedRequest } from './types.js';

const protectedResourceMetadataPath = '/.well-known/oauth-protected-resource';

/**
 * Express middleware for OAuth authentication
 *
 * This middleware checks for Bearer token authorization.
 * If no token is present, returns 401 with WWW-Authenticate header
 * pointing to resource metadata endpoint.
 *
 * @returns Express middleware function
 */
export function authMiddleware(accessTokenValidator: AccessTokenValidator): RequestHandler {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    if (req.auth) {
      // Auth already defined by previous middleware
      next();
      return;
    }

    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      // For SSE requests (GET), provide proper SSE error response
      if (req.method === 'GET' && req.headers.accept?.includes('text/event-stream')) {
        res.writeHead(401, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write('event: error\n');
        res.write(
          'data: {"error": "unauthorized", "error_description": "Authorization required"}\n\n',
        );
        res.end();
        return;
      }

      res
        .status(401)
        .header('WWW-Authenticate', await getOAuthChallenge(req.body))
        .json({
          error: 'unauthorized',
          // Keep the WWW-Authenticate challenge (above) intact so the re-auth flow still works, but
          // enrich the human-readable description with the shared multi-server guidance so a missing
          // or expired token is not misread as a missing feature (W-23757363).
          error_description: `Authorization required. Use the OAuth 2.1 flow to authenticate. ${OAUTH_AUTH_CHALLENGE_GUIDANCE}`,
        });
      return;
    }

    const token = authHeader.slice(7);
    const result = await accessTokenValidator.validate(token);

    if (result.isErr()) {
      const wwwAuthenticate = await getOAuthChallenge(req.body, { invalidToken: true });
      // For SSE requests (GET), provide proper SSE error response
      if (req.method === 'GET' && req.headers.accept?.includes('text/event-stream')) {
        res.writeHead(401, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'WWW-Authenticate': wwwAuthenticate,
        });
        res.write('event: error\n');
        res.write(`data: {"error": "invalid_token", "error_description": "${result.error}"}\n\n`);
        res.end();
        return;
      }

      log({
        message: `Access token validation failed: ${result.error}`,
        level: 'error',
        logger: 'oauth',
        data: result.error,
      });
      res
        .status(401)
        .header('WWW-Authenticate', wwwAuthenticate)
        .json({
          error: 'invalid_token',
          // Same shared guidance for an invalid/expired token so it is not misread as a missing
          // feature (W-23757363). The underlying validation detail is preserved first.
          error_description: `${result.error}. ${OAUTH_AUTH_CHALLENGE_GUIDANCE}`,
        });
      return;
    }
    const authInfo = result.value;
    const config = getConfig();
    const { enforceScopes, advertiseApiScopes } = config.oauth;
    if (enforceScopes) {
      // Connections may hold a subset of scopes; enforce the scopes needed by each tool call.
      const toolName = getScopeToolNameFromRequestBody(req.body);
      const requiredMcpScopes = toolName === undefined ? [] : getRequiredMcpScopesForTool(toolName);
      const requiredApiScopes =
        advertiseApiScopes && toolName !== undefined ? getRequiredApiScopesForTool(toolName) : [];
      const isGranted = await getScopeGrantChecker(authInfo.scopes);
      const missingMcpScopes = requiredMcpScopes.filter((scope) => !isGranted(scope));
      const shouldCheckApiScopes = advertiseApiScopes;
      const missingApiScopes = shouldCheckApiScopes
        ? requiredApiScopes.filter((scope) => !isGranted(scope))
        : [];
      // Checked on every request, including initialize: registration reads the site's settings for
      // every session, and a token without the scope would read them as empty.
      const missingMandatory =
        isSiteSettingsScopeRequired(config) && !isGranted(MCP_SITE_SETTINGS_READ_SCOPE)
          ? [MCP_SITE_SETTINGS_READ_SCOPE]
          : [];
      // Dedupe: many tools also list the mandatory scope among their own API scopes.
      const missingScopes = [
        ...new Set([...missingMcpScopes, ...missingApiScopes, ...missingMandatory]),
      ];

      if (missingScopes.length > 0) {
        // A tools/call that is under-scoped is an error (the client asked to run a specific tool it
        // cannot); a startup request (initialize / tools/list) that comes in under-scoped is routine
        // with a limited grant, so log it at info to avoid alarming operators on every connect.
        const isToolCall = toolName !== undefined;
        log({
          message: isToolCall
            ? `Insufficient scopes for tool ${toolName}: missing [${missingScopes.join(', ')}]`
            : `Insufficient scopes: missing [${missingScopes.join(', ')}]`,
          level: isToolCall ? 'error' : 'info',
          logger: 'oauth',
        });
        const { resourceUri } = getConfig().oauth;
        const baseUrl = new URL(resourceUri).origin;
        const resourceMetadataUrl = `${baseUrl}${protectedResourceMetadataPath}`;
        // Dedupe so the mandatory scope is not listed twice when advertiseApiScopes is on and it is
        // already part of the advertised API set. The token's existing scopes are unioned in last so a
        // re-auth keeps what it already holds instead of narrowing to only the newly-required scopes.
        const requiredScopesForChallenge = [
          ...new Set([
            ...requiredMcpScopes,
            ...(shouldCheckApiScopes ? requiredApiScopes : []),
            ...missingMandatory,
            ...authInfo.scopes,
          ]),
        ];
        const scopeParam = `scope="${await formatChallengeScopes(requiredScopesForChallenge, authInfo.clientId)}"`;
        // Name the specific missing scopes and append the shared 403 guidance so the failure is not
        // misread as a missing feature. The challenge header keeps a static error_description (it is a
        // header value); the richer text goes in the response body.
        const errorDescription = `Missing required scopes: ${formatScopes(missingScopes)}. ${OAUTH_INSUFFICIENT_SCOPE_GUIDANCE}`;
        const wwwAuthenticate = `Bearer realm="MCP", error="insufficient_scope", error_description="Missing required scopes", resource_metadata="${resourceMetadataUrl}", ${scopeParam}`;

        if (req.method === 'GET' && req.headers.accept?.includes('text/event-stream')) {
          res.writeHead(403, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'WWW-Authenticate': wwwAuthenticate,
          });
          res.write('event: error\n');
          // JSON.stringify so the interpolated scope list is escaped safely in the SSE data frame.
          res.write(
            `data: ${JSON.stringify({ error: 'insufficient_scope', error_description: errorDescription })}\n\n`,
          );
          res.end();
          return;
        }

        res.status(403).header('WWW-Authenticate', wwwAuthenticate).json({
          error: 'insufficient_scope',
          error_description: errorDescription,
        });
        return;
      }
    }

    req.auth = authInfo;
    next();
  };
}

/**
 * The 401 `WWW-Authenticate` challenge that sends a client through the OAuth flow. Pass
 * `invalidToken` when the request carried a token that was rejected: RFC 6750 §3 says to name the
 * error then, and to leave it out when no token was sent.
 */
export async function getOAuthChallenge(
  body: unknown,
  { invalidToken = false }: { invalidToken?: boolean } = {},
): Promise<string> {
  const { enforceScopes, advertiseApiScopes, resourceUri } = getConfig().oauth;
  const baseUrl = new URL(resourceUri).origin;
  const resourceMetadataUrl = `${baseUrl}${protectedResourceMetadataPath}`;
  // A fresh client can request the full supported set even though connections accept subsets.
  const requiredMcpScopes = await getChallengeMcpScopes(body);
  const requiredApiScopes = await getChallengeApiScopes(body, advertiseApiScopes);
  const scopeParam =
    enforceScopes && requiredMcpScopes.length > 0
      ? `, scope="${await formatChallengeScopes([...requiredMcpScopes, ...requiredApiScopes])}"`
      : '';
  // A fixed description: header values can't safely carry the validator's free-form error text.
  const errorParam = invalidToken
    ? ', error="invalid_token", error_description="The access token is invalid or expired"'
    : '';
  return `Bearer realm="MCP", resource_metadata="${resourceMetadataUrl}"${scopeParam}${errorParam}`;
}

async function formatChallengeScopes(scopes: string[], clientId?: string): Promise<string> {
  let collapsed = scopes;
  if (await isMcpWildcardScopeEnabled()) {
    collapsed = collapseMcpScopes(collapsed, await getSupportedMcpScopes(clientId));
  }
  if (await isScopeGroupingsEnabled(getConfig())) {
    collapsed = collapseGroupScopes(collapsed);
  }

  return formatScopes(collapsed);
}

async function getChallengeMcpScopes(body: unknown): Promise<ReadonlyArray<string>> {
  const toolName = getScopeToolNameFromRequestBody(body);
  if (toolName === undefined) {
    return getSupportedMcpScopes();
  }

  return getRequiredMcpScopesForTool(toolName);
}

async function getChallengeApiScopes(
  body: unknown,
  includeApiScopes: boolean,
): Promise<ReadonlyArray<string>> {
  if (!includeApiScopes) {
    return [];
  }

  if (isInitializeRequest(body)) {
    return getSupportedApiScopes(undefined, { includeOptionalScopes: false });
  }

  const toolName = getScopeToolNameFromRequestBody(body);
  if (toolName === undefined) {
    return [];
  }

  return getRequiredApiScopesForTool(toolName);
}
