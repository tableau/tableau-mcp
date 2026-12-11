import express from 'express';

import type { SessionStore } from '../../sessionStore/sessionStore.js';
import {
  closeLoopbackServer,
  default as request,
  startLoopbackServer,
} from '../../testLoopbackRequest.js';
import { stubDefaultEnvVars } from '../../testShared.js';
import { AuthorizationCode, PendingAuthorization } from './types.js';

const callbackMocks = vi.hoisted(() => ({
  getCurrentServerSession: vi.fn(),
  getTokenResult: vi.fn(),
}));

vi.mock('../../sdks/tableau-oauth/methods.js', () => ({
  getTokenResult: callbackMocks.getTokenResult,
}));

vi.mock('../../sdks/tableau/restApi.js', () => ({
  RestApi: class {
    setCredentials(): void {}

    authenticatedServerMethods = {
      getCurrentServerSession: callbackMocks.getCurrentServerSession,
    };
  },
}));

import { callback } from './callback.js';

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

describe('Tableau OAuth callback', () => {
  let pendingAuthorizations: FakeSessionStore<PendingAuthorization>;
  let authorizationCodes: FakeSessionStore<AuthorizationCode>;
  let app: express.Application;

  const pendingAuthorization: PendingAuthorization = {
    clientId: 'native-client',
    redirectUri: 'http://127.0.0.1:1234/callback',
    codeChallenge: 'client-challenge',
    state: 'client-state',
    tableauState: 'tableau-state',
    tableauClientId: 'tableau-client-id',
    tableauCodeVerifier: 'tableau-verifier',
    scopes: ['tableau:mcp:views:read'],
  };

  beforeEach(async () => {
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    vi.stubEnv('AUTH', 'oauth');
    vi.stubEnv('OAUTH_ISSUER', 'https://mcp.example.com');
    vi.stubEnv('OAUTH_JWE_PRIVATE_KEY_PATH', 'unused.pem');
    vi.stubEnv('TABLEAU_MCP_TEST', 'true');
    vi.stubEnv('SERVER', 'https://legacy-tableau.example.com');
    vi.stubEnv('TABLEAU_PUBLIC_URL', 'https://tableau-uat.example.com');
    vi.stubEnv('TABLEAU_INTERNAL_URL', 'https://10.0.1.10');
    vi.stubEnv('SITE_NAME', 'site-a');
    vi.stubEnv('OAUTH_LOCK_SITE', 'true');

    pendingAuthorizations = new FakeSessionStore();
    authorizationCodes = new FakeSessionStore();
    pendingAuthorizations.values.set('auth-key', pendingAuthorization);
    app = express();
    callback(app, pendingAuthorizations, authorizationCodes);

    callbackMocks.getTokenResult.mockResolvedValue({
      accessToken: 'tableau-access-token',
      refreshToken: 'tableau-refresh-token',
      expiresInSeconds: 3600,
      originHost: 'tableau-uat.example.com',
    });
    callbackMocks.getCurrentServerSession.mockResolvedValue({
      isErr: () => false,
      value: {
        user: { id: 'user-id', name: 'user-name' },
        site: { id: 'site-id', name: 'Site A', contentUrl: 'site-a' },
      },
    });

    await startLoopbackServer();
  });

  afterEach(async () => {
    await closeLoopbackServer();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('exchanges the code internally, validates the public origin and site, and returns to the client', async () => {
    const response = await request(app).get('/Callback').query({
      code: 'tableau-authorization-code',
      state: 'auth-key:tableau-state',
    });

    expect(response.status).toBe(302);
    const clientRedirect = new URL(response.headers.location);
    expect(clientRedirect.origin).toBe('http://127.0.0.1:1234');
    expect(clientRedirect.searchParams.get('state')).toBe('client-state');

    expect(callbackMocks.getTokenResult).toHaveBeenCalledWith(
      'https://10.0.1.10',
      expect.objectContaining({
        grant_type: 'authorization_code',
        code: 'tableau-authorization-code',
        client_id: 'tableau-client-id',
        code_verifier: 'tableau-verifier',
      }),
      expect.objectContaining({
        headers: { Host: 'tableau-uat.example.com' },
      }),
    );
    const requestConfig = callbackMocks.getTokenResult.mock.calls[0][2];
    expect(requestConfig.httpsAgent.options).toMatchObject({
      servername: 'tableau-uat.example.com',
      rejectUnauthorized: true,
    });
    requestConfig.httpsAgent.destroy();

    const [authorizationCode] = clientRedirect.searchParams.getAll('code');
    expect(await authorizationCodes.get(authorizationCode)).toMatchObject({
      server: 'https://tableau-uat.example.com/',
      siteContentUrl: 'site-a',
      tokens: { accessToken: 'tableau-access-token' },
    });
    expect(await pendingAuthorizations.get('auth-key')).toBeUndefined();
  });

  it('rejects a callback with an invalid Tableau state before exchanging its code', async () => {
    const response = await request(app).get('/Callback').query({
      code: 'tableau-authorization-code',
      state: 'auth-key:wrong-state',
    });

    expect(response.status).toBe(400);
    expect(callbackMocks.getTokenResult).not.toHaveBeenCalled();
    expect(await authorizationCodes.get('auth-key')).toBeUndefined();
  });

  it('rejects a Tableau session on a different configured site', async () => {
    callbackMocks.getCurrentServerSession.mockResolvedValue({
      isErr: () => false,
      value: {
        user: { id: 'user-id', name: 'user-name' },
        site: { id: 'site-id', name: 'Site B', contentUrl: 'site-b' },
      },
    });

    const response = await request(app).get('/Callback').query({
      code: 'tableau-authorization-code',
      state: 'auth-key:tableau-state',
    });

    expect(response.status).toBe(400);
    expect(await authorizationCodes.get('auth-key')).toBeUndefined();
  });
});
