import { selectDataAppTemplate } from './dataAppVersion.js';

describe('selectDataAppTemplate', () => {
  it.each([
    [{ value: '2026.3.2', build: '20263.26.1027.1340' }, 'legacy'],
    [{ value: '2027.2.0', build: '20272.27.0101.0000' }, 'legacy'],
    [{ value: '2027.3.0', build: '20273.27.0101.0000' }, 'sdk'],
    [{ value: '0.0.0', build: 'main.0.0000.0000' }, 'sdk'],
  ] as const)('auto on %o picks %s', (productVersion, expected) => {
    expect(selectDataAppTemplate(productVersion, 'auto')).toBe(expected);
  });

  it('an explicit setting wins over the version', () => {
    const devBuild = { value: '0.0.0', build: 'main.0.0000.0000' };
    expect(selectDataAppTemplate(devBuild, 'legacy')).toBe('legacy');
    expect(selectDataAppTemplate({ value: '2026.3.2', build: '20263.26.1027.1340' }, 'sdk')).toBe(
      'sdk',
    );
  });
});
