import { build } from 'esbuild';

describe('Desktop npm entry point', () => {
  it('does not bundle the Web server', async () => {
    const entryPoint = 'src/index.desktop-npm.ts';
    const { metafile } = await build({
      entryPoints: [`./${entryPoint}`],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      write: false,
      metafile: true,
      logLevel: 'silent',
      logOverride: { 'empty-import-meta': 'silent' },
    });
    const inputs = Object.keys(metafile.inputs);

    expect(inputs).toContain(entryPoint);
    expect(inputs).not.toContain('src/server/express.ts');
    expect(inputs).not.toContain('src/server/webRuntime.ts');
    expect(inputs).not.toContain('src/server.web.ts');
  });
});
