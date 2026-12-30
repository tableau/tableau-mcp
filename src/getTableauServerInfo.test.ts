import { AxiosAdapter } from 'axios';

import { axios } from './utils/axios.js';

// The shared test setup mocks RestApi; these tests exercise the real SDK.
vi.unmock('./sdks/tableau/restApi.js');

const defaultServer = 'https://tableau.example.com';
const sendRequest = vi.fn<AxiosAdapter>();
const defaultAdapter = axios.defaults.adapter;

function respondWithServerInfo(restApiVersion: string): void {
  sendRequest.mockImplementationOnce(async (config) => ({
    status: 200,
    statusText: '',
    headers: { 'content-type': 'application/json' },
    data: { serverInfo: { productVersion: { value: '2025.3.0', build: '1' }, restApiVersion } },
    config,
  }));
}

// Fresh modules per test: the server info cache and the RestApi statics are module state.
async function load(): Promise<{
  getTableauServerInfo: typeof import('./getTableauServerInfo.js').getTableauServerInfo;
  RestApi: typeof import('./sdks/tableau/restApi.js').RestApi;
}> {
  const { getTableauServerInfo } = await import('./getTableauServerInfo.js');
  const { RestApi } = await import('./sdks/tableau/restApi.js');
  RestApi.host = defaultServer;
  RestApi.version = '3.24';
  return { getTableauServerInfo, RestApi };
}

describe('getTableauServerInfo', () => {
  beforeEach(() => {
    vi.resetModules();
    sendRequest.mockReset();
    axios.defaults.adapter = sendRequest;
    vi.stubEnv('SERVER', defaultServer);
  });

  afterEach(() => {
    axios.defaults.adapter = defaultAdapter;
    vi.unstubAllEnvs();
  });

  it('updates the static REST API version from the default server', async () => {
    const { getTableauServerInfo, RestApi } = await load();
    respondWithServerInfo('3.27');

    const serverInfo = await getTableauServerInfo(defaultServer);

    expect(serverInfo.restApiVersion).toBe('3.27');
    expect(sendRequest.mock.calls[0][0].baseURL).toBe(`${defaultServer}/api/3.24`);
    expect(RestApi.version).toBe('3.27');
  });

  it('fetches from the server it is given, without changing the static version', async () => {
    const { getTableauServerInfo, RestApi } = await load();
    respondWithServerInfo('3.22');

    const serverInfo = await getTableauServerInfo('https://other.example.com');

    expect(serverInfo.restApiVersion).toBe('3.22');
    expect(sendRequest.mock.calls[0][0].baseURL).toBe('https://other.example.com/api/3.24');
    expect(RestApi.version).toBe('3.24');
  });

  it('treats a differently spelled default server URL as the default', async () => {
    const { getTableauServerInfo, RestApi } = await load();
    respondWithServerInfo('3.27');

    await getTableauServerInfo('HTTPS://Tableau.Example.com/');

    expect(RestApi.version).toBe('3.27');
  });

  it('caches by normalized server URL', async () => {
    const { getTableauServerInfo } = await load();
    respondWithServerInfo('3.22');

    await getTableauServerInfo('https://other.example.com');
    await getTableauServerInfo('HTTPS://other.example.com/');

    expect(sendRequest).toHaveBeenCalledOnce();
  });

  it('caches each server separately', async () => {
    const { getTableauServerInfo } = await load();
    respondWithServerInfo('3.27');
    respondWithServerInfo('3.22');

    const defaultInfo = await getTableauServerInfo(defaultServer);
    const otherInfo = await getTableauServerInfo('https://other.example.com');

    expect(defaultInfo.restApiVersion).toBe('3.27');
    expect(otherInfo.restApiVersion).toBe('3.22');
    expect(sendRequest).toHaveBeenCalledTimes(2);
  });
});
