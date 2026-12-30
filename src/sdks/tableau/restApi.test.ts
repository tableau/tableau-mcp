import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';

import { AxiosAdapter, AxiosError } from 'axios';

import { SignInRedirectedError } from '../../errors/mcpToolError.js';
import { maskRequest, maskResponse } from '../../logging/secretMask.js';
import { axios } from '../../utils/axios.js';
import { RestApi } from './restApi.js';

// The shared test setup mocks RestApi; these tests exercise the real SDK.
vi.unmock('./restApi.js');

const jwtAuth = { type: 'jwt' as const, jwt: 'idp-jwt', siteName: 'my-site' };
const patAuth = {
  type: 'pat' as const,
  patName: 'name',
  patValue: 'pat-secret',
  siteName: 'my-site',
};
const credentials = {
  token: 'tableau-session-token',
  site: { id: 'site-id' },
  user: { id: 'user-id' },
};
const sendRequest = vi.fn<AxiosAdapter>();
const defaultAdapter = axios.defaults.adapter;

// Stub only HTTP responses; keep the real SDK validation and interceptors.
function respondWith(status: number, data?: unknown): void {
  sendRequest.mockImplementationOnce(async (config) => {
    const response = {
      status,
      statusText: '',
      headers: { 'content-type': 'application/json' },
      data,
      config,
    };
    if (status >= 400)
      throw new AxiosError('Request failed', undefined, config, undefined, response);
    return response;
  });
}

