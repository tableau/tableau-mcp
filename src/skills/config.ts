export type SkillsRepositoryConfig = Readonly<{
  maxDownloadBytes: number;
  maxArchiveBytes: number;
  maxSkillBytes: number;
  maxSkillFiles: number;
  downloadTimeoutMs: number;
}>;

function readPositiveIntegerEnv(
  name: string,
  defaultValue: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  const configured = process.env[name];
  if (configured === undefined) return defaultValue;
  const raw = configured.trim();
  const value = Number(raw);
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}`);
  }
  return value;
}

/** Read once per repository load, before any network request. Environment overrides replace provisional input budgets. */
export function getSkillsRepositoryConfig(): SkillsRepositoryConfig {
  return {
    maxDownloadBytes: readPositiveIntegerEnv('SKILLS_MAX_DOWNLOAD_BYTES', 32 * 1024 * 1024),
    maxArchiveBytes: readPositiveIntegerEnv('SKILLS_MAX_ARCHIVE_BYTES', 128 * 1024 * 1024),
    maxSkillBytes: readPositiveIntegerEnv('SKILLS_MAX_SKILL_BYTES', 16 * 1024 * 1024),
    maxSkillFiles: readPositiveIntegerEnv('SKILLS_MAX_SKILL_FILES', 512),
    // Larger durations are clamped to 1 ms by Node's underlying timer.
    downloadTimeoutMs: readPositiveIntegerEnv('SKILLS_DOWNLOAD_TIMEOUT_MS', 30_000, 0x7fff_ffff),
  };
}
