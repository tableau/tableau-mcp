import { getHttpStatusCode } from '../../utils/getHttpStatus.js';
import { RouteSafetyError } from '../routeSafety/core.js';
import { TableauRestError } from './tableauRestError.js';

/** SDK validation errors can embed entire credential responses. Retain only a safe status. */
export function sanitizeTableauError(error: unknown): Error {
  if (error instanceof RouteSafetyError) return error;
  return new TableauRestError({
    code: String(getHttpStatusCode(error) ?? 500),
    summary: 'Tableau request failed',
  });
}
