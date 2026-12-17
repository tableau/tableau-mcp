import { Client, type Tool } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';

import { getTableauServerInfo } from './getTableauServerInfo.js';
import { functionSchema } from './sdks/tableau/apis/vizqlDataServiceApi.js';
import { buildWebInstructions, WebMcpServer } from './server.web.js';
import { stubDefaultEnvVars } from './testShared.js';

vi.unmock('@modelcontextprotocol/server');
vi.mock('./getTableauServerInfo.js', () => ({ getTableauServerInfo: vi.fn() }));
vi.mock('./features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: async () => false }),
}));
vi.mock('./tools/web/registrationConditions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tools/web/registrationConditions.js')>()),
  checkRegistrationConditions: vi.fn().mockResolvedValue({ registrationConditionsMet: true }),
}));

function expandReferences(
  node: unknown,
  definitions: Record<string, unknown>,
  visiting = new Set<string>(),
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => expandReferences(item, definitions, visiting));
  }
  if (node === null || typeof node !== 'object') {
    return node;
  }
  const { $ref, $defs: _definitions, ...rest } = node as Record<string, unknown>;
  const properties = Object.fromEntries(
    Object.entries(rest).map(([key, value]) => [
      key,
      expandReferences(value, definitions, visiting),
    ]),
  );
  if ($ref === undefined) {
    return properties;
  }
  if (typeof $ref !== 'string' || !$ref.startsWith('#/$defs/') || visiting.has($ref)) {
    throw new Error(`Unexpected query schema reference ${String($ref)}`);
  }
  const target = definitions[$ref.slice('#/$defs/'.length)];
  if (target === undefined) {
    throw new Error(`Unresolved query schema reference ${$ref}`);
  }
  const referenced = expandReferences(target, definitions, new Set([...visiting, $ref])) as Record<
    string,
    unknown
  >;
  for (const key of Object.keys(properties)) {
    if (Object.hasOwn(referenced, key)) {
      expect(properties[key]).toEqual(referenced[key]);
    }
  }
  return { ...referenced, ...properties };
}

async function withClient<T>(
  transport: 'stdio' | 'http',
  shared: boolean,
  use: (client: Client) => Promise<T>,
): Promise<T> {
  vi.stubEnv('TRANSPORT', transport);
  const mcpServer = shared
    ? new McpServer(
        { name: 'combined', version: '0.0.0' },
        { capabilities: { tools: {} }, instructions: buildWebInstructions() },
      )
    : undefined;
  const server = new WebMcpServer({ mcpServer });
  await server.registerTools();
  const client = new Client({ name: 'query-schema-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
    return await use(client);
  } finally {
    await client.close();
    await server.mcpServer.close();
  }
}

async function listTools(transport: 'stdio' | 'http', shared = false): Promise<Tool[]> {
  return withClient(transport, shared, async (client) => (await client.listTools()).tools);
}

describe('query-datasource input schema in tools/list', () => {
  beforeEach(() => {
    stubDefaultEnvVars();
    vi.stubEnv('INCLUDE_TOOLS', 'query-datasource,list-datasources');
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', 'true');
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['2025.2.0', false],
    ['2026.3.0', true],
  ])(
    'shares query definitions in standalone Web servers on %s',
    async (productVersion, acceptsInternalFieldNames) => {
      vi.mocked(getTableauServerInfo).mockResolvedValue({
        productVersion: { value: productVersion, build: 'test' },
        restApiVersion: '3.30',
      });

      const standalone = await listTools('stdio');
      const http = await listTools('http');
      const combined = await listTools('stdio', true);
      const queryTool = (tools: Tool[]): Tool =>
        tools.find((tool) => tool.name === 'query-datasource')!;
      const compact = queryTool(standalone).inputSchema;
      const inline = queryTool(combined).inputSchema;
      const compactJson = JSON.stringify(compact);
      const definitions = compact.$defs as Record<string, unknown>;

      expect(Object.keys(definitions).sort()).toEqual(
        [
          'FieldFunction',
          'TableCalculation',
          'FilterField',
          'TableCalculationField',
          'TableCalculationCustomSort',
          'SecondaryTableCalculation',
          'DatePeriodType',
          'DIFFERENCE_FROM',
          'PERCENT_DIFFERENCE_FROM',
          'PERCENT_FROM',
          'PERCENT_OF_TOTAL',
          'RANK',
          'PERCENTILE',
        ].sort(),
      );
      for (const name of Object.keys(definitions)) {
        expect(compactJson).toContain(`"#/$defs/${name}"`);
      }
      expect(inline).not.toHaveProperty('$defs');
      expect(queryTool(http)).toEqual(queryTool(standalone));
      expect(queryTool(standalone).description).toBe(queryTool(combined).description);
      expect(Object.hasOwn(compact.properties ?? {}, 'interpretFieldCaptionsAsFieldNames')).toBe(
        acceptsInternalFieldNames,
      );
      expect(expandReferences(compact, definitions)).toEqual(inline);

      const functionList = JSON.stringify(functionSchema.options);
      expect(compactJson.split(functionList)).toHaveLength(2);
      expect(Buffer.byteLength(compactJson)).toBeLessThan(
        Buffer.byteLength(JSON.stringify(inline)) / 2,
      );

      expect(standalone.find((tool) => tool.name === 'list-datasources')).toBeDefined();
      expect(standalone.find((tool) => tool.name === 'list-datasources')).toEqual(
        combined.find((tool) => tool.name === 'list-datasources'),
      );
    },
  );

  it('validates query-datasource calls with the same parser whether the schema is compact or inline', async () => {
    vi.mocked(getTableauServerInfo).mockResolvedValue({
      productVersion: { value: '2026.3.0', build: 'test' },
      restApiVersion: '3.30',
    });
    const callWithInvalidQuery = (client: Client): ReturnType<Client['callTool']> =>
      client.callTool({
        name: 'query-datasource',
        arguments: {
          datasourceLuid: '71db762b-6201-466b-93da-57cc0b8a8f9b',
          query: '{"fields": [{"fieldCaption": "Sales"}]}',
        },
      });

    const standalone = await withClient('stdio', false, callWithInvalidQuery);
    const http = await withClient('http', false, callWithInvalidQuery);
    const combined = await withClient('stdio', true, callWithInvalidQuery);

    expect(standalone).toEqual({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Input validation error: Invalid arguments for tool query-datasource: query: Invalid input: expected object, received string',
        },
      ],
    });
    expect(http).toEqual(standalone);
    expect(combined).toEqual(standalone);
  });
});
