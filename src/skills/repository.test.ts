import { gunzipSync, gzipSync } from 'node:zlib';

import { create, Pax, WriteEntry } from 'tar';

vi.mock('../logging/logger.js', () => ({ log: vi.fn() }));

import { log } from '../logging/logger.js';
import { fetchSkillFiles, readSkillArchive, SKILLS_ARCHIVE_URL } from './repository.js';

const ROOT = 'tableau-tableau-ai-utilities-abcdef0';
const GENERAL = `${ROOT}/tableau-mcp-skills/general`;
const MANIFEST = '---\nname: inventory\ndescription: List workbooks\n---\nInstructions.\n';
const DOWNLOAD = 'https://codeload.github.com/tableau/tableau-ai-utilities/legacy.tar.gz/main';

beforeEach(() => {
  vi.stubEnv('SKILLS_MAX_DOWNLOAD_BYTES', '1048576');
  vi.stubEnv('SKILLS_MAX_ARCHIVE_BYTES', '4194304');
  vi.stubEnv('SKILLS_MAX_SKILL_BYTES', '65536');
  vi.stubEnv('SKILLS_MAX_SKILL_FILES', '16');
  vi.stubEnv('SKILLS_DOWNLOAD_TIMEOUT_MS', '5000');
});

async function archive(files: WriteEntry[]): Promise<Uint8Array<ArrayBuffer>> {
  const stream = create({ gzip: true, preservePaths: true }, files);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const file = (path: string, body = MANIFEST): WriteEntry => new WriteEntry({ path }, body);
const validArchive = (): Promise<Uint8Array<ArrayBuffer>> =>
  archive([
    file(`${GENERAL}/inventory/SKILL.md`),
    file(`${GENERAL}/inventory/README.md`, 'Read me'),
    file(`${GENERAL}/inventory/skill-expertise/list-workbooks.md`, 'Reference: café'),
  ]);

describe('readSkillArchive', () => {
  it('reads only general skills, including nested references and binary bytes', async () => {
    const bytes = new Uint8Array([0, 128, 255]);
    const result = await readSkillArchive(
      await archive([
        file(`${GENERAL}/inventory/SKILL.md`),
        file(`${GENERAL}/inventory/skill-expertise/list-workbooks.md`, 'café'),
        new WriteEntry({ path: `${GENERAL}/inventory/image.bin` }, bytes),
        file(`${GENERAL}/inventory/.hidden`, 'ignored'),
        file(`${ROOT}/tableau-mcp-skills/claude/other/SKILL.md`),
        file(`${ROOT}/tableau-mcp-skills/general-other/other/SKILL.md`),
        file(`${ROOT}/tableau-skills/tableau-studio/other/SKILL.md`),
      ]),
    );
    expect(
      result
        .flatMap(({ directoryName, files }) =>
          [...files.keys()].map((path) => `${directoryName}/${path}`),
        )
        .sort(),
    ).toEqual([
      'inventory/SKILL.md',
      'inventory/image.bin',
      'inventory/skill-expertise/list-workbooks.md',
    ]);
    expect(Buffer.from(result[0].files.get('image.bin')!)).toEqual(Buffer.from(bytes));
    expect(Buffer.from(result[0].files.get('skill-expertise/list-workbooks.md')!).toString()).toBe(
      'café',
    );
  });

  it('preserves skill boundaries with paths relative to each skill directory', async () => {
    const snapshot = await readSkillArchive(
      await archive([
        file(`${GENERAL}/first/SKILL.md`, 'First manifest'),
        file(`${GENERAL}/second/references/shared.md`, 'Second reference'),
        file(`${GENERAL}/first/references/shared.md`, 'First reference'),
        file(`${GENERAL}/second/SKILL.md`, 'Second manifest'),
        file(`${GENERAL}/README.md`, 'Category documentation'),
      ]),
    );
    expect(snapshot.map((skill) => skill.directoryName)).toEqual(['first', 'second']);
    expect([...snapshot[0].files.keys()]).toEqual(['SKILL.md', 'references/shared.md']);
    expect(Buffer.from(snapshot[0].files.get('references/shared.md')!).toString()).toBe(
      'First reference',
    );
    expect(Buffer.from(snapshot[1].files.get('references/shared.md')!).toString()).toBe(
      'Second reference',
    );
  });

  it('ignores unsafe-looking filenames outside general without serving them', async () => {
    const snapshot = await readSkillArchive(
      await archive([
        file(`${GENERAL}/inventory/SKILL.md`),
        file(`${ROOT}/other/../unsafe.md`),
        file(`${ROOT}/other/back\\slash.md`),
      ]),
    );
    expect(snapshot).toHaveLength(1);
    expect([...snapshot[0].files.keys()]).toEqual(['SKILL.md']);
  });

  it('still rejects budget overruns in a symlink-excluded skill in either order', async () => {
    vi.stubEnv('SKILLS_MAX_SKILL_BYTES', '128');
    const entries = [
      new WriteEntry({
        path: `${GENERAL}/excluded/link`,
        type: 'SymbolicLink',
        linkpath: '../other',
      }),
      file(`${GENERAL}/excluded/large.bin`, 'x'.repeat(129)),
    ];
    for (const ordered of [entries, [...entries].reverse()]) {
      await expect(readSkillArchive(await archive(ordered))).rejects.toThrow('128 bytes');
    }
  });

  it('still rejects unsupported types in a symlink-excluded skill in either order', async () => {
    const entries = [
      new WriteEntry({
        path: `${GENERAL}/excluded/link`,
        type: 'SymbolicLink',
        linkpath: '../other',
      }),
      new WriteEntry({ path: `${GENERAL}/excluded/fifo`, type: 'FIFO' }),
    ];
    for (const ordered of [entries, [...entries].reverse()]) {
      await expect(readSkillArchive(await archive(ordered))).rejects.toThrow('non-regular');
    }
  });

  it('accepts GitHub-shaped global and per-file PAX headers and logs provenance', async () => {
    const data = gunzipSync(
      await archive([
        new WriteEntry({ path: `${ROOT}/`, type: 'Directory' }),
        file(`${GENERAL}/inventory/SKILL.md`),
      ]),
    );
    const globalHeader = new Pax({ comment: 'abcdef0123456789' }, true).encode();
    const fileHeader = new Pax({ path: `${GENERAL}/inventory/SKILL.md` }).encode();
    // Insert per-file metadata after the root directory and before the manifest.
    const tar = Buffer.concat([
      globalHeader,
      data.subarray(0, 512),
      fileHeader,
      data.subarray(512),
    ]);
    const result = await readSkillArchive(gzipSync(tar));
    expect(result[0].directoryName === 'inventory' && result[0].files.has('SKILL.md')).toBe(true);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { archiveRoot: ROOT, selectedFiles: 1 },
      }),
    );
  });

  it('accepts a valid empty general directory', async () => {
    const result = await readSkillArchive(
      await archive([new WriteEntry({ path: `${GENERAL}/`, type: 'Directory' })]),
    );
    expect(result).toHaveLength(0);
  });

  it('rejects an archive missing the general subtree', async () => {
    await expect(readSkillArchive(await archive([file(`${ROOT}/README.md`)]))).rejects.toThrow(
      'no tableau-mcp-skills/general',
    );
  });

  it.each([
    `${GENERAL}/inventory/../outside.md`,
    `/${GENERAL}/inventory/SKILL.md`,
    `${GENERAL}/inventory/back\\slash.md`,
    'unexpected-root/tableau-mcp-skills/general/inventory/SKILL.md',
  ])('rejects an unsafe or unexpected path: %s', async (path) => {
    await expect(readSkillArchive(await archive([file(path)]))).rejects.toThrow();
  });

  it.each(['Link', 'FIFO'] as const)('rejects %s entries in general', async (type) => {
    const data = await archive([
      new WriteEntry({ path: `${GENERAL}/inventory/link`, type, linkpath: '../../outside' }),
    ]);
    await expect(readSkillArchive(data)).rejects.toThrow('non-regular');
  });

  it.each(['inventory/assets', 'inventory'])(
    'excludes a symlink-containing skill at %s in either entry order',
    async (path) => {
      const entries = [
        file(`${GENERAL}/inventory/SKILL.md`),
        new WriteEntry({ path: `${GENERAL}/${path}`, type: 'SymbolicLink', linkpath: '../shared' }),
        file(`${GENERAL}/inventory/reference.md`, 'Reference'),
      ];
      for (const ordered of [entries, [...entries].reverse()]) {
        const result = await readSkillArchive(
          await archive([...ordered, file(`${GENERAL}/valid/SKILL.md`)]),
        );
        expect(
          result.flatMap(({ directoryName, files }) =>
            [...files.keys()].map((path) => `${directoryName}/${path}`),
          ),
        ).toEqual(['valid/SKILL.md']);
        expect(log).toHaveBeenCalledWith(
          expect.objectContaining({
            level: 'warning',
            message: expect.stringContaining('symbolic link'),
          }),
        );
      }
    },
  );

  it('ignores hidden symlinks without excluding a valid skill', async () => {
    const result = await readSkillArchive(
      await archive([
        file(`${GENERAL}/inventory/SKILL.md`),
        new WriteEntry({
          path: `${GENERAL}/inventory/.cache`,
          type: 'SymbolicLink',
          linkpath: '../shared',
        }),
      ]),
    );
    expect(
      result.flatMap(({ directoryName, files }) =>
        [...files.keys()].map((path) => `${directoryName}/${path}`),
      ),
    ).toEqual(['inventory/SKILL.md']);
  });

  it('rejects a linked general root', async () => {
    await expect(
      readSkillArchive(
        await archive([
          new WriteEntry({ path: GENERAL, type: 'SymbolicLink', linkpath: '../shared' }),
        ]),
      ),
    ).rejects.toThrow('non-regular');
  });

  it('rejects multiple archive roots', async () => {
    await expect(
      readSkillArchive(
        await archive([
          file(`${GENERAL}/inventory/SKILL.md`),
          file('tableau-tableau-ai-utilities-1234567/README.md'),
        ]),
      ),
    ).rejects.toThrow('Unexpected root');
  });

  it('rejects corrupt or truncated gzip input', async () => {
    await expect(readSkillArchive(Buffer.from('invalid archive'))).rejects.toThrow();
    const data = await validArchive();
    await expect(readSkillArchive(data.slice(0, data.length / 2))).rejects.toThrow();
  });

  it('rejects truncated tar data even inside a valid gzip stream', async () => {
    const tar = gunzipSync(await validArchive());
    await expect(readSkillArchive(gzipSync(tar.subarray(0, tar.length - 1025)))).rejects.toThrow(
      'Truncated',
    );
  });

  it('limits decompressed bytes', async () => {
    const data = await validArchive();
    vi.stubEnv('SKILLS_MAX_ARCHIVE_BYTES', String(gunzipSync(data).byteLength - 512));
    await expect(readSkillArchive(data)).rejects.toMatchObject({ code: 'ERR_BUFFER_TOO_LARGE' });
  });

  it('enforces the configured per-skill file and byte budgets', async () => {
    vi.stubEnv('SKILLS_MAX_SKILL_FILES', '2');
    await expect(
      readSkillArchive(
        await archive(
          Array.from({ length: 3 }, (_, i) => file(`${GENERAL}/inventory/${i}.md`, '')),
        ),
      ),
    ).rejects.toThrow('2 files or 65536 bytes');
    vi.stubEnv('SKILLS_MAX_SKILL_BYTES', '128');
    await expect(
      readSkillArchive(
        await archive([
          new WriteEntry({ path: `${GENERAL}/inventory/large.bin` }, new Uint8Array(129)),
        ]),
      ),
    ).rejects.toThrow('2 files or 128 bytes');
  });

  it('accepts files exactly at the configured per-skill budgets', async () => {
    vi.stubEnv('SKILLS_MAX_SKILL_FILES', '2');
    vi.stubEnv('SKILLS_MAX_SKILL_BYTES', '128');
    const files = await readSkillArchive(
      await archive([
        file(`${GENERAL}/inventory/a.md`, 'a'.repeat(64)),
        file(`${GENERAL}/inventory/b.md`, 'b'.repeat(64)),
      ]),
    );
    expect(files).toHaveLength(1);
    expect(files[0].directoryName).toBe('inventory');
    expect(files[0].files.size).toBe(2);
    expect([...files[0].files.values()].reduce((size, bytes) => size + bytes.byteLength, 0)).toBe(
      128,
    );
  });

  it('accepts a tar exactly at the configured decompressed budget', async () => {
    const data = await validArchive();
    vi.stubEnv('SKILLS_MAX_ARCHIVE_BYTES', String(gunzipSync(data).byteLength));
    expect((await readSkillArchive(data))[0].files.size).toBe(3);
  });
});

