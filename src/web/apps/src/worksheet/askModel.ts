import { validPreview } from './modelContext.js';

type Launch = { session: string; worksheetId: string; refineId: string };
type Request = { kind: 'top' } | { kind: 'sort'; option: number; count: number; direction: string };

export function validLaunch({ session, worksheetId, refineId }: Launch): boolean {
  return (
    validPreview(session, worksheetId) &&
    typeof refineId === 'string' &&
    /^[0-9a-f]{8}$/.test(refineId)
  );
}

export function askModel(launch: Launch, request: Request): string | undefined {
  if (!validLaunch(launch)) return undefined;
  const { session, worksheetId, refineId } = launch;
  const prefix = `From the worksheet preview: in session ${session},`;
  const result = `from the launch result with refine id ${refineId}`;
  const refusal = 'If it refuses, say why and change nothing else.';
  if (request.kind === 'top') {
    return `${prefix} keep the top 10 rows of worksheet ${worksheetId} ${result}. Use refine-worksheet with operation top_n and topN {"n":10,"end":"top"}. ${refusal}`;
  }
  const { option, count, direction } = request;
  if (
    request.kind !== 'sort' ||
    !Number.isInteger(count) ||
    !Number.isInteger(option) ||
    option < 1 ||
    option > count ||
    (direction !== 'asc' && direction !== 'desc')
  )
    return undefined;
  const order = direction === 'desc' ? 'largest' : 'smallest';
  return `${prefix} sort worksheet ${worksheetId} by sort option ${option} ${result}, ${order} first. Use refine-worksheet with operation sort_by_field, direction ${direction}, and sortByField set to that option's ref. Leave targetField out. ${refusal}`;
}
