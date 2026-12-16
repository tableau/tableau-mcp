import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { registerSkills } from './index.js';
import { resetSkillRegistry } from './registry.js';
import { fetchSkillFiles, type SkillsSnapshot } from './repository.js';
import { SkillsListResultSchema } from './types.js';

vi.mock('../logging/logger.js', () => ({ log: vi.fn() }));
vi.mock('../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: async () => true }),
}));
vi.mock('./repository.js', () => ({ fetchSkillFiles: vi.fn() }));

// The in-memory pair negotiates a 2025 revision; the SDK strips resultType when decoding.
const ClientDecodedListResultSchema = SkillsListResultSchema.omit({ resultType: true });

const snapshot: SkillsSnapshot = [
  {
    directoryName: 'example',
    files: new Map([['SKILL.md', Buffer.from('---\nname: example\ndescription: Example\n---\n')]]),
  },
];

it.each(['success', 'failure'] as const)(
  'keeps connected-client tools available during and after a pending skills download (%s)',
  async (outcome) => {
    resetSkillRegistry();
    let finish!: (value: SkillsSnapshot) => void;
    let fail!: (reason: Error) => void;
    let started!: () => void;
    const downloading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const download = new Promise<SkillsSnapshot>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    vi.mocked(fetchSkillFiles).mockImplementation(() => {
      started();
      return download;
    });
    const { McpServer } = await vi.importActual<typeof import('@modelcontextprotocol/server')>(
      '@modelcontextprotocol/server',
    );
    const server = new McpServer({ name: 'availability', version: '0.0.0' });
    const client = new Client({ name: 'availability-client', version: '0.0.0' });
    server.registerTool('ordinary-tool', { inputSchema: {} }, async () => ({
      content: [{ type: 'text' as const, text: 'available' }],
    }));
    server.registerResource('other-resource', 'test://other', {}, async () => ({
      contents: [{ uri: 'test://other', text: 'other' }],
    }));
    try {
      await registerSkills({ mcpServer: server } as Parameters<typeof registerSkills>[0]);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      expect(fetchSkillFiles).not.toHaveBeenCalled();
      expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(1);
      expect((await client.listResources()).resources.map(({ uri }) => uri)).toEqual([
        'test://other',
      ]);
      await downloading;
      const listing = client.request({ method: 'skills/list' }, ClientDecodedListResultSchema).then(
        (value) => ({ value, error: undefined }),
        (error: Error) => ({ value: undefined, error }),
      );
      expect((await client.listResources()).resources.map(({ uri }) => uri)).toEqual([
        'test://other',
      ]);
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain('ordinary-tool');
      expect(await client.callTool({ name: 'ordinary-tool', arguments: {} })).toMatchObject({
        content: [{ text: 'available' }],
      });
      expect(await client.readResource({ uri: 'test://other' })).toMatchObject({
        contents: [{ text: 'other' }],
      });
      if (outcome === 'success') finish(snapshot);
      else fail(new Error('Simulated download failure'));
      const result = await listing;
      if (outcome === 'success') {
        expect(result.error).toBeUndefined();
        expect(result.value?.skills[0].uri).toBe('skill://example/SKILL.md');
        expect((await client.listResources()).resources.map(({ uri }) => uri)).toEqual(
          expect.arrayContaining(['skill://example/SKILL.md', 'test://other']),
        );
        expect(await client.readResource({ uri: 'skill://example/SKILL.md' })).toMatchObject({
          contents: [{ text: expect.stringContaining('name: example') }],
        });
      } else {
        expect(result.error?.message).toContain('Skills repository unavailable.');
        expect((await client.listResources()).resources.map(({ uri }) => uri)).toEqual([
          'test://other',
        ]);
        await expect(
          client.request({ method: 'skills/list' }, ClientDecodedListResultSchema),
        ).rejects.toThrow('Skills repository unavailable.');
        await expect(client.readResource({ uri: 'skill://example/SKILL.md' })).rejects.toThrow(
          'Skills repository unavailable.',
        );
      }
      expect((await client.listTools()).tools).toHaveLength(1);
      expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
    } finally {
      finish(snapshot);
      await client.close();
      await server.close();
      resetSkillRegistry();
      vi.mocked(fetchSkillFiles).mockReset();
    }
  },
);
