import {
  ProtocolErrorCode,
  type ReadResourceResult,
  ResourceTemplate,
} from '@modelcontextprotocol/server';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(async (_name: string) => false),
  getRegistry: vi.fn(),
  getRegistryIfReady: vi.fn(),
}));
vi.mock('../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: mocks.gate }),
}));
vi.mock('./registry.js', () => ({
  getSkillRegistry: mocks.getRegistry,
  getSkillRegistryIfReady: mocks.getRegistryIfReady,
}));

import { registerSkills } from './index.js';
import { type SkillFile, type SkillRegistry } from './registry.js';
import { SkillsHandlerParamsSchema } from './types.js';

type ServerArg = Parameters<typeof registerSkills>[0];
function makeServer(): {
  server: ServerArg;
  registerResource: ReturnType<typeof vi.fn>;
  setRequestHandler: ReturnType<typeof vi.fn>;
} {
  const registerResource = vi.fn();
  const setRequestHandler = vi.fn();
  return {
    server: {
      mcpServer: { registerResource, server: { setRequestHandler } },
    } as unknown as ServerArg,
    registerResource,
    setRequestHandler,
  };
}
function setRegistryFiles(files: SkillFile[]): void {
  const registry: SkillRegistry = {
    files: () => files,
    getFile: (uri: string) => files.find((file) => file.uri === uri),
    list: () => ({ skills: [] }),
    get: () => undefined,
  };
  mocks.getRegistry.mockResolvedValue(registry);
  mocks.getRegistryIfReady.mockReturnValue(registry);
}
const MARKDOWN: SkillFile = {
  uri: 'skill://test-skill/SKILL.md',
  read: () => Buffer.from('# hello'),
  mimeType: 'text/markdown',
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.gate.mockResolvedValue(true);
  setRegistryFiles([]);
});

it('does not register or load skills when disabled', async () => {
  mocks.gate.mockResolvedValue(false);
  const { server, registerResource, setRequestHandler } = makeServer();
  await registerSkills(server);
  expect(mocks.getRegistry).not.toHaveBeenCalled();
  expect(registerResource).not.toHaveBeenCalled();
  expect(setRequestHandler).not.toHaveBeenCalled();
});

it('registers both methods and one template without loading the repository', async () => {
  setRegistryFiles(
    Array.from({ length: 1000 }, (_, i) => ({ ...MARKDOWN, uri: `skill://example/${i}.md` })),
  );
  const { server, registerResource, setRequestHandler } = makeServer();
  await registerSkills(server);
  expect(mocks.getRegistry).not.toHaveBeenCalled();
  expect(registerResource).toHaveBeenCalledExactlyOnceWith(
    'public-skills',
    expect.any(ResourceTemplate),
    {},
    expect.any(Function),
  );
  for (const method of ['skills/list', 'skills/get']) {
    expect(setRequestHandler).toHaveBeenCalledWith(
      method,
      { params: SkillsHandlerParamsSchema },
      expect.any(Function),
    );
  }
  const template = registerResource.mock.calls[0][1];
  const result = await template.listCallback({});
  expect(result.resources).toHaveLength(1000);
  expect(result.resources[0]).toEqual({
    uri: 'skill://example/0.md',
    name: 'skill://example/0.md',
    mimeType: 'text/markdown',
  });
});

it('registers once per server, including an empty catalog', async () => {
  const first = makeServer();
  const second = makeServer();
  await registerSkills(first.server);
  await registerSkills(first.server);
  await registerSkills(second.server);
  expect(first.registerResource).toHaveBeenCalledTimes(1);
  expect(first.setRequestHandler).toHaveBeenCalledTimes(2);
  expect(second.registerResource).toHaveBeenCalledTimes(1);
  expect(await first.registerResource.mock.calls[0][1].listCallback({})).toEqual({ resources: [] });
});

it('reports unavailable from skill requests without preventing registration', async () => {
  mocks.getRegistry.mockRejectedValue(new Error('GitHub unavailable'));
  mocks.getRegistryIfReady.mockReturnValue(undefined);
  const { server, registerResource, setRequestHandler } = makeServer();
  await registerSkills(server);
  expect(mocks.getRegistry).not.toHaveBeenCalled();
  const unavailable = {
    code: ProtocolErrorCode.InternalError,
    message: expect.stringContaining('Skills repository unavailable'),
  };
  for (const [method, , handler] of setRequestHandler.mock.calls) {
    await expect(
      handler(method === 'skills/get' ? { uri: MARKDOWN.uri } : {}),
    ).rejects.toMatchObject(unavailable);
  }
  expect(await registerResource.mock.calls[0][1].listCallback({})).toEqual({ resources: [] });
  await expect(registerResource.mock.calls[0][3](new URL(MARKDOWN.uri))).rejects.toMatchObject(
    unavailable,
  );
});

async function readFile(file: SkillFile): Promise<ReadResourceResult> {
  setRegistryFiles([file]);
  const { server, registerResource } = makeServer();
  await registerSkills(server);
  return registerResource.mock.calls[0][3](new URL(file.uri));
}
it('serves text with MIME type and exact URI', async () => {
  expect(await readFile(MARKDOWN)).toEqual({
    contents: [{ uri: MARKDOWN.uri, mimeType: MARKDOWN.mimeType, text: '# hello' }],
  });
});
it.each([Buffer.from([0xff, 0xfe]), Buffer.from([0xef, 0xbb, 0xbf, 0x61])])(
  'preserves invalid UTF-8 and BOM bytes',
  async (bytes) => {
    const result = await readFile({ ...MARKDOWN, read: () => bytes });
    const part = result.contents[0];
    expect('text' in part ? Buffer.from(part.text) : Buffer.from(part.blob, 'base64')).toEqual(
      bytes,
    );
  },
);
it.each([
  ['scripts/run.sh', 'application/x-sh'],
  ['scripts/query.sql', 'application/sql'],
  ['scripts/helper.ts', 'video/mp2t'],
  ['scripts/Makefile', 'application/octet-stream'],
])('serves UTF-8 %s as text whatever its MIME type is', async (path, mimeType) => {
  const uri = `skill://test-skill/${path}`;
  const file = { uri, mimeType, read: () => Buffer.from('SELECT 1\n') };
  expect(await readFile(file)).toEqual({
    contents: [{ uri, mimeType, text: 'SELECT 1\n' }],
  });
});
it('serves binary files as base64', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const file = { uri: 'skill://test-skill/logo.png', read: () => bytes, mimeType: 'image/png' };
  expect(await readFile(file)).toEqual({
    contents: [{ uri: file.uri, mimeType: file.mimeType, blob: bytes.toString('base64') }],
  });
});
it('looks up the registry when reading instead of capturing the initial value', async () => {
  const { server, registerResource } = makeServer();
  await registerSkills(server);
  const callback = registerResource.mock.calls[0][3];
  setRegistryFiles([MARKDOWN]);
  expect((await callback(new URL(MARKDOWN.uri))).contents[0].text).toBe('# hello');
  setRegistryFiles([{ ...MARKDOWN, read: () => Buffer.from('Changed') }]);
  expect((await callback(new URL(MARKDOWN.uri))).contents[0].text).toBe('Changed');
  setRegistryFiles([]);
  await expect(callback(new URL(MARKDOWN.uri))).rejects.toMatchObject({
    code: ProtocolErrorCode.InvalidParams,
  });
});
