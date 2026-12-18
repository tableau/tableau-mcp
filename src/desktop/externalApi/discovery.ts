import { readdirSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

import { log } from '../../logging/logger.js';
import { getExceptionMessage } from '../../utils/getExceptionMessage.js';
import { readProcessStartTimes } from './processStartTime.js';
import { discoveryFileSchema, ExternalApiInstance } from './types.js';

/**
 * Resolve the candidate directories where Desktop writes per-instance `<pid>.json`
 * discovery files, most-likely first. Overridable via `TABLEAU_EXTERNAL_API_DISCOVERY_DIR`.
 *
 * Desktop writes to Qt's AppLocalDataLocation, which is `<root>/<Org>/<AppName>` — and
 * both Org and AppName are "Tableau", so the REAL path carries a DOUBLED segment,
 * live-confirmed on Windows: `%LOCALAPPDATA%\Tableau\Tableau\ExternalApi\<pid>.json`.
 * The single-`Tableau` form is kept as a fallback candidate in case a platform/build
 * collapses the org segment.
 */
export function getExternalApiDiscoveryDirs(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Array<string> {
  const override = env.TABLEAU_EXTERNAL_API_DISCOVERY_DIR;
  if (override) {
    return [override];
  }

  const root =
    platform === 'win32'
      ? env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : env.XDG_DATA_HOME || join(homedir(), '.local', 'share');

  return [
    join(root, 'Tableau', 'Tableau', 'ExternalApi'), // Qt <Org>/<AppName> — the live-confirmed shape
    join(root, 'Tableau', 'ExternalApi'), // fallback: collapsed org segment
  ];
}

export type DiscoverInstancesDeps = {
  /** Discovery directory to scan. Defaults to {@link getExternalApiDiscoveryDirs}. */
  discoveryDir?: string;
  /** Directory listing. Injectable for tests. */
  readDir?: (dir: string) => Array<string>;
  /** File reader. Injectable for tests. */
  readFile?: (path: string) => string;
  /** Liveness check for a pid. Injectable for tests. */
  isPidAlive?: (pid: number) => boolean;
  /** Batch start-time check for live pids. Injectable for tests. */
  readProcessStartTimes?: typeof readProcessStartTimes;
};

/** Default pid liveness probe using a no-op signal. */
export function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH => no such process (dead). EPERM => process exists but is owned by
    // another user (alive, we just can't signal it).
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type ScanEntry = { pid: number; instanceId: string; startedAt?: string };
type TimedEntry = { entry: ScanEntry; sortKey: number };

function newest(
  previous: TimedEntry | undefined,
  { pid, instanceId, startedAt }: ScanEntry,
  sortKey: number,
): TimedEntry {
  if (previous && previous.sortKey >= sortKey) return previous;
  return { entry: { pid, instanceId, startedAt }, sortKey };
}

const reusedFiles = new Set<string>();

export const exportedForTesting = {
  reset: (): void => reusedFiles.clear(),
};

/**
 * Scan the discovery directory, parse + validate `schemaVersion === 1` files, drop
 * entries whose pid is dead or reused, and return live instances sorted newest-first (by
 * `startedAt`). Never throws — unreadable dirs/files yield fewer/zero instances.
 */
export function discoverInstances(deps: DiscoverInstancesDeps = {}): Array<ExternalApiInstance> {
  const dirs = deps.discoveryDir ? [deps.discoveryDir] : getExternalApiDiscoveryDirs();
  const readDir = deps.readDir ?? ((d: string): Array<string> => readdirSync(d));
  const readFile = deps.readFile ?? ((p: string): string => readFileSync(p, 'utf-8'));
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;

  const dirReports: Array<{ dir: string; files: number } | { dir: string; error: string }> = [];
  const live: Array<ScanEntry> = [];
  let deadPidCount = 0;
  let reusedPidCount = 0;
  let probeFailed = false;
  let newestDead: TimedEntry | undefined;
  let newestReused: TimedEntry | undefined;
  let invalidCount = 0;

  // One summary per scan: Desktop leaves stale <pid>.json files behind, so per-file logs flood the log.
  const logScan = (): void =>
    log({
      message: 'External Client API discovery scan',
      level: 'debug',
      logger: 'ExternalApiDiscovery',
      data: {
        dirs: dirReports,
        live,
        deadPidCount,
        reusedPidCount,
        ...(probeFailed && { probeFailed }),
        newestDead: newestDead?.entry,
        newestReused: newestReused?.entry,
        invalidCount,
      },
    });

  const candidates: Array<{ dir: string; name: string }> = [];
  for (const dir of dirs) {
    try {
      let files = 0;
      for (const name of readDir(dir)) {
        if (name.endsWith('.json')) {
          candidates.push({ dir, name });
          files++;
        }
      }
      dirReports.push({ dir, files });
    } catch (error) {
      dirReports.push({
        dir,
        error: (error as NodeJS.ErrnoException | undefined)?.code ?? getExceptionMessage(error),
      });
    }
  }
  if (candidates.length === 0) {
    logScan();
    return [];
  }

  const scored: Array<{
    instance: ExternalApiInstance;
    sortKey: number;
    startedAt?: string;
    identity?: string;
  }> = [];
  const pids = new Set<number>();
  for (const { dir, name } of candidates) {
    const fullPath = join(dir, name);

    let raw: unknown;
    try {
      raw = JSON.parse(readFile(fullPath));
    } catch {
      invalidCount++;
      continue;
    }

    const parsed = discoveryFileSchema.safeParse(raw);
    if (!parsed.success) {
      invalidCount++;
      continue;
    }

    const file = parsed.data;
    const startedAtMs = file.startedAt ? Date.parse(file.startedAt) : NaN;
    const sortKey = Number.isNaN(startedAtMs) ? -Infinity : startedAtMs;
    if (!isPidAlive(file.pid)) {
      deadPidCount++;
      newestDead = newest(newestDead, file, sortKey);
      continue;
    }

    let identity: string | undefined;
    if (
      file.startedAt &&
      Number.isFinite(startedAtMs) &&
      /(?:Z|[+-]\d{2}:\d{2})$/.test(file.startedAt)
    ) {
      identity = JSON.stringify([file.pid, file.instanceId, file.startedAt]);
      if (reusedFiles.has(identity)) {
        reusedPidCount++;
        newestReused = newest(newestReused, file, sortKey);
        continue;
      }
      pids.add(file.pid);
    }
    scored.push({
      identity,
      startedAt: file.startedAt,
      instance: {
        baseUrl: file.baseUrl,
        token: file.token,
        pid: file.pid,
        instanceId: file.instanceId,
        applicationVersion: file.applicationVersion,
        apiVersion: file.apiVersion,
      },
      sortKey,
    });
  }

  let starts = new Map<number, number>();
  if (pids.size > 0) {
    try {
      const result = (deps.readProcessStartTimes ?? readProcessStartTimes)([...pids]);
      starts = result.starts;
      probeFailed = result.failed;
    } catch {
      probeFailed = true;
    }
  }

  const instances = scored.filter(
    ({ instance: { pid, instanceId }, sortKey, startedAt, identity }) => {
      const processStart = starts.get(pid);
      if (identity && processStart !== undefined && processStart - sortKey > 120_000) {
        reusedFiles.add(identity);
        reusedPidCount++;
        newestReused = newest(newestReused, { pid, instanceId, startedAt }, sortKey);
        return false;
      }
      live.push({ pid, instanceId, startedAt });
      return true;
    },
  );
  logScan();

  instances.sort((a, b) => b.sortKey - a.sortKey);
  return instances.map((entry) => entry.instance);
}
