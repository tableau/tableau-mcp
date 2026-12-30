import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getConfig } from './config.js';
import { ServerNotAllowedError } from './errors/mcpToolError.js';
import { log } from './logging/logger.js';
import { notifier } from './logging/notification.js';
import {
  exportedForTesting,
  getRequestErrorInterceptor,
  getRequestInterceptor,
  getResponseErrorInterceptor,
  getResponseInterceptor,
  useRestApi,
} from './restApiInstance.js';
import { RouteSafetyError } from './sdks/routeSafety/core.js';
import { RestApi } from './sdks/tableau/restApi.js';
import { WebMcpServer } from './server.web.js';
import { TableauAuthInfo } from './server/oauth/schemas.js';
import { resetServerListCacheForTests } from './serverList.js';
import { getListProjectsTool } from './tools/web/projects/listProjects.js';
import { getMockRequestHandlerExtra } from './tools/web/toolContext.mock.js';
import { Provider } from './utils/provider.js';
import { TOOL_ERROR_TYPE_META_KEY } from './utils/toolErrorMeta.js';

vi.mock('./logging/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./logging/logger.js')>();
  return { ...actual, log: vi.fn() };
});

vi.mock('./logging/notification.js', async (importOriginal) => ({
  // Partial: the tool-level test runs logAndExecute, which needs the real message builders.
  ...(await importOriginal<typeof import('./logging/notification.js')>()),
  notifier: {
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  },
  shouldNotifyWhenLevelIsAtLeast: vi.fn().mockReturnValue(true),
}));

