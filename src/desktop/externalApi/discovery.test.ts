import { homedir } from 'os';
import { basename, join } from 'path';

import { log } from '../../logging/logger.js';
import { discoverInstances, getExternalApiDiscoveryDirs } from './discovery.js';

vi.mock('os', () => ({
  homedir: vi.fn(() => '/home/testuser'),
}));

vi.mock('../../logging/logger.js', () => ({
  log: vi.fn(),
}));

const validFile = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schemaVersion: 1,
    instanceId: 'inst-1',
    pid: 12345,
    baseUrl: 'http://127.0.0.1:51000',
    tokenType: 'Bearer',
    token: 'tok-1',
    applicationVersion: '2026.3.1',
    apiVersion: '1.0',
    startedAt: '2026-07-07T10:00:00Z',
    ...overrides,
  });

describe('discoverInstances', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(homedir).mockReturnValue('/home/testuser');
  });

  it('parses a valid schemaVersion 1 discovery file into an instance', () => {
    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => ['12345.json'],
      readFile: () => validFile(),
      isPidAlive: () => true,
    });

    expect(instances).toEqual([
      {
        baseUrl: 'http://127.0.0.1:51000',
        token: 'tok-1',
        pid: 12345,
        instanceId: 'inst-1',
        applicationVersion: '2026.3.1',
        apiVersion: '1.0',
      },
    ]);
  });

  it.each(['http://127.0.0.1:1', 'http://127.0.0.1:51000', 'http://127.0.0.1:65535'])(
    'accepts the exact producer loopback origin %s',
    (baseUrl) => {
      const instances = discoverInstances({
        discoveryDir: '/discovery',
        readDir: () => ['12345.json'],
        readFile: () => validFile({ baseUrl }),
        isPidAlive: () => true,
      });

      expect(instances).toHaveLength(1);
      expect(instances[0].baseUrl).toBe(baseUrl);
    },
  );

  it.each([
    'https://127.0.0.1:51000',
    'http://localhost:51000',
    'http://127.0.0.2:51000',
    'http://[::1]:51000',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://user@127.0.0.1:51000',
    'http://127.0.0.1:51000/',
    'http://127.0.0.1:51000/v0',
    'http://127.0.0.1:51000?target=elsewhere',
    'http://127.0.0.1:51000#fragment',
  ])('rejects a discovery origin outside the exact producer form: %s', (baseUrl) => {
    const readFile = vi.fn(() => validFile({ baseUrl }));
    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => ['12345.json'],
      readFile,
      isPidAlive: () => true,
    });

    expect(readFile).toHaveBeenCalledOnce();
    expect(instances).toEqual([]);
  });

  it('skips entries whose pid is dead', () => {
    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => ['12345.json'],
      readFile: () => validFile(),
      isPidAlive: () => false,
    });

    expect(instances).toEqual([]);
  });

  it('skips files whose schemaVersion is not 1', () => {
    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => ['bad.json'],
      readFile: () => validFile({ schemaVersion: 2 }),
      isPidAlive: () => true,
    });

    expect(instances).toEqual([]);
  });

  it('skips files that are not valid JSON', () => {
    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => ['broken.json'],
      readFile: () => 'not json at all',
      isPidAlive: () => true,
    });

    expect(instances).toEqual([]);
  });

  it('ignores non-json files in the discovery directory', () => {
    const readFile = vi.fn(() => validFile());
    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => ['12345.json', 'notes.txt', '.DS_Store'],
      readFile,
      isPidAlive: () => true,
    });

    expect(instances).toHaveLength(1);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('returns instances newest-first by startedAt', () => {
    const files: Record<string, string> = {
      'old.json': validFile({
        instanceId: 'old',
        pid: 111,
        startedAt: '2026-07-07T09:00:00Z',
      }),
      'new.json': validFile({
        instanceId: 'new',
        pid: 222,
        startedAt: '2026-07-07T12:00:00Z',
      }),
    };

    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => Object.keys(files),
      readFile: (path) => files[basename(path)],
      isPidAlive: () => true,
    });

    expect(instances.map((i) => i.instanceId)).toEqual(['new', 'old']);
  });

  it('returns an empty array when the discovery directory cannot be read', () => {
    const instances = discoverInstances({
      discoveryDir: '/nope',
      readDir: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      readFile: () => validFile(),
      isPidAlive: () => true,
    });

    expect(instances).toEqual([]);
  });
});

