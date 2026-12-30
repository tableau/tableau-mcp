import { join, sep } from 'path';

vi.mock('fs');

import { Dirent, readdirSync, readFileSync } from 'fs';

import {
  _resetExpertiseSearchCache,
  clearExpertiseCache,
  getExpertiseCorpusEntryCount,
  listExpertiseResources,
  readExpertiseResource,
  readExpertiseSections,
  searchExpertiseWithFallback,
  stripExtendedSearchOperators,
  ZERO_HIT_NEAREST_MATCHES_NOTE,
} from './index.js';

// Expertise is served only from external roots (TABLEAU_EXPERTISE_DIR). The fs mock below
// stands in for one such root; each test declares the files it contains by absolute path.
const EXPERTISE_ROOT = join('/', 'mock', 'expertise');

function makeDirent(name: string, isDir: boolean): Dirent {
  return {
    name,
    isDirectory: () => isDir,
    isFile: () => !isDir,
  } as unknown as Dirent;
}

function setupFsMock(files: Record<string, string>): void {
  vi.mocked(readdirSync).mockImplementation(((dir: unknown) => {
    const prefix = String(dir);
    const children = new Set<string>();
    for (const absPath of Object.keys(files)) {
      if (absPath.startsWith(prefix + sep)) {
        const first = absPath.slice(prefix.length + 1).split(sep)[0];
        children.add(first);
      }
    }
    return Array.from(children)
      .sort()
      .map((name) => {
        const fullPath = join(prefix, name);
        const isDir = Object.keys(files).some((k) => k.startsWith(fullPath + sep));
        return makeDirent(name, isDir);
      });
  }) as any);
  vi.mocked(readFileSync).mockImplementation((p) => {
    const content = files[String(p)];
    if (content === undefined) throw new Error(`ENOENT: ${p}`);
    return content;
  });
}

