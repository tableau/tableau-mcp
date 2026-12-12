import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

import { log } from '../logging/logger.js';
import { getSkillsRepositoryConfig, type SkillsRepositoryConfig } from './config.js';

/** Paths are relative to tableau-mcp-skills/general, including the skill directory. */
export type SkillSourceFiles = ReadonlyMap<string, Uint8Array>;

export const SKILLS_ARCHIVE_URL =
  'https://api.github.com/repos/tableau/tableau-ai-utilities/tarball/main';

const GENERAL_DIRECTORY = 'tableau-mcp-skills/general';
const decompress = promisify(gunzip);

/** Bound actual streamed bytes, including when Content-Length is absent or incorrect. */
async function readDownload(response: Response, maxDownloadBytes: number): Promise<Buffer> {
  if (!response.body) {
    throw new Error('Skills repository download has no body');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxDownloadBytes) {
      throw new Error(`Skills repository download exceeds ${maxDownloadBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** Parse data only: no archive entry is written to disk or executed. */
export async function readSkillArchive(
  archive: Uint8Array,
  config: SkillsRepositoryConfig = getSkillsRepositoryConfig(),
): Promise<SkillSourceFiles> {
  const unpacked = await decompress(archive, { maxOutputLength: config.maxArchiveBytes });
  // GitHub produces standard tar blocks with the two-block end marker. Checking
  // framing also rejects truncation that a permissive tar reader could accept.
  if (
    unpacked.byteLength < 1024 ||
    unpacked.byteLength % 512 !== 0 ||
    unpacked.subarray(-1024).some((byte) => byte !== 0)
  ) {
    throw new Error('Truncated skills repository tar archive');
  }
  const { entries } = await import('tar');
  const files = new Map<string, Uint8Array>();
  const totals = new Map<string, { count: number; bytes: number }>();
  const linkedSkills = new Set<string>();
  let root: string | undefined;
  let foundGeneral = false;

  // Already decompressed under an absolute byte limit; do not permit another
  // compression layer to amplify the bounded input inside the archive parser.
  for await (const entry of entries(unpacked, { strict: true, maxDecompressionRatio: 1 })) {
    const path: string = entry.path.replace(/\/$/, '');
    const parts = path.split('/');
    if (
      path.includes('\\') ||
      path.includes('\0') ||
      parts.some((part) => !part || part === '.' || part === '..')
    ) {
      throw new Error('Unsafe path in skills repository archive');
    }
    root ??= parts[0];
    if (!/^tableau-tableau-ai-utilities-[a-zA-Z0-9]+$/.test(root) || parts[0] !== root) {
      throw new Error('Unexpected root in skills repository archive');
    }
    const relative = parts.slice(1).join('/');
    if (relative !== GENERAL_DIRECTORY && !relative.startsWith(`${GENERAL_DIRECTORY}/`)) {
      continue;
    }
    foundGeneral = true;
    if (entry.type === 'Directory') continue;
    if (relative === GENERAL_DIRECTORY) {
      throw new Error('Skills repository contains a non-regular general root');
    }
    const selectedParts = parts.slice(3);
    if (selectedParts.some((part) => part.startsWith('.'))) continue;
    const selectedPath = selectedParts.join('/');
    const skill = selectedParts[0];
    if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'SymbolicLink') {
      throw new Error('Skills repository contains a non-regular skill file');
    }
    // A top-level symlink may replace a skill directory; regular category files are ignored.
    if (selectedParts.length < 2 && entry.type !== 'SymbolicLink') continue;
    if (entry.type === 'SymbolicLink') {
      linkedSkills.add(skill);
      continue;
    }
    const previous = totals.get(skill) ?? { count: 0, bytes: 0 };
    const total = { count: previous.count + 1, bytes: previous.bytes + entry.size };
    if (total.count > config.maxSkillFiles || total.bytes > config.maxSkillBytes) {
      throw new Error(
        `Skill exceeds ${config.maxSkillFiles} files or ${config.maxSkillBytes} bytes`,
      );
    }
    const bytes = await entry.bytes();
    if (bytes.byteLength !== entry.size) {
      throw new Error('Truncated file in skills repository archive');
    }
    totals.set(skill, total);
    files.set(selectedPath, bytes);
  }
  if (!foundGeneral) {
    throw new Error('Skills repository archive has no tableau-mcp-skills/general directory');
  }
  // Exclude every file of a linked skill, regardless of archive entry order.
  for (const path of files.keys()) {
    if (linkedSkills.has(path.split('/')[0])) files.delete(path);
  }
  for (const skill of linkedSkills) {
    log({
      level: 'warning',
      logger: 'skills',
      message: `Skill ${JSON.stringify(skill)} contains a symbolic link; skipping.`,
    });
  }
  log({
    level: 'info',
    logger: 'skills',
    message: 'Parsed public skills repository snapshot.',
    data: { archiveRoot: root, selectedFiles: files.size },
  });
  return files;
}

/** One archive fetch (including GitHub's download redirect), with no per-file requests. */
export async function fetchSkillFiles(): Promise<SkillSourceFiles> {
  const config = getSkillsRepositoryConfig();
  const signal = AbortSignal.timeout(config.downloadTimeoutMs);
  let response = await fetch(SKILLS_ARCHIVE_URL, {
    redirect: 'manual',
    signal,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      'User-Agent': 'tableau-mcp',
    },
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get('location');
    await response.body?.cancel();
    const url = URL.parse(location ?? '');
    if (
      !url ||
      url.origin !== 'https://codeload.github.com' ||
      url.username ||
      url.password ||
      !url.pathname.startsWith('/tableau/tableau-ai-utilities/')
    ) {
      throw new Error('Unexpected skills repository download redirect');
    }
    response = await fetch(url, {
      redirect: 'manual',
      signal,
      headers: { 'User-Agent': 'tableau-mcp' },
    });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Skills repository download failed (HTTP ${response.status})`);
  }
  return readSkillArchive(await readDownload(response, config.maxDownloadBytes), config);
}
