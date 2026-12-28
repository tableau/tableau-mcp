import { Ok } from 'ts-results-es';

import { testProductVersion } from '../../src/testShared.js';
import { mockDatasources } from '../../src/tools/web/datasources/mockDatasources.js';
import { mockProject } from '../../src/tools/web/projects/mockProject.js';

const createMockRestApi = () =>
  ({
    signIn: vi.fn().mockResolvedValue(undefined),
    signOut: vi.fn().mockResolvedValue(undefined),
    setCredentials: vi.fn().mockResolvedValue(undefined),
    authenticatedServerMethods: {
      getCurrentServerSession: vi.fn().mockResolvedValue(
        Ok({
          site: {
            id: 'site_id',
            name: 'mcp-test',
            contentUrl: 'mcp-test',
          },
          user: {
            id: 'user_id',
            name: 'test-user',
          },
        }),
      ),
    },
    projectsMethods: {
      queryProjects: vi.fn().mockResolvedValue({
        pagination: { pageNumber: 1, pageSize: 1, totalAvailable: 1 },
        projects: [mockProject],
      }),
    },
    datasourcesMethods: {
      listDatasources: vi.fn().mockResolvedValue(mockDatasources),
    },
    // A site settings read that fails rejects the MCP connection, so the fake site has none.
    mcpSettingsMethods: {
      getMcpSiteSettings: vi.fn().mockResolvedValue({ settings: [] }),
    },
    serverMethods: {
      getServerInfo: vi.fn().mockResolvedValue({
        productVersion: testProductVersion,
      }),
    },
  }) as const;

const restApiConstructor = Object.assign(
  vi.fn(function () {
    return createMockRestApi();
  }),
  { versionIsAtLeast: vi.fn().mockReturnValue(true) },
);

export function getRestApiMocks(): Array<ReturnType<typeof createMockRestApi>> {
  return restApiConstructor.mock.results.map((call) => {
    assert(call.type === 'return');
    return call.value;
  });
}

vi.mock('../../src/sdks/tableau/restApi.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/sdks/tableau/restApi.js')>();
  return { ...original, RestApi: restApiConstructor };
});
