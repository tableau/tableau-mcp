import { Client, type Tool } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { getTableauServerInfo } from './getTableauServerInfo.js';
import { functionSchema } from './sdks/tableau/apis/vizqlDataServiceApi.js';
import { RestApi } from './sdks/tableau/restApi.js';
import { buildWebInstructions, WebMcpServer } from './server.web.js';
import { queryDatasourceToolDescription20261 } from './tools/web/queryDatasource/descriptions/queryDescription.2026.1.js';
import { queryDatasourceToolDescription20263 } from './tools/web/queryDatasource/descriptions/queryDescription.2026.3.js';
import { queryDatasourceToolDescription } from './tools/web/queryDatasource/descriptions/queryDescription.js';
import invariant from './utils/invariant.js';

vi.unmock('@modelcontextprotocol/server');
vi.mock('./getTableauServerInfo.js', () => ({ getTableauServerInfo: vi.fn() }));
vi.mock('./features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: async () => false }),
}));

// Follow only local references emitted by this tool. Every definition must be reachable.
function expandReferences({ $defs, ...root }: Tool['inputSchema']): unknown {
  invariant($defs && typeof $defs === 'object', 'Expected named query definitions');
  const definitions = $defs as Record<string, unknown>;
  const used = new Set<string>();

  function expand(node: unknown, path: string[]): unknown {
    if (Array.isArray(node)) return node.map((item) => expand(item, path));
    if (!node || typeof node !== 'object') return node;

    const { $ref, ...rest } = node as Record<string, unknown>;
    const properties = Object.fromEntries(
      Object.entries(rest).map(([key, value]) => [key, expand(value, path)]),
    );
    if ($ref === undefined) return properties;

    const name = typeof $ref === 'string' && /^#\/\$defs\/([^/]+)$/.exec($ref)?.[1];
    invariant(name && Object.hasOwn(definitions, name), `Unknown query reference ${$ref}`);
    invariant(!path.includes(name), `Circular query reference ${$ref}`);
    used.add(name);
    const target = expand(definitions[name], [...path, name]) as Record<string, unknown>;
    for (const key of Object.keys(properties)) {
      if (Object.hasOwn(target, key)) expect(properties[key]).toEqual(target[key]);
    }
    return { ...target, ...properties };
  }

  const expanded = expand(root, []);
  expect(used).toEqual(new Set(Object.keys(definitions)));
  return expanded;
}

type ServerMode = 'stdio' | 'http' | 'combined';

async function withClient<T>(mode: ServerMode, use: (client: Client) => Promise<T>): Promise<T> {
  vi.stubEnv('TRANSPORT', mode === 'http' ? 'http' : 'stdio');
  const mcpServer =
    mode === 'combined'
      ? new McpServer(
          { name: 'combined', version: '0.0.0' },
          { capabilities: { tools: {} }, instructions: buildWebInstructions() },
        )
      : undefined;
  const server = new WebMcpServer({ mcpServer });
  const client = new Client({ name: 'query-schema-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.registerTools();
    await server.mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
    return await use(client);
  } finally {
    await client.close();
    await server.mcpServer.close();
  }
}

async function listTools(mode: ServerMode): Promise<{ query: Tool; other: Tool }> {
  return withClient(mode, async (client) => {
    const { tools } = await client.listTools();
    const query = tools.find((tool) => tool.name === 'query-datasource');
    const other = tools.find((tool) => tool.name === 'list-datasources');
    invariant(query && other, 'Expected both datasource tools');
    return { query, other };
  });
}

function useVersion(value: string): void {
  vi.mocked(getTableauServerInfo).mockResolvedValue({
    productVersion: { value, build: 'test' },
    restApiVersion: '3.30',
  });
}

describe('query-datasource over the MCP SDK', () => {
  const datasourceLuid = '71db762b-6201-466b-93da-57cc0b8a8f9b';

  beforeEach(() => {
    vi.stubEnv('INCLUDE_TOOLS', 'query-datasource,list-datasources');
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', 'true');
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['2025.2.0', false, queryDatasourceToolDescription],
    ['2026.2.0', true, queryDatasourceToolDescription20261],
    ['2026.3.0', true, queryDatasourceToolDescription20263],
  ] as const)(
    'compacts only the standalone query schema on %s',
    async (version, acceptsInternalFieldNames, description) => {
      useVersion(version);
      const standalone = await listTools('stdio');
      const combined = await listTools('combined');
      expect(await listTools('http')).toEqual(standalone);
      expect(standalone.other).toEqual(combined.other);

      const compact = standalone.query.inputSchema;
      const inline = combined.query.inputSchema;
      expect(standalone.query.description).toBe(description);
      expect(combined.query.description).toBe(description);
      expect(Object.hasOwn(compact.properties ?? {}, 'interpretFieldCaptionsAsFieldNames')).toBe(
        acceptsInternalFieldNames,
      );
      expect(inline).not.toHaveProperty('$defs');
      expect(expandReferences(compact)).toEqual(inline);

      const json = JSON.stringify(compact);
      // The long list of functions should occur exactly once.
      expect(json.split(JSON.stringify(functionSchema.options))).toHaveLength(2);
      expect(Buffer.byteLength(json)).toBeLessThan(Buffer.byteLength(JSON.stringify(inline)) / 2);
    },
  );

  it('rejects stringified queries consistently across server modes', async () => {
    useVersion('2026.3.0');
    const call = (client: Client): ReturnType<Client['callTool']> =>
      client.callTool({
        name: 'query-datasource',
        arguments: {
          datasourceLuid,
          query: JSON.stringify({ fields: [{ fieldCaption: 'Sales' }] }),
        },
      });
    const result = await withClient('stdio', call);
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringMatching(/query:.*object.*string/i) }],
    });
    expect(await withClient('http', call)).toEqual(result);
    expect(await withClient('combined', call)).toEqual(result);
  });

  it('forwards the parsed query with the default TOP direction', async () => {
    useVersion('2026.3.0');
    const queryDatasource = vi.fn().mockResolvedValue(Ok({ data: [] }));
    const field = { fieldCaption: 'Category' };
    const top = {
      field,
      filterType: 'TOP',
      howMany: 3,
      fieldToMeasure: { fieldCaption: 'Sales', function: 'SUM' },
    };
    const result = await withClient('stdio', (client) => {
      vi.mocked(RestApi).mockImplementationOnce(function () {
        return {
          signIn: vi.fn(),
          signOut: vi.fn(),
          vizqlDataServiceMethods: {
            queryDatasource,
            readMetadata: vi.fn().mockResolvedValue(Ok({ data: [field] })),
          },
        } as unknown as RestApi;
      });
      return client.callTool({
        name: 'query-datasource',
        arguments: { datasourceLuid, query: { fields: [field], filters: [top] } },
      });
    });
    expect(result.isError).toBeFalsy();
    expect(queryDatasource).toHaveBeenCalledWith(
      expect.objectContaining({
        datasource: { datasourceLuid },
        query: { fields: [field], filters: [{ ...top, direction: 'TOP' }] },
      }),
    );
  });
});
