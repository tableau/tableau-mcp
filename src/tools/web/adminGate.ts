import { isAxiosError } from 'axios';
import { Err, Ok, Result } from 'ts-results-es';

import { RestApiArgs, signsInWithPat, useRestApi } from '../../restApiInstance.js';
import { RestApi } from '../../sdks/tableau/restApi.js';
import { isAdminSiteRole } from '../../sdks/tableau/types/user.js';
import { retry } from '../../utils/retry.js';
import { TableauWebRequestHandlerExtra } from './toolContext.js';

/**
 * Checks if the current user has admin permissions.
 *
 * @param restApi - REST API instance
 * @param extra - Request handler extra context (for getUserLuid)
 * @returns Ok(true) if user is admin, Err(message) otherwise
 */
export async function assertAdmin(
  restApi: RestApi,
  extra: TableauWebRequestHandlerExtra,
): Promise<Result<true, string>> {
  const siteId = restApi.siteId;
  const userId = extra.getUserLuid();
  if (!userId) {
    return new Err('This tool requires administrative permissions');
  }

  const user = await restApi.usersMethods.queryUserOnSite({ siteId, userId });
  const siteRole = user.siteRole ?? '';

  if (!isAdminSiteRole(siteRole)) {
    const message = siteRole
      ? `This tool requires administrative permissions. Your site role is: ${siteRole}`
      : 'This tool requires administrative permissions';
    return new Err(message);
  }

  return new Ok(true);
}

/** Total number of site-role fetch attempts (1 initial + {@link MAX_SITE_ROLE_FETCH_ATTEMPTS}-1 retries). */
export const MAX_SITE_ROLE_FETCH_ATTEMPTS = 3;

/** Under PAT auth, how many times an `unauthorized` `/sessions/current` is retried (see below). */
export const MAX_PAT_UNAUTHORIZED_SESSION_RETRIES = 1;

/**
 * Wraps a failed `GET /sessions/current` lookup so the shared {@link retry} helper can decide
 * whether to retry: an `unauthorized` session is a deterministic bad/expired credential (don't
 * retry), while any other failure is treated as transient.
 */
class CurrentSessionFetchError extends Error {
  constructor(readonly reason: { type: 'unauthorized' | 'unknown'; message: unknown }) {
    super(
      typeof reason.message === 'string'
        ? reason.message
        : 'Failed to fetch the current Tableau session',
    );
    this.name = 'CurrentSessionFetchError';
  }
}

/**
 * Fetches the site role of the caller identified by `tableauAuthInfo`.
 *
 * Used at tool-registration time to gate tools by role.
 *
 * Resolves the role from the authenticated session itself `GET /sessions/current`.
 * `/sessions/current` does not need userId ands works uniformly across every auth type.
 *
 * Retries a failing fetch (up to {@link MAX_SITE_ROLE_FETCH_ATTEMPTS} total attempts) via the shared
 * {@link retry} helper. A deterministic failure is *not* retried: an `unauthorized` session (except
 * under PAT auth, see below), or a 4xx thrown by the sign-in step on the pat/uat/direct-trust path
 * (e.g. 401/403), can't be changed by retrying, so we fail fast rather than delaying registration
 * for every unauthorized caller.
 *
 * Under PAT auth an `unauthorized` session right after a successful sign-in means another sign-in
 * with the same PAT replaced our session (a PAT allows one active session), so that is retried
 * {@link MAX_PAT_UNAUTHORIZED_SESSION_RETRIES} time(s). In-process callers can't race this way (see
 * the PAT lock in useRestApi); the retry covers another process signing in with the same PAT.
 *
 * returns `undefined` if retries are exhausted or a non-retryable error is thrown.
 */
export async function getCurrentUserSiteRole(
  restApiArgs: RestApiArgs,
): Promise<string | undefined> {
  // Same predicate as the PAT lock key: a Passthrough caller under AUTH=pat reuses its own token, so
  // its 401 is a genuine bad token, not a replaced PAT session.
  const isPatAuth = signsInWithPat(restApiArgs);
  let unauthorizedRetries = 0;
  try {
    return await retry(
      async () =>
        await useRestApi({
          ...restApiArgs,
          // `/sessions/current` has no scope requirements
          jwtScopes: [],
          callback: async (restApi) => {
            const sessionResult =
              await restApi.authenticatedServerMethods.getCurrentServerSession();
            if (sessionResult.isErr()) {
              // Rethrow so retry()/the fail-closed catch engage; retryIf inspects the failure type.
              throw new CurrentSessionFetchError(sessionResult.error);
            }
            return sessionResult.value.user.siteRole;
          },
        }),
      {
        maxRetries: MAX_SITE_ROLE_FETCH_ATTEMPTS - 1,
        retryIf: (error) => {
          if (error instanceof CurrentSessionFetchError) {
            // A deterministic auth failure (bad/expired token) won't change on retry. Under PAT auth,
            // though, sign-in just succeeded, so a 401 here means a concurrent sign-in with the same
            // PAT (e.g. from another process) replaced this session; a fresh sign-in can succeed.
            // Retry that once: a second 401 is treated as a real auth failure.
            if (error.reason.type !== 'unauthorized') {
              return true;
            }
            return isPatAuth && unauthorizedRetries++ < MAX_PAT_UNAUTHORIZED_SESSION_RETRIES;
          }
          // Sign-in on the pat/uat/direct-trust path can still throw an axios error directly; a 4xx
          // there (e.g. 401/403/404) is likewise deterministic, so don't retry it.
          if (isAxiosError(error)) {
            const status = error.response?.status;
            if (status !== undefined && status >= 400 && status < 500) {
              return false;
            }
          }
          return true;
        },
      },
    );
  } catch {
    // Retries exhausted or a non-retryable error was thrown — fail closed.
    return undefined;
  }
}
