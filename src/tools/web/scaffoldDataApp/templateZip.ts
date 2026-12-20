/**
 * Locates the static data-app template zips the build ships (one per `DataAppTemplate`).
 *
 * Disk candidates are relative to this module. In the bundled build every module
 * collapses into `build/index.js`, so `__dirname` is `build/` and the copy lands
 * at `build/templates/data-app-template.zip`. From source (tests, tsx) this file
 * sits three levels below `src/templates/`. Inside a SEA the same bytes are the
 * asset `templates/data-app-template.zip`.
 */

import { existsSync } from 'fs';
import { access, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { type DataAppTemplate, templateZipFilename } from '../../../scripts/buildTemplateZip.js';
import { readSeaAssetBytes, runningAsSea } from '../../../utils/sea.js';

const TEMPLATE_PARENT_CANDIDATES = ['templates', join('..', '..', '..', 'templates')];

export function seaTemplateAssetKey(template: DataAppTemplate): string {
  return `templates/${templateZipFilename(template)}`;
}

export const SEA_TEMPLATE_ASSET_KEY = seaTemplateAssetKey('sdk');

export type TemplateSource = { path: string } | { bytes: Buffer };

function resolveTemplateZip(template: DataAppTemplate): string | undefined {
  for (const candidate of TEMPLATE_PARENT_CANDIDATES) {
    const path = join(__dirname, candidate, templateZipFilename(template));
    if (existsSync(path)) {
      return path;
    }
  }
  return undefined;
}

export function resolveTemplateSource(template: DataAppTemplate): TemplateSource | undefined {
  if (runningAsSea()) {
    const bytes = readSeaAssetBytes(seaTemplateAssetKey(template));
    if (bytes) {
      return { bytes };
    }
  }
  const path = resolveTemplateZip(template);
  return path ? { path } : undefined;
}

const seaTemplatePaths = new Map<DataAppTemplate, Promise<string>>();

// The caller may still be reading this file after we return, so it is not deleted on exit.
export async function materializeSeaTemplate(
  bytes: Buffer,
  template: DataAppTemplate,
): Promise<string> {
  const cached = seaTemplatePaths.get(template);
  if (cached) {
    try {
      const path = await cached;
      await access(path);
      return path;
    } catch {
      // Gone (tmp reaper, manual cleanup) or the earlier write failed: write a fresh copy below.
      if (seaTemplatePaths.get(template) === cached) {
        seaTemplatePaths.delete(template);
      }
      if (seaTemplatePaths.has(template)) {
        return materializeSeaTemplate(bytes, template);
      }
    }
  }
  const pending = (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tableau-mcp-template-'));
    const path = join(dir, templateZipFilename(template));
    try {
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return path;
  })();
  seaTemplatePaths.set(template, pending);
  pending.catch(() => {
    if (seaTemplatePaths.get(template) === pending) {
      seaTemplatePaths.delete(template);
    }
  });
  return pending;
}

export async function resolveDataAppTemplateZipPath(
  template: DataAppTemplate,
): Promise<string | undefined> {
  const source = resolveTemplateSource(template);
  if (!source) {
    return undefined;
  }
  if ('path' in source) {
    return source.path;
  }
  return materializeSeaTemplate(source.bytes, template);
}

export const exportedForTesting = {
  resetSeaTemplatePath: (): void => {
    seaTemplatePaths.clear();
  },
};