describe('restApiInstance', () => {
  const mockHost = 'https://my-tableau-server.com';
  const mockRequestId = 'test-request-id';
  const defaultLuidGetters = { getSiteLuid: () => '', getUserLuid: () => '' };

  beforeAll(() => {
    RestApi.host = mockHost;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('SERVER', mockHost);
    vi.stubEnv('SITE_NAME', 'tc25');
    vi.stubEnv('PAT_NAME', 'sponge');
    vi.stubEnv('PAT_VALUE', 'bob');
  });

  describe('useRestApi', () => {
    it('should sign in with PAT when auth is PAT', async () => {
      vi.stubEnv('AUTH', 'pat');

      const restApi = await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: undefined,
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        callback: (restApi) => Promise.resolve(restApi),
      });

      expect(RestApi.host).toBe(mockHost);
      expect(restApi.signIn).toHaveBeenCalledWith({
        type: 'pat',
        patName: 'sponge',
        patValue: 'bob',
        siteName: 'tc25',
      });
      expect(restApi.signOut).toHaveBeenCalled();
    });

    it('signs in with the original external OAuth JWT and signs out when done', async () => {
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('OAUTH_ISSUER', 'https://idp.example.com');
      vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
      vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'true');

      const restApi = await useRestApi({
        config: getConfig(),
        server: new WebMcpServer(),
        disableLogging: true,
        tableauAuthInfo: {
          type: 'ExternalJwt',
          raw: 'idp-jwt',
          username: 'user@example.com',
          server: mockHost,
          siteName: 'tc25',
        },
        jwtScopes: [],
        signal: new AbortController().signal,
        callback: (restApi) => Promise.resolve(restApi),
      });

      expect(restApi.signIn).toHaveBeenCalledExactlyOnceWith({
        type: 'jwt',
        jwt: 'idp-jwt',
        siteName: 'tc25',
      });
      expect(restApi.setBearerToken).not.toHaveBeenCalled();
      expect(restApi.signOut).toHaveBeenCalledOnce();
    });

    describe('server list allowlist', () => {
      const idpJwt = 'eyJhbGciOiJSUzI1NiJ9.idp-payload.idp-signature';
      let dir: string;

      function stubServerList(urls: ReadonlyArray<string>): void {
        const path = join(dir, 'servers.json');
        const servers = urls.map((url, i) => ({ id: `s${i}`, url }));
        writeFileSync(path, JSON.stringify({ servers }));
        vi.stubEnv('SERVER_LIST_PATH', path);
      }

      function stubExternalJwtAuth(): void {
        vi.stubEnv('AUTH', 'oauth');
        vi.stubEnv('OAUTH_ISSUER', 'https://idp.example.com');
        vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
        vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'true');
      }

      async function signInWithExternalJwt(config: ReturnType<typeof getConfig>): Promise<RestApi> {
        return await useRestApi({
          config,
          server: new WebMcpServer(),
          disableLogging: true,
          tableauAuthInfo: {
            type: 'ExternalJwt',
            raw: idpJwt,
            username: 'user@example.com',
            server: mockHost,
            siteName: 'tc25',
          },
          jwtScopes: [],
          signal: new AbortController().signal,
          callback: (restApi) => Promise.resolve(restApi),
        });
      }

      beforeEach(() => {
        resetServerListCacheForTests();
        dir = mkdtempSync(join(tmpdir(), 'rest-api-server-list-'));
      });

      afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      it('signs in to a listed server', async () => {
        stubExternalJwtAuth();
        stubServerList([mockHost, 'https://other.example.com']);

        const restApi = await signInWithExternalJwt(getConfig());

        expect(restApi.signIn).toHaveBeenCalledExactlyOnceWith({
          type: 'jwt',
          jwt: idpJwt,
          siteName: 'tc25',
        });
      });

      it('refuses to send the JWT to a server that is not in the list', async () => {
        stubExternalJwtAuth();
        stubServerList([mockHost]);
        // SERVER can't be outside the list at startup, so swap the destination afterwards.
        const config = getConfig();
        config.server = 'https://evil.example.com';

        const error = await signInWithExternalJwt(config).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ServerNotAllowedError);
        expect((error as ServerNotAllowedError).message).toBe(
          "The Tableau server https://evil.example.com is not in this MCP server's configured server list.",
        );
        expect((error as ServerNotAllowedError).message).not.toContain(idpJwt);
        expect(vi.mocked(RestApi).mock.results.at(-1)?.value.signIn).not.toHaveBeenCalled();
      });

      it('returns a server-not-allowed tool error, without the JWT, to the MCP client', async () => {
        stubExternalJwtAuth();
        stubServerList([mockHost]);
        const config = getConfig();
        config.server = 'https://evil.example.com';

        const tool = getListProjectsTool(new WebMcpServer());
        const callback = await Provider.from(tool.callback);
        const result = await callback(
          {},
          getMockRequestHandlerExtra({
            config,
            tableauAuthInfo: {
              type: 'ExternalJwt',
              raw: idpJwt,
              username: 'user@example.com',
              server: mockHost,
              siteName: 'tc25',
            },
          }),
        );

        expect(result.isError).toBe(true);
        expect(result._meta?.[TOOL_ERROR_TYPE_META_KEY]).toBe('server-not-allowed');
        expect(JSON.stringify(result.content)).toContain(
          "The Tableau server https://evil.example.com is not in this MCP server's configured server list.",
        );
        expect(JSON.stringify(result)).not.toContain(idpJwt);
        expect(vi.mocked(RestApi).mock.results.at(-1)?.value.signIn).not.toHaveBeenCalled();
      });

      describe('per-call target', () => {
        const otherHost = 'https://other.example.com';
        const externalJwtAuthInfo: TableauAuthInfo = {
          type: 'ExternalJwt',
          raw: idpJwt,
          username: 'user@example.com',
          server: mockHost,
          siteName: 'tc25',
        };

        let originalRestApiImpl: ReturnType<
          ReturnType<typeof vi.mocked<typeof RestApi>>['getMockImplementation']
        >;

        // Every RestApi also answers server info, so a non-default target can look up its version.
        beforeEach(() => {
          originalRestApiImpl = vi.mocked(RestApi).getMockImplementation();
          const base = originalRestApiImpl as unknown as (
            this: unknown,
            ...args: ConstructorParameters<typeof RestApi>
          ) => RestApi;
          vi.mocked(RestApi).mockImplementation(function (
            this: unknown,
            ...args: ConstructorParameters<typeof RestApi>
          ) {
            const instance = base.apply(this, args) as unknown as {
              serverMethods: { getServerInfo: ReturnType<typeof vi.fn> };
            };
            instance.serverMethods.getServerInfo.mockResolvedValue({
              productVersion: { value: '2025.3.0', build: '1' },
              restApiVersion: '3.27',
            });
            return instance;
          } as unknown as () => RestApi);
        });

        afterEach(() => {
          vi.mocked(RestApi).mockImplementation(originalRestApiImpl!);
        });

        function callWithTarget(
          target: { server: string; siteName: string },
          overrides: Partial<Parameters<typeof useRestApi>[0]> = {},
        ): Promise<RestApi> {
          return useRestApi({
            config: getConfig(),
            server: new WebMcpServer(),
            disableLogging: true,
            tableauAuthInfo: externalJwtAuthInfo,
            jwtScopes: [],
            signal: new AbortController().signal,
            callback: (restApi) => Promise.resolve(restApi),
            target,
            ...overrides,
          } as Parameters<typeof useRestApi>[0]) as Promise<RestApi>;
        }

        // The options each RestApi was constructed with, in order.
        const constructedWith = (): Array<{ host?: string; version?: string }> =>
          vi.mocked(RestApi).mock.calls.map(([options]) => options);

        it("signs in to another listed server with that server's host, version and site", async () => {
          stubExternalJwtAuth();
          stubServerList([mockHost, otherHost]);

          const restApi = await callWithTarget({ server: otherHost, siteName: 'finance' });

          expect(constructedWith().at(-1)).toMatchObject({ host: otherHost, version: '3.27' });
          expect(restApi.signIn).toHaveBeenCalledExactlyOnceWith({
            type: 'jwt',
            jwt: idpJwt,
            siteName: 'finance',
          });
          expect(restApi.signOut).toHaveBeenCalledOnce();
        });

        it('uses the default host and version, with no server info request, for SERVER', async () => {
          stubExternalJwtAuth();
          stubServerList([mockHost, otherHost]);

          const restApi = await callWithTarget({
            server: 'HTTPS://My-Tableau-Server.com/',
            siteName: '',
          });

          expect(constructedWith()).toHaveLength(1);
          expect(constructedWith()[0]).toMatchObject({ host: undefined, version: undefined });
          expect(restApi.signIn).toHaveBeenCalledExactlyOnceWith({
            type: 'jwt',
            jwt: idpJwt,
            siteName: '',
          });
        });

        it('allows another site on SERVER when there is no server list', async () => {
          stubExternalJwtAuth();

          const restApi = await callWithTarget({ server: mockHost, siteName: 'finance' });

          expect(restApi.signIn).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ siteName: 'finance' }),
          );
        });

        it.each([
          ['an unlisted server', [mockHost], 'https://evil.example.com'],
          ['any server but SERVER when there is no list', undefined, otherHost],
        ])(
          'refuses %s before sending any request',
          async (_name, list: string[] | undefined, server) => {
            stubExternalJwtAuth();
            if (list) {
              stubServerList(list);
            }

            const error = await callWithTarget({ server, siteName: 'tc25' }).catch(
              (e: unknown) => e,
            );

            expect(error).toBeInstanceOf(ServerNotAllowedError);
            // No RestApi at all: neither a server info request nor a sign-in.
            expect(RestApi).not.toHaveBeenCalled();
          },
        );

        it.each([
          ['PAT', { AUTH: 'pat' }, undefined],
          [
            'Direct Trust',
            {
              AUTH: 'direct-trust',
              JWT_SUB_CLAIM: 'test-jwt-sub-claim',
              CONNECTED_APP_CLIENT_ID: 'test-client-id',
              CONNECTED_APP_SECRET_ID: 'test-secret-id',
              CONNECTED_APP_SECRET_VALUE: 'test-secret-value',
            },
            undefined,
          ],
          [
            'Passthrough',
            { AUTH: 'pat' },
            {
              type: 'Passthrough',
              username: 'test-user',
              userId: 'user-luid-123',
              server: mockHost,
              siteId: 'site-luid',
              siteName: 'tc25',
              raw: 'abc123|xyz789|site-luid',
            },
          ],
          [
            'a reused Bearer token',
            {
              AUTH: 'oauth',
              OAUTH_ISSUER: 'https://idp.example.com',
              OAUTH_EMBEDDED_AUTHZ_SERVER: 'false',
              OAUTH_EXTERNAL_DISCOVERY: 'true',
            },
            {
              type: 'Bearer',
              username: 'test-user',
              server: mockHost,
              siteId: 'site-luid',
              siteName: 'tc25',
              raw: 'abc123|xyz789|site-luid',
            },
          ],
        ])(
          'refuses a target under %s auth',
          async (_name, env: Record<string, string>, tableauAuthInfo) => {
            for (const [key, value] of Object.entries(env)) {
              vi.stubEnv(key, value);
            }

            const error = await callWithTarget(
              { server: mockHost, siteName: 'finance' },
              { tableauAuthInfo: tableauAuthInfo as TableauAuthInfo | undefined },
            ).catch((e: unknown) => e);

            expect((error as Error).message).toBe(
              'Choosing a Tableau server or site requires external JWT authentication.',
            );
            expect(RestApi).not.toHaveBeenCalled();
          },
        );

        it('refuses a target on a nested PAT call that would reuse the outer session', async () => {
          vi.stubEnv('AUTH', 'pat');

          const nested = await useRestApi({
            config: getConfig(),
            requestId: mockRequestId,
            server: new WebMcpServer(),
            tableauAuthInfo: undefined,
            jwtScopes: [],
            signal: new AbortController().signal,
            ...defaultLuidGetters,
            callback: () =>
              callWithTarget(
                { server: mockHost, siteName: 'finance' },
                { tableauAuthInfo: undefined },
              ).catch((e: unknown) => e),
          });

          expect((nested as Error).message).toBe(
            'Choosing a Tableau server or site requires external JWT authentication.',
          );
          // Only the outer call signed in.
          expect(RestApi).toHaveBeenCalledOnce();
        });

        it('returns the sign-in error for the target and does not fall back', async () => {
          stubExternalJwtAuth();
          stubServerList([mockHost, otherHost]);
          const signInError = new Error('401001: Signin Error');
          const base = vi.mocked(RestApi).getMockImplementation() as unknown as (
            this: unknown,
            ...args: ConstructorParameters<typeof RestApi>
          ) => RestApi;
          vi.mocked(RestApi).mockImplementation(function (
            this: unknown,
            ...args: ConstructorParameters<typeof RestApi>
          ) {
            const instance = base.apply(this, args);
            vi.mocked(instance.signIn).mockRejectedValue(signInError);
            return instance;
          } as unknown as () => RestApi);

          const error = await callWithTarget({ server: otherHost, siteName: 'finance' }).catch(
            (e: unknown) => e,
          );

          expect(error).toBe(signInError);
          const signIns = vi
            .mocked(RestApi)
            .mock.results.flatMap(({ value }) => vi.mocked(value.signIn).mock.calls);
          expect(signIns).toEqual([[expect.objectContaining({ siteName: 'finance' })]]);
        });

        it('keeps concurrent calls to different targets on separate instances', async () => {
          stubExternalJwtAuth();
          stubServerList([mockHost, otherHost]);

          const [other, home] = await Promise.all([
            callWithTarget({ server: otherHost, siteName: 'finance' }),
            callWithTarget({ server: mockHost, siteName: 'sales' }),
          ]);

          expect(other).not.toBe(home);
          expect(other.signIn).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ siteName: 'finance' }),
          );
          expect(home.signIn).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ siteName: 'sales' }),
          );
          const signInHosts = vi
            .mocked(RestApi)
            .mock.calls.filter((_call, i) =>
              [other, home].includes(vi.mocked(RestApi).mock.results[i].value),
            )
            .map(([options]) => options.host);
          expect(signInHosts.sort()).toEqual([otherHost, undefined].sort());
        });
      });

      it.each([
        [
          'pat',
          { AUTH: 'pat' },
          { type: 'pat', siteName: 'tc25', patName: 'sponge', patValue: 'bob' },
        ],
        [
          'direct-trust',
          {
            AUTH: 'direct-trust',
            JWT_SUB_CLAIM: 'test-jwt-sub-claim',
            CONNECTED_APP_CLIENT_ID: 'test-client-id',
            CONNECTED_APP_SECRET_ID: 'test-secret-id',
            CONNECTED_APP_SECRET_VALUE: 'test-secret-value',
          },
          { type: 'direct-trust', username: 'test-jwt-sub-claim' },
        ],
      ])(
        'does not apply to %s sign-in',
        async (_name, env: Record<string, string>, expectedSignIn) => {
          for (const [key, value] of Object.entries(env)) {
            vi.stubEnv(key, value);
          }
          const config = getConfig();
          // Even a destination no list would allow keeps working for non-JWT auth.
          config.server = 'https://elsewhere.example.com';
          config.serverList = { servers: [{ id: 'prod', url: mockHost }] };

          const restApi = await useRestApi({
            config,
            requestId: mockRequestId,
            server: new WebMcpServer(),
            tableauAuthInfo: undefined,
            jwtScopes: [],
            signal: new AbortController().signal,
            ...defaultLuidGetters,
            callback: (restApi) => Promise.resolve(restApi),
          });

          expect(restApi.signIn).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining(expectedSignIn),
          );
        },
      );
    });

    it('should sign in with Direct Trust when auth is Direct Trust', async () => {
      vi.stubEnv('AUTH', 'direct-trust');
      vi.stubEnv('JWT_SUB_CLAIM', 'test-jwt-sub-claim');
      vi.stubEnv('CONNECTED_APP_CLIENT_ID', 'test-client-id');
      vi.stubEnv('CONNECTED_APP_SECRET_ID', 'test-secret-id');
      vi.stubEnv('CONNECTED_APP_SECRET_VALUE', 'test-secret-value');

      const restApi = await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: undefined,
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        callback: (restApi) => Promise.resolve(restApi),
      });

      expect(RestApi.host).toBe(mockHost);
      expect(restApi.signIn).toHaveBeenCalledWith({
        type: 'direct-trust',
        siteName: 'tc25',
        username: 'test-jwt-sub-claim',
        clientId: 'test-client-id',
        secretId: 'test-secret-id',
        secretValue: 'test-secret-value',
        scopes: new Set(),
        additionalPayload: {},
      });
      expect(restApi.signOut).toHaveBeenCalled();
    });

    it('should sign in with UAT when auth is UAT', async () => {
      vi.stubEnv('AUTH', 'uat');
      vi.stubEnv('UAT_TENANT_ID', 'test-tenant-id');
      vi.stubEnv('UAT_ISSUER', 'test-issuer');
      vi.stubEnv('UAT_USERNAME_CLAIM', 'test-username-claim');
      vi.stubEnv('UAT_USERNAME_CLAIM_NAME', 'test-username-claim-name');
      vi.stubEnv('UAT_PRIVATE_KEY', 'test-private-key');
      vi.stubEnv('UAT_KEY_ID', 'test-key-id');

      const restApi = await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: undefined,
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        callback: (restApi) => Promise.resolve(restApi),
      });

      expect(RestApi.host).toBe(mockHost);
      expect(restApi.signIn).toHaveBeenCalledWith({
        type: 'uat',
        siteName: 'tc25',
        username: 'test-username-claim',
        tenantId: 'test-tenant-id',
        issuer: 'test-issuer',
        usernameClaimName: 'test-username-claim-name',
        privateKey: 'test-private-key',
        keyId: 'test-key-id',
        scopes: new Set(),
        additionalPayload: {},
      });
      expect(restApi.signOut).toHaveBeenCalled();
    });

    describe('UAT exchange site binding (Viewer on Site A / Admin on Site B)', () => {
      const outerToken = (siteId: string) =>
        ({
          type: 'X-Tableau-Auth',
          username: 'viewer-a@example.com',
          server: mockHost,
          siteName: 'tc25',
          siteId,
        }) as const;

      beforeEach(() => {
        vi.stubEnv('AUTH', 'uat');
        vi.stubEnv('UAT_TENANT_ID', 'test-tenant-id');
        vi.stubEnv('UAT_ISSUER', 'test-issuer');
        vi.stubEnv('UAT_USERNAME_CLAIM', '{OAUTH_USERNAME}');
        vi.stubEnv('UAT_USERNAME_CLAIM_NAME', 'sub');
        vi.stubEnv('UAT_PRIVATE_KEY', 'test-private-key');
        vi.stubEnv('UAT_KEY_ID', 'test-key-id');
      });

      function mockSignedInSite(
        siteId: string,
        signOut = vi.fn().mockResolvedValue(undefined),
      ): typeof signOut {
        vi.mocked(RestApi).mockImplementationOnce(function () {
          return {
            signIn: vi.fn().mockResolvedValue(undefined),
            signOut,
            siteId,
            userId: 'admin-b-luid',
          } as unknown as RestApi;
        });
        return signOut;
      }

      it('refuses the RestApi instance when the signed-in site differs from the outer token site', async () => {
        const signOut = mockSignedInSite('luid-site-b');
        const callback = vi.fn();

        await expect(
          useRestApi({
            config: getConfig(),
            requestId: mockRequestId,
            server: new WebMcpServer(),
            tableauAuthInfo: outerToken('luid-site-a'),
            jwtScopes: [],
            signal: new AbortController().signal,
            ...defaultLuidGetters,
            callback,
          }),
        ).rejects.toThrow(/Site binding violation/);

        expect(callback).not.toHaveBeenCalled();
        expect(signOut).toHaveBeenCalled();
      });

      it('returns the RestApi instance when the signed-in site matches the outer token site', async () => {
        mockSignedInSite('luid-site-b');
        const callback = vi.fn().mockResolvedValue('ok');

        await expect(
          useRestApi({
            config: getConfig(),
            requestId: mockRequestId,
            server: new WebMcpServer(),
            tableauAuthInfo: outerToken('luid-site-b'),
            jwtScopes: [],
            signal: new AbortController().signal,
            ...defaultLuidGetters,
            callback,
          }),
        ).resolves.toBe('ok');
      });
    });

    it('should set bearer token when auth is OAuth with Bearer token', async () => {
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('OAUTH_ISSUER', 'http://127.0.0.1:3927');
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY', 'test-private-key');
      // Advertise API scopes so the embedded mint is satisfiable under the default enforce +
      // site-settings-on posture; otherwise Config refuses to start. Irrelevant to token handling.
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');

      const restApi = await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: {
          type: 'Bearer',
          username: 'test-user',
          server: 'https://my-tableau-server.com',
          siteId: 'site-luid',
          siteName: 'test-site',
          raw: 'abc123|xyz789|site-luid',
        },
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        callback: (restApi) => Promise.resolve(restApi),
      });

      expect(RestApi.host).toBe(mockHost);
      expect(restApi.setBearerToken).toHaveBeenCalledWith('abc123|xyz789|site-luid');
      expect(restApi.signIn).not.toHaveBeenCalled();
      expect(restApi.signOut).not.toHaveBeenCalled();
    });

    it('should set credentials when auth is OAuth with X-Tableau-Auth token', async () => {
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('OAUTH_ISSUER', 'http://127.0.0.1:3927');
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY', 'test-private-key');
      // Advertise API scopes so the embedded mint is satisfiable under the default enforce +
      // site-settings-on posture; otherwise Config refuses to start. Irrelevant to token handling.
      vi.stubEnv('ADVERTISE_API_SCOPES', 'true');

      const restApi = await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: {
          type: 'X-Tableau-Auth',
          username: 'test-user',
          userId: 'user-luid-123',
          server: 'https://my-tableau-server.com',
          siteName: 'test-site',
          accessToken: 'abc123|xyz789|site-luid',
          refreshToken: 'refresh-token-123',
        },
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        callback: (restApi) => Promise.resolve(restApi),
      });

      expect(RestApi.host).toBe(mockHost);
      expect(restApi.setCredentials).toHaveBeenCalledWith(
        'abc123|xyz789|site-luid',
        'user-luid-123',
      );
      expect(restApi.signIn).not.toHaveBeenCalled();
      expect(restApi.signOut).not.toHaveBeenCalled();
    });

    // W-23202034: a sign-out failure during teardown must not mask the callback's real result or
    // error. A throw in the `finally` sign-out would otherwise replace whatever the callback
    // returned/threw — e.g. a 404 from a missing resource surfacing to the caller as the sign-out's
    // 401. Sign-out is best-effort cleanup; its failure is swallowed and logged.
    it('should not let a sign-out failure mask the callback error', async () => {
      vi.stubEnv('AUTH', 'pat');

      const callbackError = new Error('Request failed with status code 404');

      await expect(
        useRestApi({
          config: getConfig(),
          requestId: mockRequestId,
          server: new WebMcpServer(),
          tableauAuthInfo: undefined,
          jwtScopes: [],
          signal: new AbortController().signal,
          ...defaultLuidGetters,
          callback: (restApi) => {
            // Simulate the ephemeral session being torn down: sign-out now rejects (e.g. 401).
            vi.mocked(restApi.signOut).mockRejectedValueOnce(
              new Error('Request failed with status code 401'),
            );
            // The real failure the caller cares about.
            return Promise.reject(callbackError);
          },
        }),
        // The caller must see the callback's 404, NOT the sign-out's 401.
      ).rejects.toBe(callbackError);
    });

    it('should not let a sign-out failure mask a successful callback result', async () => {
      vi.stubEnv('AUTH', 'pat');

      const result = await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: undefined,
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        callback: (restApi) => {
          vi.mocked(restApi.signOut).mockRejectedValueOnce(
            new Error('Request failed with status code 401'),
          );
          return Promise.resolve('ok');
        },
      });

      // A best-effort sign-out failure is swallowed; the successful result still reaches the caller.
      expect(result).toBe('ok');
    });

    it('should set credentials when using Passthrough auth', async () => {
      vi.stubEnv('AUTH', 'pat');

      const restApi = await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: {
          type: 'Passthrough',
          username: 'test-user',
          userId: 'user-luid-123',
          server: 'https://my-tableau-server.com',
          siteId: 'site-luid',
          siteName: 'test-site',
          raw: 'abc123|xyz789|site-luid',
        },
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        callback: (restApi: RestApi) => Promise.resolve(restApi),
      });

      expect(restApi.setCredentials).toHaveBeenCalledWith(
        'abc123|xyz789|site-luid',
        'user-luid-123',
      );

      expect(restApi.signIn).not.toHaveBeenCalled();
      expect(restApi.signOut).not.toHaveBeenCalled();
    });

    // A Tableau PAT allows ONE active session: signing in again invalidates the previous token
    // (W-24892243). These tests model that with a fake RestApi whose sign-in revokes the prior token.
    describe('PAT session serialization', () => {
      type FakeSession = { token: string; active: () => boolean };
      let activeToken: string | undefined;
      let tokenCounter = 0;
      let concurrentSessions = 0;
      let maxConcurrentSessions = 0;
      let signOutCalls = 0;

      let originalRestApiImpl: ReturnType<
        ReturnType<typeof vi.mocked<typeof RestApi>>['getMockImplementation']
      >;

      afterEach(() => {
        if (originalRestApiImpl) {
          vi.mocked(RestApi).mockImplementation(originalRestApiImpl);
        }
      });

      beforeEach(() => {
        originalRestApiImpl = vi.mocked(RestApi).getMockImplementation();
        activeToken = undefined;
        tokenCounter = 0;
        concurrentSessions = 0;
        maxConcurrentSessions = 0;
        signOutCalls = 0;
        vi.mocked(RestApi).mockImplementation(function () {
          let token: string | undefined;
          return {
            signIn: vi.fn(async () => {
              await new Promise((resolve) => setTimeout(resolve, 1));
              token = `token-${++tokenCounter}`;
              activeToken = token;
              concurrentSessions++;
              maxConcurrentSessions = Math.max(maxConcurrentSessions, concurrentSessions);
            }),
            signOut: vi.fn(async () => {
              signOutCalls++;
              concurrentSessions--;
              if (token !== activeToken) {
                throw new Error('401 sign-out: session was invalidated');
              }
              activeToken = undefined;
            }),
            setCredentials: vi.fn(),
            setBearerToken: vi.fn(),
            get session(): FakeSession {
              const mine = token;
              return {
                token: mine ?? '',
                active: () => mine !== undefined && mine === activeToken,
              };
            },
          };
        } as unknown as () => RestApi);
      });

      function callPat(
        callback: (restApi: RestApi) => Promise<unknown>,
        auth: string = 'pat',
        signal: AbortSignal = new AbortController().signal,
      ): Promise<unknown> {
        vi.stubEnv('AUTH', auth);
        return useRestApi({
          config: getConfig(),
          requestId: mockRequestId,
          server: new WebMcpServer(),
          tableauAuthInfo: undefined,
          jwtScopes: [],
          signal,
          ...defaultLuidGetters,
          callback,
        });
      }

      // A callback that, like GET /sessions/current, fails with 401 if its session was replaced.
      const sessionCall = async (restApi: RestApi): Promise<string> => {
        const { session } = restApi as unknown as { session: FakeSession };
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (!session.active()) {
          throw new Error('401002: session invalidated');
        }
        return session.token;
      };

      // Barrier: each callback waits until `count` callers are inside their sessions at once. Under a
      // shared lock the second caller could never sign in while the first holds, so this would hang.
      function concurrentBarrier(count: number): () => Promise<void> {
        let arrived = 0;
        let open!: () => void;
        const opened = new Promise<void>((resolve) => (open = resolve));
        return async () => {
          if (++arrived === count) {
            open();
          }
          await opened;
        };
      }

      it('two concurrent calls on the same PAT both succeed and never overlap', async () => {
        const results = await Promise.all([callPat(sessionCall), callPat(sessionCall)]);

        expect(results).toEqual(['token-1', 'token-2']);
        expect(maxConcurrentSessions).toBe(1);
        expect(log).not.toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining('Failed to sign out') }),
          expect.anything(),
        );
        expect(exportedForTesting.getPatSessionLockCount()).toBe(0);
      });

      it('ten concurrent calls on the same PAT all succeed, one session at a time', async () => {
        const results = await Promise.all(Array.from({ length: 10 }, () => callPat(sessionCall)));
        expect(new Set(results).size).toBe(10);
        expect(maxConcurrentSessions).toBe(1);
        expect(signOutCalls).toBe(10);
        expect(exportedForTesting.getPatSessionLockCount()).toBe(0);
      });

      it('signs out and releases the PAT lock when a callback throws', async () => {
        await expect(
          callPat(async () => {
            throw new Error('tool failed');
          }),
        ).rejects.toThrow('tool failed');
        expect(signOutCalls).toBe(1);
        expect(exportedForTesting.getPatSessionLockCount()).toBe(0);

        await expect(callPat(sessionCall)).resolves.toBe('token-2');
      });

      it('does not deadlock on a nested call on the same PAT', async () => {
        const result = await callPat(async () => await callPat(async () => 'nested'));
        expect(result).toBe('nested');
      });

      it('reuses the outer PAT session for a nested call, so the outer session stays valid', async () => {
        const result = await callPat(async (outer) => {
          const nested = await callPat(async (inner) => {
            expect(inner).toBe(outer);
            return await sessionCall(inner);
          });
          // A nested sign-in would have replaced the outer session and made this 401.
          const after = await sessionCall(outer);
          return [nested, after];
        });

        expect(result).toEqual(['token-1', 'token-1']);
        expect(tokenCounter).toBe(1);
        expect(signOutCalls).toBe(1);
        expect(log).not.toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining('Failed to sign out') }),
          expect.anything(),
        );
        expect(exportedForTesting.getPatSessionLockCount()).toBe(0);
      });

      it('reuses the outer PAT session across sequential and deeper nested calls', async () => {
        const result = await callPat(async (outer) => {
          const first = await callPat(sessionCall);
          const second = await callPat(async () => await callPat(sessionCall));
          return [first, second, await sessionCall(outer)];
        });

        expect(result).toEqual(['token-1', 'token-1', 'token-1']);
        expect(tokenCounter).toBe(1);
        expect(signOutCalls).toBe(1);
      });

      it('propagates a nested callback error without signing out the outer session', async () => {
        const result = await callPat(async (outer) => {
          await expect(
            callPat(async () => {
              throw new Error('nested failed');
            }),
          ).rejects.toThrow('nested failed');
          expect(signOutCalls).toBe(0);
          return await sessionCall(outer);
        });

        expect(result).toBe('token-1');
        expect(signOutCalls).toBe(1);
      });

      it('rejects a nested call whose request is already cancelled, without running it', async () => {
        const controller = new AbortController();
        controller.abort(new Error('request cancelled'));
        const nestedCallback = vi.fn();

        const result = await callPat(async (outer) => {
          await expect(callPat(nestedCallback, 'pat', controller.signal)).rejects.toThrow(
            'request cancelled',
          );
          return await sessionCall(outer);
        });

        expect(nestedCallback).not.toHaveBeenCalled();
        expect(result).toBe('token-1');
        expect(signOutCalls).toBe(1);
      });

      it('signs in afresh for work that escaped a finished outer call', async () => {
        let escaped!: () => Promise<unknown>;
        await callPat(async () => {
          escaped = () => callPat(sessionCall);
        });
        expect(signOutCalls).toBe(1);

        // The outer session is signed out, so this must not reuse it.
        await expect(escaped()).resolves.toBe('token-2');
        expect(tokenCounter).toBe(2);
        expect(signOutCalls).toBe(2);
      });

      it('does not share a PAT session between concurrent top-level calls', async () => {
        const results = await Promise.all([callPat(sessionCall), callPat(sessionCall)]);
        expect(results).toEqual(['token-1', 'token-2']);
        expect(signOutCalls).toBe(2);
      });

      it('still signs in a nested direct-trust call (non-PAT paths unchanged)', async () => {
        vi.stubEnv('JWT_SUB_CLAIM', 'test-jwt-sub-claim');
        vi.stubEnv('CONNECTED_APP_CLIENT_ID', 'test-client-id');
        vi.stubEnv('CONNECTED_APP_SECRET_ID', 'test-secret-id');
        vi.stubEnv('CONNECTED_APP_SECRET_VALUE', 'test-secret-value');

        await callPat(
          async (outer) =>
            await callPat(async (inner) => expect(inner).not.toBe(outer), 'direct-trust'),
          'direct-trust',
        );
        expect(tokenCounter).toBe(2);
        expect(signOutCalls).toBe(2);
      });

      it('rejects a queued call whose request is cancelled, without signing it in', async () => {
        let releaseFirst!: () => void;
        const first = callPat(() => new Promise<void>((resolve) => (releaseFirst = resolve)));
        const controller = new AbortController();
        const queued = callPat(sessionCall, 'pat', controller.signal);

        controller.abort(new Error('request cancelled'));
        await expect(queued).rejects.toThrow('request cancelled');
        await vi.waitFor(() => expect(releaseFirst).toBeDefined());
        releaseFirst();
        await first;
        expect(tokenCounter).toBe(1);
        // The cancelled call's queue entry is dropped once everyone ahead of it has settled.
        await vi.waitFor(() => expect(exportedForTesting.getPatSessionLockCount()).toBe(0));
      });

      it('keeps the PAT session exclusive when the last queued call is cancelled and another arrives', async () => {
        let releaseFirst!: () => void;
        const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
        const first = callPat(async (restApi) => {
          await firstHeld;
          return await sessionCall(restApi);
        });
        const controller = new AbortController();
        const cancelled = callPat(sessionCall, 'pat', controller.signal);
        controller.abort(new Error('request cancelled'));
        await expect(cancelled).rejects.toThrow('request cancelled');

        // Arrives while the cancelled call was the queue tail: it must still wait for `first`.
        const third = callPat(sessionCall);
        await vi.waitFor(() => expect(concurrentSessions).toBe(1));
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(tokenCounter).toBe(1);

        releaseFirst();
        await expect(Promise.all([first, third])).resolves.toEqual(['token-1', 'token-2']);
        expect(maxConcurrentSessions).toBe(1);
        await vi.waitFor(() => expect(exportedForTesting.getPatSessionLockCount()).toBe(0));
      });

      it('does not serialize calls on different PATs', async () => {
        const holdUntilBothSignedIn = concurrentBarrier(2);
        vi.stubEnv('AUTH', 'pat');
        const configA = getConfig();
        vi.stubEnv('PAT_NAME', 'patrick');
        const configB = getConfig();

        await Promise.all(
          [configA, configB].map((config) =>
            useRestApi({
              config,
              requestId: mockRequestId,
              server: new WebMcpServer(),
              tableauAuthInfo: undefined,
              jwtScopes: [],
              signal: new AbortController().signal,
              ...defaultLuidGetters,
              callback: holdUntilBothSignedIn,
            }),
          ),
        );
        expect(maxConcurrentSessions).toBe(2);
      });

      it('does not serialize direct-trust sign-ins (not single-session)', async () => {
        vi.stubEnv('JWT_SUB_CLAIM', 'test-jwt-sub-claim');
        vi.stubEnv('CONNECTED_APP_CLIENT_ID', 'test-client-id');
        vi.stubEnv('CONNECTED_APP_SECRET_ID', 'test-secret-id');
        vi.stubEnv('CONNECTED_APP_SECRET_VALUE', 'test-secret-value');

        const holdUntilBothSignedIn = concurrentBarrier(2);
        await Promise.all([
          callPat(holdUntilBothSignedIn, 'direct-trust'),
          callPat(holdUntilBothSignedIn, 'direct-trust'),
        ]);
        expect(maxConcurrentSessions).toBe(2);
        expect(exportedForTesting.getPatSessionLockCount()).toBe(0);
      });
    });

    describe('PAT session lock key', () => {
      const { getPatSessionLockKey } = exportedForTesting;
      const server = new WebMcpServer();
      const passthrough: TableauAuthInfo = {
        type: 'Passthrough',
        username: 'test-user',
        userId: 'user-luid-123',
        server: 'https://my-tableau-server.com',
        siteId: 'site-luid',
        siteName: 'test-site',
        raw: 'abc123|xyz789|site-luid',
      };

      function keyFor(
        env: Record<string, string>,
        tableauAuthInfo?: TableauAuthInfo,
      ): string | undefined {
        for (const [name, value] of Object.entries(env)) {
          vi.stubEnv(name, value);
        }
        return getPatSessionLockKey({
          config: getConfig(),
          server,
          tableauAuthInfo,
          signal: new AbortController().signal,
          disableLogging: true,
        });
      }

      it('is keyed by server, site and PAT name', () => {
        const base = keyFor({ AUTH: 'pat' });
        expect(base).toBe(JSON.stringify([mockHost, 'tc25', 'sponge']));
        expect(keyFor({ AUTH: 'pat', PAT_NAME: 'patrick' })).not.toBe(base);
        expect(keyFor({ AUTH: 'pat', PAT_NAME: 'sponge', SITE_NAME: 'other-site' })).not.toBe(base);
        expect(
          keyFor({ AUTH: 'pat', SITE_NAME: 'tc25', SERVER: 'https://other-server.com' }),
        ).not.toBe(base);
      });

      it('falls back to the auth info server, then to an empty server, when SERVER is unset', () => {
        vi.stubEnv('AUTH', 'pat');
        const config = { ...getConfig(), server: '' };
        const bearer = { type: 'Bearer', server: 'https://from-token.com' } as TableauAuthInfo;
        const args = {
          server,
          signal: new AbortController().signal,
          disableLogging: true as const,
        };

        expect(getPatSessionLockKey({ ...args, config, tableauAuthInfo: bearer })).toBe(
          JSON.stringify(['https://from-token.com', 'tc25', 'sponge']),
        );
        expect(getPatSessionLockKey({ ...args, config, tableauAuthInfo: undefined })).toBe(
          JSON.stringify(['', 'tc25', 'sponge']),
        );
      });

      it('never contains the PAT secret', () => {
        const key = keyFor({ AUTH: 'pat', PAT_VALUE: 'super-secret-pat-value' });
        expect(key).toBeDefined();
        expect(key).not.toContain('super-secret-pat-value');
      });

      it('is undefined for Passthrough auth under AUTH=pat (no sign-in happens)', () => {
        expect(keyFor({ AUTH: 'pat' }, passthrough)).toBeUndefined();
      });

      it('is undefined for auth modes that do not sign in with a PAT', () => {
        vi.stubEnv('AUTH', 'pat');
        const oauthConfig = { ...getConfig(), auth: 'oauth' as const };
        expect(
          getPatSessionLockKey({
            config: oauthConfig,
            server,
            tableauAuthInfo: undefined,
            signal: new AbortController().signal,
            disableLogging: true,
          }),
        ).toBeUndefined();
        expect(
          keyFor({
            AUTH: 'direct-trust',
            JWT_SUB_CLAIM: 'test-jwt-sub-claim',
            CONNECTED_APP_CLIENT_ID: 'test-client-id',
            CONNECTED_APP_SECRET_ID: 'test-secret-id',
            CONNECTED_APP_SECRET_VALUE: 'test-secret-value',
          }),
        ).toBeUndefined();
        expect(
          getPatSessionLockKey({
            config: { ...getConfig(), auth: 'uat' as const },
            server,
            tableauAuthInfo: undefined,
            signal: new AbortController().signal,
            disableLogging: true,
          }),
        ).toBeUndefined();
      });
    });
  });

  describe('Request Interceptor', () => {
    it('should add User-Agent header and log request', () => {
      const server = new WebMcpServer();
      const interceptor = getRequestInterceptor(server, mockRequestId);
      const mockRequest = {
        headers: {} as Record<string, string>,
        method: 'GET',
        url: '/api/test',
        baseUrl: mockHost,
      };

      interceptor(mockRequest);

      expect(mockRequest.headers['User-Agent']).toBe(server.userAgent);
      expect(notifier.info).toHaveBeenCalledWith(
        server.mcpServer,
        expect.objectContaining({
          type: 'request',
          requestId: mockRequestId,
          method: 'GET',
          url: expect.any(String),
        }),
        expect.objectContaining({
          notifier: 'rest-api',
          requestId: mockRequestId,
        }),
      );
    });
  });

  describe('Response Interceptor', () => {
    it('should log response', () => {
      const server = new WebMcpServer();
      const interceptor = getResponseInterceptor(server, mockRequestId);
      const mockResponse = {
        status: 200,
        url: '/api/test',
        baseUrl: mockHost,
        params: {},
        headers: {},
        data: {},
      };

      const result = interceptor(mockResponse);

      expect(result).toBe(mockResponse);
      expect(notifier.info).toHaveBeenCalledWith(
        server.mcpServer,
        expect.objectContaining({
          type: 'response',
          requestId: mockRequestId,
          status: 200,
          url: expect.any(String),
        }),
        expect.objectContaining({
          notifier: 'rest-api',
          requestId: mockRequestId,
        }),
      );
    });
  });

  describe('Error Handling', () => {
    it('should handle request errors', () => {
      const server = new WebMcpServer();
      const errorInterceptor = getRequestErrorInterceptor(server, mockRequestId);
      const mockError = {
        request: {
          method: 'GET',
          url: '/api/test',
          baseUrl: mockHost,
          headers: {},
        },
      };

      errorInterceptor(mockError, mockHost);

      expect(notifier.error).toHaveBeenCalledWith(
        server.mcpServer,
        `Request ${mockRequestId} failed with error: ${JSON.stringify(mockError)}`,
        expect.objectContaining({
          notifier: 'rest-api',
          requestId: mockRequestId,
        }),
      );
    });

    it('should handle AxiosError request errors', () => {
      const server = new WebMcpServer();
      const errorInterceptor = getRequestErrorInterceptor(server, mockRequestId);
      const mockError = {
        isAxiosError: true,
        request: {
          method: 'GET',
          url: '/api/test',
          baseUrl: mockHost,
          headers: {},
        },
      };

      errorInterceptor(mockError, mockHost);

      expect(notifier.info).toHaveBeenCalled();

      expect(notifier.info).toHaveBeenCalledWith(
        server.mcpServer,
        expect.objectContaining({
          type: 'request',
          requestId: mockRequestId,
          method: 'GET',
          url: expect.any(String),
        }),
        expect.objectContaining({
          notifier: 'rest-api',
          requestId: mockRequestId,
        }),
      );
    });

    it('should handle response errors', () => {
      const server = new WebMcpServer();
      const errorInterceptor = getResponseErrorInterceptor(server, mockRequestId);
      const mockError = {
        response: {
          status: 500,
          url: '/api/test',
          baseUrl: mockHost,
          headers: {},
          data: {},
        },
      };

      errorInterceptor(mockError, mockHost);

      expect(notifier.error).toHaveBeenCalledWith(
        server.mcpServer,
        `Response from request ${mockRequestId} failed with error: ${JSON.stringify(mockError)}`,
        expect.objectContaining({
          notifier: 'rest-api',
          requestId: mockRequestId,
        }),
      );
    });

    it.each([
      ['request', getRequestErrorInterceptor],
      ['response', getResponseErrorInterceptor],
    ])(
      'logs a RouteSafetyError from the %s error interceptor as a warning, without notifying',
      (_kind, getInterceptor) => {
        const server = new WebMcpServer();
        const errorInterceptor = getInterceptor(server, mockRequestId);
        const error = new RouteSafetyError(
          "Path parameter 'viewId' must be a Tableau LUID (UUID format)",
        );

        errorInterceptor(error, mockHost);

        expect(notifier.error).not.toHaveBeenCalled();
        expect(notifier.info).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledTimes(1);
        expect(log).toHaveBeenCalledWith(
          expect.objectContaining({ level: 'warning', logger: 'rest-api' }),
          undefined,
        );
        expect(vi.mocked(log).mock.calls[0][0]).not.toHaveProperty('data');
      },
    );

    it('rejects an unsafe raw URL before the RestApi request interceptor logs it', async () => {
      const { RestApi: ActualRestApi } = await vi.importActual<
        typeof import('./sdks/tableau/restApi.js')
      >('./sdks/tableau/restApi.js');
      ActualRestApi.host = mockHost;
      const server = new WebMcpServer();
      const restApi = new ActualRestApi({
        maxRequestTimeoutMs: 1000,
        requestInterceptor: [
          getRequestInterceptor(server, mockRequestId),
          getRequestErrorInterceptor(server, mockRequestId),
        ],
        responseInterceptor: [
          getResponseInterceptor(server, mockRequestId),
          getResponseErrorInterceptor(server, mockRequestId),
        ],
      });
      // @ts-expect-error - setting private credentials instead of signing in
      restApi._creds = { type: 'Bearer', token: 'test-token' };
      // @ts-expect-error - reaching the protected Zodios client to issue a raw request
      const axios = restApi.viewsMethods._apiClient.axios;
      const adapter = vi.fn();
      axios.defaults.adapter = adapter;

      await expect(axios.get('/x/%2e%2e/y')).rejects.toBeInstanceOf(RouteSafetyError);

      expect(adapter).not.toHaveBeenCalled();
      expect(notifier.info).not.toHaveBeenCalled();
      expect(notifier.error).not.toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(log).mock.calls)).not.toContain('%2e%2e');
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'warning', logger: 'rest-api' }),
        undefined,
      );
    });

    it('should handle AxiosError response errors', () => {
      const server = new WebMcpServer();
      const errorInterceptor = getResponseErrorInterceptor(server, mockRequestId);
      const mockError = {
        isAxiosError: true,
        response: {
          status: 500,
          url: '/api/test',
          baseUrl: mockHost,
          headers: {},
          data: {},
          config: {},
        },
      };

      errorInterceptor(mockError, mockHost);

      expect(notifier.info).toHaveBeenCalledWith(
        server.mcpServer,
        expect.objectContaining({
          type: 'response',
          requestId: mockRequestId,
          url: expect.any(String),
          status: 500,
        }),
        expect.objectContaining({
          notifier: 'rest-api',
          requestId: mockRequestId,
        }),
      );
    });
  });

  describe('LUID Context Integration', () => {
    it('should pass LUID getters to log() on sign-out success', async () => {
      vi.stubEnv('AUTH', 'pat');

      const getSiteLuid = (): string => 'test-site-luid';
      const getUserLuid = (): string => 'test-user-luid';

      await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: undefined,
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        getSiteLuid,
        getUserLuid,
        callback: (restApi) => Promise.resolve(restApi),
      });

      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Signed out of Tableau REST API',
          level: 'debug',
          logger: 'auth',
        }),
        { getSiteLuid, getUserLuid },
      );
    });

    it('should pass LUID getters to log() on sign-out failure', async () => {
      vi.stubEnv('AUTH', 'pat');

      const getSiteLuid = (): string => 'test-site-luid';
      const getUserLuid = (): string => 'test-user-luid';

      await useRestApi({
        config: getConfig(),
        requestId: mockRequestId,
        server: new WebMcpServer(),
        tableauAuthInfo: undefined,
        jwtScopes: [],
        signal: new AbortController().signal,
        ...defaultLuidGetters,
        getSiteLuid,
        getUserLuid,
        callback: (restApi) => {
          vi.mocked(restApi.signOut).mockRejectedValueOnce(new Error('Sign-out failed'));
          return Promise.resolve('ok');
        },
      });

      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Failed to sign out of Tableau REST API'),
          level: 'warning',
          logger: 'auth',
        }),
        { getSiteLuid, getUserLuid },
      );
    });

    it('should pass LUID getters to log() via request error interceptor', () => {
      const server = new WebMcpServer();
      const ctx = { getSiteLuid: () => 'test-site-luid', getUserLuid: () => 'test-user-luid' };

      const errorInterceptor = getRequestErrorInterceptor(server, mockRequestId, ctx);
      const mockError = new Error('Non-Axios request error');

      errorInterceptor(mockError, mockHost);

      expect(log).toHaveBeenCalledWith(
        {
          message: `Request ${mockRequestId} failed`,
          level: 'error',
          logger: 'rest-api',
          data: mockError,
        },
        ctx,
      );
    });

    it('should pass LUID getters to log() via response error interceptor', () => {
      const server = new WebMcpServer();
      const ctx = { getSiteLuid: () => 'test-site-luid', getUserLuid: () => 'test-user-luid' };

      const errorInterceptor = getResponseErrorInterceptor(server, mockRequestId, ctx);
      const mockError = new Error('Non-Axios response error');

      errorInterceptor(mockError, mockHost);

      expect(log).toHaveBeenCalledWith(
        {
          message: `Response from request ${mockRequestId} failed`,
          level: 'error',
          logger: 'rest-api',
          data: mockError,
        },
        ctx,
      );
    });
  });
});
