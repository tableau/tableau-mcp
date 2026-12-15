import { KeyObject, randomBytes, timingSafeEqual } from 'crypto';
import express from 'express';
import { CompactEncrypt } from 'jose';
import { Err, Ok, Result } from 'ts-results-es';

import { getConfig } from '../../config.js';
import { log } from '../../logging/logger.js';
import { getTokenResult } from '../../sdks/tableau-oauth/methods.js';
import { TableauAccessToken } from '../../sdks/tableau-oauth/types.js';
import { SessionStore } from '../../sessionStore/sessionStore.js';
import { formatZodError } from '../../utils/formatZodError.js';
import { getSiteLuidFromAccessToken } from '../../utils/getSiteLuidFromAccessToken.js';
import {
  getTableauApiRoute,
  getTableauAxiosRequestConfig,
  getTableauPublicUrl,
} from '../tableauEndpoints.js';
import { generateCodeChallenge } from './generateCodeChallenge.js';
import { mcpTokenSchema } from './schemas.js';
import {
  formatScopes,
  getAdvertisedScopes,
  getSupportedScopes,
  MCP_SITE_SETTINGS_READ_SCOPE,
  parseScopes,
  validateScopes,
} from './scopes.js';
import { isSiteSettingsScopeRequired } from './siteSettingsScope.js';
import { AuthorizationCode, ClientCredentials, RefreshTokenData, UserAndTokens } from './types.js';

export const AUDIENCE = 'tableau-mcp-server';

/**
 * OAuth 2.1 Token Endpoint
 *
 * Exchanges authorization code for access token.
 * Verifies PKCE code_verifier matches the original challenge.
 * Returns JWE containing tokens for API access.
 */
