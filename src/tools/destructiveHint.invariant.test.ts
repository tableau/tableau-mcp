/**
 * MCP clients may skip their confirmation prompt for a tool annotated `destructiveHint: false`,
 * which the spec reserves for additive-only updates. So every tool that is not read-only and says
 * `destructiveHint: false` must be listed below with the reason it never removes, replaces, or
 * overwrites existing content or settings. A tool that does must say `destructiveHint: true`.
 */
import { DesktopMcpServer } from '../server.desktop.js';
import { WebMcpServer } from '../server.web.js';
import { testProductVersion } from '../testShared.js';
import { Provider } from '../utils/provider.js';
import {
  desktopAppToolFactories,
  desktopToolFactories,
  episodeToolFactories,
} from './desktop/tools.js';
import { webToolFactories } from './web/tools.js';

// Building every Web tool reads the feature gate, which would otherwise look for features.json.
vi.mock('../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: () => Promise.resolve(false) }),
}));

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
  // Desktop: adds new content
  'add-dashboard': 'adds a new sheet',
  'add-storyboard': 'adds a new sheet',
  'add-worksheet': 'adds a new sheet',
  'author-calc': 'adds a new calculated field',
  'author-parameter': 'adds a new parameter; rejects an existing caption',
  'author-set': 'adds a new set; rejects an existing caption',
  // Desktop: renames; no content is removed and the old name can be restored
  'rename-sheet': 'changes only the sheet name',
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

type Annotated = {
  name: string;
  variant: 'web' | 'desktop';
  readOnly?: boolean;
  destructive?: boolean;
};

// Reads what clients actually receive, so `false as const` or a shared const resolves like a literal.
async function collectTools(): Promise<Annotated[]> {
  const webServer = {} as unknown as WebMcpServer;
  const desktopServer = new DesktopMcpServer();
  const built = [
    ...(
      await Promise.all(webToolFactories.map((factory) => factory(webServer, testProductVersion)))
    ).map((tool) => ({ tool, variant: 'web' as const })),
    ...[...desktopToolFactories, ...episodeToolFactories, ...desktopAppToolFactories].map(
      (factory) => ({
        tool: factory(desktopServer),
        variant: 'desktop' as const,
      }),
    ),
  ];
  return Promise.all(
    built.map(async ({ tool, variant }) => {
      const annotations = await Provider.from(tool.annotations);
      return {
        name: tool.name,
        variant,
        readOnly: annotations?.readOnlyHint,
        destructive: annotations?.destructiveHint,
      };
    }),
  );
}

// The spec defaults readOnlyHint to false, so a missing readOnlyHint is a write tool.
const isNonDestructiveWrite = (t: Annotated): boolean =>
  t.readOnly !== true && t.destructive === false;

describe('destructiveHint invariant', () => {
  let tools: Annotated[];

  beforeAll(async () => {
    tools = await collectTools();
  });

  it('builds the Web and Desktop tools', () => {
    expect(tools.some((t) => t.variant === 'desktop' && t.name === 'show-worksheet-data')).toBe(
      true,
    );
    expect(tools.some((t) => t.variant === 'web' && t.name === 'move-workbook')).toBe(true);
    expect(tools.some((t) => t.variant === 'desktop' && t.name === 'set-auto-updates-paused')).toBe(
      true,
    );
  });

  it('lists every write tool marked non-destructive', () => {
    const unlisted = tools
      .filter(isNonDestructiveWrite)
      .filter((t) => !(t.name in NON_DESTRUCTIVE_WRITE_TOOLS))
      .map((t) => `${t.name} (${t.variant})`);
    expect(unlisted).toEqual([]);
  });

  it('has no stale entries in the non-destructive list', () => {
    const nonDestructive = new Set(tools.filter(isNonDestructiveWrite).map((t) => t.name));
    const stale = Object.keys(NON_DESTRUCTIVE_WRITE_TOOLS).filter((n) => !nonDestructive.has(n));
    expect(stale).toEqual([]);
  });

  it('marks the reviewed tools that overwrite existing content destructive', () => {
    for (const name of [
      'move-workbook',
      'set-auto-updates-paused',
      'sort-worksheet',
      'format-worksheets',
      'format-dashboard-zones',
    ]) {
      expect(tools.find((t) => t.name === name)?.destructive, name).toBe(true);
    }
  });
});
