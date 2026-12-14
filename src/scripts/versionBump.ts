import { findDesktopSources } from './desktopSources.js';

export const releasedPackages = ['web', 'desktop'] as const;
export type ReleasedPackage = (typeof releasedPackages)[number];

export type BumpType = 'patch' | 'minor' | 'major';

export const desktopVersionPath = 'src/desktop/version.json';
export const versionPaths = ['package.json', 'package-lock.json', desktopVersionPath] as const;

const unreleasedDirectories = ['.github/', 'docs/'];

export const bundleEntryPoints: Record<ReleasedPackage, ReadonlyArray<string>> = {
  web: ['src/index.ts', 'src/telemetry/tracing.ts'],
  desktop: ['src/index.desktop-npm.ts'],
};

const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const checkedBump = /^\s*-\s*\[[xX]\]\s*(patch|minor|major)\b/i;

export function readBumpTypes(prBody: string): Record<ReleasedPackage, BumpType> {
  const checked: Record<ReleasedPackage, Set<BumpType>> = { web: new Set(), desktop: new Set() };
  let hasDesktopHeading = false;
  let section: ReleasedPackage = 'web';

  for (const line of prBody.split(/\r?\n/)) {
    const headingMatch = heading.exec(line);
    if (headingMatch) {
      section = headingMatch[1].toLowerCase() === 'desktop' ? 'desktop' : 'web';
      hasDesktopHeading ||= section === 'desktop';
      continue;
    }
    const bumpMatch = checkedBump.exec(line);
    if (bumpMatch) {
      checked[section].add(bumpMatch[1].toLowerCase() as BumpType);
    }
  }

  const web = largestBump(checked.web);
  return { web, desktop: hasDesktopHeading ? largestBump(checked.desktop) : web };
}

function largestBump(checked: ReadonlySet<BumpType>): BumpType {
  return (['major', 'minor'] as const).find((bumpType) => checked.has(bumpType)) ?? 'patch';
}

export function findBumpTargets(
  changedPaths: Iterable<string>,
  bundleInputs: Record<ReleasedPackage, ReadonlySet<string>>,
): Set<ReleasedPackage> {
  const targets = new Set<ReleasedPackage>();
  for (const changedPath of changedPaths) {
    const path = changedPath.replaceAll('\\', '/');
    if (unreleasedDirectories.some((directory) => path.startsWith(directory))) {
      continue;
    }
    if (findDesktopSources([path]).length > 0 || isDesktopTest(path)) {
      targets.add('desktop');
      continue;
    }
    const bundledIn = releasedPackages.filter((pkg) => bundleInputs[pkg].has(path));
    for (const pkg of bundledIn.length > 0 ? bundledIn : releasedPackages) {
      targets.add(pkg);
    }
  }
  return targets;
}

function isDesktopTest(path: string): boolean {
  return path.startsWith('tests/') && path.split('/').includes('desktop');
}

export function isVersionOnlyChange(path: string, before: string, after: string): boolean {
  return (
    JSON.stringify(withoutVersions(path, JSON.parse(before))) ===
    JSON.stringify(withoutVersions(path, JSON.parse(after)))
  );
}

function withoutVersions(path: string, json: Record<string, unknown>): Record<string, unknown> {
  const { version: _version, ...rest } = json;
  if (path !== 'package-lock.json') {
    return rest;
  }
  const packages = rest.packages as Record<string, Record<string, unknown>> | undefined;
  const root = packages?.[''];
  if (!packages || !root) {
    return rest;
  }
  const { version: _rootVersion, ...rootRest } = root;
  return { ...rest, packages: { ...packages, '': rootRest } };
}
