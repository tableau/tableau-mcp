import { Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { getConfig } from '../../../src/config.js';
import { RestApi } from '../../../src/sdks/tableau/restApi.js';
import { startExpressServer } from '../../../src/server/express.js';
import { WebTool } from '../../../src/tools/web/tool.js';
import { Deferred } from '../embedded-authz/deferred.js';
import { setMcpEndpoint, sign } from './mockIdp.js';
import { MockTableau, mockTableau } from './mockTableau.js';

let tableau: MockTableau;
const clients: Array<{ client: Client; transport: StreamableHTTPClientTransport }> = [];
let server: Server;
let url: URL;

beforeEach(async () => {
  tableau = mockTableau();
  const config = getConfig();
  RestApi.host = config.server;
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
    tableau.restore();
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
  tableau.users.set(jwt, user);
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
  tableau.clearRequests();
  return {
    initialJwt: jwt,
    refreshJwt: async () => {
      jwt = await sign(user);
      tableau.users.set(jwt, user);
      return jwt;
    },
    sessionId: transport.sessionId,
    read: () => client.callTool({ name: 'list-projects', arguments: {} }),
  };
}

describe('external IdP OAuth over HTTP', () => {
  it('forwards the current JWT and uses the new Tableau session for the read and sign-out', async () => {
    const alice = await connect('alice');
    const initialSession = tableau.lastSessionFor('alice');
    const refreshedJwt = await alice.refreshJwt();
    expect(refreshedJwt).not.toBe(alice.initialJwt);

    const result = await alice.read();
    expect(result.isError).toBe(false);
    expect(result.content).toMatchObject([{ text: expect.stringContaining('project-alice') }]);
    expect(tableau.signInCredentials()).toEqual({
      jwt: refreshedJwt,
      site: { contentUrl: 'tc25' },
    });
    const session = tableau.lastSessionFor('alice');
    expect(session).not.toBe(initialSession);
    expect(tableau.requests()).toEqual([
      ['/auth/signin', undefined],
      ['/sites/site/projects', session],
      ['/auth/signout', session],
    ]);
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
    expect(tableau.requests()).toEqual([]);
  });

  it('keeps overlapping users’ sessions isolated when the second read finishes first', async () => {
    const alice = await connect('alice');
    const bob = await connect('bob');
    const hold = new Deferred<void>();
    tableau.projects.mockImplementationOnce(() => hold.promise);
    const pending = alice.read();
    try {
      await vi.waitFor(() => expect(tableau.projects).toHaveBeenCalledOnce());
      expect((await bob.read()).content).toMatchObject([
        { text: expect.stringContaining('project-bob') },
      ]);
    } finally {
      hold.resolve(undefined);
    }
    expect((await pending).content).toMatchObject([
      { text: expect.stringContaining('project-alice') },
    ]);
    const aliceSession = tableau.lastSessionFor('alice');
    const bobSession = tableau.lastSessionFor('bob');
    expect(aliceSession).not.toBe(bobSession);
    expect(tableau.requests()).toEqual([
      ['/auth/signin', undefined],
      ['/sites/site/projects', aliceSession],
      ['/auth/signin', undefined],
      ['/sites/site/projects', bobSession],
      ['/auth/signout', bobSession],
      ['/auth/signout', aliceSession],
    ]);
  });

  it('stops after a rejected sign-in without trying another credential', async () => {
    const alice = await connect('alice');
    tableau.rejectSignIn = true;
    expect((await alice.read()).isError).toBe(true);
    expect(tableau.requests()).toEqual([['/auth/signin', undefined]]);
    expect(tableau.signInCredentials().jwt).toBe(alice.initialJwt);
  });

  it('signs out even when the Tableau read fails', async () => {
    const alice = await connect('alice');
    tableau.projects.mockRejectedValueOnce(new Error('Read failed'));
    expect((await alice.read()).isError).toBe(true);
    const session = tableau.lastSessionFor('alice');
    expect(tableau.requests()).toEqual([
      ['/auth/signin', undefined],
      ['/sites/site/projects', session],
      ['/auth/signout', session],
    ]);
  });
});
