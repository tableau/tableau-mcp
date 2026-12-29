import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  isAllowedServer,
  loadServerList,
  MAX_SERVER_LIST_ENTRIES,
  normalizeServerUrl,
  parseServerList,
  resetServerListCacheForTests,
  ServerList,
} from './serverList.js';

const PATH = '/etc/tmcp/servers.json';

function parse(json: unknown): ServerList {
  return parseServerList(JSON.stringify(json), PATH);
}

function entries(...servers: Array<Record<string, unknown>>): { servers: typeof servers } {
  return { servers };
}

describe('normalizeServerUrl', () => {
  it.each([
    ['HTTPS://Tableau.Acme.com:443/', 'https://tableau.acme.com'],
    ['https://tableau.acme.com', 'https://tableau.acme.com'],
    ['http://tableau.acme.com:80', 'http://tableau.acme.com'],
    ['https://tableau.acme.com:8443/', 'https://tableau.acme.com:8443'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeServerUrl(input)).toBe(expected);
  });
});

describe('parseServerList', () => {
  it('parses a valid file, preserving order and normalizing urls', () => {
    expect(
      parse(
        entries(
          { id: 'prod', url: 'HTTPS://Tableau.Acme.com:443/', description: 'Production' },
          { id: 'finance', url: 'http://tableau-finance.acme.com' },
        ),
      ),
    ).toEqual({
      servers: [
        { id: 'prod', url: 'https://tableau.acme.com', description: 'Production' },
        { id: 'finance', url: 'http://tableau-finance.acme.com' },
      ],
    });
  });

  it('omits description when absent', () => {
    const [entry] = parse(entries({ id: 'prod', url: 'https://a.com' })).servers;
    expect(entry).not.toHaveProperty('description');
  });

  it(`accepts ${MAX_SERVER_LIST_ENTRIES} entries`, () => {
    const servers = Array.from({ length: MAX_SERVER_LIST_ENTRIES }, (_, i) => ({
      id: `s${i}`,
      url: `https://s${i}.acme.com`,
    }));
    expect(parse({ servers }).servers).toHaveLength(MAX_SERVER_LIST_ENTRIES);
  });

  it('accepts a 64-character id', () => {
    const id = 'a'.repeat(64);
    expect(parse(entries({ id, url: 'https://a.com' })).servers[0].id).toBe(id);
  });

  const tooMany = {
    servers: Array.from({ length: MAX_SERVER_LIST_ENTRIES + 1 }, (_, i) => ({
      id: `s${i}`,
      url: `https://s${i}.acme.com`,
    })),
  };

  it.each<[string, unknown, string]>([
    ['missing servers', {}, 'servers: '],
    ['non-array servers', { servers: 'nope' }, 'servers: must be an array'],
    ['empty servers', { servers: [] }, 'servers: must contain at least one server'],
    ['too many servers', tooMany, `servers: must contain at most ${MAX_SERVER_LIST_ENTRIES}`],
    ['a non-object root', [], '(root): '],
    [
      'an unknown top-level key',
      { servers: [{ id: 'a', url: 'https://a.com' }], extra: 1 },
      '(root): unknown key(s) "extra"',
    ],
    [
      'an unknown entry key',
      entries({ id: 'a', url: 'https://a.com', token: 'x' }),
      'servers[0]: unknown key(s) "token"',
    ],
    ['a missing id', entries({ url: 'https://a.com' }), 'servers[0].id: must be a string'],
    ['a missing url', entries({ id: 'a' }), 'servers[0].url: '],
    ['bad id characters', entries({ id: 'a b', url: 'https://a.com' }), 'servers[0].id: must be'],
    ['an id starting with "-"', entries({ id: '-a', url: 'https://a.com' }), 'servers[0].id:'],
    ['a 65-character id', entries({ id: 'a'.repeat(65), url: 'https://a.com' }), 'servers[0].id:'],
    [
      'a duplicate id differing only in case',
      entries({ id: 'Prod', url: 'https://a.com' }, { id: 'prod', url: 'https://b.com' }),
      'servers[1].id: duplicates servers[0].id (ids are case-insensitive)',
    ],
    [
      'a duplicate url after normalization',
      entries({ id: 'a', url: 'https://A.com:443/' }, { id: 'b', url: 'https://a.com' }),
      'servers[1].url: duplicates servers[0].url after normalization',
    ],
    [
      'an ftp url',
      entries({ id: 'a', url: 'ftp://a.com' }),
      'servers[0].url: must start with "http://" or "https://"',
    ],
    [
      'an invalid url',
      entries({ id: 'a', url: 'https://' }),
      'servers[0].url: must be a valid URL',
    ],
    [
      'userinfo',
      entries({ id: 'a', url: 'https://user:pw@a.com' }),
      'servers[0].url: must not contain a username or password',
    ],
    [
      'a path',
      entries({ id: 'a', url: 'https://a.com/x' }),
      'servers[0].url: must not contain a path',
    ],
    [
      'a query',
      entries({ id: 'a', url: 'https://a.com?x=1' }),
      'servers[0].url: must not contain a query',
    ],
    ['an empty query', entries({ id: 'a', url: 'https://a.com/?' }), 'must not contain a query'],
    [
      'a fragment',
      entries({ id: 'a', url: 'https://a.com#x' }),
      'servers[0].url: must not contain a fragment',
    ],
    [
      'an over-long description',
      entries({ id: 'a', url: 'https://a.com', description: 'd'.repeat(201) }),
      'servers[0].description: must be at most 200 characters',
    ],
    [
      'an empty description',
      entries({ id: 'a', url: 'https://a.com', description: '' }),
      'servers[0].description: must not be empty',
    ],
  ])('rejects %s', (_name, json, expected) => {
    expect(() => parse(json)).toThrow(`SERVER_LIST_PATH is invalid: ${PATH} -- `);
    expect(() => parse(json)).toThrow(expected);
  });

  it('does not echo offending values in schema errors', () => {
    const secretish = 'https://user:hunter2@a.com/secret-path?token=abc#frag';
    let message = '';
    try {
      parse(entries({ id: 'not valid!', url: secretish, description: 'x'.repeat(300) }));
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('servers[0].url');
    for (const fragment of ['hunter2', 'secret-path', 'token=abc', 'not valid!', 'xxxxxxxx']) {
      expect(message).not.toContain(fragment);
    }
  });

  it('reports invalid JSON by path without quoting the file contents', () => {
    const contents = '{"servers": [{"id": "prod", "url": "https://sekrit.acme.com"}';
    let message = '';
    try {
      parseServerList(contents, PATH);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(`SERVER_LIST_PATH is not valid JSON: ${PATH}`);
    expect(message).not.toContain('sekrit');
  });
});

describe('loadServerList', () => {
  let dir: string;

  beforeEach(() => {
    resetServerListCacheForTests();
    dir = mkdtempSync(join(tmpdir(), 'server-list-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeList(name: string, json: unknown): string {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(json));
    return path;
  }

  it('loads a valid file', () => {
    const path = writeList('servers.json', entries({ id: 'a', url: 'https://a.com/' }));
    expect(loadServerList(path)).toEqual({ servers: [{ id: 'a', url: 'https://a.com' }] });
  });

  it('reports a missing file', () => {
    const path = join(dir, 'missing.json');
    expect(() => loadServerList(path)).toThrow(
      `SERVER_LIST_PATH points to a file that does not exist: ${path}`,
    );
  });

  it('reports a directory as unreadable with its error code', () => {
    expect(() => loadServerList(dir)).toThrow(
      `SERVER_LIST_PATH could not be read: ${dir} (EISDIR)`,
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a file without read permission with its error code',
    () => {
      const path = writeList('locked.json', entries({ id: 'a', url: 'https://a.com' }));
      chmodSync(path, 0o000);
      expect(() => loadServerList(path)).toThrow(
        `SERVER_LIST_PATH could not be read: ${path} (EACCES)`,
      );
    },
  );

  it('reads the file once per resolved path until the cache is reset', () => {
    const path = writeList('servers.json', entries({ id: 'a', url: 'https://a.com' }));
    const first = loadServerList(path);

    // A mid-run edit or deletion must not change the allowlist.
    rmSync(path);
    expect(loadServerList(path)).toBe(first);
    expect(loadServerList(join(dir, '.', 'servers.json'))).toBe(first);

    resetServerListCacheForTests();
    expect(() => loadServerList(path)).toThrow('does not exist');
  });

  it('does not cache a failed load', () => {
    const path = join(dir, 'later.json');
    expect(() => loadServerList(path)).toThrow('does not exist');

    writeList('later.json', entries({ id: 'a', url: 'https://a.com' }));
    expect(loadServerList(path).servers).toHaveLength(1);
  });
});

describe('isAllowedServer', () => {
  const server = 'https://tableau.acme.com';
  const serverList: ServerList = {
    servers: [
      { id: 'prod', url: 'https://tableau.acme.com' },
      { id: 'finance', url: 'https://tableau-finance.acme.com' },
    ],
  };

  describe('without a server list', () => {
    const config = { server, serverList: null };

    it('allows only SERVER, in any equivalent form', () => {
      expect(isAllowedServer(config, 'https://tableau.acme.com')).toBe(true);
      expect(isAllowedServer(config, 'HTTPS://TABLEAU.acme.com:443/')).toBe(true);
      expect(isAllowedServer(config, 'https://tableau-finance.acme.com')).toBe(false);
      expect(isAllowedServer(config, 'http://tableau.acme.com')).toBe(false);
    });
  });

  describe('with a server list', () => {
    const config = { server, serverList };

    it('allows list members, in any equivalent form', () => {
      expect(isAllowedServer(config, 'https://tableau.acme.com')).toBe(true);
      expect(isAllowedServer(config, 'https://Tableau-Finance.acme.com:443')).toBe(true);
    });

    it('rejects non-members', () => {
      expect(isAllowedServer(config, 'https://evil.example.com')).toBe(false);
      expect(isAllowedServer(config, 'https://tableau.acme.com.evil.example.com')).toBe(false);
      expect(isAllowedServer(config, 'https://tableau.acme.com:8443')).toBe(false);
    });

    it('rejects SERVER when it is not in the list', () => {
      expect(
        isAllowedServer({ server: 'https://other.acme.com', serverList }, 'https://other.acme.com'),
      ).toBe(false);
    });
  });

  it.each(['', 'not a url', 'https://', '//tableau.acme.com'])(
    'returns false for %j without throwing',
    (url) => {
      expect(isAllowedServer({ server, serverList: null }, url)).toBe(false);
      expect(isAllowedServer({ server, serverList }, url)).toBe(false);
    },
  );
});
