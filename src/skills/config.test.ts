import { getSkillsRepositoryConfig } from './config.js';

const VARIABLES = [
  'SKILLS_MAX_DOWNLOAD_BYTES',
  'SKILLS_MAX_ARCHIVE_BYTES',
  'SKILLS_MAX_SKILL_BYTES',
  'SKILLS_MAX_SKILL_FILES',
  'SKILLS_DOWNLOAD_TIMEOUT_MS',
] as const;

beforeEach(() => {
  for (const name of VARIABLES) vi.stubEnv(name, '100');
});

it('reads explicit deployment budgets without requiring general server configuration', () => {
  vi.stubEnv('SKILLS_MAX_DOWNLOAD_BYTES', ' 1024 ');
  vi.stubEnv('SKILLS_MAX_ARCHIVE_BYTES', '4096');
  vi.stubEnv('SKILLS_MAX_SKILL_BYTES', '2048');
  vi.stubEnv('SKILLS_MAX_SKILL_FILES', '8');
  vi.stubEnv('SKILLS_DOWNLOAD_TIMEOUT_MS', '500');
  expect(getSkillsRepositoryConfig()).toEqual({
    maxDownloadBytes: 1024,
    maxArchiveBytes: 4096,
    maxSkillBytes: 2048,
    maxSkillFiles: 8,
    downloadTimeoutMs: 500,
  });
});

it('uses provisional defaults when no overrides are configured', () => {
  for (const name of VARIABLES) vi.stubEnv(name, undefined);
  expect(getSkillsRepositoryConfig()).toEqual({
    maxDownloadBytes: 32 * 1024 * 1024,
    maxArchiveBytes: 128 * 1024 * 1024,
    maxSkillBytes: 16 * 1024 * 1024,
    maxSkillFiles: 512,
    downloadTimeoutMs: 30_000,
  });
});

it('allows individual overrides while retaining other defaults', () => {
  for (const name of VARIABLES) vi.stubEnv(name, undefined);
  vi.stubEnv('SKILLS_MAX_DOWNLOAD_BYTES', '1024');
  expect(getSkillsRepositoryConfig()).toEqual({
    maxDownloadBytes: 1024,
    maxArchiveBytes: 128 * 1024 * 1024,
    maxSkillBytes: 16 * 1024 * 1024,
    maxSkillFiles: 512,
    downloadTimeoutMs: 30_000,
  });
});

it.each(['', ' ', '0', '-1', '1.5', '32MiB', '1e3', '0x100', 'Infinity', '9007199254740992'])(
  'rejects invalid environment overrides: %j',
  (value) => {
    for (const name of VARIABLES) {
      vi.stubEnv(name, value);
      expect(() => getSkillsRepositoryConfig()).toThrow(name);
      vi.stubEnv(name, '100');
    }
  },
);

it('rejects timeout values that Node would clamp to 1 ms', () => {
  vi.stubEnv('SKILLS_DOWNLOAD_TIMEOUT_MS', '2147483647');
  expect(getSkillsRepositoryConfig().downloadTimeoutMs).toBe(2147483647);
  vi.stubEnv('SKILLS_DOWNLOAD_TIMEOUT_MS', '2147483648');
  expect(() => getSkillsRepositoryConfig()).toThrow('SKILLS_DOWNLOAD_TIMEOUT_MS');
});
