describe('RestApi', () => {
  it('exposes Knowledge API methods', async () => {
    const { RestApi } = await vi.importActual<typeof import('./restApi.js')>('./restApi.js');

    expect(Object.getOwnPropertyDescriptor(RestApi.prototype, 'knowledgeMethods')?.get).toBeTypeOf(
      'function',
    );
  });

  it('sends REST requests to the configured internal route with public Host and TLS SNI', async () => {
    const { RestApi } = await vi.importActual<typeof import('./restApi.js')>('./restApi.js');
    const { axios } = await import('../../utils/axios.js');
    const route = {
      url: 'https://10.0.1.10',
      hostHeader: 'tableau-public.example.com',
      tlsServerName: 'tableau-public.example.com',
    };
    const originalAdapter = axios.defaults.adapter;
    let requestBaseUrl: string | undefined;
    let requestHost: unknown;
    let tlsOptions: unknown;

    axios.defaults.adapter = async (config) => {
      requestBaseUrl = config.baseURL;
      requestHost = config.headers.get('Host');
      tlsOptions = config.httpsAgent?.options;
      return {
        data: {
          serverInfo: {
            productVersion: { value: '2025.3', build: '1234' },
            restApiVersion: '3.24',
          },
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    };

    try {
      RestApi.host = route.url;
      RestApi.configureEndpointRouting(route);
      const api = new RestApi({ maxRequestTimeoutMs: 1000 });

      const info = await api.serverMethods.getServerInfo();

      expect(info.restApiVersion).toBe('3.24');
      expect(requestBaseUrl).toBe('https://10.0.1.10/api/3.24');
      expect(requestHost).toBe('tableau-public.example.com');
      expect(tlsOptions).toMatchObject({
        servername: 'tableau-public.example.com',
        rejectUnauthorized: true,
      });
    } finally {
      axios.defaults.adapter = originalAdapter;
      RestApi.host = '';
    }
  });
});
