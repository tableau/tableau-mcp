import { execFileSync } from 'node:child_process';

import { exportedForTesting, readProcessStartTimes } from './processStartTime.js';

vi.mock('node:child_process', { spy: true });

const { parseElapsedSeconds, reset } = exportedForTesting;

describe('parseElapsedSeconds', () => {
  it.each([
    ['00:00', 0],
    ['05:07', 307],
    ['04:08:27', 4 * 3600 + 8 * 60 + 27],
    ['23:04:26', 23 * 3600 + 4 * 60 + 26],
    ['01-03:38:18', 27 * 3600 + 38 * 60 + 18],
    ['2-00:00:00', 172800],
    ['123-00:00:00', 123 * 86400],
  ])('parses %s', (value, expected) => {
    expect(parseElapsedSeconds(value)).toBe(expected);
  });

  it.each([
    '',
    'x05:07',
    '05:07x',
    '1:23',
    '01:2',
    '01:60',
    '60:00',
    '24:00:00',
    '01-01:01',
    '1-00:60:00',
    '01:02:03:04',
    '9999999999999999-00:00:00',
  ])('rejects %j', (value) => {
    expect(parseElapsedSeconds(value)).toBeNull();
  });
});

describe('readProcessStartTimes', () => {
  beforeEach(() => {
    reset();
    vi.mocked(execFileSync).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('batches positive safe pids and ignores malformed and unrelated rows', () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.mocked(execFileSync).mockReturnValueOnce(
      '  17    05:07\n18 1-03:38:18\n19 05:07 garbage\n20 bad\n21 00:00\n',
    );
    expect(readProcessStartTimes([17, 18, 19, 20, 17, -1, 0, 1.5, 2 ** 53], 'darwin')).toEqual({
      starts: new Map([
        [17, now - 307_000],
        [18, now - (27 * 3600 + 38 * 60 + 18) * 1000],
      ]),
      failed: false,
    });
    expect(execFileSync).toHaveBeenCalledExactlyOnceWith(
      '/bin/ps',
      ['-o', 'pid=,etime=', '-p', '17,18,19,20'],
      {
        env: expect.objectContaining({ LC_ALL: 'C' }),
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
      },
    );
  });

  it('does not spawn on unsupported platforms or for an empty batch', () => {
    expect(readProcessStartTimes([17], 'win32')).toEqual({ starts: new Map(), failed: false });
    expect(readProcessStartTimes([0, -1, 1.5], 'linux')).toEqual({
      starts: new Map(),
      failed: false,
    });
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it.each(['', '  17  00:01\n'])(
    'handles exit 1 with stdout %j as partial or missing data',
    (stdout) => {
      vi.mocked(execFileSync).mockImplementationOnce(() => {
        throw Object.assign(new Error(), { status: 1, stdout, stderr: '' });
      });
      const result = readProcessStartTimes([17, 18], 'linux');
      expect(result.failed).toBe(false);
      expect([...result.starts.keys()]).toEqual(stdout ? [17] : []);
    },
  );

  it('reports exit 1 with stderr as a failed probe', () => {
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(), {
        status: 1,
        stdout: '',
        stderr: 'ps: process id too large: 999999\n',
      });
    });
    expect(readProcessStartTimes([1, 99999, 999999], 'darwin')).toEqual({
      starts: new Map(),
      failed: true,
    });
  });

  it('reuses known starts for ten seconds and probes only new or expired pids', () => {
    vi.useFakeTimers();
    vi.mocked(execFileSync)
      .mockReturnValueOnce('17 00:01\n')
      .mockReturnValueOnce('18 00:02\n')
      .mockReturnValueOnce('17 00:03\n');
    const first = readProcessStartTimes([17], 'linux').starts.get(17);
    vi.advanceTimersByTime(9_999);
    expect(readProcessStartTimes([17, 18], 'linux').starts.get(17)).toBe(first);
    vi.advanceTimersByTime(1);
    expect(readProcessStartTimes([17, 18], 'linux').starts.get(17)).not.toBe(first);
    expect(vi.mocked(execFileSync).mock.calls.map(([, argv]) => argv?.at(-1))).toEqual([
      '17',
      '18',
      '17',
    ]);
  });

  it.each([
    { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM', stdout: '17 01:02', stderr: '' },
    { code: 'ENOENT' },
  ])('reports $code as a failed probe for sixty seconds before retrying', (failure) => {
    vi.useFakeTimers();
    vi.mocked(execFileSync)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error(failure.code), failure);
      })
      .mockReturnValueOnce('17 00:01\n');
    const failed = { starts: new Map(), failed: true };
    expect(readProcessStartTimes([17], 'linux')).toEqual(failed);
    vi.advanceTimersByTime(59_999);
    expect(readProcessStartTimes([17], 'linux')).toEqual(failed);
    expect(execFileSync).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(readProcessStartTimes([17], 'linux').failed).toBe(false);
    expect(execFileSync).toHaveBeenCalledTimes(2);
  });

  it.runIf(['darwin', 'linux'].includes(process.platform))(
    'reads the current process start from /bin/ps',
    () => {
      const start = readProcessStartTimes([process.pid]).starts.get(process.pid);
      const now = Date.now();
      const nodeStart = now - process.uptime() * 1000;
      expect(start).toBeGreaterThanOrEqual(nodeStart - 2_000);
      expect(start).toBeLessThanOrEqual(Math.min(now, nodeStart + 2_000));
    },
  );
});
