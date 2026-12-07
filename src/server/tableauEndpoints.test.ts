import {
  getTableauApiRoute,
  getTableauAxiosRequestConfig,
  getTableauPublicUrl,
} from './tableauEndpoints.js';

type EndpointConfig = Parameters<typeof getTableauApiRoute>[0];

function makeConfig(overrides: Partial<EndpointConfig> = {}): EndpointConfig {
  return {
    server: 'https://tableau.example.com',
    tableauPublicUrl: undefined,
    tableauInternalUrl: undefined,
    ...overrides,
  };
}

describe('Tableau endpoint routing', () => {
  it('preserves the legacy SERVER route when no new endpoint is configured', () => {
    const config = makeConfig();

    expect(getTableauPublicUrl(config)).toBe(config.server);
    expect(getTableauApiRoute(config)).toEqual({ url: config.server });
  });

  it('uses TABLEAU_PUBLIC_URL for API calls when no internal URL is configured', () => {
    const config = makeConfig({ tableauPublicUrl: 'https://tableau-public.example.com' });

    expect(getTableauApiRoute(config)).toEqual({
      url: 'https://tableau-public.example.com',
    });
  });

  it('routes internal requests with the public Host header and TLS SNI', () => {
    const config = makeConfig({
      tableauPublicUrl: 'https://tableau-uat.example.com',
      tableauInternalUrl: 'https://10.0.1.10',
    });
    const route = getTableauApiRoute(config);

    expect(route).toEqual({
      url: 'https://10.0.1.10',
      hostHeader: 'tableau-uat.example.com',
      tlsServerName: 'tableau-uat.example.com',
    });

    const requestConfig = getTableauAxiosRequestConfig(route);
    expect(requestConfig.headers).toEqual({ Host: 'tableau-uat.example.com' });
    expect(requestConfig.httpsAgent?.options).toMatchObject({
      servername: 'tableau-uat.example.com',
      rejectUnauthorized: true,
    });
    requestConfig.httpsAgent?.destroy();
  });

  it('keeps the legacy SERVER as the public identity for internal-only configuration', () => {
    const config = makeConfig({
      tableauInternalUrl: 'https://10.0.1.10',
    });

    expect(getTableauPublicUrl(config)).toBe(config.server);
    expect(getTableauApiRoute(config)).toEqual({
      url: 'https://10.0.1.10',
      hostHeader: 'tableau.example.com',
      tlsServerName: 'tableau.example.com',
    });
  });

  it('uses the public hostname for a different internal DNS name', () => {
    const route = getTableauApiRoute(
      makeConfig({
        tableauPublicUrl: 'https://tableau.example.com',
        tableauInternalUrl: 'https://tableau-internal.local',
      }),
    );

    expect(route).toEqual({
      url: 'https://tableau-internal.local',
      hostHeader: 'tableau.example.com',
      tlsServerName: 'tableau.example.com',
    });
  });
});