describe('fetchSkillFiles', () => {
  const mockFetch = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('rejects invalid configuration before attempting a download', async () => {
    vi.stubEnv('SKILLS_MAX_DOWNLOAD_BYTES', '0');
    await expect(fetchSkillFiles()).rejects.toThrow('SKILLS_MAX_DOWNLOAD_BYTES');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('uses the configured network timeout', async () => {
    vi.stubEnv('SKILLS_DOWNLOAD_TIMEOUT_MS', '1234');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      mockFetch.mockResolvedValue(new Response(await validArchive()));
      await fetchSkillFiles();
      expect(timeout).toHaveBeenCalledWith(1234);
    } finally {
      timeout.mockRestore();
    }
  });

  it('accepts a response exactly at the configured download budget', async () => {
    const data = await validArchive();
    vi.stubEnv('SKILLS_MAX_DOWNLOAD_BYTES', String(data.byteLength));
    mockFetch.mockResolvedValue(new Response(data));
    expect((await fetchSkillFiles())[0].files.size).toBe(3);
  });

  it.each([301, 302, 303, 307, 308])(
    'follows HTTP %s once without per-file requests or credentials',
    async (status) => {
      const bytes = await validArchive();
      mockFetch
        .mockResolvedValueOnce(new Response(null, { status, headers: { location: DOWNLOAD } }))
        .mockResolvedValueOnce(new Response(bytes));
      const files = await fetchSkillFiles();
      expect(files[0].files.size).toBe(3);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[0][0]).toBe(SKILLS_ARCHIVE_URL);
      expect(mockFetch.mock.calls[0][1]).toMatchObject({
        redirect: 'manual',
        signal: expect.any(AbortSignal),
      });
      expect(mockFetch.mock.calls[1][0].toString()).toBe(DOWNLOAD);
      expect(mockFetch.mock.calls[1][1]).toMatchObject({
        redirect: 'manual',
        headers: { 'User-Agent': 'tableau-mcp' },
      });
      expect(mockFetch.mock.calls[1][1]?.headers).toEqual({ 'User-Agent': 'tableau-mcp' });
      expect(mockFetch.mock.calls[0][1]?.headers).toMatchObject({ 'User-Agent': 'tableau-mcp' });
      expect(mockFetch.mock.calls[1][1]?.signal).toBe(mockFetch.mock.calls[0][1]?.signal);
    },
  );

  it.each([
    'http://codeload.github.com/tableau/tableau-ai-utilities/main',
    'https://untrusted.example/archive',
    'https://codeload.github.com/other/repository/archive',
    'https://user:password@codeload.github.com/tableau/tableau-ai-utilities/main',
  ])('does not follow an unexpected redirect: %s', async (location) => {
    mockFetch.mockResolvedValue(new Response(null, { status: 302, headers: { location } }));
    await expect(fetchSkillFiles()).rejects.toThrow('Unexpected');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([301, 302, 303, 307, 308])('validates the destination for HTTP %s', async (status) => {
    mockFetch.mockResolvedValue(
      new Response(null, {
        status,
        headers: { location: 'https://untrusted.example/archive' },
      }),
    );
    await expect(fetchSkillFiles()).rejects.toThrow(
      'Unexpected skills repository download redirect',
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '/relative/archive'])(
    'reports a missing or relative redirect clearly',
    async (location) => {
      const headers = location ? { location } : undefined;
      mockFetch.mockResolvedValue(new Response(null, { status: 302, headers }));
      await expect(fetchSkillFiles()).rejects.toThrow(
        'Unexpected skills repository download redirect',
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([300, 304, 305, 306])('does not follow HTTP %s', async (status) => {
    mockFetch.mockResolvedValue(new Response(null, { status, headers: { location: DOWNLOAD } }));
    await expect(fetchSkillFiles()).rejects.toThrow(`HTTP ${status}`);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([301, 302, 303, 307, 308])(
    'does not follow a second HTTP %s redirect',
    async (status) => {
      mockFetch.mockResolvedValue(new Response(null, { status, headers: { location: DOWNLOAD } }));
      await expect(fetchSkillFiles()).rejects.toThrow(`HTTP ${status}`);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    },
  );

  it('ignores links outside the selected subtree', async () => {
    mockFetch.mockResolvedValue(
      new Response(
        await archive([
          file(`${GENERAL}/inventory/SKILL.md`),
          new WriteEntry({
            path: `${ROOT}/other/link`,
            type: 'SymbolicLink',
            linkpath: '../target',
          }),
        ]),
      ),
    );
    expect((await fetchSkillFiles())[0].files.size).toBe(1);
  });

  it('reports HTTP failure without retrying', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 503 }));
    await expect(fetchSkillFiles()).rejects.toThrow('HTTP 503');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a successful response without a body', async () => {
    mockFetch.mockResolvedValue(new Response(null));
    await expect(fetchSkillFiles()).rejects.toThrow('download has no body');
  });

  it('propagates a stream read failure without retrying', async () => {
    const failure = new Error('Connection interrupted');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(failure);
      },
    });
    mockFetch.mockResolvedValue(new Response(body));
    await expect(fetchSkillFiles()).rejects.toBe(failure);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('propagates an aborted download without retrying', async () => {
    mockFetch.mockRejectedValue(new DOMException('Timed out', 'TimeoutError'));
    await expect(fetchSkillFiles()).rejects.toThrow('Timed out');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects and cancels an oversized body without relying on Content-Length', async () => {
    vi.stubEnv('SKILLS_MAX_DOWNLOAD_BYTES', '1024');
    const cancel = vi.fn();
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(512));
        if (++chunks === 35) controller.close();
      },
      cancel,
    });
    mockFetch.mockResolvedValue(new Response(body));
    await expect(fetchSkillFiles()).rejects.toThrow('exceeds 1024 bytes');
    expect(cancel).toHaveBeenCalled();
  });
});
