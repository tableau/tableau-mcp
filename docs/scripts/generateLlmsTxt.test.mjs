import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  categoryFileErrors,
  checkLlmsTxt,
  contentVariables,
  contractMarker,
} from './checkLlmsTxt.mjs';
import { generateLlmsTxt, INDEX_BASENAME } from './generateLlmsTxt.mjs';
import { generateSiteData } from './generateSiteData.mjs';
import { generateToolCatalog } from './generateToolCatalog.mjs';
import { PAGE_ROOTS, SKIP_BASENAMES } from './lib/docsMarkdown.mjs';
import { categorySlugForRel, profileForRel } from './lib/llmsPages.mjs';
import { NONPUBLISH_RE } from './lib/nonpublishable.mjs';

const realDocs = join(dirname(fileURLToPath(import.meta.url)), '..');

function publishedToolDocPaths(docsDir) {
  const docsRoot = join(docsDir, 'docs');
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (
        ent.name.endsWith('.md') &&
        !SKIP_BASENAMES.has(ent.name) &&
        !NONPUBLISH_RE.test(ent.name)
      ) {
        out.push('/docs/' + relative(docsRoot, abs).replace(/\\/g, '/').replace(/\.md$/, ''));
      }
    }
  };
  for (const root of PAGE_ROOTS) walk(join(docsRoot, root));
  return out.sort();
}

describe('categoryFileErrors', () => {
  const page = 'web-tools/views/get-view.md';
  const own = contractMarker('/docs/web-tools/views/get-view');

  it('accepts a page that appears only in its own category file', () => {
    const generated = [{ relPath: 'web/views.txt', text: own }];
    assert.deepEqual(categoryFileErrors(generated, [page]), []);
  });

  it('rejects a page whose only contract text is in the other product', () => {
    const generated = [
      { relPath: 'web/views.txt', text: '' },
      { relPath: 'desktop/views.txt', text: own },
    ];
    const errors = categoryFileErrors(generated, [page]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /web\/views\.txt/);
    assert.match(errors[0], /desktop\/views\.txt/);
  });

  it('does not treat a longer page address as the shorter page', () => {
    const generated = [
      { relPath: 'web/views.txt', text: contractMarker('/docs/web-tools/views/get-view-data') },
    ];
    const errors = categoryFileErrors(generated, [page]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /found none/);
  });
});

describe('contentVariables', () => {
  it('ignores URL encodings and Windows environment variables', () => {
    assert.deepEqual(contentVariables('see %20To% and %LOCALAPPDATA% and %2F and %ec'), []);
    assert.deepEqual(contentVariables('still open %product_name% and %ecapi_name%'), [
      '%product_name%',
      '%ecapi_name%',
    ]);
  });
});

describe('profileForRel', () => {
  it('splits pages by build profile and keeps other pages on the server index', () => {
    assert.equal(profileForRel('web-tools/pulse/list-all-pulse-metric-definitions.md'), 'web');
    assert.equal(profileForRel('desktop-tools/workbook/list-worksheets.md'), 'desktop');
    assert.equal(profileForRel('desktop-tools/data-apps/scaffold-data-app.md'), 'desktop');
    assert.equal(categorySlugForRel('desktop-tools/data-apps/scaffold-data-app.md'), 'data-apps');
    assert.equal(categorySlugForRel('web-tools/data-apps/scaffold-data-app.md'), 'data-apps');
    assert.equal(profileForRel('intro.md'), 'server');
    assert.equal(profileForRel('configuration/tableau-config.md'), 'server');
    assert.equal(profileForRel('developers/contributing.md'), 'server');
  });
});

describe('generateLlmsTxt fixture tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'llms-txt-'));
  const docsDir = join(root, 'docs-pkg');
  const pages = join(docsDir, 'docs');
  const staticDir = join(docsDir, 'static');
  const dataDir = join(docsDir, 'src/data');
  after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(pages, 'guides', 'images'), { recursive: true });
  writeFileSync(join(pages, 'guides', 'images', 'diagram.png'), '');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(pages, 'intro.md'),
    '---\nsidebar_position: 1\n---\n\n# Introduction\n\nWelcome to the fixture site. More text.\n',
  );
  writeFileSync(
    join(pages, 'guides/_category_.json'),
    JSON.stringify({ label: 'Guides', position: 2, link: { description: 'How-to pages.' } }),
  );
  writeFileSync(
    join(pages, 'guides/README.md'),
    '---\nsidebar_position: 0\n---\n\n# Guides\n\nIndex of how-to pages.\n',
  );
  writeFileSync(
    join(pages, 'guides/hello.md'),
    '---\nsidebar_position: 1\n---\n\n# Hello Tool\n\nSays hello to %product_name%.\n',
  );
  writeFileSync(
    join(pages, 'guides/hello_abdd5aa26851.md'),
    '# Hello Tool - abdd5aa26851\n\nPin archive, must not publish.\n',
  );
  writeFileSync(join(dataDir, 'releaseNotes.json'), '[]\n');
  writeFileSync(join(dataDir, 'releaseSiteContent.json'), '[]\n');

  const result = generateLlmsTxt({ docsDir, staticDir });

  it('writes a router and puts shared pages in server.txt', () => {
    const index = readFileSync(join(docsDir, 'llms', INDEX_BASENAME), 'utf8');
    const server = readFileSync(join(docsDir, 'llms', 'server.txt'), 'utf8');
    assert.match(index, /# Tableau MCP/);
    assert.match(index, /web\.txt/);
    assert.match(index, /desktop\.txt/);
    assert.match(index, /server\.txt/);
    assert.match(server, /# Introduction/);
    assert.ok(server.includes(contractMarker('/docs/intro')));
    assert.ok(server.includes(contractMarker('/docs/guides')));
    assert.ok(server.includes(contractMarker('/docs/guides/hello')));
    assert.match(server, /Tableau Desktop/);
    assert.doesNotMatch(server, /%product_name%/);
    assert.doesNotMatch(index, /abdd5aa26851/);
    assert.equal(result.pageCount, 3);
  });

  it('mirrors the router to static/llms.txt', () => {
    const canonical = readFileSync(join(docsDir, 'llms', INDEX_BASENAME), 'utf8');
    assert.equal(readFileSync(join(staticDir, 'llms.txt'), 'utf8'), canonical);
    assert.equal(readFileSync(join(staticDir, 'llms', INDEX_BASENAME), 'utf8'), canonical);
    assert.ok(existsSync(join(staticDir, 'llms', 'server.txt')));
    assert.ok(!existsSync(join(staticDir, 'tableau-mcp-llms.txt')));
  });
});

describe('generateSiteData against the real docs tree', () => {
  const { catalog, llms } = generateSiteData({ docsDir: realDocs });

  it('keeps the tool catalog in lockstep with published tool pages', () => {
    const pages = publishedToolDocPaths(realDocs);
    const catalogPaths = catalog.entries.map((entry) => entry.docPath).sort();
    assert.ok(pages.some((path) => path.includes('/data-apps/')));
    assert.deepEqual(catalogPaths, pages);
  });

  it('indexes every tool page in one category file for its profile', () => {
    assert.ok(llms.files.includes('web.txt'));
    assert.ok(llms.files.includes('desktop.txt'));
    assert.ok(llms.files.includes('server.txt'));
    const checked = checkLlmsTxt({ docsDir: realDocs });
    assert.deepEqual(checked.errors, []);
    assert.equal(checked.ok, true);
  });

  it('generateToolCatalog remains independently callable', () => {
    const again = generateToolCatalog({ docsDir: realDocs });
    assert.equal(again.count, catalog.count);
  });
});
