/**
 * MCP clients may skip their confirmation prompt for a tool annotated `destructiveHint: false`,
 * which the spec reserves for additive-only updates. So every tool with `readOnlyHint: false` and
 * `destructiveHint: false` must be listed below with the reason it never removes or replaces
 * existing content or changes who can see it. A tool that does must say `destructiveHint: true`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';

const NON_DESTRUCTIVE_WRITE_TOOLS: Record<string, string> = {
  // Web
  'request-datasource-upload': 'stages an upload; publish-datasource does the replace',
  'request-workbook-upload': 'stages an upload; publish-workbook does the replace',
  'scaffold-data-app': 'returns a new template package',
  'tableau-agent-ask': 'adds a turn to a conversation',
  'tableau-agent-start-conversation': 'starts a new conversation',

  // Desktop: UI state only
  'activate-sheet': 'changes which sheet is shown',
  'set-data-source-page-active': 'changes which page is shown',
  'set-start-page-visibility': 'shows or hides the Start Page',
  'open-file': 'opens a file; only replaces an empty, unsaved workbook, and Desktop prompts first',
  // Desktop: runs or reloads without editing the workbook
  'refresh-auto-updates': 'runs pending queries',
  'refresh-datasource': 're-reads data from its source',
  'reload-extensions': 'reloads extension pages',
  'reload-workspace-extension': 'syncs the Extensions menu with the Packages folder',
  // Desktop: cosmetic changes; no data, fields, or sheets are removed
  'format-dashboard-zones': 'restyles dashboard zones',
  'format-worksheets': 'restyles worksheet labels and number formats',
  'rename-sheet': 'changes the sheet name; can be renamed back',
  'sort-worksheet': 'changes sort order',
  // Desktop: adds new content
  'add-dashboard': 'adds a new sheet',
  'add-storyboard': 'adds a new sheet',
  'add-worksheet': 'adds a new sheet',
  'author-calc': 'adds a new calculated field',
  'author-parameter': 'adds a new parameter; rejects an existing caption',
  'author-set': 'adds a new set; rejects an existing caption',
  // Desktop: reads, or edits a local cache that apply-* writes back
  'add-field': 'edits the cached XML only',
  'remove-field': 'edits the cached XML only',
  'write-cached-xml': 'writes the local XML cache only',
  'capture-window-screenshot': 'writes a new local cache file',
  'get-operations': 'reads',
  'get-xml': 'reads into the local cache',
  'list-available-fields': 'reads',
  'resolve-field': 'reads',
};

const TOOL_CLASSES = new Set(['WebTool', 'DesktopTool']);
const TOOLS_ROOT = __dirname;

type Annotated = { name: string; file: string; readOnly?: boolean; destructive?: boolean };

function booleanProp(obj: ts.ObjectLiteralExpression, key: string): boolean | undefined {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) || prop.name.getText() !== key) continue;
    if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) return false;
  }
  return undefined;
}

function objectProp(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name.getText() === key) return prop.initializer;
  }
  return undefined;
}

// Follows `name: toolName` / `annotations: SHARED_ANNOTATIONS` to a const in the same file.
function resolveConst(
  source: ts.SourceFile,
  expr: ts.Expression | undefined,
): ts.Expression | undefined {
  while (expr && (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)))
    expr = expr.expression;
  if (!expr || !ts.isIdentifier(expr)) return expr;
  let found: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === expr.text
    ) {
      found = node.initializer;
    }
    if (!found) node.forEachChild(visit);
  };
  visit(source);
  return found === undefined ? expr : resolveConst(source, found);
}

function collectTools(): { tools: Annotated[]; unreadable: string[] } {
  const tools: Annotated[] = [];
  const unreadable: string[] = [];
  const files = readdirSync(TOOLS_ROOT, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));

  for (const rel of files) {
    const file = join(TOOLS_ROOT, rel);
    const text = readFileSync(file, 'utf8');
    if (!/new (Web|Desktop)Tool\b/.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

    const visit = (node: ts.Node): void => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        TOOL_CLASSES.has(node.expression.text) &&
        node.arguments?.[0] &&
        ts.isObjectLiteralExpression(node.arguments[0])
      ) {
        const config = node.arguments[0];
        const name = resolveConst(source, objectProp(config, 'name'));
        const annotations = resolveConst(source, objectProp(config, 'annotations'));
        const where = relative(TOOLS_ROOT, file);
        if (!name || !ts.isStringLiteralLike(name)) {
          unreadable.push(`${where}: tool name is not a string literal`);
        } else if (!annotations || !ts.isObjectLiteralExpression(annotations)) {
          unreadable.push(`${where}: ${name.text} annotations are not an object literal`);
        } else {
          tools.push({
            name: name.text,
            file: where,
            readOnly: booleanProp(annotations, 'readOnlyHint'),
            destructive: booleanProp(annotations, 'destructiveHint'),
          });
        }
      }
      node.forEachChild(visit);
    };
    visit(source);
  }
  return { tools, unreadable };
}

describe('destructiveHint invariant', () => {
  const { tools, unreadable } = collectTools();

  it('finds the Web and Desktop tools', () => {
    expect(tools.some((t) => t.name === 'move-workbook')).toBe(true);
    expect(tools.some((t) => t.name === 'set-auto-updates-paused')).toBe(true);
    expect(unreadable).toEqual([]);
  });

  it('lists every write tool marked non-destructive', () => {
    const unlisted = tools
      .filter((t) => t.readOnly === false && t.destructive === false)
      .filter((t) => !(t.name in NON_DESTRUCTIVE_WRITE_TOOLS))
      .map((t) => `${t.name} (${t.file})`);
    expect(unlisted).toEqual([]);
  });

  it('has no stale entries in the non-destructive list', () => {
    const nonDestructive = new Set(
      tools.filter((t) => t.readOnly === false && t.destructive === false).map((t) => t.name),
    );
    const stale = Object.keys(NON_DESTRUCTIVE_WRITE_TOOLS).filter((n) => !nonDestructive.has(n));
    expect(stale).toEqual([]);
  });

  it('marks the tools from the annotation reports destructive', () => {
    for (const name of ['move-workbook', 'set-auto-updates-paused']) {
      expect(tools.find((t) => t.name === name)?.destructive).toBe(true);
    }
  });
});
