import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readSkillFixture } from './testFixtures.mock.js';

vi.mock('../logging/logger.js', () => ({
  log: vi.fn(),
}));

vi.mock('./repository.js', () => ({ fetchSkillFiles: vi.fn() }));

import { log } from '../logging/logger.js';
import { InvalidSkillsCursorError } from './cursor.js';
import {
  buildSkillRegistry,
  getSkillRegistry,
  getSkillRegistryIfReady,
  MAX_SKILLS_PAGE_SIZE,
  resetSkillRegistry,
  type SkillRegistry,
} from './registry.js';
import { fetchSkillFiles } from './repository.js';

// SHA-256 digest in the `sha256:<hex>` form the registry emits.
const registryDigest = (content: string | Buffer): string =>
  `sha256:${createHash('sha256').update(content).digest('hex')}`;

// Build a `---`-delimited frontmatter block from flat key/value pairs, plus a body.
const manifest = (frontmatter: Record<string, string>, body = 'Skill body.'): string => {
  const lines = Object.entries(frontmatter).map(([k, v]) => `${k}: ${v}`);
  return `---\n${lines.join('\n')}\n---\n\n${body}\n`;
};

// Log entries the code under test passed to the mocked logger, filtered by level.
const mockLogs = (level: string): Array<{ level: string; message: string }> =>
  vi
    .mocked(log)
    .mock.calls.map((c) => c[0])
    .filter((e) => e.level === level);

// Example description in the test skill's frontmatter
const DESCRIPTION =
  'A minimal test skill used to verify the skills-over-mcp wiring end to end. Prints a start ' +
  "marker, lists the user's Tableau workbooks with the list-workbooks tool, and prints a " +
  'completion marker.';

const body = (name: string): string =>
  [
    `# ${name}`,
    '',
    'A skill for exercising the skills-over-mcp path. Follow these steps in order.',
    '',
    '## Instructions',
    '',
    '1. Print `this is a test skill.`',
    "2. Use the `list-workbooks` tool to list all of the user's workbooks.",
    '3. Print `test skill complete`.',
  ].join('\n');

const skillManifest = (name: string): string =>
  manifest({ name, description: DESCRIPTION }, body(name));

const readme = (name: string): string =>
  `# ${name}\n\nA test skill used to verify the **skills-over-mcp** integration end to end.\n`;

const LIST_WORKBOOKS_REF =
  '# Listing workbooks\n\nSupporting reference for the list-workbooks step. Use the ' +
  '`list-workbooks` tool; no parameters are required to list everything.\n';

