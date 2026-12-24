import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';

import { registerSkills } from './index.js';
import { resetSkillRegistry } from './registry.js';
import { fetchSkillFiles } from './repository.js';

vi.mock('../logging/logger.js', () => ({ log: vi.fn() }));
vi.mock('../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: async () => true }),
}));
vi.mock('./repository.js', () => ({ fetchSkillFiles: vi.fn() }));

describe.each(['legacy', 'modern'] as const)('%s SDK connection', (mode) => {
  it.each([
    ['quoted', '"List workbooks: by project"', 'List workbooks: by project'],
    ['folded', '>-\n  List workbooks\n  by project', 'List workbooks by project'],
    ['literal', '|\n  List workbooks\n  by project', 'List workbooks\nby project\n'],
    [
      'metadata',
      '"List workbooks"\nmetadata:\n  version: "1"\ndisable-model-invocation: true',
      'List workbooks',
    ],
  ])(
    'round trips %s YAML through SkillsClient list, get and read',
    async (_, yaml, description) => {
      resetSkillRegistry();
      const manifest = Buffer.from(`---\nname: example\ndescription: ${yaml}\n---\nBody\n`);
      const binary = Buffer.from([0, 255, 128, 42]);
      const python = Buffer.from('# café\nprint(1)\n');
      const invalidPython = Buffer.from([0xff, 0xfe, 0x61]);
      vi.mocked(fetchSkillFiles).mockResolvedValue([
        {
          directoryName: 'example',
          files: new Map([
            ['SKILL.md', manifest],
            ['references/café #1?%.md', Buffer.from('Reference')],
            ['assets/data.bin', binary],
            ['scripts/helper.py', python],
            ['scripts/UPPER.PY', python],
            ['scripts/invalid.py', invalidPython],
            ['references/report:@[v1],;=+$&.md', Buffer.from('Reserved punctuation')],
          ]),
        },
      ]);
      const { McpServer, createMcpHandler } = await vi.importActual<
        typeof import('@modelcontextprotocol/server')
      >('@modelcontextprotocol/server');
      const server = new McpServer(
        { name: 'compatibility', version: '0.0.0' },
        {
          capabilities: {
            extensions: { 'io.modelcontextprotocol/skills': { directoryRead: false } },
          },
        },
      );
      const client = new Client(
        { name: 'compatibility-client', version: '0.0.0' },
        {
          versionNegotiation: { mode: mode === 'modern' ? { pin: '2026-07-28' } : 'legacy' },
        },
      );
      const skills = new SkillsClient(client);
      let closeHttp: (() => Promise<void>) | undefined;
      try {
        await registerSkills({ mcpServer: server } as Parameters<typeof registerSkills>[0]);
        if (mode === 'modern') {
          const handler = createMcpHandler(async () => {
            const perRequest = new McpServer(
              { name: 'compatibility', version: '0.0.0' },
              {
                capabilities: {
                  extensions: { 'io.modelcontextprotocol/skills': { directoryRead: false } },
                },
              },
            );
            await registerSkills({ mcpServer: perRequest } as Parameters<typeof registerSkills>[0]);
            return perRequest;
          });
          closeHttp = () => handler.close();
          await client.connect(
            new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
              fetch: async (input, init) => handler.fetch(new Request(input, init)),
            }),
          );
          expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
        } else {
          const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
          await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
        }
        const listing = await skills.list();
        expect(listing.skills).toHaveLength(1);
        if (mode === 'modern') expect(listing).toMatchObject({ ttlMs: 0, cacheScope: 'public' });
        const entry = listing.skills[0];
        if (entry.resources === 'dynamic') throw new Error('Expected a hashed file snapshot');
        expect(entry.resources.map(({ uri }) => uri)).toEqual(
          expect.arrayContaining([
            'skill://example/references/report:@[v1],;=+$&.md',
            'skill://example/scripts/helper.py',
            'skill://example/scripts/UPPER.PY',
            'skill://example/scripts/invalid.py',
          ]),
        );
        expect((await skills.get(entry.uri)).skill).toEqual(entry);
        const read = await skills.read(entry);
        expect(read.verified).toBe(true);
        expect(Buffer.from(read.bytes)).toEqual(manifest);
        expect(read.frontmatter).toEqual(entry.frontmatter);
        expect(read.frontmatter).toEqual({
          name: 'example',
          description,
          ...(_ === 'metadata'
            ? { metadata: { version: '1' }, 'disable-model-invocation': true }
            : {}),
        });
        for (const resource of entry.resources) {
          const file = await skills.read(entry, resource.uri);
          expect(file.verified).toBe(true);
          if (resource.uri.endsWith('data.bin')) expect(Buffer.from(file.bytes)).toEqual(binary);
          if (/helper\.py$|UPPER\.PY$/.test(resource.uri)) {
            const content = (await client.readResource({ uri: resource.uri })).contents[0];
            expect(content).toMatchObject({ mimeType: 'text/x-python', text: python.toString() });
            expect(content).not.toHaveProperty('blob');
            expect(Buffer.from(file.bytes)).toEqual(python);
          }
          if (resource.uri.endsWith('invalid.py')) {
            const content = (await client.readResource({ uri: resource.uri })).contents[0];
            expect(content).toMatchObject({
              mimeType: 'text/x-python',
              blob: invalidPython.toString('base64'),
            });
            expect(content).not.toHaveProperty('text');
            expect(Buffer.from(file.bytes)).toEqual(invalidPython);
          }
        }
      } finally {
        await client.close();
        await server.close();
        await closeHttp?.();
        resetSkillRegistry();
      }
    },
  );
});
