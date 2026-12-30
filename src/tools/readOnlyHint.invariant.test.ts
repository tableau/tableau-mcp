// With TABLEAU_DESKTOP_MCP_APPS on, MCP Apps views may call every Desktop tool marked readOnlyHint: true, so each one is listed here with why that is safe.
import { DesktopMcpServer } from '../server.desktop.js';
import { Provider } from '../utils/provider.js';
import {
  desktopAppToolFactories,
  desktopToolFactories,
  episodeToolFactories,
} from './desktop/tools.js';

const VIEW_CALLABLE_TOOLS: Record<string, string> = {
  // Reads Tableau Desktop
  'get-active-dialogs': 'reads',
  'get-app-info': 'reads',
  'get-capabilities': 'reads',
  'get-datasource-underlying-data': 'reads',
  'get-datasources': 'reads',
  'get-desktop-state': 'reads',
  'get-sheets': 'reads',
  'get-show-me-options': 'reads',
  'get-summary-data': 'reads',
  'get-workbook-extensions': 'reads',
  'get-worksheet-underlying-data': 'reads',
  'get-workspace-extensions': 'reads',
  'list-datasource-logical-tables': 'reads',
  'list-saved-datasources': 'reads',
  'list-worksheet-logical-tables': 'reads',
  'search-workbook-fields': 'reads',
  'show-worksheet-data': 'reads; returns no cell values',
  // Asks Tableau Desktop to check XML; sends nothing to apply
  'validate-calculated-field': 'posts to a validate route',
  'validate-workbook-xml': 'posts to a validate route',
  // Local only
  'ask-user': 'returns text',
  'get-diagnostics': 'reads server state',
  'list-instances': 'reads instance manifests',
  'list-templates': 'reads bundled templates',
  'read-cached-xml': 'reads the local XML cache',
  'read-expertise-resource': 'reads the expertise corpus',
  'search-expertise': 'reads the expertise corpus',
  'validate-worksheet-xml': 'checks a local XML file',
  // Server memory only; nothing reaches Tableau Desktop
  'build-worksheets-from-templates':
    'stores built sheets in the artifact cache, which evicts the least recently used',
  'tableau-begin-episode': 'starts an episode; closes an open one as abandoned',
  'tableau-end-episode': 'ends the open episode',
};

async function collectReadOnlyDesktopTools(): Promise<string[]> {
  const server = new DesktopMcpServer();
  const tools = [...desktopToolFactories, ...episodeToolFactories, ...desktopAppToolFactories].map(
    (factory) => factory(server),
  );
  const annotated = await Promise.all(
    tools.map(async (tool) => ({
      name: tool.name,
      readOnly: (await Provider.from(tool.annotations))?.readOnlyHint,
    })),
  );
  return annotated.filter((t) => t.readOnly === true).map((t) => t.name);
}

describe('readOnlyHint invariant', () => {
  let readOnly: string[];

  beforeAll(async () => {
    readOnly = await collectReadOnlyDesktopTools();
  });

  it('lists every Desktop tool a view may call', () => {
    expect(readOnly.filter((name) => !(name in VIEW_CALLABLE_TOOLS))).toEqual([]);
  });

  it('has no stale entries', () => {
    const marked = new Set(readOnly);
    expect(Object.keys(VIEW_CALLABLE_TOOLS).filter((name) => !marked.has(name))).toEqual([]);
  });
});
