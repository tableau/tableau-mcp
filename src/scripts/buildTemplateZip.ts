/**
 * Regenerates the static, un-substituted `scaffold-data-app` template zips from the committed
 * template tree (`src/templates/Data App Name/`). Both local (stdio) and S3 output modes serve
 * these zips verbatim; they are never committed and are always rebuilt so they can't drift from the
 * template tree.
 *
 * The `sdk` zip is the tree as-is. The `legacy` zip, for servers without data app SDK support, is
 * the same tree minus the SDK files, with the files under `src/templates/legacy/` laid over it.
 *
 * Uses the pure-Node `archiver` library rather than shelling out to the `zip` CLI so the build
 * (and the `pretest` hook that invokes this) works identically on Windows, macOS and Linux with no
 * external binary on PATH — the Windows SEA build (`build-windows` job) has no `zip`.
 */

import { ZipArchive } from 'archiver';
import { randomUUID } from 'crypto';
import { createWriteStream, readdirSync, statSync, WriteStream } from 'fs';
import { copyFile, rename, rm } from 'fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'path';

export type DataAppTemplate = 'sdk' | 'legacy';

export const DATA_APP_TEMPLATES: readonly DataAppTemplate[] = ['sdk', 'legacy'];

export const TEMPLATE_ZIP_FILENAME = 'data-app-template.zip';
export const LEGACY_TEMPLATE_ZIP_FILENAME = 'data-app-legacy-template.zip';

export function templateZipFilename(template: DataAppTemplate): string {
  return template === 'legacy' ? LEGACY_TEMPLATE_ZIP_FILENAME : TEMPLATE_ZIP_FILENAME;
}

const ROOT_NAME = 'Data App Name';
const LEGACY_OVERLAY_DIR = 'legacy';
const SDK_ONLY_FILES: ReadonlySet<string> = new Set([
  'Packages/TODO-MANIFEST-ID/content/app-manifest.json',
  'Packages/TODO-MANIFEST-ID/content/libs/data-app.js',
  'Packages/TODO-MANIFEST-ID/content/libs/data-app-tableau.js',
]);

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join(posix.sep))
    .sort();
}

// Temp name ends in `.zip` so the existing gitignore rule covers any leftover.
function tempZipPath(finalPath: string): string {
  return join(dirname(finalPath), `data-app-template.${process.pid}.${randomUUID()}.tmp.zip`);
}

// Readers of `destPath` see either the old file or the complete new one, never a partial write.
export async function copyFileAtomically(srcPath: string, destPath: string): Promise<void> {
  const tempPath = tempZipPath(destPath);
  try {
    await copyFile(srcPath, tempPath);
    await rename(tempPath, destPath);
  } catch (e) {
    await discardTempFile(tempPath);
    throw e;
  }
}

// Best-effort: the stream's async open can create the file after a failure, so close it first.
async function discardTempFile(tempPath: string, output?: WriteStream): Promise<void> {
  try {
    if (output && !output.closed) {
      await new Promise<void>((done) => {
        output.once('close', () => done());
        output.destroy();
      });
    }
    await rm(tempPath, { force: true });
  } catch {
    // The original build error is the one worth surfacing.
  }
}

export async function buildTemplateZip(template: DataAppTemplate): Promise<string> {
  const templatesDir = resolve(process.cwd(), 'src/templates');
  const zipPath = resolve(templatesDir, templateZipFilename(template));

  const rootDir = resolve(templatesDir, ROOT_NAME);
  const overlayDir = resolve(templatesDir, LEGACY_OVERLAY_DIR, ROOT_NAME);
  const tempPath = tempZipPath(zipPath);
  // Read before opening the output so a missing template tree throws before any temp file exists.
  const rootMtime = statSync(rootDir).mtime;
  const overlayFiles = template === 'legacy' ? listFiles(overlayDir) : [];
  const skipped = new Set(template === 'legacy' ? [...SDK_ONLY_FILES, ...overlayFiles] : []);
  let output: WriteStream | undefined;

  try {
    await new Promise<void>((resolvePromise, reject) => {
      const out = createWriteStream(tempPath);
      output = out;
      // Mirror `zip -rXq TEMPLATE_ZIP_FILENAME 'Data App Name'`: recursively archive the template
      // directory with `Data App Name` as the zip's root entry (not just its contents).
      const archive = new ZipArchive();

      // Resolve only once the file is fully flushed to disk, so callers that immediately read the
      // zip (build copy step, tests) never race a partially-written file.
      out.on('close', () => resolvePromise());
      out.on('error', reject);
      archive.on('error', reject);
      // Warnings (e.g. ENOENT/stat) that archiver would otherwise swallow should fail the build.
      archive.on('warning', reject);

      archive.pipe(out);
      // `zip -rX` emits an explicit entry for the top-level `Data App Name/` directory itself;
      // archiver's directory() only emits the descendants, so add the root entry to match exactly.
      // The pinned date keeps the zip byte-identical across builds (archiver defaults to now).
      archive.append(Buffer.alloc(0), { name: `${ROOT_NAME}/`, date: rootMtime });
      archive.directory(rootDir, ROOT_NAME, (entry) => (skipped.has(entry.name) ? false : entry));
      for (const file of overlayFiles) {
        archive.file(join(overlayDir, file), { name: `${ROOT_NAME}/${file}` });
      }
      void archive.finalize();
    });
    await rename(tempPath, zipPath);
  } catch (e) {
    await discardTempFile(tempPath, output);
    throw e;
  }

  return zipPath;
}

// @ts-expect-error - import.meta is not allowed in CommonJS output, this script is run with tsx as ESM
if (import.meta.url === `file://${process.argv[1]}`) {
  void (async () => {
    for (const template of DATA_APP_TEMPLATES) {
      // eslint-disable-next-line no-console
      console.log(`✅ Built ${await buildTemplateZip(template)}`);
    }
  })();
}
