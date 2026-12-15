import { AsyncLocalStorage } from 'node:async_hooks';

import { RequestId } from '@modelcontextprotocol/server';

import { getConfig } from './config.js';
import { log } from './logging/logger.js';
import { notifier, shouldNotifyWhenLevelIsAtLeast } from './logging/notification.js';
import { maskRequest, maskResponse } from './logging/secretMask.js';
import {
  AxiosResponseInterceptorConfig,
  ErrorInterceptor,
  getRequestInterceptorConfig,
  getResponseInterceptorConfig,
  RequestInterceptor,
  RequestInterceptorConfig,
  ResponseInterceptor,
  ResponseInterceptorConfig,
} from './sdks/interceptors.js';
import { RouteSafetyError } from './sdks/routeSafety/core.js';
import { buildAuthConfig } from './sdks/tableau/buildAuthConfig.js';
import { RestApi } from './sdks/tableau/restApi.js';
import { Server } from './server.js';
import { assertSignedInSiteMatchesToken } from './server/oauth/siteBinding.js';
import { getTableauApiRoute, getTableauPublicUrl } from './server/tableauEndpoints.js';
import { TableauWebRequestHandlerExtra } from './tools/web/toolContext.js';
import { isAxiosError } from './utils/axios.js';
import { getExceptionMessage } from './utils/getExceptionMessage.js';
import invariant from './utils/invariant.js';
import { KeyedMutex } from './utils/keyedMutex.js';

type JwtScopes =
  | 'tableau:projects:read'
  | 'tableau:viz_data_service:read'
  | 'tableau:content:read'
  | 'tableau:insight_definitions_metrics:read'
  | 'tableau:insight_metrics:read'
  | 'tableau:metric_subscriptions:read'
  | 'tableau:insights:read'
  | 'tableau:entitlements:read'
  | 'tableau:views:download'
  | 'tableau:views:embed'
  | 'tableau:views:embed_authoring'
  | 'tableau:insight_brief:create'
  | 'tableau:mcp_site_settings:read'
  | 'tableau:tasks:read'
  | 'tableau:tasks:delete'
  | 'tableau:tasks:update'
  | 'tableau:workbook_tags:update'
  | 'tableau:workbook_tags:delete'
  | 'tableau:workbooks:download'
  | 'tableau:workbooks:delete'
  | 'tableau:workbooks:create'
  | 'tableau:workbooks:update'
  | 'tableau:file_uploads:create'
  | 'tableau:datasource_tags:update'
  | 'tableau:datasource_tags:delete'
  | 'tableau:datasources:delete'
  | 'tableau:datasources:create'
  | 'tableau:jobs:read'
  | 'tableau:flow_tasks:read'
  | 'tableau:users:read'
  | 'tableau:users:update'
  | 'tableau:flows:read'
  | 'tableau:flows:download'
  | 'tableau:flows:run'
  | 'tableau:flow_connections:read'
  | 'tableau:flow_runs:read'
  | 'tableau:flow_runs:update'
  | 'tableau:flow_tasks:run'
  | 'tableau:knowledge:read'
  | 'tableau:knowledge:write'
  | 'tableau:permissions:read'
  | 'tableau:packages:read';

export type RestApiArgs = Pick<
  TableauWebRequestHandlerExtra,
  'config' | 'server' | 'signal' | 'tableauAuthInfo' | 'setSiteLuid' | 'setUserLuid'
> &
  Partial<Pick<TableauWebRequestHandlerExtra, 'getSiteLuid' | 'getUserLuid'>> &
  (
    | {
        requestId: RequestId;
        disableLogging?: false;
      }
    | {
        disableLogging: true;
      }
  );

