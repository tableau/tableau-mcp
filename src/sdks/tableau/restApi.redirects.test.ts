import { createServer, RequestListener, Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { AuthConfig } from './authConfig.js';
import { RestApi } from './restApi.js';

// The shared test setup mocks RestApi; these tests exercise the real SDK.
vi.unmock('./restApi.js');

const authConfigs: AuthConfig[] = [
  { type: 'jwt', jwt: 'idp-jwt', siteName: 'my-site' },
  { type: 'pat', patName: 'test-pat', patValue: 'secret-pat', siteName: 'my-site' },
];
const servers: Server[] = [];

async function startServer(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('RestApi redirects', () => {
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.closeAllConnections();
            server.close((error) => (error ? reject(error) : resolve()));
          }),
      ),
    );
  });

  it.each(authConfigs)(
    'does not forward $type sign-in credentials to another server',
    async (auth) => {
      const forwarded = vi.fn((_req, res) => res.end());
      const destination = await startServer(forwarded);
      RestApi.host = await startServer((_req, res) => {
        res.writeHead(307, { Location: destination });
        res.end();
      });
      const restApi = new RestApi({ maxRequestTimeoutMs: 1000 });

      await expect(restApi.signIn(auth)).rejects.toThrow('Tableau request failed');

      expect(forwarded).not.toHaveBeenCalled();
    },
  );

  it.each(authConfigs)('does not forward a $type session token to another server', async (auth) => {
    const forwarded = vi.fn((_req, res) => res.end());
    const destination = await startServer(forwarded);
    RestApi.host = await startServer((req, res) => {
      if (req.url?.endsWith('/auth/signin')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            credentials: {
              token: 'tableau-session-token',
              site: { id: 'site-id' },
              user: { id: 'user-id' },
            },
          }),
        );
      } else {
        res.writeHead(307, { Location: destination });
        res.end();
      }
    });
    const restApi = new RestApi({ maxRequestTimeoutMs: 1000 });
    await restApi.signIn(auth);

    await expect(restApi.signOut()).rejects.toThrow('Tableau request failed');

    expect(forwarded).not.toHaveBeenCalled();
  });
});
