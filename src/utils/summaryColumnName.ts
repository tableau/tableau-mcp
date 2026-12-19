// The view imports this file, so keep it dependency-free.
const AGGREGATE_HEADER =
  /^(AGG|ATTR|SUM|AVG|MIN|MAX|MEDIAN|COUNT|COUNTD|CNT|CNTD|STDEV|STDEVP|VAR|VARP)\(.+\)$/i;

export function trimColumnName(name: string): string {
  return name.trim().replace(/^\[|\]$/g, '');
}

export function aggregateFunction(name: string): string | undefined {
  return AGGREGATE_HEADER.exec(trimColumnName(name))?.[1].toUpperCase();
}