export function token(
  app: express.Application,
  authorizationCodes: SessionStore<AuthorizationCode>,
  refreshTokens: SessionStore<RefreshTokenData>,
  publicKey: KeyObject,
  refreshTokenIndex: SessionStore<string>,
): void {
  const config = getConfig();

  app.post('/oauth2/token', async (req, res) => {
    const result = mcpTokenSchema.safeParse(req.body);

    if (!result.success) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: formatZodError(result.error),
      });
      return;
    }

    let clientCredentialClientId = '';
    if (config.oauth.clientIdSecretPairs) {
      const clientCredentialsResult = verifyClientCredentials({
        clientId: result.data.clientId,
        clientSecret: result.data.clientSecret,
        clientIdSecretPairs: config.oauth.clientIdSecretPairs,
        authorizationHeader: req.headers.authorization,
      });

      if (clientCredentialsResult.isErr()) {
        res.status(401).json({
          error: 'invalid_client',
          error_description: clientCredentialsResult.error,
        });
        return;
      }

      clientCredentialClientId = clientCredentialsResult.value.clientId;
    }

    try {
      switch (result.data.grantType) {
        case 'authorization_code': {
          // Handle authorization code exchange
          const { code, codeVerifier } = result.data;
          const authCode = await authorizationCodes.consume(code);
          if (!authCode || authCode.expiresAt < Math.floor(Date.now() / 1000)) {
            res.status(400).json({
              error: 'invalid_grant',
              error_description: 'Invalid or expired authorization code',
            });
            return;
          }

          // Verify PKCE
          const challengeFromVerifier = generateCodeChallenge(codeVerifier);
          if (challengeFromVerifier !== authCode.codeChallenge) {
            res.status(400).json({
              error: 'invalid_grant',
              error_description: 'Invalid code verifier',
            });
            return;
          }

          // Validate redirect_uri matches what was used at authorization (OAuth 2.1 Section 4.1.3)
          if (result.data.redirectUri !== authCode.redirectUri) {
            res.status(400).json({
              error: 'invalid_grant',
              error_description: 'Redirect URI mismatch',
            });
            return;
          }

          // Validate client_id matches what was used at authorization (when provided).
          // Fall back to the credential-verified identity from the Basic Auth path.
          const effectiveClientId = result.data.clientId || clientCredentialClientId || undefined;
          if (effectiveClientId && effectiveClientId !== authCode.clientId) {
            res.status(400).json({
              error: 'invalid_grant',
              error_description: 'Client ID mismatch',
            });
            return;
          }

          // Generate tokens. No mandatory-scope guard here: this branch replays authCode.scopes
          // verbatim, and authorize.ts already refused to freeze a grant missing the mandatory
          // site-settings scope with scope enforcement, so the replay is safe by construction.
          const refreshTokenId = randomBytes(32).toString('hex');
          const accessToken = await createAccessToken(authCode, publicKey);
          await refreshTokens.set(refreshTokenId, {
            user: authCode.user,
            server: authCode.server,
            clientId: authCode.clientId,
            tokens: authCode.tokens,
            scopes: authCode.scopes,
            siteContentUrl: authCode.siteContentUrl,
            expiresAt: Math.floor((Date.now() + config.oauth.refreshTokenTimeoutMs) / 1000),
            tableauClientId: authCode.tableauClientId,
          });
          await refreshTokenIndex.set(authCode.tokens.accessToken, refreshTokenId);

          res.json({
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: config.oauth.accessTokenTimeoutMs / 1000,
            refresh_token: refreshTokenId,
            scope: formatScopes(authCode.scopes),
          });
          return;
        }
        case 'client_credentials': {
          const { enforceScopes, advertiseApiScopes } = config.oauth;
          const requestedScopes = parseScopes(result.data.scope);
          const { valid: validScopes, invalid: invalidScopes } = validateScopes(
            requestedScopes,
            await getSupportedScopes({
              includeApiScopes: advertiseApiScopes,
              clientId: clientCredentialClientId,
            }),
          );

          if (invalidScopes.length > 0) {
            res.status(400).json({
              error: 'invalid_scope',
              error_description: `Unsupported scopes: ${invalidScopes.join(', ')}`,
            });
            return;
          }

          const scopesToGrant =
            validScopes.length > 0
              ? validScopes
              : enforceScopes
                ? await getAdvertisedScopes({
                    includeApiScopes: advertiseApiScopes,
                    clientId: clientCredentialClientId,
                  })
                : [];

          // This branch re-validates requested scopes, so refuse here a grant the connection gate
          // (authMiddleware) would reject. Mirrors the auth-code guard (authorize.ts).
          if (
            isSiteSettingsScopeRequired(config) &&
            !scopesToGrant.includes(MCP_SITE_SETTINGS_READ_SCOPE)
          ) {
            res.status(400).json({
              error: 'invalid_scope',
              error_description: `${MCP_SITE_SETTINGS_READ_SCOPE} is required when MCP site settings are enabled`,
            });
            return;
          }

          // Generate access token for client credentials grant type.
          // Refresh token is not supported for client credentials grant type.
          // https://www.rfc-editor.org/rfc/rfc6749#section-4.4.3
          const accessToken = await createClientCredentialsAccessToken(
            {
              clientId: clientCredentialClientId,
              server: getTableauPublicUrl(config),
            },
            scopesToGrant,
            publicKey,
          );

          res.json({
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: config.oauth.accessTokenTimeoutMs / 1000,
            scope: formatScopes(scopesToGrant),
          });
          return;
        }
        case 'refresh_token': {
          // Handle refresh token
          const { refreshToken } = result.data;
          const tokenData = await refreshTokens.consume(refreshToken);
          if (!tokenData || tokenData.expiresAt < Math.floor(Date.now() / 1000)) {
            // Refresh token is expired
            if (tokenData) await refreshTokenIndex.delete(tokenData.tokens.accessToken);
            res.status(400).json({
              error: 'invalid_grant',
              error_description: 'Invalid or expired refresh token',
            });
            return;
          }

          let accessToken: string;
          let tokensToStore = tokenData.tokens;
          const { refreshToken: tableauRefreshToken } = tokenData.tokens;

          const tableauApiRoute = getTableauApiRoute(config, tokenData.server);
          const tokensResult = await exchangeRefreshToken(
            tableauApiRoute,
            tableauRefreshToken,
            tokenData.tableauClientId,
            tokenData.siteContentUrl,
          );

          if (tokensResult.isErr()) {
            log({
              message:
                'Tableau refresh token exchange failed, reusing existing (possibly expired) access token',
              level: 'debug',
              logger: 'oauth',
            });
            accessToken = await createAccessToken(
              {
                user: tokenData.user,
                clientId: tokenData.clientId,
                server: tokenData.server,
                tokens: tokenData.tokens,
                scopes: tokenData.scopes,
                siteContentUrl: tokenData.siteContentUrl,
              },
              publicKey,
            );
          } else {
            const {
              accessToken: newTableauAccessToken,
              refreshToken: newTableauRefreshToken,
              expiresInSeconds,
            } = tokensResult.value;

            tokensToStore = {
              accessToken: newTableauAccessToken,
              refreshToken: newTableauRefreshToken,
              expiresInSeconds,
            };

            accessToken = await createAccessToken(
              {
                user: tokenData.user,
                clientId: tokenData.clientId,
                server: tokenData.server,
                tokens: tokensToStore,
                scopes: tokenData.scopes,
                siteContentUrl: tokenData.siteContentUrl,
              },
              publicKey,
            );
          }

          // Rotate the refresh token and extend its expiration time
          const refreshTokenId = randomBytes(32).toString('hex');

          await refreshTokenIndex.delete(tokenData.tokens.accessToken);
          await refreshTokenIndex.set(tokensToStore.accessToken, refreshTokenId);
          await refreshTokens.set(refreshTokenId, {
            user: tokenData.user,
            server: tokenData.server,
            clientId: tokenData.clientId,
            tokens: tokensToStore,
            scopes: tokenData.scopes,
            siteContentUrl: tokenData.siteContentUrl,
            expiresAt: Math.floor((Date.now() + config.oauth.refreshTokenTimeoutMs) / 1000),
            tableauClientId: tokenData.tableauClientId,
          });

          res.json({
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: config.oauth.accessTokenTimeoutMs / 1000,
            refresh_token: refreshTokenId,
            scope: formatScopes(tokenData.scopes),
          });
          return;
        }
      }
    } catch (error) {
      log({ message: 'Token endpoint error', level: 'error', logger: 'oauth', data: error });
      res.status(500).json({
        error: 'server_error',
        error_description: 'Internal server error',
      });
      return;
    }
  });
}

