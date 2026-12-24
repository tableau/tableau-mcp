import { execFileSync } from 'node:child_process';

type ProbeResult = { starts: Map<number, number>; failed: boolean };
const cache = new Map<number, { start?: number; failed: boolean; expires: number }>();

function parseElapsedSeconds(value: string): number | null {
  const match = /^(?:(?:(\d+)-)?([01]\d|2[0-3]):)?([0-5]\d):([0-5]\d)$/.exec(value);
  if (!match) return null;
  const [, days = '0', hours = '0', minutes, seconds] = match;
  const elapsed =
    ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
  return Number.isSafeInteger(elapsed * 1000) ? elapsed : null;
}

function probe(pids: Array<number>, now: number): ProbeResult {
  const starts = new Map<number, number>();
  let stdout: string;
  try {
    stdout = execFileSync('/bin/ps', ['-o', 'pid=,etime=', '-p', pids.join(',')], {
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
  } catch (error) {
    // ps exits 1 when all selected processes have disappeared.
    const failure = error as
      { status?: number | null; stdout?: string; stderr?: string } | undefined;
    if (failure?.status !== 1 || failure.stderr !== '' || typeof failure.stdout !== 'string')
      return { starts, failed: true };
    stdout = failure.stdout;
  }
  for (const line of stdout.split('\n')) {
    const row = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    if (!row) continue;
    const elapsed = parseElapsedSeconds(row[2]);
    if (elapsed !== null) starts.set(Number(row[1]), now - elapsed * 1000);
  }
  return { starts, failed: false };
}

export function readProcessStartTimes(
  pids: Array<number>,
  platform = process.platform,
): ProbeResult {
  const starts = new Map<number, number>();
  if (platform !== 'darwin' && platform !== 'linux') return { starts, failed: false };

  const now = Date.now();
  for (const [pid, entry] of cache) {
    if (entry.expires <= now) cache.delete(pid);
  }
  const valid = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
  const pending = valid.filter((pid) => !cache.has(pid));
  if (pending.length > 0) {
    const result = probe(pending, now);
    const expires = now + (result.failed ? 60_000 : 10_000);
    for (const pid of pending) {
      cache.set(pid, { start: result.starts.get(pid), failed: result.failed, expires });
    }
  }

  let failed = false;
  for (const pid of valid) {
    const entry = cache.get(pid)!;
    if (entry.start !== undefined) starts.set(pid, entry.start);
    if (entry.failed) failed = true;
  }
  return { starts, failed };
}

export const exportedForTesting = {
  parseElapsedSeconds,
  reset: (): void => cache.clear(),
};
