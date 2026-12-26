import { Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { getConfig } from '../../../src/config.js';
import { TableauRestError } from '../../../src/sdks/tableau/tableauRestError.js';
import { startExpressServer } from '../../../src/server/express.js';
import { mockProject, mockProject2 } from '../../../src/tools/web/projects/mockProject.js';
import { WebTool } from '../../../src/tools/web/tool.js';
import { Deferred } from '../embedded-authz/deferred.js';
import { MockRestApi, restApiConstructor } from '../mockRestApi.js';
import { setMcpEndpoint, sign } from './mockIdp.js';

const clients: Array<{ client: Client; transport: StreamableHTTPClientTransport }> = [];
let server: Server;
let url: URL;

beforeEach(async () => {
  restApiConstructor.mockReset();
  const config = getConfig();
  config.httpPort = 0;
  ({ server } = await startExpressServer({
    config,
    basePath: 'tableau-mcp',
    host: '127.0.0.1',
    logLevel: 'error',
  }));
  url = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/tableau-mcp');
  setMcpEndpoint(url);
});

afterEach(async () => {
  try {
    await Promise.all(
      clients.splice(0).map(async ({ client, transport }) => {
        try {
          if (transport.sessionId) await transport.terminateSession();
        } finally {
          await client.close();
        }
      }),
    );
  } finally {
    setMcpEndpoint(undefined);
    vi.restoreAllMocks();
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function connect(user: string): Promise<{
  initialJwt: string;
  refreshJwt: () => Promise<string>;
  sessionId: string;
  read: () => ReturnType<Client['callTool']>;
}> {
  let jwt = await sign(user);
  const client = new Client(
    { name: 'test', version: '1' },
    { versionNegotiation: { mode: 'legacy' } },
  );
  const transport = new StreamableHTTPClientTransport(url, {
    authProvider: { token: async () => jwt },
  });
  clients.push({ client, transport });
  await client.connect(transport);
  if (!transport.sessionId) throw new Error('Expected a stateful MCP session');
  // Initialization looks up the site role in its own Tableau session.
  restApiConstructor.mockClear();
  return {
    initialJwt: jwt,
    refreshJwt: async () => {
      jwt = await sign(user);
      return jwt;
    },
    sessionId: transport.sessionId,
    read: () => client.callTool({ name: 'list-projects', arguments: {} }),
  };
}

function nextRestApi(): MockRestApi {
  const restApi = new MockRestApi();
  restApiConstructor.mockImplementationOnce(function () {
    return restApi;
  });
  return restApi;
}

function expectProjectRead(restApi: MockRestApi, jwt: string): void {
  expect(restApi.signIn).toHaveBeenCalledExactlyOnceWith({ type: 'jwt', jwt, siteName: 'tc25' });
  const { queryProjects } = restApi.projectsMethods;
  expect(queryProjects).toHaveBeenCalledOnce();
  expect(restApi.signOut).toHaveBeenCalledOnce();
  expect(restApi.signIn).toHaveBeenCalledBefore(queryProjects);
  expect(queryProjects).toHaveBeenCalledBefore(restApi.signOut);
}

describe('external IdP OAuth over HTTP', () => {
  it('signs in with the current request JWT and signs out after the read', async () => {
    const alice = await connect('alice');
    const refreshedJwt = await alice.refreshJwt();
    expect(refreshedJwt).not.toBe(alice.initialJwt);
    const restApi = nextRestApi();

    const result = await alice.read();

    expect(result.isError).toBe(false);
    expect(result.content).toMatchObject([{ text: expect.stringContaining(mockProject.name) }]);
    expectProjectRead(restApi, refreshedJwt);
  });

  it('rejects a Tableau-only JWT before tool execution even in an established session', async () => {
    const alice = await connect('alice');
    const execute = vi.spyOn(WebTool.prototype, 'logAndExecute');
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + (await sign('alice', ['tableau'])),
        'mcp-session-id': alice.sessionId,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list-projects', arguments: {} },
      }),
    });
    expect(response.status).toBe(401);
    expect(execute).not.toHaveBeenCalled();
    expect(restApiConstructor).not.toHaveBeenCalled();
  });

  it('keeps overlapping users’ credentials separate when the second read finishes first', async () => {
    const alice = await connect('alice');
    const bob = await connect('bob');
    const aliceApi = nextRestApi();
    const hold = new Deferred<void>();
    aliceApi.projectsMethods.queryProjects.mockImplementationOnce(async () => {
      await hold.promise;
      return {
        pagination: { pageNumber: 1, pageSize: 1, totalAvailable: 1 },
        projects: [mockProject2],
      };
    });

    const pending = alice.read();
    try {
      await vi.waitFor(() => expect(aliceApi.projectsMethods.queryProjects).toHaveBeenCalledOnce());
      const bobApi = nextRestApi();
      const result = await bob.read();
      expect(result.content).toMatchObject([{ text: expect.stringContaining(mockProject.name) }]);
      expectProjectRead(bobApi, bob.initialJwt);
      expect(aliceApi.signOut).not.toHaveBeenCalled();
    } finally {
      hold.resolve(undefined);
    }

    expect((await pending).content).toMatchObject([
      { text: expect.stringContaining(mockProject2.name) },
    ]);
    expectProjectRead(aliceApi, alice.initialJwt);
  });

  it('stops after a rejected sign-in without trying another credential', async () => {
    const alice = await connect('alice');
    const restApi = nextRestApi();
    restApi.signIn.mockRejectedValueOnce(
      new TableauRestError({ code: '401', summary: 'Sign-in rejected' }),
    );

    expect((await alice.read()).isError).toBe(true);
    expect(restApiConstructor).toHaveBeenCalledOnce();
    expect(restApi.signIn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ jwt: alice.initialJwt }),
    );
    expect(restApi.setCredentials).not.toHaveBeenCalled();
    expect(restApi.setBearerToken).not.toHaveBeenCalled();
    expect(restApi.projectsMethods.queryProjects).not.toHaveBeenCalled();
    expect(restApi.signOut).not.toHaveBeenCalled();
  });

  it('signs out even when the Tableau read fails', async () => {
    const alice = await connect('alice');
    const restApi = nextRestApi();
    restApi.projectsMethods.queryProjects.mockRejectedValueOnce(new Error('Read failed'));

    expect((await alice.read()).isError).toBe(true);
    expectProjectRead(restApi, alice.initialJwt);
  });
});
