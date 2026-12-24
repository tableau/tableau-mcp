import { getConfig } from '../../config.js';
import type { TableauAuthInfo } from '../../server/oauth/schemas.js';
import { stubDefaultEnvVars } from '../../testShared.js';
import { canSkipRestSignIn } from './stagedUpload.js';
import { MOCK_SITE_LUID, MOCK_USER_LUID } from './toolContext.mock.js';

describe('canSkipRestSignIn', () => {
  const identity = {
    username: 'user@example.com',
    server: 'https://tableau.example.com',
    siteName: 'test-site',
  };
  const luids = { siteId: MOCK_SITE_LUID, userId: MOCK_USER_LUID };
  const bearer = { ...identity, ...luids, type: 'Bearer', raw: 'tableau-token' } as const;
  const session = { ...identity, ...luids, type: 'X-Tableau-Auth', accessToken: 'token' } as const;
  const externalJwt = { ...identity, type: 'ExternalJwt', raw: 'idp-jwt' } as const;

  beforeEach(() => {
    stubDefaultEnvVars();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each<[string, TableauAuthInfo | undefined, boolean]>([
    ['a Tableau bearer token', bearer, true],
    ['an embedded Tableau session', session, true],
    ['no auth info', undefined, false],
    ['a missing site LUID', { ...session, siteId: undefined }, false],
    ['a missing user LUID', { ...session, userId: undefined }, false],
    ['an external JWT', externalJwt, false],
    ['an external JWT with both LUIDs', { ...externalJwt, ...luids }, false],
  ])('handles OAuth with %s', (_, tableauAuthInfo, expected) => {
    const config = getConfig();
    config.auth = 'oauth';

    expect(canSkipRestSignIn({ config, tableauAuthInfo })).toBe(expected);
  });

  it.each(['pat', 'uat', 'direct-trust'] as const)(
    'requires sign-in for %s even when the caller has both LUIDs',
    (auth) => {
      const config = getConfig();
      config.auth = auth;

      expect(canSkipRestSignIn({ config, tableauAuthInfo: bearer })).toBe(false);
    },
  );
});
