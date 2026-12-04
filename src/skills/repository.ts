import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

import { log } from '../logging/logger.js';

/** Paths are relative to tableau-mcp-skills/general, including the skill directory. */
export type SkillSourceFiles = ReadonlyMap<string, Uint8Array>;

export const SKILLS_ARCHIVE_URL =
  'https://api.github.com/repos/tableau/tableau-ai-utilities/tarball/main';

const GENERAL_DIRECTORY = 'tableau-mcp-skills/general';
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_SKILL_BYTES = 16 * 1024 * 1024;
const MAX_SKILL_FILES = 512;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const decompress = promisify(gunzip);

/** Bound actual streamed bytes, including when Content-Length is absent or incorrect. */
async function readDownload(response: Response): Promise<Buffer> {
  if (!response.body) {
    throw new Error('Skills repository download has no body');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DOWNLOAD_BYTES) {
        throw new Error('Skills repository download exceeds 32 MiB');
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

/** Parse data only: no archive entry is written to disk or executed. */
export async function readSkillArchive(archive: Uint8Array): Promise<SkillSourceFiles> {
  if (archive.byteLength > MAX_DOWNLOAD_BYTES) {
    throw new Error('Skills repository download exceeds 32 MiB');
  }
  const unpacked = await decompress(archive, { maxOutputLength: MAX_ARCHIVE_BYTES });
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
    if (entry.type !== 'File' && entry.type !== 'OldFile') {
      throw new Error('Skills repository contains a non-regular skill file');
    }
    const selectedPath = parts.slice(3).join('/');
    // A skill consists of its own directory and one or more files.
    if (!selectedPath.includes('/') || selectedPath.split('/').some((p) => p.startsWith('.'))) {
      continue;
    }
    if (files.has(selectedPath)) {
      throw new Error('Duplicate file in skills repository archive');
    }
    const skill = selectedPath.split('/')[0];
    const total = totals.get(skill) ?? { count: 0, bytes: 0 };
    total.count++;
    total.bytes += entry.size;
    if (total.count > MAX_SKILL_FILES || total.bytes > MAX_SKILL_BYTES) {
      throw new Error('Skill exceeds 512 files or 16 MiB');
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
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let response = await fetch(SKILLS_ARCHIVE_URL, {
    redirect: 'manual',
    signal,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      'User-Agent': 'tableau-mcp',
    },
  });
  if (response.status === 302) {
    const location = response.headers.get('location');
    await response.body?.cancel();
    let url: URL;
    try {
      url = new URL(location ?? '');
    } catch {
      throw new Error('Unexpected skills repository download redirect');
    }
    if (
      url.origin !== 'https://codeload.github.com' ||
      url.username ||
      url.password ||
      !url.pathname.startsWith('/tableau/tableau-ai-utilities/')
    ) {
      throw new Error('Unexpected skills repository download redirect');
    }
    response = await fetch(url, { redirect: 'manual', signal });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Skills repository download failed (HTTP ${response.status})`);
  }
  return readSkillArchive(await readDownload(response));
}