describe('RestApi', () => {
  beforeEach(() => {
    sendRequest.mockReset();
    axios.defaults.adapter = sendRequest;
    RestApi.host = 'https://tableau.example.com';
  });

  afterEach(() => {
    axios.defaults.adapter = defaultAdapter;
    vi.restoreAllMocks();
  });

  it('exposes Knowledge API methods', () => {
    expect(Object.getOwnPropertyDescriptor(RestApi.prototype, 'knowledgeMethods')?.get).toBeTypeOf(
      'function',
    );
  });

  describe('signIn', () => {
    it('sends the original JWT and stores the returned Tableau session', async () => {
      respondWith(200, { credentials });
      const restApi = new RestApi({ maxRequestTimeoutMs: 1000 });

      await restApi.signIn(jwtAuth);

      const request = sendRequest.mock.calls[0][0];
      expect(request.url).toBe('/auth/signin');
      expect(JSON.parse(request.data)).toEqual({
        credentials: { jwt: 'idp-jwt', site: { contentUrl: 'my-site' } },
      });
      expect(restApi.siteId).toBe('site-id');
      expect(restApi.userId).toBe('user-id');
    });

    it('redacts malformed credential responses from errors and notifications', async () => {
      vi.stubEnv('LOG_LEVEL', 'debug');
      respondWith(200, { credentials: { token: 'secret-session-token' } });
      const notify = vi.fn();
      const restApi = new RestApi({
        maxRequestTimeoutMs: 1000,
        responseInterceptor: [(response) => notify(maskResponse(response))],
      });

      const error = await restApi.signIn(jwtAuth).catch((error: unknown) => error);

      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain('Tableau request failed');
      expect(String(error)).not.toContain('secret-session-token');
      expect(String(error)).not.toContain(jwtAuth.jwt);
      expect(notify).toHaveBeenCalledOnce();
      expect(JSON.stringify(notify.mock.calls)).not.toContain('secret-session-token');
    });

    it('does not invent an HTTP status for a connection failure', async () => {
      sendRequest.mockRejectedValueOnce(new AxiosError(jwtAuth.jwt, 'ECONNREFUSED'));
      const restApi = new RestApi({ maxRequestTimeoutMs: 1000 });

      const error = await restApi.signIn(jwtAuth).catch((error: unknown) => error);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('statusCode');
      expect(String(error)).toContain('Tableau request failed');
      expect(String(error)).not.toContain(jwtAuth.jwt);
    });

    it('preserves HTTP 401 while redacting a sign-in failure', async () => {
      respondWith(401, { error: { detail: jwtAuth.jwt } });
      const restApi = new RestApi({ maxRequestTimeoutMs: 1000 });

      const error = await restApi.signIn(jwtAuth).catch((error: unknown) => error);

      expect(error).toMatchObject({ statusCode: '401' });
      expect(String(error)).toContain('Tableau request failed');
      expect(String(error)).not.toContain(jwtAuth.jwt);
    });

    describe('redirects', () => {
      // Rejects a 3xx the way axios's default validateStatus does once redirects aren't followed.
      function respondWithRedirect(status: number, location?: string): void {
        sendRequest.mockImplementationOnce(async (config) => {
          const response = {
            status,
            statusText: '',
            headers: location === undefined ? {} : { location },
            data: '',
            config,
          };
          throw new AxiosError('Redirect', undefined, config, undefined, response);
        });
      }

      it.each([jwtAuth, patAuth])(
        'does not follow redirects for a $type sign-in',
        async (authConfig) => {
          respondWith(200, { credentials });
          await new RestApi({ maxRequestTimeoutMs: 1000 }).signIn(authConfig);

          expect(sendRequest.mock.calls[0][0].maxRedirects).toBe(0);
        },
      );

      it('reports a PAT sign-in redirect without the PAT secret', async () => {
        respondWithRedirect(307, 'https://elsewhere.example.com/api/signin');

        const error = await new RestApi({ maxRequestTimeoutMs: 1000 })
          .signIn(patAuth)
          .catch((error: unknown) => error);

        expect(error).toBeInstanceOf(SignInRedirectedError);
        expect(String(error)).toContain('was redirected to https://elsewhere.example.com.');
        expect(String(error)).not.toContain(patAuth.patValue);
      });

      it.each([307, 308, 302])(
        'reports a %i as a redirect that names only the target origin',
        async (status) => {
          respondWithRedirect(status, 'https://elsewhere.example.com/api/signin?token=secret');

          const error = await new RestApi({ maxRequestTimeoutMs: 1000 })
            .signIn(jwtAuth)
            .catch((error: unknown) => error);

          expect(error).toBeInstanceOf(SignInRedirectedError);
          expect(error).toMatchObject({ type: 'sign-in-redirected', statusCode: 502 });
          expect(String(error)).toContain(
            'Sign-in to the Tableau server https://tableau.example.com was redirected to https://elsewhere.example.com.',
          );
          expect(String(error)).not.toContain('secret');
          expect(String(error)).not.toContain(jwtAuth.jwt);
        },
      );

      it('resolves a relative Location against the server', async () => {
        respondWithRedirect(307, '/other/signin');

        const error = await new RestApi({ maxRequestTimeoutMs: 1000 })
          .signIn(jwtAuth)
          .catch((error: unknown) => error);

        expect(String(error)).toContain('was redirected to https://tableau.example.com.');
      });

      it('names the instance host, not the static one, in the error', async () => {
        respondWithRedirect(307, 'https://elsewhere.example.com/api/3.24/auth/signin');
        const restApi = new RestApi({
          maxRequestTimeoutMs: 1000,
          host: 'https://other.example.com',
        });

        const error = await restApi.signIn(jwtAuth).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(SignInRedirectedError);
        expect((error as Error).message).toContain('https://other.example.com');
        expect((error as Error).message).not.toContain('tableau.example.com');
      });

      it('reports a redirect with no Location', async () => {
        respondWithRedirect(307);

        const error = await new RestApi({ maxRequestTimeoutMs: 1000 })
          .signIn(jwtAuth)
          .catch((error: unknown) => error);

        expect(String(error)).toContain('was redirected to an unspecified location.');
      });

      describe('over real HTTP', () => {
        const servers: Server[] = [];
        const listen = async (
          handler: (req: IncomingMessage, res: ServerResponse) => void,
        ): Promise<string> => {
          const server = createServer(handler);
          servers.push(server);
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        };

        afterEach(async () => {
          await Promise.all(
            servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
          );
        });

        it('never sends the JWT to the redirect target', async () => {
          axios.defaults.adapter = defaultAdapter;
          const targetBodies: string[] = [];
          const target = await listen((req, res) => {
            let body = '';
            req.on('data', (chunk: Buffer) => (body += chunk.toString()));
            req.on('end', () => {
              targetBodies.push(body);
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ credentials }));
            });
          });
          RestApi.host = await listen((req, res) => {
            req.resume();
            res.writeHead(307, { location: `${target}/api/3.24/auth/signin` });
            res.end();
          });

          const error = await new RestApi({ maxRequestTimeoutMs: 5000 })
            .signIn(jwtAuth)
            .catch((error: unknown) => error);

          expect(error).toBeInstanceOf(SignInRedirectedError);
          expect(String(error)).toContain(`was redirected to ${target}.`);
          expect(targetBodies).toEqual([]);
        });
      });
    });
  });

  describe('host and version', () => {
    it('uses the static host and version when none are given', async () => {
      RestApi.version = '3.24';
      respondWith(200, { credentials });
      const restApi = new RestApi({ maxRequestTimeoutMs: 1000 });

      await restApi.signIn(jwtAuth);

      expect(sendRequest.mock.calls[0][0].baseURL).toBe('https://tableau.example.com/api/3.24');
      expect(restApi.host).toBe('https://tableau.example.com');
      expect(restApi.version).toBe('3.24');
    });

    it('sends every request to its own host and version', async () => {
      RestApi.version = '3.24';
      respondWith(200, { credentials });
      respondWith(204);
      const restApi = new RestApi({
        maxRequestTimeoutMs: 1000,
        host: 'https://other.example.com',
        version: '3.27',
      });

      await restApi.signIn(jwtAuth);
      await restApi.signOut();

      expect(sendRequest.mock.calls.map(([request]) => request.baseURL)).toEqual([
        'https://other.example.com/api/3.27',
        'https://other.example.com/api/3.27',
      ]);
      // The statics, which other calls use, are unchanged.
      expect(RestApi.host).toBe('https://tableau.example.com');
      expect(RestApi.version).toBe('3.24');
    });
  });

  describe('signOut', () => {
    it('uses the returned Tableau session token', async () => {
      respondWith(200, { credentials });
      respondWith(204);
      const restApi = new RestApi({ maxRequestTimeoutMs: 1000 });
      await restApi.signIn(jwtAuth);

      await restApi.signOut();

      const request = sendRequest.mock.calls[1][0];
      expect(request.url).toBe('/auth/signout');
      expect(request.headers['X-Tableau-Auth']).toBe('tableau-session-token');
    });
  });

  describe('logging', () => {
    it('keeps credentials out of masked notifications and preserves User-Agent', async () => {
      vi.stubEnv('LOG_LEVEL', 'debug');
      respondWith(200, { credentials });
      respondWith(204);
      const notifications: unknown[] = [];
      const onRequest = vi.fn((request) => {
        request.headers['User-Agent'] = 'test-sdk';
        notifications.push(maskRequest(request));
      });
      const onResponse = vi.fn((response) => notifications.push(maskResponse(response)));
      const restApi = new RestApi({
        maxRequestTimeoutMs: 1000,
        requestInterceptor: [onRequest],
        responseInterceptor: [onResponse],
      });

      await restApi.signIn(jwtAuth);
      await restApi.signOut();

      expect(JSON.stringify(notifications)).not.toContain(jwtAuth.jwt);
      expect(JSON.stringify(notifications)).not.toContain(credentials.token);
      expect(sendRequest.mock.calls[1][0].headers['User-Agent']).toBe('test-sdk');
      expect(onRequest).toHaveBeenCalledTimes(2);
      expect(onResponse).toHaveBeenCalledTimes(2);
    });
  });
});
