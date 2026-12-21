import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

import { log } from '../logging/logger.js';
import { getSkillsRepositoryConfig, type SkillsRepositoryConfig } from './config.js';

/** One skill directory; file paths are relative to that directory. */
export type SkillSource = Readonly<{
  directoryName: string;
  files: ReadonlyMap<string, Uint8Array>;
}>;

export type SkillsSnapshot = readonly SkillSource[];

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

/** Check the archive root, select general, then validate only paths that may be served. */
function validateArchivePath(
  path: string,
  expectedRoot?: string,
): {
  archiveRoot: string;
  pathWithinGeneral: string | undefined;
} {
  const normalized = path.replace(/\/$/, '');
  const parts = normalized.split('/');
  const [archiveRoot, ...repositoryParts] = parts;
  if (
    !/^tableau-tableau-ai-utilities-[a-zA-Z0-9]+$/.test(archiveRoot) ||
    (expectedRoot !== undefined && archiveRoot !== expectedRoot)
  ) {
    throw new Error('Unexpected root in skills repository archive');
  }
  const repositoryPath = repositoryParts.join('/');
  const generalPrefix = `${GENERAL_DIRECTORY}/`;
  const pathWithinGeneral =
    repositoryPath === GENERAL_DIRECTORY
      ? ''
      : repositoryPath.startsWith(generalPrefix)
        ? repositoryPath.slice(generalPrefix.length)
        : undefined;
  if (
    pathWithinGeneral !== undefined &&
    (normalized.includes('\\') ||
      normalized.includes('\0') ||
      parts.some((part) => !part || part === '.' || part === '..'))
  ) {
    throw new Error('Unsafe path in skills repository archive');
  }
  return { archiveRoot, pathWithinGeneral };
}

type SkillEntrySelection =
  | { kind: 'ignore' }
  | { kind: 'skip-skill'; directoryName: string }
  | { kind: 'file'; directoryName: string; filePath: string };

/** Hidden/category entries are ignored; links exclude a skill; unsupported types reject the snapshot. */
function selectSkillEntry(pathWithinGeneral: string, type: string): SkillEntrySelection {
  if (type === 'Directory') return { kind: 'ignore' };
  if (!pathWithinGeneral) {
    throw new Error('Skills repository contains a non-regular general root');
  }
  const [directoryName, ...fileParts] = pathWithinGeneral.split('/');
  if ([directoryName, ...fileParts].some((part) => part.startsWith('.'))) {
    return { kind: 'ignore' };
  }
  if (type !== 'File' && type !== 'OldFile' && type !== 'SymbolicLink') {
    throw new Error('Skills repository contains a non-regular skill file');
  }
  if (type === 'SymbolicLink') return { kind: 'skip-skill', directoryName };
  // A regular file directly under general is category documentation, not a skill.
  if (!fileParts.length) return { kind: 'ignore' };
  return { kind: 'file', directoryName, filePath: fileParts.join('/') };
}

/** Parse data only: no archive entry is written to disk or executed. */
export async function readSkillArchive(
  archive: Uint8Array,
  config: SkillsRepositoryConfig = getSkillsRepositoryConfig(),
): Promise<SkillsSnapshot> {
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
  const filesBySkill = new Map<string, Map<string, Uint8Array>>();
  const totals = new Map<string, { count: number; bytes: number }>();
  const excludedSkills = new Set<string>();
  let root: string | undefined;
  let foundGeneral = false;

  // Already decompressed under an absolute byte limit; do not permit another
  // compression layer to amplify the bounded input inside the archive parser.
  for await (const entry of entries(unpacked, { strict: true, maxDecompressionRatio: 1 })) {
    const { archiveRoot, pathWithinGeneral } = validateArchivePath(entry.path, root);
    root = archiveRoot;
    if (pathWithinGeneral === undefined) continue;
    foundGeneral = true;

    const selection = selectSkillEntry(pathWithinGeneral, entry.type);
    if (selection.kind === 'ignore') continue;
    if (selection.kind === 'skip-skill') {
      excludedSkills.add(selection.directoryName);
      continue;
    }

    const { directoryName, filePath } = selection;
    const previous = totals.get(directoryName) ?? { count: 0, bytes: 0 };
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
    totals.set(directoryName, total);
    const skillFiles = filesBySkill.get(directoryName) ?? new Map<string, Uint8Array>();
    skillFiles.set(filePath, bytes);
    filesBySkill.set(directoryName, skillFiles);
  }
  if (!foundGeneral) {
    throw new Error('Skills repository archive has no tableau-mcp-skills/general directory');
  }
  // Wait until the archive is fully read: a link can precede or follow its skill files.
  const snapshot: SkillSource[] = [];
  let selectedFiles = 0;
  for (const [directoryName, files] of filesBySkill) {
    if (excludedSkills.has(directoryName)) continue;
    snapshot.push({ directoryName, files });
    selectedFiles += files.size;
  }
  for (const directoryName of excludedSkills) {
    log({
      level: 'warning',
      logger: 'skills',
      message: `Skill ${JSON.stringify(directoryName)} contains a symbolic link; skipping.`,
    });
  }
  log({
    level: 'info',
    logger: 'skills',
    message: 'Parsed public skills repository snapshot.',
    data: { archiveRoot: root, selectedFiles },
  });
  return snapshot;
}

/** One archive fetch (including GitHub's download redirect), with no per-file requests. */
export async function fetchSkillFiles(): Promise<SkillsSnapshot> {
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