const getNewRestApiInstanceAsync = async (
  args: RestApiArgs & {
    jwtScopes: Set<JwtScopes>;
  },
): Promise<{ restApi: RestApi; signOutWhenCompleted: boolean }> => {
  const {
    config,
    server,
    jwtScopes,
    signal,
    tableauAuthInfo,
    disableLogging,
    setSiteLuid,
    setUserLuid,
    getSiteLuid,
    getUserLuid,
  } = args;

  if (!disableLogging) {
    const { requestId } = args;
    signal.addEventListener(
      'abort',
      () => {
        notifier.info(
          server.mcpServer,
          {
            type: 'request-cancelled',
            requestId,
            reason: signal.reason,
          },
          { notifier: server.name, requestId },
        );
      },
      { once: true },
    );
  }

  const tableauServer = getTableauApiRoute(config, tableauAuthInfo?.server).url;
  invariant(tableauServer, 'Tableau server could not be determined');

  const restApi = new RestApi({
    maxRequestTimeoutMs: config.maxRequestTimeoutMs,
    signal,
    requestInterceptor: disableLogging
      ? undefined
      : [
          getRequestInterceptor(server, args.requestId),
          getRequestErrorInterceptor(server, args.requestId, { getSiteLuid, getUserLuid }),
        ],
    responseInterceptor: disableLogging
      ? undefined
      : [
          getResponseInterceptor(server, args.requestId),
          getResponseErrorInterceptor(server, args.requestId, { getSiteLuid, getUserLuid }),
        ],
  });

  let signOutWhenCompleted = true;
  if (tableauAuthInfo?.type === 'Passthrough') {
    if (!tableauAuthInfo.raw || !tableauAuthInfo.userId) {
      throw new Error('Auth info is required when not signing in first.');
    }

    signOutWhenCompleted = false;
    restApi.setCredentials(tableauAuthInfo.raw, tableauAuthInfo.userId);
  } else {
    const authConfig = buildAuthConfig({ config, tableauAuthInfo, scopes: jwtScopes });
    if (authConfig) {
      await restApi.signIn(authConfig);
      try {
        assertSignedInSiteMatchesToken({ signedInSiteId: restApi.siteId, tableauAuthInfo });
      } catch (error) {
        await restApi.signOut().catch(() => undefined);
        throw error;
      }

      setSiteLuid?.(restApi.siteId);
      setUserLuid?.(restApi.userId);
    } else {
      // oauth: buildAuthConfig returns null — preserve the existing oauth handling.
      invariant(tableauAuthInfo, 'Tableau auth info not provided.');

      signOutWhenCompleted = false;
      if (tableauAuthInfo?.type === 'Bearer') {
        restApi.setBearerToken(tableauAuthInfo.raw);
      } else if (tableauAuthInfo?.type === 'X-Tableau-Auth') {
        if (!tableauAuthInfo?.accessToken || !tableauAuthInfo?.userId) {
          throw new Error('Auth info is required when not signing in first.');
        }

        restApi.setCredentials(tableauAuthInfo.accessToken, tableauAuthInfo.userId);
      } else {
        throw new Error('Auth info is required when not signing in first.');
      }
    }
  }

  return { restApi, signOutWhenCompleted };
};

/**
 * Serializes PAT sessions per credential.
 *
 * A Tableau personal access token allows only ONE active REST session: signing in again with the
 * same PAT invalidates the previous session token (its next request, and its sign-out, get a 401).
 * Because every `useRestApi` call signs in, runs, and signs out, two overlapping calls on the same
 * PAT race, and the loser fails mid-call. At registration time that failure hid every role-gated tool
 * (W-24892243). Holding a per-PAT lock across the whole sign-in → callback → sign-out lifecycle makes
 * the calls take turns instead.
 *
 * In-process only: another server process (or a script) using the same PAT can still invalidate our
 * session. Use one PAT per process.
 */
const patSessionMutex = new KeyedMutex();

// The PAT session a `useRestApi` callback is running in. `active` is cleared before sign-out so work
// that escapes the callback (fire-and-forget) signs in afresh instead of using a dead session.
type ActivePatSession = { key: string; restApi: RestApi; active: boolean };
const activePatSessions = new AsyncLocalStorage<ReadonlyArray<ActivePatSession>>();

/**
 * Whether a `useRestApi` call signs in with the configured PAT. Under `AUTH=pat`, a Passthrough
 * caller reuses its own existing token instead, so it does not.
 */
export function signsInWithPat({
  config,
  tableauAuthInfo,
}: Pick<RestApiArgs, 'config' | 'tableauAuthInfo'>): boolean {
  return config.auth === 'pat' && tableauAuthInfo?.type !== 'Passthrough';
}

/**
 * The lock key for calls that sign in with a PAT, or `undefined` when the call does not sign in with
 * a PAT (oauth/passthrough reuse an existing token; direct-trust/uat mint a fresh JWT per sign-in).
 * The PAT secret is never part of the key.
 */
function getPatSessionLockKey(args: RestApiArgs): string | undefined {
  if (!signsInWithPat(args)) {
    return undefined;
  }

  const { config, tableauAuthInfo } = args;
  const tableauServer = getTableauApiRoute(config, tableauAuthInfo?.server).url;
  return JSON.stringify([tableauServer, config.siteName, config.patName]);
}

