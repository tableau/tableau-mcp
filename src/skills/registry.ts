import { skillEntry } from '@modelcontextprotocol/server/ext/skills';
import { lookup } from 'mime-types';

import { log } from '../logging/logger.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { fetchSkillFiles, type SkillsSnapshot } from './repository.js';
import { type SkillEntry as SkillData, SkillEntrySchema } from './types.js';

/** Representation of a single skill file */
export type SkillFile = {
  uri: string;
  read: () => Buffer;
  mimeType: string;
};

/**
 * Read-only view over a snapshot of skill files. Built once and memoized (see
 * `getSkillRegistry`). The accessor methods close over the immutable, pre-sorted data.
 */
export type SkillRegistry = {
  list: (cursor?: string) => { skills: SkillData[]; nextCursor?: string };
  get: (uri: string) => SkillData | undefined;
  files: () => SkillFile[];
  getFile: (uri: string) => SkillFile | undefined;
};

const SKILL_MANIFEST = 'SKILL.md';
const LOGGER = 'skills';

/** Maximum number of whole skill entries returned by one `skills/list` page. */
export const MAX_SKILLS_PAGE_SIZE = 30;

// mime-types has no Python mapping. Expose source as text so clients can read helper scripts.
// Unknown/extensionless files still use the binary fallback; reads also validate UTF-8.
function mimeTypeFor(filePath: string): string {
  return /\.py$/i.test(filePath) ? 'text/x-python' : lookup(filePath) || 'application/octet-stream';
}

function byUriAsc(a: { uri: string }, b: { uri: string }): number {
  return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0;
}

function makeRegistry(sortedEntries: SkillData[], fileEntries: SkillFile[]): SkillRegistry {
  const byUri = new Map<string, SkillData>(sortedEntries.map((e) => [e.uri, e]));
  const filesByUri = new Map(fileEntries.map((file) => [file.uri, file]));
  return {
    list: (cursor) => {
      const offset = cursor === undefined ? 0 : decodeCursor(cursor, sortedEntries.length);
      const end = offset + MAX_SKILLS_PAGE_SIZE;
      const skills = sortedEntries.slice(offset, end);
      return end < sortedEntries.length ? { skills, nextCursor: encodeCursor(end) } : { skills };
    },
    get: (uri: string) => byUri.get(uri),
    files: () => fileEntries,
    getFile: (uri) => filesByUri.get(uri),
  };
}

/** Build a registry from one snapshot; malformed skills are skipped with a warning. */
export async function buildSkillRegistry(snapshot: SkillsSnapshot): Promise<SkillRegistry> {
  const skillData: SkillData[] = [];
  const files: SkillFile[] = [];
  for (const { directoryName: name, files: sourceFiles } of snapshot) {
    if (name.startsWith('.')) continue;
    const visibleFiles = [...sourceFiles].filter(
      ([path]) => !path.split('/').some((part) => part.startsWith('.')),
    );
    const invalidPath = visibleFiles.some(([path]) =>
      path
        .split('/')
        .some(
          (part) =>
            !part ||
            [...part].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
        ),
    );
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || invalidPath) {
      log({
        level: 'warning',
        message: `Skill ${JSON.stringify(name)} has an invalid resource path; skipping.`,
        logger: LOGGER,
      });
      continue;
    }
    // Own the snapshot bytes so source mutations cannot invalidate resource digests.
    const skillFiles = new Map(visibleFiles.map(([path, bytes]) => [path, Buffer.from(bytes)]));
    const manifest = skillFiles.get(SKILL_MANIFEST);
    if (!manifest) {
      log({
        level: 'warning',
        message: `Skill "${name}" has no ${SKILL_MANIFEST}; skipping.`,
        logger: LOGGER,
      });
      continue;
    }
    let entry: SkillData;
    try {
      entry = SkillEntrySchema.parse(await skillEntry(name, Object.fromEntries(skillFiles)));
    } catch (error) {
      log({
        level: 'warning',
        message: `Skill "${name}" has an invalid ${SKILL_MANIFEST}; skipping.`,
        logger: LOGGER,
        data: error,
      });
      continue;
    }
    // Use the SDK's advertised URI spelling for lookup and reads as well as discovery.
    for (const { uri } of entry.resources) {
      const path = new URL(uri).pathname.slice(1).split('/').map(decodeURIComponent).join('/');
      const bytes = skillFiles.get(path)!;
      // Return a copy so a caller cannot mutate the bytes behind a published digest.
      files.push({ uri, mimeType: mimeTypeFor(path), read: () => Buffer.from(bytes) });
    }
    skillData.push(entry);
  }
  skillData.sort(byUriAsc);
  files.sort(byUriAsc);
  log({
    level: 'info',
    message: `Loaded ${skillData.length} skill(s) from the skills snapshot.`,
    logger: LOGGER,
  });
  return makeRegistry(skillData, files);
}

let cached: Promise<SkillRegistry> | undefined;
let readyRegistry: SkillRegistry | undefined;

/** Share one initialization, including failures, across all client sessions in this process. */
export function getSkillRegistry(): Promise<SkillRegistry> {
  cached ??= fetchSkillFiles()
    .then(async (snapshot) => {
      readyRegistry = await buildSkillRegistry(snapshot);
      return readyRegistry;
    })
    .catch((error: unknown) => {
      log({
        level: 'warning',
        message: 'Could not load the public skills repository; restart the server to retry.',
        logger: LOGGER,
        data: error,
      });
      throw error;
    });
  return cached;
}

/** Start the shared load without delaying resource enumeration or propagating its failure. */
export function getSkillRegistryIfReady(): SkillRegistry | undefined {
  // Loading failures are logged once above and remain explicit on skills/list, skills/get and reads.
  void getSkillRegistry().catch(() => undefined);
  return readyRegistry;
}

/** Test-only: clear the process snapshot. Production refreshes by restarting. */
export function resetSkillRegistry(): void {
  cached = undefined;
  readyRegistry = undefined;
}
