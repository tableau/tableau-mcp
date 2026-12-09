import { createHash } from 'node:crypto';

import { lookup } from 'mime-types';

import { log } from '../logging/logger.js';
import { formatZodError } from '../utils/formatZodError.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { fetchSkillFiles, type SkillSourceFiles } from './repository.js';
import {
  type SkillEntry as SkillData,
  SkillFrontmatterSchema,
  type SkillResource,
} from './types.js';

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
};

const SKILL_MANIFEST = 'SKILL.md';
const LOGGER = 'skills';

/** Maximum number of whole skill entries returned by one `skills/list` page. */
export const MAX_SKILLS_PAGE_SIZE = 30;

// Use mime-types to find the file type for a file path; `lookup` returns `false`
// for unknown/extensionless files, so fall back to a binary type.
function mimeTypeFor(filePath: string): string {
  return lookup(filePath) || 'application/octet-stream';
}

/**
 * Every skill.md starts with a frontmatter that is denoted by surrounding '---' symbols. The
 * frontmatter contains the skill's name and description. We parse and return the information
 * in the frontmatter to be key value pairs based on the colon
 */
function parseFrontmatter(content: string): Record<string, unknown> {
  // Match a block of text beginning and ending with `---`, capturing its inner body
  // into match[1]. ^\uFEFF?  allows an optional UTF-8 byte-order mark
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  if (!match) {
    return {};
  }

  // For the information contained inside the frontmatter block, split the values
  // into key value pairs and return the final list of frontmatter information
  const frontmatter: Record<string, unknown> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon === -1) {
      continue;
    }
    const key = trimmed.slice(0, colon).trim();
    if (!key) {
      continue;
    }
    frontmatter[key] = trimmed.slice(colon + 1).trim();
  }
  return frontmatter;
}

function sha256(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function byUriAsc(a: { uri: string }, b: { uri: string }): number {
  return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0;
}

function makeRegistry(sortedEntries: SkillData[], fileEntries: SkillFile[]): SkillRegistry {
  const byUri = new Map<string, SkillData>(sortedEntries.map((e) => [e.uri, e]));
  return {
    list: (cursor) => {
      const offset = cursor === undefined ? 0 : decodeCursor(cursor, sortedEntries.length);
      const end = offset + MAX_SKILLS_PAGE_SIZE;
      const skills = sortedEntries.slice(offset, end);
      return end < sortedEntries.length ? { skills, nextCursor: encodeCursor(end) } : { skills };
    },
    get: (uri: string) => byUri.get(uri),
    files: () => fileEntries,
  };
}

/** Build a registry from one snapshot; malformed skills are skipped with a warning. */
export function buildSkillRegistry(sourceFiles: SkillSourceFiles): SkillRegistry {
  const groups = new Map<string, Map<string, Buffer>>();
  const invalidSkills = new Set<string>();
  for (const [path, bytes] of sourceFiles) {
    const [name, ...parts] = path.split('/');
    if (!parts.length || [name, ...parts].some((part) => part.startsWith('.'))) continue;
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ||
      parts.some(
        (part) =>
          !part || [...part].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
      )
    ) {
      invalidSkills.add(name);
      continue;
    }
    const group = groups.get(name) ?? new Map<string, Buffer>();
    // Own the snapshot bytes so source mutations cannot invalidate resource digests.
    group.set(parts.join('/'), Buffer.from(bytes));
    groups.set(name, group);
  }

  for (const name of invalidSkills) {
    groups.delete(name);
    log({
      level: 'warning',
      message: `Skill ${JSON.stringify(name)} has an invalid resource path; skipping.`,
      logger: LOGGER,
    });
  }

  const skillData: SkillData[] = [];
  const files: SkillFile[] = [];
  for (const [name, group] of groups) {
    const manifest = group.get(SKILL_MANIFEST);
    if (!manifest) {
      log({
        level: 'warning',
        message: `Skill "${name}" has no ${SKILL_MANIFEST}; skipping.`,
        logger: LOGGER,
      });
      continue;
    }
    const frontmatter = SkillFrontmatterSchema.safeParse(
      parseFrontmatter(manifest.toString('utf-8')),
    );
    if (!frontmatter.success) {
      log({
        level: 'warning',
        message: `Skill "${name}" ${SKILL_MANIFEST} has invalid frontmatter; skipping. ${formatZodError(frontmatter.error)}`,
        logger: LOGGER,
      });
      continue;
    }
    const skillResources: SkillResource[] = [];
    const sortedFiles = [...group.entries()];
    sortedFiles.sort(([firstPath], [secondPath]) => {
      if (firstPath < secondPath) return -1;
      if (firstPath > secondPath) return 1;
      return 0;
    });
    for (const [path, bytes] of sortedFiles) {
      const uri = `skill://${name}/${path.split('/').map(encodeURIComponent).join('/')}`;
      skillResources.push({ uri, digest: sha256(bytes), size: bytes.byteLength });
      // Return a copy so a caller cannot mutate the bytes behind a published digest.
      files.push({ uri, mimeType: mimeTypeFor(path), read: () => Buffer.from(bytes) });
    }
    // Add information from a single skill into the list of skillData.
    skillData.push({
      uri: `skill://${name}/${SKILL_MANIFEST}`,
      frontmatter: frontmatter.data,
      resources: skillResources,
    });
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

/** Share one initialization, including failures, across all client sessions in this process. */
export function getSkillRegistry(): Promise<SkillRegistry> {
  cached ??= fetchSkillFiles()
    .then(buildSkillRegistry)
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

/** Test-only: clear the process snapshot. Production refreshes by restarting. */
export function resetSkillRegistry(): void {
  cached = undefined;
}
