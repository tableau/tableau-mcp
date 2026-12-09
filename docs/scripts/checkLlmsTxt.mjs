// Assert the generated llms index is complete.
//
// The router lists the two build profiles and the shared server file. Each
// tool page's contract lives in exactly one category file for its profile.
// A name registered in both builds appears in both profile indexes.
//
// Always checks docs/llms/ and the static/ copies Docusaurus will serve.
// Pass --build (CI, after `npm run build`) to also require the router and
// every generated llms file in build/tableau-mcp/.
//
// Dependency-free ESM. Node >= 18.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { absoluteLlmsUrl, absolutePageUrl, INDEX_BASENAME } from './generateLlmsTxt.mjs';
import { docPathForRel, isPublishablePageName } from './lib/docsMarkdown.mjs';
import { categorySlugForRel, profileForRel } from './lib/llmsPages.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DOCS_DIR = join(SCRIPT_DIR, '..');

const EXT_LINK = /ext:\/\//;
const CONTENT_VAR_SOURCE = '%[a-z][a-z0-9_]*%';
const MAX_FILE_BYTES = 1_000_000;
// Floor so a truncated or failed generation cannot pass.
const MIN_CORPUS_BYTES = 500 * 1024;

function walkPages(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) walkPages(abs, out);
    else if (isPublishablePageName(ent.name)) out.push(abs);
  }
  return out;
}

function readTree(dir, rel = '') {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    const relPath = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) files.push(...readTree(abs, relPath));
    else files.push({ relPath, text: readFileSync(abs, 'utf8') });
  }
  return files;
}

const HELD_OPEN = '\uE000';
const HELD_CLOSE = '\uE001';

function restoreHeld(text, held) {
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(HELD_OPEN, cursor);
    if (start === -1) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, start);
    const end = text.indexOf(HELD_CLOSE, start + 1);
    if (end === -1) {
      out += text.slice(start);
      break;
    }
    out += held[Number(text.slice(start + 1, end))] ?? '';
    cursor = end + 1;
  }
  return out;
}

export function contentVariables(text) {
  const variable = new RegExp(CONTENT_VAR_SOURCE, 'g');
  const held = [];
  // Hold complete tokens first. A name such as %ecapi_name% starts with two
  // hex digits, so stripping URL escapes before the match would erase it.
  const shielded = String(text).replace(variable, (token) => {
    held.push(token);
    return `${HELD_OPEN}${held.length - 1}${HELD_CLOSE}`;
  });
  const stripped = shielded.replace(/%[0-9A-Fa-f]{2}/g, '');
  const restored = restoreHeld(stripped, held);
  return [...restored.matchAll(new RegExp(CONTENT_VAR_SOURCE, 'g'))].map((match) => match[0]);
}

function pageName(rel) {
  return rel
    .replace(/\\/g, '/')
    .replace(/\.(mdx|md)$/, '')
    .split('/')
    .pop();
}

/** Contract files quote the page as `Source: <absolute url>` on its own line. */
export function contractMarker(docPath) {
  return `Source: ${absolutePageUrl(docPath)}\n`;
}

/** Profile indexes quote the page as a markdown link target. */
export function indexMarker(docPath) {
  return `](${absolutePageUrl(docPath)})`;
}

/**
 * Each tool page's contract must live in its own category file and nowhere else.
 * The match is the whole source line, so `/get-view` is not found inside `/get-view-data`.
 */
export function categoryFileErrors(generated, toolPageRels) {
  const errors = [];
  for (const rel of toolPageRels) {
    const profile = profileForRel(rel);
    const slug = categorySlugForRel(rel);
    const expected = `${profile}/${slug}.txt`;
    const categoryFile = generated.find((f) => f.relPath === expected);
    if (!categoryFile) {
      errors.push(`${rel} has no category file ${expected}`);
      continue;
    }
    const marker = contractMarker(docPathForRel(rel));
    const hits = generated.filter(
      (f) => f.relPath.includes('/') && f.relPath.endsWith('.txt') && f.text.includes(marker),
    );
    if (hits.length !== 1 || hits[0].relPath !== categoryFile.relPath) {
      const found = hits.map((f) => f.relPath).join(', ') || 'none';
      errors.push(`${rel} must appear in exactly one category file, ${expected}; found ${found}`);
    }
  }
  return errors;
}