describe('expertise/index', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearExpertiseCache();
    _resetExpertiseSearchCache();
    vi.stubEnv('TABLEAU_EXPERTISE_DIR', EXPERTISE_ROOT);
  });

  describe('getExpertiseCorpusEntryCount', () => {
    it('walks the corpus once and reuses the count until the cache is cleared', () => {
      setupFsMock({ [join(EXPERTISE_ROOT, 'test.md')]: '# Test\nContent.' });

      expect(getExpertiseCorpusEntryCount()).toBe(1);
      const walks = vi.mocked(readdirSync).mock.calls.length;
      expect(getExpertiseCorpusEntryCount()).toBe(1);
      expect(getExpertiseCorpusEntryCount()).toBe(1);
      expect(vi.mocked(readdirSync).mock.calls).toHaveLength(walks);

      clearExpertiseCache();
      setupFsMock({});
      expect(getExpertiseCorpusEntryCount()).toBe(0);
    });
  });

  describe('listExpertiseResources', () => {
    it('returns resources with correct URIs', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'strategy', 'viz-design', 'chart-selection.md')]:
          '# Chart Selection\nPick the right chart.',
        [join(EXPERTISE_ROOT, 'tactics', 'viz', 'filters.md')]: '# Filters\nHow to use filters.',
      });

      const resources = listExpertiseResources();

      expect(resources).toHaveLength(2);
      expect(resources.map((r) => r.uri)).toEqual([
        'expertise://tableau/strategy/viz-design/chart-selection',
        'expertise://tableau/tactics/viz/filters',
      ]);
    });

    it('returns [] when no expertise root is configured', () => {
      // No external root -> empty corpus, not an error.
      vi.stubEnv('TABLEAU_EXPERTISE_DIR', undefined);
      setupFsMock({});

      expect(listExpertiseResources()).toEqual([]);
    });

    it('returns [] when the configured root has no modules', () => {
      setupFsMock({});

      expect(listExpertiseResources()).toEqual([]);
    });

    it('extracts name from h1 heading', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'test.md')]: '# My Resource\nDescription here.',
      });

      const [resource] = listExpertiseResources();
      expect(resource.name).toBe('My Resource');
    });

    it('extracts description from first non-heading text line', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'test.md')]: '# Title\n\nFirst paragraph.',
      });

      const [resource] = listExpertiseResources();
      expect(resource.description).toBe('First paragraph.');
    });

    it('caches results across calls', () => {
      setupFsMock({ [join(EXPERTISE_ROOT, 'test.md')]: '# Test\nContent.' });

      listExpertiseResources();
      listExpertiseResources();

      expect(readdirSync).toHaveBeenCalledTimes(1);
    });
  });

  describe('readExpertiseResource', () => {
    it('returns content for a valid URI', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'strategy', 'viz-design', 'chart-selection.md')]:
          '# Chart Selection\nContent.',
      });

      const result = readExpertiseResource(
        'expertise://tableau/strategy/viz-design/chart-selection',
      );
      expect(result).toBe('# Chart Selection\nContent.');
    });

    it('returns null for unknown slug', () => {
      setupFsMock({});
      expect(readExpertiseResource('expertise://tableau/nonexistent')).toBeNull();
    });

    it('returns null for wrong URI scheme', () => {
      setupFsMock({});
      expect(
        readExpertiseResource('http://tableau/strategy/viz-design/chart-selection'),
      ).toBeNull();
    });

    it('returns null for path traversal attempt', () => {
      setupFsMock({});
      expect(readExpertiseResource('expertise://tableau/../../../etc/passwd')).toBeNull();
    });

    it('returns null for slug with backslash', () => {
      setupFsMock({});
      expect(readExpertiseResource('expertise://tableau/viz\\chart')).toBeNull();
    });
  });

  describe('searchExpertiseWithFallback', () => {
    it('returns no hits when the corpus is empty', () => {
      setupFsMock({});

      const result = searchExpertiseWithFallback('chart choice', 3);

      expect(result.hits).toEqual([]);
      expect(result).not.toHaveProperty('topHitBody');
    });

    it('includes the only matching module body within the payload cap', () => {
      const body = [
        '# Margin Calculation',
        '- Relevant user prompts/search terms: margin calculation',
        '',
        '## When to Use',
        'Use this for margin calculations.',
      ].join('\n');
      setupFsMock({ [join(EXPERTISE_ROOT, 'margin-calculation.md')]: body });

      const result = searchExpertiseWithFallback('margin calculation', 5);

      expect(result.hits).toHaveLength(1);
      expect(result.topHitBody).toBe(body);
      expect(Buffer.byteLength(result.topHitBody ?? '', 'utf8')).toBeLessThanOrEqual(6_144);
    });

    it('omits the module body when the top two scores are close, even with limit 1', () => {
      const sharedMetadata = [
        '- Relevant user prompts/search terms: margin calculation',
        '',
        '## When to Use',
        'Use this for margin calculations.',
      ].join('\n');
      setupFsMock({
        [join(EXPERTISE_ROOT, 'alpha.md')]: `# Alpha\n${sharedMetadata}`,
        [join(EXPERTISE_ROOT, 'beta.md')]: `# Beta\n${sharedMetadata}`,
      });

      const result = searchExpertiseWithFallback('margin calculation', 5);

      expect(result.hits).toHaveLength(2);
      expect(result.hits[0].score - result.hits[1].score).toBeLessThan(0.15);
      expect(result.hits[0].mustReadUri).toBe(result.hits[0].uri);
      expect(result).not.toHaveProperty('topHitBody');
      const limited = searchExpertiseWithFallback('margin calculation', 1);
      expect(limited).toEqual({ hits: result.hits.slice(0, 1) });
    });

    it('includes the top module body when its score clears the runner-up by 0.15', () => {
      const topBody = [
        '# Margin Calculation',
        '- Relevant user prompts/search terms: margin calculation',
        '',
        '## When to Use',
        'Use this for margin calculations.',
      ].join('\n');
      setupFsMock({
        [join(EXPERTISE_ROOT, 'margin-calculation.md')]: topBody,
        [join(EXPERTISE_ROOT, 'margin-overview.md')]:
          '# Margin Overview\n- Relevant user prompts/search terms: margin',
      });

      const result = searchExpertiseWithFallback('margin calculation', 5);

      expect(result.hits).toHaveLength(2);
      expect(result.hits[0].score - result.hits[1].score).toBeGreaterThanOrEqual(0.15);
      expect(result.topHitBody).toBe(topBody);
    });

    const moduleHeader = [
      '# Margin Calculation',
      '- Relevant user prompts/search terms: margin calculation',
      '',
      '## When to Use',
      '',
    ].join('\n');

    it('returns the full module at exactly 6,144 UTF-8 bytes', () => {
      const body = moduleHeader + 'x'.repeat(6_144 - Buffer.byteLength(moduleHeader, 'utf8'));
      setupFsMock({ [join(EXPERTISE_ROOT, 'margin-calculation.md')]: body });

      const result = searchExpertiseWithFallback('margin calculation');

      expect(result.topHitBody).toBe(body);
      expect(result.hits[0].instruction).toContain('If topHitBody is absent');
    });

    it.each(['x', 'é'])('requires a read at 6,145 UTF-8 bytes with %s in the body', (character) => {
      const suffix = '\n\n## Authoring Steps\nApply the changes together.';
      const padding = 6_145 - Buffer.byteLength(moduleHeader + character + suffix, 'utf8');
      const body = moduleHeader + character + 'x'.repeat(padding) + suffix;
      setupFsMock({ [join(EXPERTISE_ROOT, 'margin-calculation.md')]: body });

      const result = searchExpertiseWithFallback('margin calculation');

      expect(result).not.toHaveProperty('topHitBody');
      const topHit = result.hits[0];
      const uri = 'expertise://tableau/margin-calculation';
      expect(topHit).toMatchObject({
        mustReadUri: uri,
        sections: ['margin-calculation', 'when-to-use', 'authoring-steps'],
      });
      expect(readExpertiseResource(uri)).toBe(body);
      expect(readExpertiseResource(`${uri}#authoring-steps`)).toBe(
        '## Authoring Steps\nApply the changes together.',
      );
    });

    it('retains a read URI when an indexed module body is no longer available', () => {
      const path = join(EXPERTISE_ROOT, 'margin-calculation.md');
      setupFsMock({ [path]: moduleHeader });
      searchExpertiseWithFallback('margin calculation');
      setupFsMock({});

      const result = searchExpertiseWithFallback('margin calculation');

      expect(result.hits[0]?.mustReadUri).toBe('expertise://tableau/margin-calculation');
      expect(result).not.toHaveProperty('topHitBody');
    });

    it('routes a token-free query through the whole-string fuse', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'greeting.md')]: [
          '# Greeting Guide',
          '- Relevant user prompts/search terms: use the greeting',
          '',
          '## When to Use',
          'Say hello.',
        ].join('\n'),
      });

      // "use"/"the" are stopwords, so queryTokens() is empty and the search must
      // fall back to a whole-string fuse match rather than keyword intersection.
      const result = searchExpertiseWithFallback('use the', 5);

      expect(result.hits.length).toBeGreaterThan(0);
      expect(result.hits[0].match).toBe('whole-string');
    });

    it('broadens to nearest matches when nothing scores as a hit', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'margin-calculation.md')]: [
          '# Margin Calculation',
          '- Relevant user prompts/search terms: margin calculation',
          '',
          '## When to Use',
          'Use this for margin calculations.',
        ].join('\n'),
      });

      const result = searchExpertiseWithFallback('zzzznotfound', 5);

      expect(result.hits).toEqual([]);
      expect(result.nearestMatches?.length).toBeGreaterThan(0);
      expect(result.nearestMatches?.[0].mustReadUri).toBe(result.nearestMatches?.[0].uri);
      expect(result.note).toBe(ZERO_HIT_NEAREST_MATCHES_NOTE);
    });
  });

  describe('readExpertiseResource section fragments (extractSection)', () => {
    const doc = [
      '# Guide',
      'intro line',
      '## First',
      'first body',
      '### Nested',
      'nested body',
      '## Second',
      'second body',
    ].join('\n');

    it('returns a section from its heading through the next same-or-higher heading', () => {
      setupFsMock({ [join(EXPERTISE_ROOT, 'guide.md')]: doc });

      const section = readExpertiseResource('expertise://tableau/guide#first');

      expect(section).toContain('## First');
      expect(section).toContain('first body');
      expect(section).toContain('### Nested'); // a deeper heading stays inside the section
      expect(section).toContain('nested body');
      expect(section).not.toContain('second body'); // stops at the next H2
      expect(section).not.toContain('intro line');
    });

    it('matches a fragment against the literal heading text', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'guide.md')]: '# Guide\n\n## When To Use\nuse it here',
      });

      const section = readExpertiseResource('expertise://tableau/guide#When%20To%20Use');

      expect(section).toContain('## When To Use');
      expect(section).toContain('use it here');
    });

    it('falls back to the raw fragment when the percent-escape is malformed', () => {
      setupFsMock({ [join(EXPERTISE_ROOT, 'guide.md')]: '# Guide\n\n## ab\nab body' });

      // "a%b" is not a valid percent-escape; decodeURIComponent throws and the raw
      // fragment is slugged instead (-> "ab"). This must not crash.
      const section = readExpertiseResource('expertise://tableau/guide#a%b');

      expect(section).toContain('## ab');
      expect(section).toContain('ab body');
    });

    it('returns null when the fragment names no section', () => {
      setupFsMock({ [join(EXPERTISE_ROOT, 'guide.md')]: doc });

      expect(readExpertiseResource('expertise://tableau/guide#missing')).toBeNull();
    });
  });

  describe('query operator characters', () => {
    it.each(["'zq", '!zq', '^zq', 'zq$', '=zq', 'zq|', '"zq"'])(
      'treats %s as plain text, not Fuse extended-search syntax',
      (query) => {
        setupFsMock({
          [join(EXPERTISE_ROOT, 'zq-chart.md')]: [
            '# Zq Chart',
            '- Relevant user prompts/search terms: zq',
            '',
            '## When to Use',
            'Use zq.',
          ].join('\n'),
        });

        expect(searchExpertiseWithFallback(query, 3).hits.map((hit) => hit.slug)).toEqual([
          'zq-chart',
        ]);
      },
    );
  });

  describe('operator stripping keeps ordinary punctuation', () => {
    it.each([
      ["don't", "don't"],
      ["'zq", 'zq'],
      ['!zq', 'zq'],
      ['zq|zq', 'zq zq'],
      ['$ zq', 'zq'],
      ['zq$', 'zq'],
      ['P&L zq', 'P&L zq'],
      ['Year-over-Year zq', 'Year-over-Year zq'],
      ['!!!', ''],
    ])('strips %j to %j', (query, expected) => {
      expect(stripExtendedSearchOperators(query)).toBe(expected);
    });

    it('returns no hits for a query of only operators', () => {
      setupFsMock({ [join(EXPERTISE_ROOT, 'zq-chart.md')]: '# Zq Chart\nzq' });
      expect(searchExpertiseWithFallback('!!!', 3).hits).toEqual([]);
    });
  });

  describe('readExpertiseSections', () => {
    it('does not open a fence on a line that starts with inline code', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'guide.md')]: ['# Guide', '```x``` inline', '## Real'].join('\n'),
      });
      expect(readExpertiseSections('guide')).toEqual(['guide', 'real']);
    });

    it('keeps a block open past a ```js line inside it', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'guide.md')]: [
          '# Guide',
          '```',
          '```js',
          '## hidden',
          '```',
          '## Real',
        ].join('\n'),
      });
      expect(readExpertiseSections('guide')).toEqual(['guide', 'real']);
    });

    it('ignores # lines inside code fences', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'guide.md')]: [
          '# Guide',
          '```bash',
          '# not a heading',
          '```',
          '## Real',
          '~~~',
          '## also not',
          '~~~',
        ].join('\n'),
      });

      expect(readExpertiseSections('guide')).toEqual(['guide', 'real']);
    });

    it('lists H1/H2 slugs and omits deeper headings', () => {
      setupFsMock({
        [join(EXPERTISE_ROOT, 'guide.md')]: ['# Guide', '## First', '### Nested', '## Second'].join(
          '\n',
        ),
      });

      expect(readExpertiseSections('guide')).toEqual(['guide', 'first', 'second']);
    });
  });
});
