import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { WebMcpServer } from '../../../server.web.js';
import { Provider } from '../../../utils/provider.js';
import { toStandardSchema } from '../../toolContext.js';
import { getInspectKnowledgeContextTool } from './inspectKnowledgeContext.js';
import { getManageKnowledgeContextTool } from './manageKnowledgeContext.js';
import { getQueryKnowledgeContextTool } from './queryKnowledgeContext.js';

// Every flag is on except knowledge-graph-id-required, which each test block sets itself.
const flags = vi.hoisted(() => ({ graphIdRequired: false }));

vi.mock('../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({
    isFeatureEnabled: vi.fn(async (name: string) =>
      name === 'knowledge-graph-id-required' ? flags.graphIdRequired : true,
    ),
  })),
}));

type AdvertisedSchema = {
  properties?: Record<string, { enum?: unknown[] }>;
  required?: string[];
};

// testSetup.ts globally mocks McpServer; the real one is needed to exercise the SDK's own
// tools/list schema conversion, which is where the empty `properties: {}` came from.
async function connectKnowledgeTools(onCall: () => void = () => {}): Promise<Client> {
  const { McpServer } = await vi.importActual<typeof import('@modelcontextprotocol/server')>(
    '@modelcontextprotocol/server',
  );
  const mcpServer = new McpServer({ name: 'test', version: '0.0.0' });
  const server = new WebMcpServer();
  const tools = [
    getQueryKnowledgeContextTool(server),
    getInspectKnowledgeContextTool(server),
    getManageKnowledgeContextTool(server),
  ];
  for (const tool of tools) {
    mcpServer.registerTool(
      tool.name,
      {
        description: await Provider.from(tool.description),
        inputSchema: toStandardSchema(await Provider.from(tool.paramsSchema)),
      },
      async () => {
        onCall();
        return { content: [] };
      },
    );
  }

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function listKnowledgeTools(): Promise<Map<string, AdvertisedSchema>> {
  const client = await connectKnowledgeTools();
  const { tools: listed } = await client.listTools();
  await client.close();

  return new Map(listed.map((tool) => [tool.name, tool.inputSchema as AdvertisedSchema]));
}

describe.each([false, true])(
  'knowledge tools over tools/list when graphId required is %s',
  (graphIdRequired) => {
    beforeEach(() => {
      flags.graphIdRequired = graphIdRequired;
    });

    it.each([
      [
        'query-knowledge-context',
        'intent',
        ['ground', 'relationships', 'lineage', 'impact', 'sources'],
      ],
      ['inspect-knowledge-context', 'action', ['status', 'list', 'suggestions']],
      ['manage-knowledge-context', 'action', ['create', 'update', 'delete']],
    ] as const)(
      '%s advertises a non-empty schema with a required %s enum',
      async (name, key, values) => {
        const schema = (await listKnowledgeTools()).get(name);

        expect(Object.keys(schema?.properties ?? {}).length).toBeGreaterThan(1);
        expect(schema?.required).toContain(key);
        expect(schema?.properties?.[key]?.enum).toEqual(values);
      },
    );

    it.each([
      ['query-knowledge-context', graphIdRequired],
      ['manage-knowledge-context', graphIdRequired],
      // "status" needs no graphId, so inspect never requires it.
      ['inspect-knowledge-context', false],
    ] as const)('%s lists graphId as required: %s', async (name, required) => {
      const schema = (await listKnowledgeTools()).get(name);

      expect(schema?.properties).toHaveProperty('graphId');
      expect(schema?.required?.includes('graphId')).toBe(required);
    });
  },
);

describe('knowledge tools over tools/call when graphId is not required', () => {
  beforeEach(() => {
    flags.graphIdRequired = false;
  });

  it.each([
    ['query-knowledge-context', { intent: 'sources' }],
    ['manage-knowledge-context', { action: 'delete', contextId: 'ctx-1' }],
  ] as const)('%s accepts a call without graphId', async (name, args) => {
    const onCall = vi.fn();
    const client = await connectKnowledgeTools(onCall);

    const result = await client.callTool({ name, arguments: args });
    await client.close();

    expect(result.isError).toBeFalsy();
    expect(onCall).toHaveBeenCalledTimes(1);
  });
});

describe('knowledge tools over tools/call when graphId is required', () => {
  beforeEach(() => {
    flags.graphIdRequired = true;
  });

  it.each([
    ['query-knowledge-context', { intent: 'sources' }],
    ['manage-knowledge-context', { action: 'delete', contextId: 'ctx-1' }],
  ] as const)('%s rejects a call without graphId before the tool runs', async (name, args) => {
    const onCall = vi.fn();
    const client = await connectKnowledgeTools(onCall);

    const result = await client.callTool({ name, arguments: args });
    await client.close();

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('graphId');
    expect(onCall).not.toHaveBeenCalled();
  });

  it.each([
    ['query-knowledge-context', { intent: 'sources', graphId: 'g1' }],
    ['manage-knowledge-context', { action: 'delete', graphId: 'g1', contextId: 'ctx-1' }],
  ] as const)('%s runs when graphId is given', async (name, args) => {
    const onCall = vi.fn();
    const client = await connectKnowledgeTools(onCall);

    const result = await client.callTool({ name, arguments: args });
    await client.close();

    expect(result.isError).toBeFalsy();
    expect(onCall).toHaveBeenCalledTimes(1);
  });

  it('inspect-knowledge-context still accepts the status action without graphId', async () => {
    const onCall = vi.fn();
    const client = await connectKnowledgeTools(onCall);

    const result = await client.callTool({
      name: 'inspect-knowledge-context',
      arguments: { action: 'status' },
    });
    await client.close();

    expect(result.isError).toBeFalsy();
    expect(onCall).toHaveBeenCalledTimes(1);
  });
});
