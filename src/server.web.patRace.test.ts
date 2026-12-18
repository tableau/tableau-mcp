/**
 * W-24892243: concurrent registrations on one single-session PAT must not hide role-gated tools.
 *
 * Unlike server.web.test.ts, this file does NOT mock adminGate: it runs the real
 * getCurrentUserSiteRole → useRestApi path against a fake RestApi that behaves like a Tableau PAT
 * (a new sign-in invalidates the previous session, whose next request then gets a 401).
 */
import { Err, Ok } from 'ts-results-es';

import { RestApi } from './sdks/tableau/restApi.js';
import { WebMcpServer } from './server.web.js';
import { testProductVersion } from './testShared.js';

const mocks = vi.hoisted(() => ({
  mockFeatureGate: {
    isFeatureEnabled: vi.fn(async () => false),
  },
}));

vi.mock('./features/init.js', () => ({
  getFeatureGate: vi.fn(() => mocks.mockFeatureGate),
}));

vi.mock('./logging/logger.js');

describe('WebMcpServer.registerTools with a single-session PAT (W-24892243)', () => {
  let activeToken: string | undefined;
  let tokenCounter = 0;
  let sessionLookups = 0;
  let openSessions = 0;
  let maxOpenSessions = 0;
  let originalRestApiImpl: ReturnType<
    ReturnType<typeof vi.mocked<typeof RestApi>>['getMockImplementation']
  >;

  beforeEach(() => {
    vi.stubEnv('AUTH', 'pat');
    vi.stubEnv('ADMIN_TOOLS_ENABLED', 'true');
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    activeToken = undefined;
    tokenCounter = 0;
    sessionLookups = 0;
    openSessions = 0;
    maxOpenSessions = 0;

    originalRestApiImpl = vi.mocked(RestApi).getMockImplementation();
    vi.mocked(RestApi).mockImplementation(function () {
      let token: string | undefined;
      return {
        siteId: 'site-A',
        userId: 'user-A',
        signIn: vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          token = `token-${++tokenCounter}`;
          // Single-session PAT: this sign-in invalidates whichever session was active before it.
          activeToken = token;
          maxOpenSessions = Math.max(maxOpenSessions, ++openSessions);
        }),
        signOut: vi.fn(async () => {
          openSessions--;
          if (token !== activeToken) {
            throw new Error('401002: sign-out of an invalidated session');
          }
          activeToken = undefined;
        }),
        setCredentials: vi.fn(),
        setBearerToken: vi.fn(),
        serverMethods: {
          getServerInfo: vi.fn().mockResolvedValue({ productVersion: testProductVersion }),
        },
        authenticatedServerMethods: {
          getCurrentServerSession: vi.fn(async () => {
            sessionLookups++;
            await new Promise((resolve) => setTimeout(resolve, 2));
            if (token === undefined || token !== activeToken) {
              return Err({
                type: 'unauthorized',
                message: { code: '401002', summary: 'Unauthorized', detail: 'session invalidated' },
              });
            }
            return Ok({
              site: { id: 'site-A', name: 'site', contentUrl: 'site' },
              user: {
                id: 'user-A',
                name: 'admin@example.com',
                siteRole: 'SiteAdministratorCreator',
              },
            });
          }),
        },
      };
    } as unknown as () => RestApi);
  });

  afterEach(() => {
    if (originalRestApiImpl) {
      vi.mocked(RestApi).mockImplementation(originalRestApiImpl);
    }
    vi.unstubAllEnvs();
  });

  function newServer(): WebMcpServer {
    const server = new WebMcpServer();
    server.mcpServer.registerTool = vi.fn();
    server.mcpServer.registerPrompt = vi.fn();
    return server;
  }

  const registeredToolNames = (server: WebMcpServer): string[] =>
    (server.mcpServer.registerTool as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as string,
    );

  const instructionsOf = (server: WebMcpServer): string =>
    (server.mcpServer.server as unknown as { _instructions?: string })._instructions ?? '';

  it('two concurrent registrations both register query-admin-insights', async () => {
    const servers = [newServer(), newServer()];

    await Promise.all(servers.map((server) => server.registerTools()));

    for (const server of servers) {
      expect(registeredToolNames(server)).toContain('query-admin-insights');
      expect(registeredToolNames(server)).toContain('list-users');
      expect(instructionsOf(server)).not.toContain('site role could not be determined');
    }
    // Each registration does its own role lookup, and no two PAT sessions were ever open at once.
    expect(sessionLookups).toBe(2);
    expect(maxOpenSessions).toBe(1);
  });

  it('ten concurrent registrations all keep the role-gated tools', async () => {
    const servers = Array.from({ length: 10 }, () => newServer());

    await Promise.all(servers.map((server) => server.registerTools()));

    for (const server of servers) {
      expect(registeredToolNames(server)).toContain('query-admin-insights');
      expect(instructionsOf(server)).not.toContain('site role could not be determined');
    }
    expect(sessionLookups).toBe(10);
    expect(maxOpenSessions).toBe(1);
  });
});
