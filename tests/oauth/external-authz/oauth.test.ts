import { Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { getConfig } from '../../../src/config.js';
import { startExpressServer } from '../../../src/server/express.js';
import { mockDatasources } from '../../../src/tools/web/datasources/mockDatasources.js';
import { WebTool } from '../../../src/tools/web/tool.js';
import { getRestApiMocks } from '../mockRestApi.js';
import { sign } from './mockIdp.js';

const listDatasources = { name: 'list-datasources', arguments: {} };
let server: Server;
let url: URL;

beforeEach(async () => {
  const config = getConfig();
  config.httpPort = 0;
  ({ server } = await startExpressServer({
    config,
    basePath: 'tableau-mcp',
    host: '127.0.0.1',
    logLevel: 'error',
  }));
  url = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/tableau-mcp');
  vi.clearAllMocks();
});

afterEach(async () => {
  vi.restoreAllMocks();
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('external IdP OAuth over HTTP', () => {
  it('forwards the external JWT unchanged to Tableau sign-in', async () => {
    let jwt = await sign('alice');
    const client = new Client({ name: 'test', version: '1' });
    const transport = new StreamableHTTPClientTransport(url, {
      authProvider: { token: async () => jwt },
    });

    try {
      await client.connect(transport);
      jwt = await sign('alice');
      const result = await client.callTool(listDatasources);

      expect(result.isError).toBe(false);
      expect(result.content).toMatchObject([
        { text: expect.stringContaining(mockDatasources.datasources[0].name) },
      ]);

      // Tool registration can also create a REST client for a site role lookup.
      const reads = getRestApiMocks().filter(
        (api) => api.datasourcesMethods.listDatasources.mock.calls.length > 0,
      );
      expect(reads).toHaveLength(1);
      const { signIn, datasourcesMethods, signOut } = reads[0];
      expect(signIn).toHaveBeenCalledExactlyOnceWith({ type: 'jwt', jwt, siteName: 'tc25' });
      expect(datasourcesMethods.listDatasources).toHaveBeenCalledOnce();
      expect(signOut).toHaveBeenCalledOnce();
      expect(signIn).toHaveBeenCalledBefore(datasourcesMethods.listDatasources);
      expect(datasourcesMethods.listDatasources).toHaveBeenCalledBefore(signOut);
    } finally {
      await transport.terminateSession().finally(() => client.close());
    }
  });

  it('rejects a Tableau-only JWT before tool execution', async () => {
    const jwt = await sign('alice', ['tableau']);
    const execute = vi.spyOn(WebTool.prototype, 'logAndExecute');
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + jwt,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: listDatasources,
      }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'invalid_token' });
    expect(execute).not.toHaveBeenCalled();
    // The OAuth challenge can look up server info without signing in.
    for (const api of getRestApiMocks()) {
      expect(api.signIn).not.toHaveBeenCalled();
      expect(api.datasourcesMethods.listDatasources).not.toHaveBeenCalled();
    }
  });
});
