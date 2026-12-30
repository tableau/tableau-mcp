import { Config } from '../../config.js';
import { TableauAuthInfo } from '../../server/oauth/schemas.js';
import { AuthConfig } from './authConfig.js';

function getJwtUsername(config: Config, authInfo: TableauAuthInfo | undefined): string {
  const username = authInfo?.username ?? '';
  return config.jwtUsername.replaceAll('{OAUTH_USERNAME}', () => username);
}

function getJwtAdditionalPayload(
  config: Config,
  authInfo: TableauAuthInfo | undefined,
): Record<string, unknown> {
  // Escape so the username can't alter the JSON; a replacer function keeps `$'` etc. literal.
  const username = JSON.stringify(authInfo?.username ?? '').slice(1, -1);
  const json = config.jwtAdditionalPayload.replaceAll('{OAUTH_USERNAME}', () => username);
  return JSON.parse(json || '{}');
}

/**
 * Builds an AuthConfig from the server Config and optional TableauAuthInfo.
 * External JWT OAuth retains the supplied token; Direct Trust and UAT provide signing material.
 * Returns null for reused OAuth or passthrough credentials, handled separately by useRestApi.
 */
export function buildAuthConfig({
  config,
  tableauAuthInfo,
  scopes,
  siteName = config.siteName,
}: {
  config: Config;
  tableauAuthInfo: TableauAuthInfo | undefined;
  scopes: Set<string>;
  /** Site content URL to sign in to; "" is the Default site. Defaults to `config.siteName`. */
  siteName?: string;
}): AuthConfig | null {
  switch (config.auth) {
    case 'pat':
      return {
        type: 'pat',
        siteName,
        patName: config.patName,
        patValue: config.patValue,
      };

    case 'direct-trust':
      return {
        type: 'direct-trust',
        siteName,
        username: getJwtUsername(config, tableauAuthInfo),
        clientId: config.connectedAppClientId,
        secretId: config.connectedAppSecretId,
        secretValue: config.connectedAppSecretValue,
        scopes,
        additionalPayload: getJwtAdditionalPayload(config, tableauAuthInfo),
      };

    case 'uat':
      return {
        type: 'uat',
        siteName,
        username: getJwtUsername(config, tableauAuthInfo),
        tenantId: config.uatTenantId,
        issuer: config.uatIssuer,
        usernameClaimName: config.uatUsernameClaimName,
        privateKey: config.uatPrivateKey,
        keyId: config.uatKeyId,
        scopes,
        additionalPayload: getJwtAdditionalPayload(config, tableauAuthInfo),
      };

    case 'oauth':
      if (tableauAuthInfo?.type === 'ExternalJwt') {
        // The IdP has already signed the JWT. We cannot narrow its scopes
        // per tool without invalidating the signature.
        return { type: 'jwt', jwt: tableauAuthInfo.raw, siteName };
      }
      return null;

    case 'passthrough':
      return null;
  }
}
