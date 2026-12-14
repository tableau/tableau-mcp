import { findBumpTargets, isVersionOnlyChange, readBumpTypes } from './versionBump.js';

describe('readBumpTypes', () => {
  it('defaults both packages to patch', () => {
    expect(readBumpTypes('')).toEqual({ web: 'patch', desktop: 'patch' });
  });

  it('applies the Web choice to Desktop when the body has no Desktop heading', () => {
    const body = ['## Version Bump', '', '- [ ] Patch', '- [x] Minor', '- [ ] Major'].join('\n');
    expect(readBumpTypes(body)).toEqual({ web: 'minor', desktop: 'minor' });
  });

  it('reads the Web and Desktop sections separately', () => {
    const body = [
      '## Version Bump',
      '### Web',
      '- [ ] Patch',
      '- [ ] Minor',
      '- [ ] Major',
      '### Desktop',
      '- [ ] Patch',
      '- [ ] Minor',
      '- [X] Major',
      '## How Has This Been Tested?',
      '- [x] Minor',
    ].join('\r\n');
    expect(readBumpTypes(body)).toEqual({ web: 'minor', desktop: 'major' });
  });

  it('takes the largest checked bump', () => {
    const body = ['### Desktop', '- [x] Patch', '- [x] Major', '- [x] Minor'].join('\n');
    expect(readBumpTypes(body).desktop).toBe('major');
  });
});

describe('findBumpTargets', () => {
  const bundleInputs = {
    web: new Set(['src/index.ts', 'src/server.web.ts', 'src/config.ts']),
    desktop: new Set(['src/index.desktop-npm.ts', 'src/server.desktop.ts', 'src/config.ts']),
  };

  it.each([
    ['src/desktop/xmlElement.ts', ['desktop']],
    ['src/tools/desktop/tools.ts', ['desktop']],
    ['resources/desktop/knowledge/x.md', ['desktop']],
    ['src/server.desktop.ts', ['desktop']],
    ['src/index.desktop-npm.ts', ['desktop']],
    ['tests/e2e/desktop/getDesktopState.test.ts', ['desktop']],
    ['src/server.web.ts', ['web']],
    ['src/config.ts', ['web', 'desktop']],
    ['package.json', ['web', 'desktop']],
    ['tests/e2e/queryDatasource.test.ts', ['web', 'desktop']],
    ['src\\desktop\\xmlElement.ts', ['desktop']],
  ])('bumps %s for %j', (path, expected) => {
    expect([...findBumpTargets([path], bundleInputs)].sort()).toEqual([...expected].sort());
  });

  it.each([[[]], [['.github/workflows/publish.yml', 'docs/docs/intro.md']]])(
    'bumps nothing for %j',
    (paths) => {
      expect(findBumpTargets(paths, bundleInputs).size).toBe(0);
    },
  );

  it('combines the targets of every changed file', () => {
    expect(
      [...findBumpTargets(['src/desktop/x.ts', 'src/server.web.ts'], bundleInputs)].sort(),
    ).toEqual(['desktop', 'web']);
  });
});

describe('isVersionOnlyChange', () => {
  it('ignores the package.json version', () => {
    expect(
      isVersionOnlyChange(
        'package.json',
        JSON.stringify({ name: 'x', version: '1.0.0' }),
        JSON.stringify({ name: 'x', version: '1.0.1' }),
      ),
    ).toBe(true);
  });

  it('notices other package.json changes', () => {
    expect(
      isVersionOnlyChange(
        'package.json',
        JSON.stringify({ version: '1.0.0', dependencies: {} }),
        JSON.stringify({ version: '1.0.1', dependencies: { zod: '^4.0.0' } }),
      ),
    ).toBe(false);
  });

  it('ignores both package-lock.json versions', () => {
    const lock = (version: string): string =>
      JSON.stringify({ version, packages: { '': { name: 'x', version }, 'node_modules/zod': {} } });
    expect(isVersionOnlyChange('package-lock.json', lock('1.0.0'), lock('1.0.1'))).toBe(true);
  });

  it('notices package-lock.json dependency changes', () => {
    expect(
      isVersionOnlyChange(
        'package-lock.json',
        JSON.stringify({ version: '1.0.0', packages: { '': { version: '1.0.0' } } }),
        JSON.stringify({
          version: '1.0.1',
          packages: { '': { version: '1.0.1' }, 'node_modules/zod': {} },
        }),
      ),
    ).toBe(false);
  });
});
