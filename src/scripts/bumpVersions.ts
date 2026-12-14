/* eslint-disable no-console */

import { execFile } from 'child_process';
import { build } from 'esbuild';
import { appendFile, readFile, writeFile } from 'fs/promises';
import semver from 'semver';
import { promisify } from 'util';
import { z } from 'zod';

import {
  bundleEntryPoints,
  desktopVersionPath,
  findBumpTargets,
  isVersionOnlyChange,
  readBumpTypes,
  ReleasedPackage,
  releasedPackages,
  versionPaths,
} from './versionBump.js';

const execFileAsync = promisify(execFile);

const versionFileSchema = z.object({ version: z.string() }).passthrough();

const baseRef = process.argv[2];
if (!baseRef) {
  throw new Error('Usage: bumpVersions.ts <base ref>');
}

(async () => {
  const mergeBase = await git('merge-base', baseRef, 'HEAD');
  const changedPaths = (await git('diff', '--name-only', mergeBase, 'HEAD'))
    .split('\n')
    .filter(Boolean);
  const releasedPaths = [];
  for (const path of changedPaths) {
    if (!(await isVersionFileWithVersionOnlyChange(path, mergeBase))) {
      releasedPaths.push(path);
    }
  }

  const targets = findBumpTargets(releasedPaths, await readBundleInputs());
  const bumpTypes = readBumpTypes(process.env.PR_BODY ?? '');

  const baseWebVersion = readVersion(await git('show', `${baseRef}:package.json`));
  const baseDesktopVersionFile = await gitShowIfExists(`${baseRef}:${desktopVersionPath}`);
  const baseVersions: Record<ReleasedPackage, string> = {
    web: baseWebVersion,
    desktop: baseDesktopVersionFile ? readVersion(baseDesktopVersionFile) : baseWebVersion,
  };
  const nextVersions = { ...baseVersions };
  for (const pkg of targets) {
    const next = semver.inc(baseVersions[pkg], bumpTypes[pkg]);
    if (!next) {
      throw new Error(`Cannot ${bumpTypes[pkg]}-bump ${pkg} version ${baseVersions[pkg]}`);
    }
    nextVersions[pkg] = next;
  }

  console.log(`Changed files: ${releasedPaths.join(', ') || '(none)'}`);
  for (const pkg of releasedPackages) {
    console.log(
      targets.has(pkg)
        ? `${pkg}: ${bumpTypes[pkg]} bump ${baseVersions[pkg]} -> ${nextVersions[pkg]}`
        : `${pkg}: unchanged at ${baseVersions[pkg]}`,
    );
  }

  await execFileAsync('npm', [
    'version',
    nextVersions.web,
    '--no-git-tag-version',
    '--allow-same-version',
  ]);
  const desktopVersionFile = versionFileSchema.parse(
    JSON.parse(await readFile(desktopVersionPath, 'utf-8')),
  );
  await writeFile(
    desktopVersionPath,
    JSON.stringify({ ...desktopVersionFile, version: nextVersions.desktop }, null, 2) + '\n',
    'utf-8',
  );

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `web_version=${nextVersions.web}\ndesktop_version=${nextVersions.desktop}\n`,
    );
  }
})().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

async function git(...args: Array<string>): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

async function isVersionFileWithVersionOnlyChange(
  path: string,
  mergeBase: string,
): Promise<boolean> {
  if (!(versionPaths as ReadonlyArray<string>).includes(path)) {
    return false;
  }
  if (path === desktopVersionPath) {
    return true;
  }
  return isVersionOnlyChange(
    path,
    await git('show', `${mergeBase}:${path}`),
    await readFile(path, 'utf-8'),
  );
}

async function readBundleInputs(): Promise<Record<ReleasedPackage, ReadonlySet<string>>> {
  return {
    web: await readBundleInput(bundleEntryPoints.web),
    desktop: await readBundleInput(bundleEntryPoints.desktop),
  };
}

async function readBundleInput(entryPoints: ReadonlyArray<string>): Promise<ReadonlySet<string>> {
  const { metafile } = await build({
    entryPoints: [...entryPoints],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
    outdir: 'build',
    metafile: true,
    logLevel: 'silent',
    logOverride: { 'empty-import-meta': 'silent' },
  });
  return new Set(Object.keys(metafile.inputs));
}

function readVersion(versionFile: string): string {
  return versionFileSchema.parse(JSON.parse(versionFile)).version;
}

async function gitShowIfExists(object: string): Promise<string | undefined> {
  try {
    await git('cat-file', '-e', object);
  } catch {
    return undefined;
  }
  return git('show', object);
}
