import { createHash } from 'node:crypto';

import { Client, InMemoryTransport, ResourceNotFoundError } from '@modelcontextprotocol/client';

import { registerSkills } from './index.js';
import { getSkillRegistry, resetSkillRegistry } from './registry.js';

vi.mock('../logging/logger.js', () => ({ log: vi.fn() }));
vi.mock('../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: async () => true }),
}));
vi.mock('./repository.js', () => ({
  fetchSkillFiles: async () => [
    {
      directoryName: 'example',
      files: new Map([
        ['SKILL.md', Buffer.from('---\nname: example\ndescription: Test resource\n---\n')],
        ['references/café #1?%.md', Buffer.from('Reference')],
      ]),
    },
  ],
}));

it('reads encoded advertised URIs through the real MCP SDK without changing bytes', async () => {
  resetSkillRegistry();
  const { McpServer } = await vi.importActual<typeof import('@modelcontextprotocol/server')>(
    '@modelcontextprotocol/server',
  );
  const mcpServer = new McpServer({ name: 'resource-test', version: '0.0.0' });
  const client = new Client({ name: 'resource-client', version: '0.0.0' });
  try {
    await registerSkills({ mcpServer } as Parameters<typeof registerSkills>[0]);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
    const registry = await getSkillRegistry();
    const skill = registry.list().skills[0];
    expect(skill.uri).toBe('skill://example/SKILL.md');
    expect(skill.resources.map((resource) => resource.uri)).toContain(
      'skill://example/references/caf%C3%A9%20%231%3F%25.md',
    );
    const missing = client.readResource({ uri: 'skill://example/missing.md' });
    await expect(missing).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(missing).rejects.toMatchObject({
      code: -32602,
      data: { uri: 'skill://example/missing.md' },
    });
    for (const resource of skill.resources) {
      const result = await client.readResource({ uri: resource.uri });
      const content = result.contents[0];
      const bytes =
        'text' in content
          ? Buffer.from(content.text, 'utf-8')
          : Buffer.from(content.blob, 'base64');
      expect(content.uri).toBe(resource.uri);
      expect(bytes.byteLength).toBe(resource.size);
      expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(resource.digest);
    }
  } finally {
    await client.close();
    await mcpServer.close();
    resetSkillRegistry();
  }
});
