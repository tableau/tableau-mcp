import { randomBytes } from 'crypto';
import express from 'express';
import { Err, Ok, Result } from 'ts-results-es';

import { getConfig } from '../../config.js';
import { log } from '../../logging/logger.js';
import { RestApi } from '../../sdks/tableau/restApi.js';
import { getTokenResult } from '../../sdks/tableau-oauth/methods.js';
import { TableauAccessToken } from '../../sdks/tableau-oauth/types.js';
import { SessionStore } from '../../sessionStore/sessionStore.js';
import { formatZodError } from '../../utils/formatZodError.js';
import {
  getTableauApiRoute,
  getTableauAxiosRequestConfig,
  getTableauPublicUrl,
} from '../tableauEndpoints.js';
import { TABLEAU_CLOUD_SERVER_URL } from './provider.js';
import { callbackSchema } from './schemas.js';
import { siteBindingRequired, siteMatchesConfig } from './siteBinding.js';
import { AuthorizationCode, PendingAuthorization } from './types.js';

/**
 * OAuth Callback Handler
 *
 * Receives callback from Tableau OAuth after user authorization.
 * Exchanges code for tokens, generates MCP authorization
 * code, and redirects back to client with code.
 */
export function callback(
  app: express.Application,
  pendingAuthorizations: SessionStore<PendingAuthorization>,
  authorizationCodes: SessionStore<AuthorizationCode>,
): void {
  const config = getConfig();

  app.get('/Callback', async (req, res) => {
    const result = callbackSchema.safeParse(req.query);

    if (!result.success) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: formatZodError(result.error),
      });
      return;
    }

    const { error, code, state } = result.data;

    if (error) {
      if (error === 'invalid_request') {
        res.status(400).json({
          error: 'invalid_request',
          error_description:
            'Invalid request. Did you sign in to the wrong site? From your browser, please sign out of your site and reconnect your agent to Tableau MCP.',
        });
      } else {
        res.status(400).json({
          error: 'access_denied',
          error_description: 'User denied authorization',
        });
      }

      return;
    }

    try {
      // Parse state to get auth key and Tableau state
      const [authKey, tableauState] = state?.split(':') ?? [];
      const pendingAuth = await pendingAuthorizations.get(authKey);

      if (!pendingAuth || pendingAuth.tableauState !== tableauState) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'Invalid state parameter',
        });
        return;
      }

      const tableauApiRoute = getTableauApiRoute(config, TABLEAU_CLOUD_SERVER_URL);
      const tokensResult = await exchangeAuthorizationCode({
        route: tableauApiRoute,
        code: code ?? '',
        redirectUri: config.oauth.redirectUri,
        clientId: pendingAuth.tableauClientId,
        codeVerifier: pendingAuth.tableauCodeVerifier,
      });

      if (tokensResult.isErr()) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: tokensResult.error,
        });
        return;
      }

      const { accessToken, refreshToken, expiresInSeconds, originHost } = tokensResult.value;
      const originHostUrl = new URL(`https://${originHost}`);

      const configuredPublicUrl = getTableauPublicUrl(config);
      if (configuredPublicUrl) {
        const configServerUrl = new URL(configuredPublicUrl);
        if (originHostUrl.hostname !== configServerUrl.hostname) {
          // Not sure if this can actually happen but without returning an error here,
          // this would fail downstream when attempting to authenticate to the REST API.
          res.status(400).json({
            error: 'invalid_request',
            error_description: `Invalid origin host: ${originHost}. Expected: ${configServerUrl.hostname}`,
          });
          return;
        }
      }

      const server = originHostUrl.toString();
      const restApi = new RestApi({
        maxRequestTimeoutMs: config.maxRequestTimeoutMs,
      });

      restApi.setCredentials(accessToken, 'unknown user id');
      const sessionResult = await restApi.authenticatedServerMethods.getCurrentServerSession();
      if (sessionResult.isErr()) {
        if (sessionResult.error.type === 'unauthorized') {
          res.status(401).json({
            error: 'unauthorized',
            error_description: `Unable to get the Tableau server session. Error: ${JSON.stringify(sessionResult.error)}`,
          });
        } else {
          res.status(500).json({
            error: 'server_error',
            error_description:
              'Internal server error during authorization. Unable to get the Tableau server session. Contact your administrator.',
          });
        }
        return;
      }

      if (siteBindingRequired(config)) {
        const { name: siteName, contentUrl: siteContentUrl } = sessionResult.value.site;
        const expected = config.siteName || 'Default';
        const siteMatches = siteMatchesConfig({
          configSiteName: config.siteName,
          siteName,
          siteContentUrl,
        });

        if (!siteMatches) {
          const signedIntoSite = siteContentUrl || siteName || 'Default';
          const sentences = [
            `User signed in to site: ${signedIntoSite}.`,
            `Expected site: ${expected}.`,
            `Please reconnect your client and choose the [${expected}] site in the site picker if prompted.`,
          ];

          res.status(400).json({
            error: 'invalid_request',
            error_description: sentences.join(' '),
          });
          return;
        }
      }

      // Generate authorization code
      const authorizationCode = randomBytes(32).toString('hex');
      await authorizationCodes.set(authorizationCode, {
        clientId: pendingAuth.clientId,
        redirectUri: pendingAuth.redirectUri,
        codeChallenge: pendingAuth.codeChallenge,
        user: sessionResult.value.user,
        server,
        tableauClientId: pendingAuth.tableauClientId,
        scopes: pendingAuth.scopes,
        tokens: {
          accessToken,
          refreshToken,
          expiresInSeconds,
        },
        siteContentUrl: sessionResult.value.site.contentUrl ?? '',
        expiresAt: Math.floor((Date.now() + config.oauth.authzCodeTimeoutMs) / 1000),
      });

      // Clean up
      await pendingAuthorizations.delete(authKey);

      // Redirect back to client with authorization code
      const redirectUrl = new URL(pendingAuth.redirectUri);
      redirectUrl.searchParams.set('code', authorizationCode);
      redirectUrl.searchParams.set('state', pendingAuth.state);

      res.redirect(redirectUrl.toString());
    } catch (error) {
      log({
        message: 'OAuth callback error',
        level: 'error',
        logger: 'oauth',
        data: error,
      });
      res.status(500).json({
        error: 'server_error',
        error_description:
          'Internal server error during authorization. Contact your administrator.',
      });
    }
  });
}

/**
 * Exchanges authorization code for Tableau access tokens
 *
 * @param server - Tableau server host
 * @param code - Authorization code
 * @param redirectUri - Redirect URI used in initial request
 * @param clientId - Client ID
 * @param codeVerifier - Code verifier
 * @returns token response with access_token and refresh_token
 */
async function exchangeAuthorizationCode({
  route,
  code,
  redirectUri,
  clientId,
  codeVerifier,
}: {
  route: ReturnType<typeof getTableauApiRoute>;
  code: string;
  redirectUri: string;
  clientId: string;
  codeVerifier: string;
}): Promise<Result<TableauAccessToken, string>> {
  try {
    const result = await getTokenResult(
      route.url,
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      },
      {
        timeout: getConfig().maxRequestTimeoutMs,
        ...getTableauAxiosRequestConfig(route),
      },
    );

    return Ok(result);
  } catch (error) {
    log({
      message: 'Failed to exchange authorization code',
      level: 'error',
      logger: 'oauth',
      data: error,
    });
    return Err('Failed to exchange authorization code');
  }
}
