import express from 'express';

import type { SessionStore } from '../../sessionStore/sessionStore.js';
import {
  closeLoopbackServer,
  default as request,
  startLoopbackServer,
} from '../../testLoopbackRequest.js';
import { stubDefaultEnvVars } from '../../testShared.js';
import { authorize } from './authorize.js';
import { ClientRegistration, PendingAuthorization } from './types.js';

const scopeMocks = vi.hoisted(() => ({
  getAdvertisedScopes: vi.fn(),
  getSupportedScopes: vi.fn(),
}));

vi.mock('./scopes.js', () => ({
  getAdvertisedScopes: scopeMocks.getAdvertisedScopes,
  getSupportedScopes: scopeMocks.getSupportedScopes,
  MCP_SITE_SETTINGS_READ_SCOPE: 'tableau:mcp_site_settings:read',
  parseScopes: (scope?: string) => scope?.split(/\s+/).filter(Boolean) ?? [],
  validateScopes: (scopes: string[]) => ({ valid: scopes, invalid: [] }),
}));

class FakeSessionStore<V> implements SessionStore<V> {
  readonly values = new Map<string, V>();

  get(key: string): Promise<V | undefined> {
    return Promise.resolve(this.values.get(key));
  }

  set(key: string, value: V): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    this.values.delete(key);
    return Promise.resolve();
  }

  consume(key: string): Promise<V | undefined> {
    const value = this.values.get(key);
    this.values.delete(key);
    return Promise.resolve(value);
  }
}

describe('Tableau OAuth authorization redirect', () => {
  let pendingAuthorizations: FakeSessionStore<PendingAuthorization>;
  let clientRegistrations: FakeSessionStore<ClientRegistration>;
  let app: express.Application;

  beforeEach(async () => {
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    vi.stubEnv('AUTH', 'oauth');
    vi.stubEnv('OAUTH_ISSUER', 'https://mcp.example.com');
    vi.stubEnv('OAUTH_JWE_PRIVATE_KEY_PATH', 'unused.pem');
    vi.stubEnv('TABLEAU_MCP_TEST', 'true');
    vi.stubEnv('SERVER', 'https://tableau.example.com');
    vi.stubEnv('SITE_NAME', 'site-a');
    vi.stubEnv('OAUTH_LOCK_SITE', 'true');
    vi.stubEnv('TABLEAU_PUBLIC_URL', undefined);
    vi.stubEnv('TABLEAU_INTERNAL_URL', undefined);

    scopeMocks.getAdvertisedScopes.mockResolvedValue([]);
    scopeMocks.getSupportedScopes.mockResolvedValue([]);

    pendingAuthorizations = new FakeSessionStore();
    clientRegistrations = new FakeSessionStore();
    await startLoopbackServer();
  });

  afterEach(async () => {
    await closeLoopbackServer();
    vi.unstubAllEnvs();
  });

  it.each([
    {
      label: 'legacy SERVER',
      publicUrl: undefined,
      internalUrl: undefined,
      expectedOrigin: 'https://tableau.example.com',
    },
    {
      label: 'TABLEAU_PUBLIC_URL',
      publicUrl: 'https://tableau-public.example.com',
      internalUrl: undefined,
      expectedOrigin: 'https://tableau-public.example.com',
    },
    {
      label: 'both endpoint URLs',
      publicUrl: 'https://tableau-public.example.com',
      internalUrl: 'https://10.0.1.10',
      expectedOrigin: 'https://tableau-public.example.com',
    },
    {
      label: 'internal-only configuration',
      publicUrl: undefined,
      internalUrl: 'https://10.0.1.10',
      expectedOrigin: 'https://tableau.example.com',
    },
  ])('redirects the browser to the expected Tableau host for $label', async (scenario) => {
    if (scenario.publicUrl) {
      vi.stubEnv('TABLEAU_PUBLIC_URL', scenario.publicUrl);
    }
    if (scenario.internalUrl) {
      vi.stubEnv('TABLEAU_INTERNAL_URL', scenario.internalUrl);
    }

    app = express();
    authorize(app, pendingAuthorizations, clientRegistrations);

    const response = await request(app)
      .get('/oauth2/authorize')
      .query({
        client_id: 'native-client',
        redirect_uri: 'http://127.0.0.1:1234/callback',
        response_type: 'code',
        code_challenge: 'A'.repeat(43),
        code_challenge_method: 'S256',
        state: 'client-state',
      });

    expect(response.status).toBe(302);
    const redirect = new URL(response.headers.location);
    expect(redirect.origin).toBe(scenario.expectedOrigin);
    expect(redirect.pathname).toBe('/oauth2/v1/auth');
    expect(redirect.searchParams.get('redirect_uri')).toBe('https://mcp.example.com/Callback');
    expect(redirect.searchParams.get('target_site')).toBe('site-a');
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');

    const [authKey, tableauState] = redirect.searchParams.get('state')?.split(':') ?? [];
    expect(tableauState).toBeTruthy();
    expect(await pendingAuthorizations.get(authKey)).toMatchObject({
      state: 'client-state',
      tableauState,
      codeChallenge: 'A'.repeat(43),
    });
    expect(redirect.href).not.toContain('10.0.1.10');
  });
});
