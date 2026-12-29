import { CallToolResult } from '@modelcontextprotocol/server';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { WebMcpServer } from '../../../server.web.js';
import { resetServerListCacheForTests, ServerList } from '../../../serverList.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getListServersTool, ListServersResult, toListServersResult } from './listServers.js';

const mocks = vi.hoisted(() => ({
  mockIsFeatureEnabled: vi.fn(),
}));

vi.mock('../../../features/init.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../features/init.js')>()),
  getFeatureGate: () => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled }),
}));

const SERVER = 'https://my-tableau-server.com';
const IDP_JWT = 'eyJhbGciOiJSUzI1NiJ9.idp-payload.idp-signature';

const serverList: ServerList = {
  servers: [
    { id: 'finance', url: 'https://finance.example.com' },
    { id: 'prod', url: SERVER, description: 'Production' },
    { id: 'dev', url: 'http://dev.example.com:8080' },
  ],
};

describe('toListServersResult', () => {
  it('returns every server in file order, marking SERVER as the default', () => {
    const result = toListServersResult({ server: SERVER, serverList });

    expect(result.unwrap()).toEqual({
      servers: [
        { id: 'finance', url: 'https://finance.example.com', isDefault: false },
        { id: 'prod', url: SERVER, description: 'Production', isDefault: true },
        { id: 'dev', url: 'http://dev.example.com:8080', isDefault: false },
      ],
    });
  });

  it('still marks the default when SERVER has a trailing slash', () => {
    // List URLs are stored normalized; SERVER is not, so the comparison must normalize it too.
    const result = toListServersResult({ server: `${SERVER}/`, serverList });

    expect(result.unwrap()).toEqual({
      servers: [
        { id: 'finance', url: 'https://finance.example.com', isDefault: false },
        { id: 'prod', url: SERVER, description: 'Production', isDefault: true },
        { id: 'dev', url: 'http://dev.example.com:8080', isDefault: false },
      ],
    });
  });

  it('omits description rather than returning null', () => {
    const [finance] = toListServersResult({ server: SERVER, serverList }).unwrap().servers;
    expect(finance).not.toHaveProperty('description');
  });

  it('fails cleanly when no server list is configured', () => {
    const result = toListServersResult({ server: SERVER, serverList: null });

    expect(result.isErr()).toBe(true);
    invariant(result.isErr());
    expect(result.error.type).toBe('feature-disabled');
  });
});

describe('getListServersTool', () => {
  let dir: string;

  function stubExternalJwtAuth(): void {
    vi.stubEnv('AUTH', 'oauth');
    vi.stubEnv('OAUTH_ISSUER', 'https://idp.example.com');
    vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
    vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'true');
  }

  function stubServerListFile(): void {
    const path = join(dir, 'servers.json');
    writeFileSync(path, JSON.stringify(serverList));
    vi.stubEnv('SERVER_LIST_PATH', path);
  }

  function stubFlag(enabled: boolean): void {
    mocks.mockIsFeatureEnabled.mockImplementation(
      async (name: string) => enabled && name === 'multi-target-querying',
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetServerListCacheForTests();
    dir = mkdtempSync(join(tmpdir(), 'list-servers-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('has the expected name, params and annotations', async () => {
    const tool = getListServersTool(new WebMcpServer());
    const annotations = await Provider.from(tool.annotations);

    expect(tool.name).toBe('list-servers');
    expect(tool.paramsSchema).toEqual({});
    expect(annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(await Provider.from(tool.description)).not.toContain('`server` parameter');
  });

  describe('disabled', () => {
    it('is enabled with external JWT auth, a server list and the flag on', async () => {
      stubExternalJwtAuth();
      stubServerListFile();
      stubFlag(true);

      expect(await Provider.from(getListServersTool(new WebMcpServer()).disabled)).toBe(false);
    });

    it('is disabled with the flag off', async () => {
      stubExternalJwtAuth();
      stubServerListFile();
      stubFlag(false);

      expect(await Provider.from(getListServersTool(new WebMcpServer()).disabled)).toBe(true);
    });

    it('is disabled without a server list', async () => {
      stubExternalJwtAuth();
      stubFlag(true);

      expect(await Provider.from(getListServersTool(new WebMcpServer()).disabled)).toBe(true);
    });

    it('is disabled without external JWT auth', async () => {
      // A server list can't be configured outside external JWT auth, so the flag alone is tested.
      stubFlag(true);

      expect(await Provider.from(getListServersTool(new WebMcpServer()).disabled)).toBe(true);
      expect(mocks.mockIsFeatureEnabled).not.toHaveBeenCalledWith('multi-target-querying');
    });
  });

  describe('callback', () => {
    async function callTool(): Promise<CallToolResult> {
      const tool = getListServersTool(new WebMcpServer());
      const callback = await Provider.from(tool.callback);
      const extra = getMockRequestHandlerExtra();
      extra.config.serverList = serverList;
      extra.tableauAuthInfo = {
        type: 'ExternalJwt',
        raw: IDP_JWT,
        username: 'user@example.com',
        server: SERVER,
        siteName: 'tc25',
      };
      return await callback({}, extra);
    }

    it('returns the server list', async () => {
      const result = await callTool();

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      const parsed: ListServersResult = JSON.parse(result.content[0].text);
      expect(parsed.servers.map(({ id }) => id)).toEqual(['finance', 'prod', 'dev']);
      expect(parsed.servers.filter(({ isDefault }) => isDefault)).toEqual([
        { id: 'prod', url: SERVER, description: 'Production', isDefault: true },
      ]);
    });

    it("never includes the caller's JWT", async () => {
      const result = await callTool();

      expect(JSON.stringify(result)).not.toContain(IDP_JWT);
      expect(JSON.stringify(result)).not.toContain('eyJ');
    });
  });
});