export function checkLlmsTxt({ docsDir = DEFAULT_DOCS_DIR, requireBuild = false } = {}) {
  const errors = [];
  const err = (m) => errors.push(m);

  const canonicalDir = join(docsDir, 'llms');
  const indexPath = join(canonicalDir, INDEX_BASENAME);
  if (!existsSync(indexPath)) {
    err(`missing ${indexPath} — run generateSiteData.mjs`);
    return { ok: false, errors };
  }
  const index = readFileSync(indexPath, 'utf8');
  for (const name of ['web.txt', 'desktop.txt', 'server.txt']) {
    if (!index.includes(name)) err(`router does not link to ${name}`);
    if (!existsSync(join(canonicalDir, name))) err(`missing ${name}`);
  }
  if (EXT_LINK.test(index)) err('ext:// protocol placeholder survived into the router');
  if (/studio-1/.test(index)) err('router contains studio-1');

  const generated = readTree(canonicalDir);
  const corpus = generated.map((f) => f.text).join('\n');
  const leftover = contentVariables(corpus);
  if (leftover.length) err(`leftover %variable% text: ${[...new Set(leftover)].join(', ')}`);
  if (/studio-1/.test(corpus)) err('generated llms text contains studio-1');
  if (EXT_LINK.test(corpus)) err('ext:// survived into generated llms text');

  let corpusBytes = 0;
  for (const file of generated) {
    const bytes = Buffer.byteLength(file.text);
    corpusBytes += bytes;
    if (bytes > MAX_FILE_BYTES) {
      err(`${file.relPath} is ${bytes} bytes; each llms file must stay under ${MAX_FILE_BYTES}`);
    }
    const served = join(docsDir, 'static/llms', file.relPath);
    if (!existsSync(served)) err(`missing served copy ${served}`);
    else if (readFileSync(served, 'utf8') !== file.text) err(`${served} does not match canonical`);
  }
  if (corpusBytes < MIN_CORPUS_BYTES) {
    err(`llms corpus is ${corpusBytes} bytes; expected at least ${MIN_CORPUS_BYTES}`);
  }

  const docsRoot = join(docsDir, 'docs');
  const pageRels = walkPages(docsRoot).map((abs) => relative(docsRoot, abs).replace(/\\/g, '/'));
  const toolPages = pageRels.filter((rel) => profileForRel(rel) !== 'server');
  const serverPages = pageRels.filter((rel) => profileForRel(rel) === 'server');

  const textOf = (relPath) => generated.find((f) => f.relPath === relPath)?.text ?? '';
  const webIndex = textOf('web.txt');
  const desktopIndex = textOf('desktop.txt');
  const serverText = textOf('server.txt');

  for (const rel of serverPages) {
    if (!serverText.includes(contractMarker(docPathForRel(rel)))) {
      err(`${rel} is missing from server.txt`);
    }
  }

  for (const profile of ['web', 'desktop']) {
    const indexText = profile === 'web' ? webIndex : desktopIndex;
    const slugs = new Set(
      toolPages
        .filter((rel) => profileForRel(rel) === profile)
        .map((rel) => categorySlugForRel(rel)),
    );
    for (const slug of slugs) {
      const marker = `](${absoluteLlmsUrl(`${profile}/${slug}.txt`)})`;
      if (!indexText.includes(marker)) {
        err(`${profile}.txt does not link ${profile}/${slug}.txt`);
      }
    }
  }

  for (const message of categoryFileErrors(generated, toolPages)) err(message);

  const relByName = { web: new Map(), desktop: new Map() };
  for (const rel of toolPages) relByName[profileForRel(rel)].set(pageName(rel), rel);
  for (const [name, webRel] of relByName.web) {
    const desktopRel = relByName.desktop.get(name);
    if (!desktopRel) continue;
    const webMark = indexMarker(docPathForRel(webRel));
    const desktopMark = indexMarker(docPathForRel(desktopRel));
    if (!webIndex.includes(webMark)) err(`dual-registered ${name} is missing from the web index`);
    if (!desktopIndex.includes(desktopMark)) {
      err(`dual-registered ${name} is missing from the desktop index`);
    }
    if (desktopIndex.includes(webMark)) {
      err(`dual-registered ${name} web page is linked from the desktop index`);
    }
    if (webIndex.includes(desktopMark)) {
      err(`dual-registered ${name} desktop page is linked from the web index`);
    }
  }

  const staticIndex = join(docsDir, 'static', INDEX_BASENAME);
  const staticFolderIndex = join(docsDir, 'static/llms', INDEX_BASENAME);
  for (const p of [staticIndex, staticFolderIndex]) {
    if (!existsSync(p)) err(`missing served copy ${p}`);
    else if (readFileSync(p, 'utf8') !== index) err(`${p} does not match canonical router`);
  }
  if (existsSync(join(docsDir, 'static/tableau-mcp-llms.txt'))) {
    err('leftover docs/static/tableau-mcp-llms.txt');
  }

  if (requireBuild) {
    const buildRoot = join(docsDir, 'build/tableau-mcp');
    const builtIndex = join(buildRoot, INDEX_BASENAME);
    if (!existsSync(builtIndex)) err(`build is missing ${builtIndex}`);
    else if (readFileSync(builtIndex, 'utf8') !== index)
      err('build/llms.txt does not match canonical');
    for (const file of generated) {
      const built = join(buildRoot, 'llms', file.relPath);
      if (!existsSync(built)) err(`build is missing ${built}`);
      else if (readFileSync(built, 'utf8') !== file.text) err(`${built} does not match canonical`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    pageCount: toolPages.length,
    corpusBytes,
  };
}

function isMain() {
  return Boolean(process.argv[1] && process.argv[1].endsWith('checkLlmsTxt.mjs'));
}

if (isMain()) {
  const requireBuild = process.argv.includes('--build') || process.env.CHECK_LLMS_BUILD === '1';
  const result = checkLlmsTxt({ requireBuild });
  if (!result.ok) {
    for (const e of result.errors) console.error(`ERROR ${e}`);
    process.exit(1);
  }
  console.log(`OK: ${INDEX_BASENAME} routes ${result.pageCount} tool pages`);
}
