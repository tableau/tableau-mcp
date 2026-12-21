import { Client, InMemoryTransport, type ListResourcesResult } from '@modelcontextprotocol/client';
import { type McpServer } from '@modelcontextprotocol/server';

import { log } from '../logging/logger.js';
import { registerSkills } from './index.js';
import { getSkillRegistry, resetSkillRegistry } from './registry.js';
import { fetchSkillFiles, type SkillsSnapshot } from './repository.js';

vi.mock('../logging/logger.js', () => ({ log: vi.fn() }));
vi.mock('../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: async () => true }),
}));
vi.mock('./repository.js', () => ({ fetchSkillFiles: vi.fn() }));

const snapshot: SkillsSnapshot = [
  {
    directoryName: 'example',
    files: new Map([['SKILL.md', Buffer.from('---\nname: example\ndescription: Example\n---\n')]]),
  },
];

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function connect(): Promise<{
  server: McpServer;
  client: Client;
  onChanged: ReturnType<typeof vi.fn>;
  relisted: Promise<ListResourcesResult>;
  close: () => Promise<void>;
}> {
  const { McpServer } = await vi.importActual<typeof import('@modelcontextprotocol/server')>(
    '@modelcontextprotocol/server',
  );
  const server = new McpServer({ name: 'resource-notifications', version: '0.0.0' });
  const client = new Client({ name: 'notification-client', version: '0.0.0' });
  server.registerResource('other-resource', 'test://other', {}, async () => ({
    contents: [{ uri: 'test://other', text: 'other' }],
  }));
  const relisted = deferred<ListResourcesResult>();
  const onChanged = vi.fn(async () => {
    try {
      relisted.resolve(await client.listResources());
    } catch (error) {
      relisted.reject(error as Error);
    }
  });
  client.setNotificationHandler('notifications/resources/list_changed', onChanged);
  await registerSkills({ mcpServer: server } as Parameters<typeof registerSkills>[0]);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    onChanged,
    relisted: relisted.promise,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

beforeEach(() => {
  resetSkillRegistry();
  vi.clearAllMocks();
});
afterEach(() => {
  resetSkillRegistry();
  vi.restoreAllMocks();
});

it.each(['delayed', 'immediate'] as const)(
  'lets a notification-driven client discover first-loaded resources (%s)',
  async (timing) => {
    const download = deferred<SkillsSnapshot>();
    vi.mocked(fetchSkillFiles).mockReturnValue(
      timing === 'immediate' ? Promise.resolve(snapshot) : download.promise,
    );
    const pair = await connect();
    try {
      expect((await pair.client.listResources()).resources.map(({ uri }) => uri)).toEqual([
        'test://other',
      ]);
      download.resolve(snapshot);
      expect((await pair.relisted).resources.map(({ uri }) => uri)).toEqual([
        'test://other',
        'skill://example/SKILL.md',
      ]);
      await pair.client.listResources();
      await pair.client.listResources();
      await nextTurn();
      expect(pair.onChanged).toHaveBeenCalledTimes(1);
      expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
    } finally {
      download.resolve(snapshot);
      await pair.close();
    }
  },
);

it.each(['failure', 'empty'] as const)(
  'does not announce new resources after %s',
  async (outcome) => {
    const download = deferred<SkillsSnapshot>();
    vi.mocked(fetchSkillFiles).mockReturnValue(download.promise);
    const pair = await connect();
    try {
      await pair.client.listResources();
      if (outcome === 'failure') {
        download.reject(new Error('GitHub unavailable'));
        await expect(getSkillRegistry()).rejects.toThrow('GitHub unavailable');
      } else {
        download.resolve([]);
        await getSkillRegistry();
      }
      await nextTurn();
      expect(pair.onChanged).not.toHaveBeenCalled();
      expect((await pair.client.listResources()).resources.map(({ uri }) => uri)).toEqual([
        'test://other',
      ]);
      expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
    } finally {
      download.resolve(snapshot);
      await pair.close();
    }
  },
);

it('notifies live clients sharing one download and skips a closed connection', async () => {
  const download = deferred<SkillsSnapshot>();
  vi.mocked(fetchSkillFiles).mockReturnValue(download.promise);
  const pairs = await Promise.all([connect(), connect(), connect()]);
  try {
    await Promise.all(pairs.map(({ client }) => client.listResources()));
    await pairs[0].client.listResources();
    await pairs[1].client.listResources();
    const closedSend = vi.spyOn(pairs[0].server.server, 'sendResourceListChanged');
    await pairs[0].close();
    download.resolve(snapshot);
    await Promise.all(pairs.slice(1).map(({ relisted }) => relisted));
    await nextTurn();
    expect(closedSend).not.toHaveBeenCalled();
    expect(pairs[0].onChanged).not.toHaveBeenCalled();
    expect(pairs[1].onChanged).toHaveBeenCalledTimes(1);
    expect(pairs[2].onChanged).toHaveBeenCalledTimes(1);
    expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
  } finally {
    download.resolve(snapshot);
    await Promise.all(pairs.map(({ close }) => close()));
  }
});

it('keeps a loaded registry usable if notification delivery fails', async () => {
  const download = deferred<SkillsSnapshot>();
  vi.mocked(fetchSkillFiles).mockReturnValue(download.promise);
  const pair = await connect();
  const send = vi
    .spyOn(pair.server.server, 'sendResourceListChanged')
    .mockRejectedValue(new Error('Connection closed during notification'));
  try {
    await pair.client.listResources();
    download.resolve(snapshot);
    await getSkillRegistry();
    await nextTurn();
    expect(send).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Could not notify client that skill resources are ready.',
      }),
    );
    expect((await pair.client.listResources()).resources).toHaveLength(2);
    expect(await pair.client.readResource({ uri: 'skill://example/SKILL.md' })).toMatchObject({
      contents: [{ text: expect.stringContaining('name: example') }],
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
  } finally {
    download.resolve(snapshot);
    await pair.close();
  }
});
