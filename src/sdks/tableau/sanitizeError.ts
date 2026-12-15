import { getHttpStatusCode } from '../../utils/getHttpStatus.js';
import { RouteSafetyError } from '../routeSafety/core.js';
import { TableauRestError } from './tableauRestError.js';

/** SDK validation errors can embed entire credential responses. Retain only a safe status. */
export function sanitizeTableauError(error: unknown): Error {
  if (error instanceof RouteSafetyError) return error;
  const status = getHttpStatusCode(error);
  if (!status) return new Error('Tableau request failed');
  return new TableauRestError({
    code: String(status),
    summary: 'Tableau request failed',
  });
}