describe('discoverInstances scan logging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs one summary per scan no matter how many stale files exist', () => {
    const names = Array.from({ length: 50 }, (_, i) => `${1000 + i}.json`);
    names.push('live.json');
    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => names,
      readFile: (path) =>
        basename(path) === 'live.json'
          ? validFile({ pid: 999, instanceId: 'live-1' })
          : validFile({ pid: 1, instanceId: 'dead' }),
      isPidAlive: (pid) => pid === 999,
    });

    expect(instances).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      message: 'External Client API discovery scan',
      level: 'debug',
      logger: 'ExternalApiDiscovery',
      data: {
        dirs: [{ dir: '/discovery', files: 51 }],
        live: [{ pid: 999, instanceId: 'live-1', startedAt: '2026-07-07T10:00:00Z' }],
        deadPidCount: 50,
        newestDead: { pid: 1, instanceId: 'dead', startedAt: '2026-07-07T10:00:00Z' },
        invalidCount: 0,
      },
    });
  });

  it('reports an unreadable dir inside dirs instead of logging it separately', () => {
    discoverInstances({
      discoveryDir: '/nope',
      readDir: () => {
        throw Object.assign(new Error('no such dir'), { code: 'ENOENT' });
      },
    });

    expect(log).toHaveBeenCalledTimes(1);
    expect(vi.mocked(log).mock.calls[0][0].data).toEqual({
      dirs: [{ dir: '/nope', error: 'ENOENT' }],
      live: [],
      deadPidCount: 0,
      invalidCount: 0,
    });
  });

  it('counts invalid JSON and schema failures', () => {
    const files: Record<string, string> = {
      'broken.json': 'not json',
      'v2.json': validFile({ schemaVersion: 2 }),
      'ok.json': validFile(),
    };
    discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => Object.keys(files),
      readFile: (path) => files[basename(path)],
      isPidAlive: () => true,
    });

    expect(log).toHaveBeenCalledTimes(1);
    expect(vi.mocked(log).mock.calls[0][0].data).toMatchObject({
      invalidCount: 2,
      deadPidCount: 0,
    });
  });

  it('reports only the dead entry with the latest startedAt', () => {
    const files: Record<string, string> = {
      'a.json': validFile({ pid: 1, instanceId: 'a', startedAt: '2026-07-07T09:00:00Z' }),
      'b.json': validFile({ pid: 2, instanceId: 'b', startedAt: '2026-07-07T12:00:00Z' }),
      'c.json': validFile({ pid: 3, instanceId: 'c', startedAt: '2026-07-07T11:00:00Z' }),
      'd.json': validFile({ pid: 4, instanceId: 'd', startedAt: undefined }),
    };
    discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => Object.keys(files),
      readFile: (path) => files[basename(path)],
      isPidAlive: () => false,
    });

    expect(vi.mocked(log).mock.calls[0][0].data).toMatchObject({
      deadPidCount: 4,
      newestDead: { pid: 2, instanceId: 'b', startedAt: '2026-07-07T12:00:00Z' },
    });
  });

  it('survives a readDir that throws a non-Error value', () => {
    discoverInstances({
      discoveryDir: '/weird',
      readDir: () => {
        throw undefined;
      },
    });

    expect(log).toHaveBeenCalledTimes(1);
    expect(vi.mocked(log).mock.calls[0][0].data).toMatchObject({
      dirs: [{ dir: '/weird', error: 'undefined' }],
    });
  });

  it('still logs once when the directory has no json files', () => {
    const instances = discoverInstances({
      discoveryDir: '/discovery',
      readDir: () => ['notes.txt'],
    });

    expect(instances).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(vi.mocked(log).mock.calls[0][0].data).toEqual({
      dirs: [{ dir: '/discovery', files: 0 }],
      live: [],
      deadPidCount: 0,
      invalidCount: 0,
    });
  });
});

describe('getExternalApiDiscoveryDirs', () => {
  beforeEach(() => {
    vi.stubEnv('TABLEAU_EXTERNAL_API_DISCOVERY_DIR', undefined);
  });

  it('honors an explicit override env var', () => {
    const dir = getExternalApiDiscoveryDirs(
      { TABLEAU_EXTERNAL_API_DISCOVERY_DIR: '/custom/dir' },
      'darwin',
    )[0];
    expect(dir).toBe('/custom/dir');
  });

  // `path.join` uses the runtime host's separator; expectations are built with
  // `join` so these tests verify the *root selection* per platform rather than a
  // host-specific separator.
  it('uses the macOS Application Support path (doubled Tableau segment first)', () => {
    const dir = getExternalApiDiscoveryDirs(process.env, 'darwin')[0];
    expect(dir).toBe(
      join('/home/testuser', 'Library', 'Application Support', 'Tableau', 'Tableau', 'ExternalApi'),
    );
  });

  it('returns the doubled-segment candidate first and the collapsed form as fallback', () => {
    const dirs = getExternalApiDiscoveryDirs(
      { LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' },
      'win32',
    );
    // Live-confirmed 2026-07-07 (Windows): %LOCALAPPDATA%\Tableau\Tableau\ExternalApi\<pid>.json
    expect(dirs).toEqual([
      join('C:\\Users\\t\\AppData\\Local', 'Tableau', 'Tableau', 'ExternalApi'),
      join('C:\\Users\\t\\AppData\\Local', 'Tableau', 'ExternalApi'),
    ]);
  });

  it('uses LOCALAPPDATA on Windows', () => {
    const dir = getExternalApiDiscoveryDirs(
      { LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' },
      'win32',
    )[0];
    expect(dir).toBe(join('C:\\Users\\t\\AppData\\Local', 'Tableau', 'Tableau', 'ExternalApi'));
  });

  it('falls back to a homedir-derived LOCALAPPDATA on Windows when unset', () => {
    vi.stubEnv('LOCALAPPDATA', undefined);
    const dir = getExternalApiDiscoveryDirs(process.env, 'win32')[0];
    expect(dir).toBe(
      join('/home/testuser', 'AppData', 'Local', 'Tableau', 'Tableau', 'ExternalApi'),
    );
  });

  it('uses XDG_DATA_HOME on Linux', () => {
    const dir = getExternalApiDiscoveryDirs(
      { XDG_DATA_HOME: '/home/testuser/.local/share' },
      'linux',
    )[0];
    expect(dir).toBe(join('/home/testuser/.local/share', 'Tableau', 'Tableau', 'ExternalApi'));
  });
});
