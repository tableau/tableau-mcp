import { generateKeyPairSync } from 'crypto';
import express from 'express';
import { CompactEncrypt } from 'jose';

import type { SessionStore } from '../../sessionStore/sessionStore.js';
import {
  closeLoopbackServer,
  default as request,
  startLoopbackServer,
} from '../../testLoopbackRequest.js';
import { stubDefaultEnvVars } from '../../testShared.js';
import type { AxiosRequestConfig } from '../../utils/axios.js';
import { RefreshTokenData } from './types.js';

const revokeMocks = vi.hoisted(() => ({
  axiosPost: vi.fn(),
}));

vi.mock('../../utils/axios.js', () => ({
  axios: { post: revokeMocks.axiosPost },
}));

import { revoke } from './revoke.js';

class FakeSessionStore<V> implements SessionStore<V> {
  get(): Promise<V | undefined> {
    return Promise.resolve(undefined);
  }

  set(): Promise<void> {
    return Promise.resolve();
  }

  delete(): Promise<void> {
    return Promise.resolve();
  }

  consume(): Promise<V | undefined> {
    return Promise.resolve(undefined);
  }
}

describe('Tableau token revocation routing', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let app: express.Application;
  let endpointConfig: AxiosRequestConfig | undefined;

  beforeEach(async () => {
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    vi.stubEnv('AUTH', 'oauth');
    vi.stubEnv('OAUTH_ISSUER', 'https://mcp.example.com');
    vi.stubEnv('OAUTH_JWE_PRIVATE_KEY_PATH', 'unused.pem');
    vi.stubEnv('TABLEAU_MCP_TEST', 'true');
    vi.stubEnv('SERVER', 'https://legacy-tableau.example.com');
    vi.stubEnv('TABLEAU_PUBLIC_URL', 'https://tableau-public.example.com');
    vi.stubEnv('TABLEAU_INTERNAL_URL', 'https://10.0.1.10');

    endpointConfig = undefined;
    revokeMocks.axiosPost.mockReset();
    revokeMocks.axiosPost.mockImplementation(
      async (_url: string, _body: unknown, config: AxiosRequestConfig) => {
        endpointConfig = config;
        return {};
      },
    );

    app = express();
    app.use(express.json());
    revoke(app, new FakeSessionStore<RefreshTokenData>(), privateKey, new FakeSessionStore());
    await startLoopbackServer();
  });

  afterEach(async () => {
    endpointConfig?.httpsAgent?.destroy();
    await closeLoopbackServer();
    vi.unstubAllEnvs();
  });

  it('signs out through the internal endpoint with the public Host and verified TLS identity', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await new CompactEncrypt(
      new TextEncoder().encode(
        JSON.stringify({
          iss: 'https://mcp.example.com',
          aud: 'tableau-mcp-server',
          exp: now + 3600,
          sub: 'user-name',
          clientId: 'native-client',
          tableauServer: 'https://tableau-public.example.com/',
          tableauUserId: 'tableau-user-id',
          tableauSiteId: 'tableau-site-id',
          tableauSiteContentUrl: 'site-a',
          tableauAccessToken: 'tableau-access-token',
          tableauRefreshToken: 'tableau-refresh-token',
          tableauExpiresAt: now + 3600,
        }),
      ),
    )
      .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM' })
      .encrypt(publicKey);

    const response = await request(app).post('/oauth2/revoke').send({
      token,
      token_type_hint: 'access_token',
    });

    expect(response.status).toBe(200);
    expect(revokeMocks.axiosPost).toHaveBeenCalledWith(
      'https://10.0.1.10/api/3.24/auth/signout',
      undefined,
      expect.objectContaining({
        headers: {
          Host: 'tableau-public.example.com',
          'X-Tableau-Auth': 'tableau-access-token',
        },
      }),
    );
    expect(endpointConfig?.httpsAgent?.options).toMatchObject({
      servername: 'tableau-public.example.com',
      rejectUnauthorized: true,
    });
  });
});