export const useRestApi = async <T>(
  args: RestApiArgs & {
    jwtScopes: ReadonlyArray<JwtScopes>;
    callback: (restApi: RestApi) => Promise<T>;
  },
): Promise<T> => {
  const lockKey = getPatSessionLockKey(args);
  if (lockKey === undefined) {
    return await runWithRestApi(args);
  }

  // A call nested inside another call's callback on the same PAT (e.g. a bounded-context access check
  // or a per-item Pulse request made mid-tool) reuses that call's session. Signing in again would
  // replace the outer session, so the outer callback's next request and its sign-out would get a 401.
  // The key covers server, site and PAT, so the session is the one this call would sign in to; PAT
  // sign-in takes no scopes. The outer call owns the sign-out.
  const outer = activePatSessions
    .getStore()
    ?.find((session) => session.key === lockKey && session.active);
  if (outer) {
    args.signal.throwIfAborted();
    args.setSiteLuid?.(outer.restApi.siteId);
    args.setUserLuid?.(outer.restApi.userId);
    return await args.callback(outer.restApi);
  }

  return await patSessionMutex.runExclusive(
    lockKey,
    () => runWithRestApi(args, lockKey),
    args.signal,
  );
};

const runWithRestApi = async <T>(
  args: RestApiArgs & {
    jwtScopes: ReadonlyArray<JwtScopes>;
    callback: (restApi: RestApi) => Promise<T>;
  },
  patSessionKey?: string,
): Promise<T> => {
  const { callback, ...remaining } = args;
  const { restApi, signOutWhenCompleted } = await getNewRestApiInstanceAsync({
    ...remaining,
    jwtScopes: new Set(args.jwtScopes),
  });
  const logCtx = { getSiteLuid: args.getSiteLuid, getUserLuid: args.getUserLuid };
  const session: ActivePatSession | undefined =
    patSessionKey === undefined ? undefined : { key: patSessionKey, restApi, active: true };
  try {
    if (!session) {
      return await callback(restApi);
    }
    return await activePatSessions.run([...(activePatSessions.getStore() ?? []), session], () =>
      callback(restApi),
    );
  } finally {
    if (session) {
      session.active = false;
    }
    if (signOutWhenCompleted) {
      // Tableau REST sessions for 'pat' and 'direct-trust' are intentionally ephemeral.
      // Sessions for 'oauth' and 'passthrough' are not. Signing out would invalidate the session,
      // preventing the access token from being reused for subsequent requests.
      //
      // Isolate the sign-out so a teardown failure can NEVER mask the callback's real result or
      // error. A throw inside `finally` replaces whatever the `try` was returning or throwing, so an
      // un-caught sign-out error would clobber the real outcome — e.g. a callback that 404s on a
      // missing resource surfaces to the caller as the sign-out's 401 once the session is torn down
      // (W-23202034). Swallow-and-log instead: sign-out is best-effort cleanup, and the ephemeral
      // session expires on its own regardless.
      try {
        await restApi.signOut();
        log(
          {
            message: 'Signed out of Tableau REST API',
            level: 'debug',
            logger: 'auth',
          },
          logCtx,
        );
      } catch (error) {
        log(
          {
            message: `Failed to sign out of Tableau REST API: ${getExceptionMessage(error)}`,
            level: 'warning',
            logger: 'auth',
            data: error,
          },
          logCtx,
        );
      }
    }
  }
};

export const getRequestInterceptor =
  (server: Server, requestId: RequestId): RequestInterceptor =>
  (request) => {
    request.headers['User-Agent'] = server.userAgent;
    logRequest(server, request, requestId);
    return request;
  };

export const getRequestErrorInterceptor =
  (
    server: Server,
    requestId: RequestId,
    ctx?: { getSiteLuid?: () => string; getUserLuid?: () => string },
  ): ErrorInterceptor =>
  (error, baseUrl) => {
    if (error instanceof RouteSafetyError) {
      logRouteSafetyRejection(requestId, error, ctx);
      return;
    }
    if (!isAxiosError(error) || !error.request) {
      log(
        {
          message: `Request ${requestId} failed`,
          level: 'error',
          logger: 'rest-api',
          data: error,
        },
        ctx,
      );
      notifier.error(
        server.mcpServer,
        `Request ${requestId} failed with error: ${getClientFacingErrorMessage(error, baseUrl)}`,
        {
          notifier: 'rest-api',
          requestId,
        },
      );
      return;
    }

    const { request } = error;
    logRequest(
      server,
      {
        baseUrl,
        ...getRequestInterceptorConfig(request),
      },
      requestId,
    );
  };

export const getResponseInterceptor =
  (server: Server, requestId: RequestId): ResponseInterceptor =>
  (response) => {
    logResponse(server, response, requestId);
    return response;
  };

