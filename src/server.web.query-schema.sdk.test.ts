import { Client, type Tool } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { getTableauServerInfo } from './getTableauServerInfo.js';
import { functionSchema } from './sdks/tableau/apis/vizqlDataServiceApi.js';
import { RestApi } from './sdks/tableau/restApi.js';
import { buildWebInstructions, WebMcpServer } from './server.web.js';
import { queryDatasourceToolDescription20253 } from './tools/web/queryDatasource/descriptions/queryDescription.2025.3.js';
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
    ['2025.2.0', false, queryDatasourceToolDescription, false],
    ['2025.3.0', true, queryDatasourceToolDescription20253, false],
    ['2026.1.0', true, queryDatasourceToolDescription20261, false],
    ['2026.2.0', true, queryDatasourceToolDescription20261, false],
    ['2026.3.0', true, queryDatasourceToolDescription20263, true],
  ] as const)(
    'compacts only the standalone query schema on %s',
    async (version, acceptsInternalFieldNames, fullDescription, offersInstructions) => {
      useVersion(version);
      const standalone = await listTools('stdio');
      const combined = await listTools('combined');
      expect(await listTools('http')).toEqual(standalone);
      expect(standalone.other).toEqual(combined.other);

      const compact = standalone.query.inputSchema;
      const inline = combined.query.inputSchema;
      expect(combined.query.description).toBe(fullDescription);
      expect(Object.hasOwn(compact.properties ?? {}, 'interpretFieldCaptionsAsFieldNames')).toBe(
        acceptsInternalFieldNames,
      );
      expect(inline).not.toHaveProperty('$defs');
      expect(inline.required).toEqual(['query']);
      expect(inline.properties).not.toHaveProperty('action');
      const expanded = expandReferences(compact);

      if (offersInstructions) {
        expect(standalone.query.description).toContain('{"action":"instructions"}');
        expect(standalone.query.description?.length).toBeLessThanOrEqual(2_000);
        expect(compact).not.toHaveProperty('required');
        const { required: _required, ...inlineEnvelope } = inline;
        const query = inline.properties?.query;
        const datasourceLuid = inline.properties?.datasourceLuid;
        invariant(query && typeof query === 'object', 'Expected the inline query property');
        invariant(
          datasourceLuid && typeof datasourceLuid === 'object',
          'Expected the inline datasourceLuid property',
        );
        expect(expanded).toEqual({
          ...inlineEnvelope,
          properties: {
            ...inline.properties,
            action: {
              type: 'string',
              const: 'instructions',
              description: 'Set to read the query instructions. Omit it when sending a query.',
            },
            query: { ...query, description: 'Required when action is omitted.' },
            datasourceLuid: {
              ...datasourceLuid,
              description:
                'The data source LUID. For a query, required unless datasource.datasourceLuid is given. Optional for instructions.',
            },
          },
        });
      } else {
        expect(standalone.query.description).toBe(fullDescription);
        expect(expanded).toEqual(inline);
      }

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

  it('accepts direct queries before and after the optional guide and defaults TOP direction', async () => {
    useVersion('2026.3.0');
    const queryDatasource = vi.fn().mockResolvedValue(Ok({ data: [] }));
    const field = { fieldCaption: 'Category' };
    const top = {
      field,
      filterType: 'TOP',
      howMany: 3,
      fieldToMeasure: { fieldCaption: 'Sales', function: 'SUM' },
    };
    const queryArgs = { datasourceLuid, query: { fields: [field], filters: [top] } };
    await withClient('stdio', async (client) => {
      const call = (args: Record<string, unknown>): ReturnType<Client['callTool']> =>
        client.callTool({ name: 'query-datasource', arguments: args });
      const mockQueryRestApi = (): void => {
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
      };
      mockQueryRestApi();
      const first = await call(queryArgs);
      expect(first).toMatchObject({
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ data: [] }) }],
      });
      expect(queryDatasource).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          datasource: { datasourceLuid },
          query: { fields: [field], filters: [{ ...top, direction: 'TOP' }] },
        }),
      );

      vi.mocked(RestApi).mockClear();
      for (const invalid of [
        {},
        { datasourceLuid },
        { ...queryArgs, action: 'other' },
        { ...queryArgs, action: 'instructions' },
        { action: 'instructions', datasourceLuid: 'invalid' },
        { action: 'instructions', workbookLuid: datasourceLuid },
        { action: 'instructions', section: 'filters' },
      ]) {
        expect((await call(invalid)).isError).toBe(true);
      }
      const guide = await call({ action: 'instructions' });
      expect(guide).toMatchObject({
        isError: false,
        content: [{ type: 'text', text: queryDatasourceToolDescription20263 }],
      });
      expect(await call({ action: 'instructions', datasourceLuid })).toEqual(guide);
      expect(RestApi).not.toHaveBeenCalled();

      mockQueryRestApi();
      const otherLuid = 'b64d721a-3400-4387-a660-ab8586c7baec';
      expect(await call({ ...queryArgs, datasourceLuid: otherLuid })).toEqual(first);
      expect(queryDatasource).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          datasource: { datasourceLuid: otherLuid },
          query: { fields: [field], filters: [{ ...top, direction: 'TOP' }] },
        }),
      );
      expect(queryDatasource).toHaveBeenCalledTimes(2);
    });
  });
});
