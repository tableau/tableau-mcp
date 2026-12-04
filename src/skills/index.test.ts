import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockFeatureGate: {
    isFeatureEnabled: vi.fn(async (_featureName: string) => false),
  },
  mockGetSkillRegistry: vi.fn(),
  mockLog: vi.fn(),
}));

vi.mock('../features/init.js', () => ({
  getFeatureGate: vi.fn(() => mocks.mockFeatureGate),
}));

vi.mock('./registry.js', () => ({
  getSkillRegistry: mocks.mockGetSkillRegistry,
}));

vi.mock('../logging/logger.js', () => ({
  log: mocks.mockLog,
}));

import { registerSkills } from './index.js';
import { SkillsHandlerParamsSchema } from './types.js';

type SkillFile = { uri: string; read: () => Buffer; mimeType: string };
type ServerArg = Parameters<typeof registerSkills>[0];

// Create minimal mock server for registerSkills to use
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

// Set up mock registry files
function setRegistryFiles(files: SkillFile[]): void {
  mocks.mockGetSkillRegistry.mockResolvedValue({
    files: () => files,
    list: () => ({ skills: [] }),
    get: () => undefined,
  });
}

const MARKDOWN_FILE: SkillFile = {
  uri: 'skill://test-skill/SKILL.md',
  read: () => Buffer.from('# hello'),
  mimeType: 'text/markdown',
};

describe('registerSkills', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(false);
    setRegistryFiles([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('does nothing when the skills-over-mcp flag is disabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(false);
    setRegistryFiles([MARKDOWN_FILE]);
    const { server, registerResource, setRequestHandler } = makeServer();

    await registerSkills(server);

    expect(mocks.mockFeatureGate.isFeatureEnabled).toHaveBeenCalledWith('skills-over-mcp');
    // Returns before ever touching the registry, registering resources, or the skills handlers.
    expect(mocks.mockGetSkillRegistry).not.toHaveBeenCalled();
    expect(registerResource).not.toHaveBeenCalled();
    expect(setRequestHandler).not.toHaveBeenCalled();
  });

  it('registers the skills/list and skills/get handlers when enabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(true);
    const { server, setRequestHandler } = makeServer();

    await registerSkills(server);

    expect(setRequestHandler).toHaveBeenCalledTimes(2);
    expect(setRequestHandler).toHaveBeenCalledWith(
      'skills/list',
      { params: SkillsHandlerParamsSchema },
      expect.any(Function),
    );
    expect(setRequestHandler).toHaveBeenCalledWith(
      'skills/get',
      { params: SkillsHandlerParamsSchema },
      expect.any(Function),
    );
  });

  it('registers one resource per skill file when enabled', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(true);
    const files: SkillFile[] = [
      MARKDOWN_FILE,
      {
        uri: 'skill://test-skill/skill-expertise/list-workbooks.md',
        read: () => Buffer.from('Reference'),
        mimeType: 'text/markdown',
      },
    ];
    setRegistryFiles(files);
    const { server, registerResource } = makeServer();

    await registerSkills(server);

    expect(registerResource).toHaveBeenCalledTimes(2);
    // The URI is passed as both the registration name and the resource URI.
    expect(registerResource).toHaveBeenNthCalledWith(
      1,
      files[0].uri,
      files[0].uri,
      { mimeType: 'text/markdown' },
      expect.any(Function),
    );
    expect(registerResource).toHaveBeenNthCalledWith(
      2,
      files[1].uri,
      files[1].uri,
      { mimeType: 'text/markdown' },
      expect.any(Function),
    );
  });

  it('logs the number of registered resources', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(true);
    setRegistryFiles([MARKDOWN_FILE, { ...MARKDOWN_FILE, uri: 'skill://test-skill/README.md' }]);
    const { server } = makeServer();

    await registerSkills(server);

    expect(mocks.mockLog).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Registered 2 skill resource(s).' }),
    );
  });

  it('registers only once when called repeatedly on the same server', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(true);
    setRegistryFiles([MARKDOWN_FILE]);
    const { server, registerResource, setRequestHandler } = makeServer();

    await registerSkills(server);
    await registerSkills(server);

    expect(registerResource).toHaveBeenCalledTimes(1);
    expect(setRequestHandler).toHaveBeenCalledTimes(2);
  });

  it('registers again for a different server instance', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(true);
    setRegistryFiles([MARKDOWN_FILE]);
    const first = makeServer();
    const second = makeServer();

    await registerSkills(first.server);
    await registerSkills(second.server);

    expect(first.registerResource).toHaveBeenCalledTimes(1);
    expect(second.registerResource).toHaveBeenCalledTimes(1);
  });

  it('registers skills handlers without resources when there are no skill files', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(true);
    setRegistryFiles([]);
    const { server, registerResource, setRequestHandler } = makeServer();

    await registerSkills(server);

    expect(registerResource).not.toHaveBeenCalled();
    // Both skills methods remain available for an empty catalog.
    expect(setRequestHandler).toHaveBeenCalledTimes(2);
    expect(mocks.mockLog).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('No skills to register') }),
    );
  });

  it('preserves registration when the repository is unavailable and reports a skills error', async () => {
    mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(true);
    mocks.mockGetSkillRegistry.mockRejectedValue(new Error('GitHub unavailable'));
    const { server, registerResource, setRequestHandler } = makeServer();
    await expect(registerSkills(server)).resolves.toBeUndefined();
    expect(registerResource).not.toHaveBeenCalled();
    for (const [method, , handler] of setRequestHandler.mock.calls) {
      await expect(
        handler(method === 'skills/get' ? { uri: MARKDOWN_FILE.uri } : {}),
      ).rejects.toMatchObject({
        code: ProtocolErrorCode.InternalError,
        message: expect.stringContaining('Skills repository unavailable'),
      });
    }
    expect(setRequestHandler).toHaveBeenCalledTimes(2);
  });

  describe('resource read callback', () => {
    async function readSingleFile(file: SkillFile): Promise<unknown> {
      mocks.mockFeatureGate.isFeatureEnabled.mockResolvedValue(true);
      setRegistryFiles([file]);
      const { server, registerResource } = makeServer();
      await registerSkills(server);
      return registerResource.mock.calls[0][3]();
    }

    it('serves a textual snapshot as UTF-8 text', async () => {
      expect(await readSingleFile(MARKDOWN_FILE)).toEqual({
        contents: [{ uri: MARKDOWN_FILE.uri, mimeType: 'text/markdown', text: '# hello' }],
      });
    });

    it.each([Buffer.from([0xff, 0xfe]), Buffer.from([0xef, 0xbb, 0xbf, 0x61])])(
      'preserves text resource bytes including invalid UTF-8 and BOM',
      async (bytes) => {
        const result = (await readSingleFile({ ...MARKDOWN_FILE, read: () => bytes })) as {
          contents: Array<{ text?: string; blob?: string }>;
        };
        const content = result.contents[0];
        const actual =
          content.text !== undefined
            ? Buffer.from(content.text, 'utf-8')
            : Buffer.from(content.blob!, 'base64');
        expect(actual).toEqual(bytes);
      },
    );

    it('serves a binary snapshot as a base64 blob', async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const file: SkillFile = {
        uri: 'skill://test-skill/logo.png',
        read: () => bytes,
        mimeType: 'image/png',
      };
      expect(await readSingleFile(file)).toEqual({
        contents: [{ uri: file.uri, mimeType: file.mimeType, blob: bytes.toString('base64') }],
      });
    });
  });
});