export const getResponseErrorInterceptor =
  (
    server: Server,
    requestId: RequestId,
    ctx?: { getSiteLuid?: () => string; getUserLuid?: () => string },
  ): ErrorInterceptor =>
  (error, baseUrl) => {
    // The route-safety interceptor runs after RestApi's request interceptors, so its rejection
    // lands here (axios hands a request-interceptor failure to the response error handlers).
    if (error instanceof RouteSafetyError) {
      logRouteSafetyRejection(requestId, error, ctx);
      return;
    }
    if (!isAxiosError(error) || !error.response) {
      log(
        {
          message: `Response from request ${requestId} failed`,
          level: 'error',
          logger: 'rest-api',
          data: error,
        },
        ctx,
      );
      notifier.error(
        server.mcpServer,
        `Response from request ${requestId} failed with error: ${getClientFacingErrorMessage(error, baseUrl)}`,
        { notifier: 'rest-api', requestId },
      );
      return;
    }

    // The type for the AxiosResponse headers is complex and not directly assignable to that of the Axios response interceptor's.
    const { response } = error as { response: AxiosResponseInterceptorConfig };
    logResponse(
      server,
      {
        baseUrl,
        ...getResponseInterceptorConfig(response),
      },
      requestId,
    );
  };

/**
 * A route-safety rejection is an expected, client-caused outcome (an unsafe ID was refused before
 * any request was sent), not a REST failure: log it at warning level, without the error object (it
 * carries the request config) and without an error notification to the MCP client.
 */
function logRouteSafetyRejection(
  requestId: RequestId,
  error: RouteSafetyError,
  ctx?: { getSiteLuid?: () => string; getUserLuid?: () => string },
): void {
  log(
    {
      message: `Request ${requestId} rejected by the REST route-safety guard: ${error.message}`,
      level: 'warning',
      logger: 'rest-api',
    },
    ctx,
  );
}

function getClientFacingTableauUrl(
  value: string,
  baseUrl: string,
  config: ReturnType<typeof getConfig>,
): string {
  const internalEndpoint = new URL(baseUrl);
  const publicEndpoint = new URL(getTableauPublicUrl(config, internalEndpoint.origin));

  return value
    .replaceAll(internalEndpoint.origin, () => publicEndpoint.origin)
    .replaceAll(internalEndpoint.host, () => publicEndpoint.host)
    .replaceAll(internalEndpoint.hostname, () => publicEndpoint.hostname);
}

function getClientFacingErrorMessage(error: unknown, baseUrl: string): string {
  const config = getConfig();
  return getClientFacingTableauUrl(getExceptionMessage(error), baseUrl, config);
}

function logRequest(server: Server, request: RequestInterceptorConfig, requestId: RequestId): void {
  const config = getConfig();
  const maskedRequest = config.disableLogMasking ? request : maskRequest(request);
  const baseUrl = getClientFacingTableauUrl(maskedRequest.baseUrl, maskedRequest.baseUrl, config);
  const url = new URL(
    `${baseUrl.replace(/\/$/, '')}/${maskedRequest.url?.replace(/^\//, '') ?? ''}`,
  );
  if (request.params && Object.keys(request.params).length > 0) {
    url.search = new URLSearchParams(request.params).toString();
  }

  const messageObj = {
    type: 'request',
    requestId,
    method: maskedRequest.method,
    url: url.toString(),
    ...(shouldNotifyWhenLevelIsAtLeast('debug') && {
      headers: maskedRequest.headers,
      data: maskedRequest.data,
      params: maskedRequest.params,
    }),
  } as const;

  notifier.info(server.mcpServer, messageObj, { notifier: 'rest-api', requestId });
}

function logResponse(
  server: Server,
  response: ResponseInterceptorConfig,
  requestId: RequestId,
): void {
  const config = getConfig();
  const maskedResponse = config.disableLogMasking ? response : maskResponse(response);
  const baseUrl = getClientFacingTableauUrl(maskedResponse.baseUrl, maskedResponse.baseUrl, config);
  const url = new URL(
    `${baseUrl.replace(/\/$/, '')}/${maskedResponse.url?.replace(/^\//, '') ?? ''}`,
  );
  if (response.params && Object.keys(response.params).length > 0) {
    url.search = new URLSearchParams(response.params).toString();
  }
  const messageObj = {
    type: 'response',
    requestId,
    url: url.toString(),
    status: maskedResponse.status,
    ...(shouldNotifyWhenLevelIsAtLeast('debug') && {
      headers: maskedResponse.headers,
      data: maskedResponse.data,
    }),
  } as const;

  notifier.info(server.mcpServer, messageObj, { notifier: 'rest-api', requestId });
}

export const exportedForTesting = {
  getPatSessionLockKey,
  getPatSessionLockCount: (): number => patSessionMutex.size,
};