describe('registry', () => {
  let skillsDir: string;

  // Create a file at a specified path
  const writeMockFile = (relPath: string, content: string): void => {
    const fullPath = join(skillsDir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  };

  // Create `<name>/SKILL.md` file plus any extra `relPath -> content` files.
  const createSkillManifest = (
    name: string,
    manifestText: string,
    files: Record<string, string> = {},
  ): void => {
    writeMockFile(join(name, 'SKILL.md'), manifestText);
    for (const [rel, content] of Object.entries(files)) {
      writeMockFile(join(name, rel), content);
    }
  };

  // Write a full skill (SKILL.md + README + reference files)
  const writeTestSkill = (name = 'test-skill', extraFiles: Record<string, string> = {}): void =>
    createSkillManifest(name, skillManifest(name), {
      'README.md': readme(name),
      'skill-expertise/list-workbooks.md': LIST_WORKBOOKS_REF,
      ...extraFiles,
    });

  beforeEach(() => {
    skillsDir = mkdtempSync(join(tmpdir(), 'skills-registry-'));
    vi.clearAllMocks();
    resetSkillRegistry();
    vi.mocked(fetchSkillFiles).mockResolvedValue([]);
  });

  afterEach(() => {
    rmSync(skillsDir, { recursive: true, force: true });
  });

  describe('frontmatter parsing', () => {
    it('parses the name and description from a test-skill-style manifest', () => {
      writeTestSkill('test-skill');

      const { skills } = buildSkillRegistry(readSkillFixture(skillsDir)).list();

      expect(skills).toHaveLength(1);
      expect(skills[0].frontmatter).toEqual({ name: 'test-skill', description: DESCRIPTION });
    });

    it('skips a skill whose SKILL.md is missing required frontmatter', () => {
      createSkillManifest('test-skill', manifest({ name: 'test-skill' }, body('test-skill'))); // no description

      const registry = buildSkillRegistry(readSkillFixture(skillsDir));

      expect(registry.list().skills).toHaveLength(0);
      // An invalid skill contributes no files to be served as resources either.
      expect(registry.files()).toHaveLength(0);
      const { message } = mockLogs('warning')[0];
      expect(message).toContain('has invalid frontmatter');
      expect(message).toContain('"description"');
    });

    it('keeps extra frontmatter keys beyond name and description', () => {
      createSkillManifest(
        'test-skill',
        manifest({ name: 'test-skill', description: DESCRIPTION, license: 'MIT' }),
      );

      const { skills } = buildSkillRegistry(readSkillFixture(skillsDir)).list();

      expect(skills[0].frontmatter).toEqual({
        name: 'test-skill',
        description: DESCRIPTION,
        license: 'MIT',
      });
    });

    it('skips a skill with no frontmatter block at all', () => {
      createSkillManifest('test-skill', '# test-skill\n\nNo frontmatter here.\n');

      const { skills } = buildSkillRegistry(readSkillFixture(skillsDir)).list();

      expect(skills).toHaveLength(0);
      expect(mockLogs('warning')).toHaveLength(1);
    });

    it('skips a directory that has no SKILL.md', () => {
      writeMockFile(join('test-skill', 'README.md'), readme('test-skill')); // README but no manifest

      const { skills } = buildSkillRegistry(readSkillFixture(skillsDir)).list();

      expect(skills).toHaveLength(0);
      expect(mockLogs('warning')[0].message).toContain('has no SKILL.md');
    });
  });

  describe('resource digests and sizes', () => {
    it('computes the SHA-256 digest and raw byte size for every file, including SKILL.md', () => {
      const manifestText = skillManifest('test-skill');
      writeTestSkill('test-skill');

      const entry = buildSkillRegistry(readSkillFixture(skillsDir)).get(
        'skill://test-skill/SKILL.md',
      );

      expect(entry).toBeDefined();
      expect(entry!.resources).toHaveLength(3);
      const byUri = Object.fromEntries(entry!.resources.map((r) => [r.uri, r]));

      const manifestResource = byUri['skill://test-skill/SKILL.md'];
      expect(manifestResource.digest).toBe(registryDigest(manifestText));
      expect(manifestResource.size).toBe(Buffer.byteLength(manifestText));

      const refResource = byUri['skill://test-skill/skill-expertise/list-workbooks.md'];
      expect(refResource.digest).toBe(registryDigest(LIST_WORKBOOKS_REF));
      expect(refResource.size).toBe(Buffer.byteLength(LIST_WORKBOOKS_REF));
      expect(refResource.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    });

    it('includes nested files with forward-slash relative URIs', () => {
      writeTestSkill('test-skill');

      const uris = buildSkillRegistry(readSkillFixture(skillsDir))
        .get('skill://test-skill/SKILL.md')!
        .resources.map((r) => r.uri);

      expect(uris).toContain('skill://test-skill/skill-expertise/list-workbooks.md');
    });
  });

  describe('files()', () => {
    it('returns snapshot bytes and a mime type for every skill file', () => {
      writeTestSkill('test-skill', { LICENSE: 'MIT' }); // extensionless → binary fallback

      const files = buildSkillRegistry(readSkillFixture(skillsDir)).files();
      const byUri = Object.fromEntries(files.map((f) => [f.uri, f]));

      expect(byUri['skill://test-skill/SKILL.md'].mimeType).toBe('text/markdown');
      expect(byUri['skill://test-skill/README.md'].mimeType).toBe('text/markdown');
      expect(byUri['skill://test-skill/skill-expertise/list-workbooks.md'].mimeType).toBe(
        'text/markdown',
      );
      expect(byUri['skill://test-skill/SKILL.md'].read().toString()).toBe(
        skillManifest('test-skill'),
      );
      expect(byUri['skill://test-skill/LICENSE'].mimeType).toBe('application/octet-stream');
    });
  });

  it('serves the same bytes as the digest after source or returned buffers change', () => {
    const bytes = Buffer.from(skillManifest('snapshot'));
    const original = Buffer.from(bytes);
    const sourceFiles = new Map([['SKILL.md', bytes]]);
    const source = [{ directoryName: 'snapshot', files: sourceFiles }];
    const registry = buildSkillRegistry(source);
    bytes.fill(0);
    sourceFiles.clear();
    source.splice(0);
    registry.files()[0].read().fill(0);
    expect(registry.files()[0].read()).toEqual(original);
    expect(registry.list().skills[0].resources[0]).toMatchObject({
      digest: registryDigest(original),
      size: original.byteLength,
    });
  });

  it('encodes special characters in nested resource paths consistently', () => {
    const registry = buildSkillRegistry([
      {
        directoryName: 'example',
        files: new Map([
          ['SKILL.md', Buffer.from(skillManifest('example'))],
          ['references/café #1?%.md', Buffer.from('Reference')],
        ]),
      },
    ]);
    const uri = 'skill://example/references/caf%C3%A9%20%231%3F%25.md';
    expect(registry.get('skill://example/SKILL.md')!.resources.map((r) => r.uri)).toContain(uri);
    expect(
      registry
        .files()
        .find((f) => f.uri === uri)!
        .read()
        .toString(),
    ).toBe('Reference');
  });

  it.each(['bad name', 'example'])(
    'skips the whole invalid skill %s in either file order',
    (name) => {
      const invalidPath = name === 'example' ? 'ref\n.md' : 'SKILL.md';
      const invalidFiles: Array<[string, Buffer]> = [
        ['SKILL.md', Buffer.from(skillManifest(name))],
        [invalidPath, Buffer.from('Invalid resource')],
        ['reference.md', Buffer.from('Reference')],
      ];
      for (const entries of [invalidFiles, [...invalidFiles].reverse()]) {
        vi.clearAllMocks();
        const registry = buildSkillRegistry([
          { directoryName: name, files: new Map(entries) },
          {
            directoryName: 'valid',
            files: new Map([['SKILL.md', Buffer.from(skillManifest('valid'))]]),
          },
        ]);
        expect(registry.list().skills.map((skill) => skill.uri)).toEqual([
          'skill://valid/SKILL.md',
        ]);
        expect(registry.files().map((file) => file.uri)).toEqual(['skill://valid/SKILL.md']);
        expect(mockLogs('warning')).toHaveLength(1);
        expect(mockLogs('warning')[0].message).toContain('invalid resource path');
      }
    },
  );

  it('excludes a skill with an empty resource path segment', () => {
    const registry = buildSkillRegistry([
      {
        directoryName: 'example',
        files: new Map([
          ['SKILL.md', Buffer.from(skillManifest('example'))],
          ['/ref.md', Buffer.from('Invalid resource')],
        ]),
      },
    ]);
    expect(registry.list().skills).toEqual([]);
    expect(registry.files()).toEqual([]);
  });

  describe('discovery, sorting, and lookup', () => {
    it('loads multiple skills sorted by URI and ignores non-directory entries', () => {
      writeTestSkill('test-skill');
      writeTestSkill('another-skill');
      writeMockFile('stray.txt', 'not a skill'); // top-level file must be ignored

      const registry = buildSkillRegistry(readSkillFixture(skillsDir));

      expect(registry.list().skills.map((s) => s.uri)).toEqual([
        'skill://another-skill/SKILL.md',
        'skill://test-skill/SKILL.md',
      ]);
      // files() is also sorted by URI (each skill contributes SKILL.md + README + reference)
      const uris = registry.files().map((f) => f.uri);
      expect(uris).toHaveLength(6);
      expect(uris).toEqual([...uris].sort());
    });

    it('get() returns the entry for a known URI and undefined otherwise', () => {
      writeTestSkill('test-skill');

      const registry = buildSkillRegistry(readSkillFixture(skillsDir));

      expect(registry.get('skill://test-skill/SKILL.md')?.uri).toBe('skill://test-skill/SKILL.md');
      expect(registry.get('skill://nope/SKILL.md')).toBeUndefined();
    });
  });

  describe('ignored files', () => {
    const REAL_URIS = [
      'skill://test-skill/README.md',
      'skill://test-skill/SKILL.md',
      'skill://test-skill/skill-expertise/list-workbooks.md',
    ];

    it('skips dotfiles and dot-directories within a skill', () => {
      writeTestSkill('test-skill', {
        '.DS_Store': 'finder metadata',
        '.git/config': '[core]',
        'skill-expertise/.list-workbooks.md.swp': 'vim swap',
      });

      const registry = buildSkillRegistry(readSkillFixture(skillsDir));

      expect(registry.files().map((f) => f.uri)).toEqual(REAL_URIS);
      expect(
        registry
          .get('skill://test-skill/SKILL.md')!
          .resources.map((r) => r.uri)
          .sort(),
      ).toEqual(REAL_URIS);
    });

    it('skips dot-directories at the skills root without warning', () => {
      writeTestSkill('test-skill');
      writeMockFile('.git/HEAD', 'ref: refs/heads/main');

      const registry = buildSkillRegistry(readSkillFixture(skillsDir));

      expect(registry.list().skills.map((s) => s.uri)).toEqual(['skill://test-skill/SKILL.md']);
      expect(mockLogs('warning')).toHaveLength(0);
    });
  });

  describe('empty and missing directories', () => {
    it('returns an empty registry for an empty skills directory', () => {
      const registry = buildSkillRegistry(readSkillFixture(skillsDir));

      expect(registry.list().skills).toEqual([]);
      expect(registry.files()).toEqual([]);
    });
  });

  describe('pagination', () => {
    const N = MAX_SKILLS_PAGE_SIZE;
    const tinyUri = (i: number): string => `skill://skill-${String(i).padStart(4, '0')}/SKILL.md`;

    // Tiny valid skills with zero-padded names so URI order matches creation order.
    const writeTinySkills = (count: number): void => {
      for (let i = 0; i < count; i++) {
        const name = `skill-${String(i).padStart(4, '0')}`;
        createSkillManifest(name, manifest({ name, description: 'tiny' }));
      }
    };

    // Follow nextCursor until it is omitted, returning every page.
    const collectPages = (registry: SkillRegistry): Array<ReturnType<SkillRegistry['list']>> => {
      const pages: Array<ReturnType<SkillRegistry['list']>> = [];
      let cursor: string | undefined;
      do {
        // A repeated or non-advancing cursor must fail fast rather than loop forever.
        expect(pages.length).toBeLessThanOrEqual(10);
        const page = registry.list(cursor);
        pages.push(page);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return pages;
    };

    it.each([
      [0, [0]],
      [1, [1]],
      [N, [N]],
      [N + 1, [N, 1]],
      [2 * N, [N, N]],
      [2 * N + 1, [N, N, 1]],
      [100, [30, 30, 30, 10]],
    ])('pages %i skills as %j with no gaps or duplicates', (count, pageSizes) => {
      writeTinySkills(count);

      const pages = collectPages(buildSkillRegistry(readSkillFixture(skillsDir)));

      expect(pages.map((p) => p.skills.length)).toEqual(pageSizes);
      pages.forEach((page, i) => {
        // Only a non-final page carries nextCursor; the final page omits the key entirely.
        expect('nextCursor' in page).toBe(i < pages.length - 1);
      });
      expect(pages.flatMap((p) => p.skills.map((s) => s.uri))).toEqual(
        Array.from({ length: count }, (_, i) => tinyUri(i)),
      );
    });

    it('returns the same page for the same cursor', () => {
      writeTinySkills(2 * N + 1);
      const registry = buildSkillRegistry(readSkillFixture(skillsDir));
      const { nextCursor } = registry.list();

      expect(registry.list(nextCursor)).toEqual(registry.list(nextCursor));
      expect(registry.list(nextCursor).skills[0].uri).toBe(tinyUri(N));
    });

    it('keeps get() and files() complete beyond the first page', () => {
      writeTinySkills(N + 1);
      const registry = buildSkillRegistry(readSkillFixture(skillsDir));

      expect(registry.list().skills.map((s) => s.uri)).not.toContain(tinyUri(N));
      expect(registry.get(tinyUri(N))?.uri).toBe(tinyUri(N));
      expect(registry.files()).toHaveLength(N + 1);
    });

    it('returns every resource of an entry, however many it has', () => {
      const extra = Object.fromEntries(
        Array.from({ length: 120 }, (_, i) => [`refs/file-${i}.md`, `ref ${i}`]),
      );
      createSkillManifest('big', manifest({ name: 'big', description: 'many files' }), extra);

      const entry = buildSkillRegistry(readSkillFixture(skillsDir)).list().skills[0];

      expect(entry.uri).toBe('skill://big/SKILL.md');
      expect(entry.resources).toHaveLength(121);
    });

    it('rejects an invalid cursor with the cursor module error', () => {
      writeTinySkills(N + 1);

      expect(() => buildSkillRegistry(readSkillFixture(skillsDir)).list('invalid!')).toThrow(
        InvalidSkillsCursorError,
      );
    });
  });

  describe('getSkillRegistry / resetSkillRegistry', () => {
    it('shares one in-flight download across concurrent callers and later reads', async () => {
      const files = [
        {
          directoryName: 'inventory',
          files: new Map([['SKILL.md', Buffer.from(skillManifest('inventory'))]]),
        },
      ];
      let finish!: (value: typeof files) => void;
      vi.mocked(fetchSkillFiles).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const first = getSkillRegistry();
      const second = getSkillRegistry();
      expect(getSkillRegistryIfReady()).toBeUndefined();
      expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
      finish(files);
      const registry = await first;
      expect(await second).toBe(registry);
      expect(getSkillRegistryIfReady()).toBe(registry);
      const entry = registry.list().skills[0];
      expect(registry.get(entry.uri)).toBe(entry);
      expect(registry.files()[0].read().toString()).toBe(skillManifest('inventory'));
      expect(await getSkillRegistry()).toBe(registry);
      expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
    });

    it('caches a failed download without retries until reset', async () => {
      const failure = new Error('download unavailable');
      vi.mocked(fetchSkillFiles).mockRejectedValue(failure);
      await expect(getSkillRegistry()).rejects.toBe(failure);
      expect(getSkillRegistryIfReady()).toBeUndefined();
      await expect(getSkillRegistry()).rejects.toBe(failure);
      expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
      expect(mockLogs('warning')).toHaveLength(1);
      resetSkillRegistry();
      vi.mocked(fetchSkillFiles).mockResolvedValue([]);
      expect(getSkillRegistryIfReady()).toBeUndefined();
      expect((await getSkillRegistry()).list().skills).toEqual([]);
      expect(fetchSkillFiles).toHaveBeenCalledTimes(2);
    });

    it('memoizes the registry across calls and rebuilds after reset', async () => {
      const first = await getSkillRegistry();
      const second = await getSkillRegistry();
      expect(second).toBe(first);

      resetSkillRegistry();
      const third = await getSkillRegistry();
      expect(third).not.toBe(first);
    });
  });
});