/**
 * Creates JWE access token containing credentials
 *
 * @param tokenData - token data
 * @param publicKey - public key for encrypting the token
 * @returns Encrypted JWE token for MCP authentication
 */
async function createAccessToken(tokenData: UserAndTokens, publicKey: KeyObject): Promise<string> {
  const config = getConfig();

  const payload = JSON.stringify({
    sub: tokenData.user.name,
    clientId: tokenData.clientId,
    tableauServer: tokenData.server,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor((Date.now() + config.oauth.accessTokenTimeoutMs) / 1000),
    aud: AUDIENCE,
    iss: config.oauth.issuer,
    scope: formatScopes(tokenData.scopes),
    tableauSiteContentUrl: tokenData.siteContentUrl,
    ...(config.auth === 'oauth'
      ? {
          tableauAccessToken: tokenData.tokens.accessToken,
          tableauRefreshToken: tokenData.tokens.refreshToken,
          tableauExpiresAt: Math.floor(Date.now() / 1000) + tokenData.tokens.expiresInSeconds,
          tableauUserId: tokenData.user.id,
          tableauSiteId: getSiteLuidFromAccessToken(tokenData.tokens.accessToken),
        }
      : {
          tableauUserId: tokenData.user.id,
          tableauSiteId: getSiteLuidFromAccessToken(tokenData.tokens.accessToken),
        }),
  });

  const jwe = await new CompactEncrypt(new TextEncoder().encode(payload))
    .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM' })
    .encrypt(publicKey);

  return jwe;
}

async function createClientCredentialsAccessToken(
  clientCredentials: ClientCredentials,
  scopes: string[],
  publicKey: KeyObject,
): Promise<string> {
  const config = getConfig();
  const payload = JSON.stringify({
    sub: clientCredentials.clientId,
    clientId: clientCredentials.clientId,
    tableauServer: clientCredentials.server,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor((Date.now() + config.oauth.accessTokenTimeoutMs) / 1000),
    aud: AUDIENCE,
    iss: config.oauth.issuer,
    scope: formatScopes(scopes),
    tableauSiteContentUrl: config.siteName,
  });

  const jwe = await new CompactEncrypt(new TextEncoder().encode(payload))
    .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM' })
    .encrypt(publicKey);

  return jwe;
}

async function exchangeRefreshToken(
  route: ReturnType<typeof getTableauApiRoute>,
  refreshToken: string,
  clientId: string,
  siteContentUrl: string,
): Promise<Result<TableauAccessToken, string>> {
  try {
    const result = await getTokenResult(
      route.url,
      {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        site_namespace: siteContentUrl,
      },
      {
        timeout: getConfig().maxRequestTimeoutMs,
        ...getTableauAxiosRequestConfig(route),
      },
    );

    return Ok(result);
  } catch (error) {
    log({
      message: 'Failed to exchange refresh token',
      level: 'error',
      logger: 'oauth',
      data: error,
    });
    return Err('Failed to exchange refresh token');
  }
}

function verifyClientCredentials({
  clientId,
  clientSecret,
  clientIdSecretPairs,
  authorizationHeader,
}: {
  clientId: string | undefined;
  clientSecret: string | undefined;
  clientIdSecretPairs: Record<string, string> | null;
  authorizationHeader: string | undefined;
}): Result<{ clientId: string }, string> {
  if (!clientId && !clientSecret) {
    if (!authorizationHeader) {
      return Err('Authorization header is required');
    }

    const [type, credentials] = authorizationHeader.split(' ');
    if (type !== 'Basic') {
      return Err('Invalid authorization type');
    }

    if (!credentials) {
      return Err('Invalid client credentials');
    }

    [clientId, clientSecret] = Buffer.from(credentials, 'base64').toString().split(':');
    if (!clientId || !clientSecret) {
      return Err('Invalid client credentials');
    }
  }

  if (!clientId) {
    return Err('Client ID is required');
  }

  if (!clientSecret) {
    return Err('Client secret is required');
  }

  const expectedClientSecret = clientIdSecretPairs?.[clientId];
  if (!expectedClientSecret || clientSecret.length !== expectedClientSecret.length) {
    return Err('Invalid client credentials');
  }

  const textEncoder = new TextEncoder();
  const clientSecretBuffer = textEncoder.encode(clientSecret);
  const expectedClientSecretBuffer = textEncoder.encode(expectedClientSecret);

  if (
    clientSecretBuffer.byteLength !== expectedClientSecretBuffer.byteLength ||
    !timingSafeEqual(clientSecretBuffer, expectedClientSecretBuffer)
  ) {
    return Err('Invalid client credentials');
  }

  return Ok({ clientId });
}
