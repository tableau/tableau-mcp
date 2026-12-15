import { AxiosAdapter, AxiosError } from 'axios';

import { maskRequest, maskResponse } from '../../logging/secretMask.js';
import { axios } from '../../utils/axios.js';
import { RestApi } from './restApi.js';

// The shared test setup mocks RestApi; these tests exercise the real SDK.
vi.unmock('./restApi.js');

const jwtAuth = { type: 'jwt' as const, jwt: 'idp-jwt', siteName: 'my-site' };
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

    it('uses the existing 400 fallback for a connection failure', async () => {
      sendRequest.mockRejectedValueOnce(new AxiosError(jwtAuth.jwt, 'ECONNREFUSED'));
      const restApi = new RestApi({ maxRequestTimeoutMs: 1000 });

      const error = await restApi.signIn(jwtAuth).catch((error: unknown) => error);

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ statusCode: '400' });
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
