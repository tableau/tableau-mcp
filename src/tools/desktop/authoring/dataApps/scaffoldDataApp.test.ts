import { CallToolResult } from '@modelcontextprotocol/server';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Ok } from 'ts-results-es';

import { DataAppTemplate } from '../../../../dataApps/dataAppTemplates.js';
import { makeExecutorMock } from '../../../../desktop/externalApi/executor.mock.js';
import * as sessionResolution from '../../../../desktop/session/sessionResolution.js';
import { buildTemplateZip } from '../../../../scripts/buildTemplateZip.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { _setSeaApiForTest } from '../../../../utils/sea.js';
import { exportedForTesting } from '../../../web/scaffoldDataApp/dataAppWorkspaceStore.js';
import {
  resolveDataAppTemplateZipPath,
  SEA_TEMPLATE_ASSET_KEY,
} from '../../../web/scaffoldDataApp/templateZip.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import {
  dataAppWorkspaceRoot,
  DEFAULT_DATA_APP_DIRNAME,
  getScaffoldDataAppTool,
  resetTemplatePackageCache,
  resolveTemplatePackageDir,
  ScaffoldDesktopDataAppResult,
} from './scaffoldDataApp.js';

vi.mock('../../../../desktop/session/sessionResolution.js');

const mocks = vi.hoisted(() => ({
  hideDiskZip: false,
  mockIsFeatureEnabled: vi.fn(),
}));

vi.mock('../../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled })),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: (path: string) => {
      const text = String(path);
      const exploded =
        text.includes(join('src', 'templates', 'Data App Name')) ||
        text.includes(join('build', 'templates', 'Data App Name'));
      if (exploded) {
        return false;
      }
      if (mocks.hideDiskZip && text.endsWith('data-app-template.zip')) {
        return false;
      }
      return actual.existsSync(path);
    },
  };
});

describe('resolveTemplatePackageDir', () => {
  beforeAll(async () => {
    await buildTemplateZip();
  });

  beforeEach(() => {
    mocks.hideDiskZip = false;
    _setSeaApiForTest(null);
    exportedForTesting.resetSeaTemplatePath();
  });

  afterEach(async () => {
    await resetTemplatePackageCache();
    _setSeaApiForTest(null);
    exportedForTesting.resetSeaTemplatePath();
    mocks.hideDiskZip = false;
  });

  it('reads the package from the template zip when the exploded directory is absent', async () => {
    const packageDir = await resolveTemplatePackageDir();

    expect(packageDir).toBeTruthy();
    expect(packageDir!.startsWith(tmpdir())).toBe(true);
    expect(packageDir).not.toContain(join('src', 'templates'));
    const manifest = await readFile(join(packageDir!, 'manifest.json'), 'utf8');
    expect(manifest).toContain('TODO-MANIFEST-ID');
  });

  it('reads the package from the SEA template asset when the zip is not on disk', async () => {
    const zipPath = await resolveDataAppTemplateZipPath();
    expect(zipPath).toBeTruthy();
    const zipBytes = await readFile(zipPath!);
    await resetTemplatePackageCache();
    exportedForTesting.resetSeaTemplatePath();
    mocks.hideDiskZip = true;
    _setSeaApiForTest({
      isSea: () => true,
      getAsset: (key: string) => {
        if (key !== SEA_TEMPLATE_ASSET_KEY) {
          throw new Error(`no asset ${key}`);
        }
        return new Uint8Array(zipBytes).buffer;
      },
    });

    const packageDir = await resolveTemplatePackageDir();

    expect(packageDir).toBeTruthy();
    expect(packageDir!.startsWith(tmpdir())).toBe(true);
    const manifest = await readFile(join(packageDir!, 'manifest.json'), 'utf8');
    expect(manifest).toContain('TODO-MANIFEST-ID');
  });

  it('re-extracts when a cached package directory is gone', async () => {
    const first = await resolveTemplatePackageDir();
    expect(first).toBeTruthy();
    await rm(first!, { recursive: true, force: true });

    const second = await resolveTemplatePackageDir();

    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    const manifest = await readFile(join(second!, 'manifest.json'), 'utf8');
    expect(manifest).toContain('TODO-MANIFEST-ID');
  });
});

describe('dataAppWorkspaceRoot', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses the configured folder first', () => {
    vi.stubEnv('TABLEAU_REPOSITORY_DIR', '/env-repo');
    expect(dataAppWorkspaceRoot('/configured', '/repo')).toBe('/configured');
  });

  it('defaults to DataApps in the repository Desktop reports', () => {
    vi.stubEnv('TABLEAU_REPOSITORY_DIR', '/env-repo');
    expect(dataAppWorkspaceRoot(undefined, '/repo')).toBe(join('/repo', DEFAULT_DATA_APP_DIRNAME));
  });

  it('falls back to TABLEAU_REPOSITORY_DIR when Desktop reports no repository', () => {
    vi.stubEnv('TABLEAU_REPOSITORY_DIR', '/env-repo');
    expect(dataAppWorkspaceRoot(undefined, '')).toBe(join('/env-repo', DEFAULT_DATA_APP_DIRNAME));
  });

  it('returns undefined when there is no folder to use', () => {
    vi.stubEnv('TABLEAU_REPOSITORY_DIR', '');
    expect(dataAppWorkspaceRoot(undefined, undefined)).toBeUndefined();
  });
});

describe('scaffold-data-app tool', () => {
  let root: string;

  beforeAll(async () => {
    await buildTemplateZip();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.mockIsFeatureEnabled.mockResolvedValue(true);
    vi.mocked(sessionResolution.resolveSession).mockReturnValue(Ok('999'));
    root = await mkdtemp(join(tmpdir(), 'scaffold-data-app-'));
    vi.stubEnv('TABLEAU_MCP_CACHE_DIR', join(root, 'cache'));
    vi.stubEnv('TABLEAU_REPOSITORY_DIR', '');
  });

  afterEach(async () => {
    await resetTemplatePackageCache();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('writes the app to DataApps in the repository Desktop reports', async () => {
    const repository = join(root, 'My Tableau Repository');

    const { result, getApp } = await run({ configured: undefined, repositoryLocation: repository });

    expect(result.isError).toBe(false);
    expect(getApp).toHaveBeenCalledTimes(1);
    expect(sourceDir(result).startsWith(join(repository, DEFAULT_DATA_APP_DIRNAME))).toBe(true);
  });

  it('uses TABLEAU_DATA_APP_WORKSPACE_DIR without asking Desktop for its repository', async () => {
    const configured = join(root, 'configured');

    const { result, getApp } = await run({ configured, repositoryLocation: join(root, 'repo') });

    expect(result.isError).toBe(false);
    expect(getApp).not.toHaveBeenCalled();
    expect(sourceDir(result).startsWith(configured)).toBe(true);
  });

  it('reports an unconfigured folder when Desktop reports no repository', async () => {
    const { result } = await run({ configured: undefined, repositoryLocation: undefined });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('TABLEAU_DATA_APP_WORKSPACE_DIR');
  });

  describe('data app templates', () => {
    async function runWithTemplate(
      template?: DataAppTemplate,
    ): Promise<ScaffoldDesktopDataAppResult> {
      const { result } = await run({
        configured: join(root, 'configured'),
        repositoryLocation: undefined,
        template,
      });
      expect(result.isError).toBe(false);
      return payload(result);
    }

    it('offers template in the schema only when data app templates are on', async () => {
      const tool = getScaffoldDataAppTool(new DesktopMcpServer());
      expect(await Provider.from(tool.paramsSchema)).toHaveProperty('template');

      mocks.mockIsFeatureEnabled.mockImplementation(async (flag) => flag !== 'data-app-templates');
      expect(await Provider.from(tool.paramsSchema)).not.toHaveProperty('template');
    });

    it('echoes the template', async () => {
      const prepared = await runWithTemplate('storytelling');
      expect(prepared.template).toBe('storytelling');
      expect(prepared).not.toHaveProperty('availableTemplates');
    });

    it('lists the available templates when none was given', async () => {
      const prepared = await runWithTemplate();
      expect(prepared).not.toHaveProperty('template');
      expect(prepared.availableTemplates?.map(({ template }) => template)).toEqual([
        'exploratory',
        'storytelling',
      ]);
    });

    it("returns today's result when data app templates are off, even with a template", async () => {
      mocks.mockIsFeatureEnabled.mockImplementation(async (flag) => flag !== 'data-app-templates');
      const prepared = await runWithTemplate('storytelling');
      expect(prepared).not.toHaveProperty('template');
      expect(prepared).not.toHaveProperty('availableTemplates');
    });
  });

  async function run({
    configured,
    repositoryLocation,
    template,
  }: {
    configured: string | undefined;
    repositoryLocation: string | undefined;
    template?: DataAppTemplate;
  }): Promise<{ result: CallToolResult; getApp: ReturnType<typeof vi.fn> }> {
    const getApp = vi.fn().mockResolvedValue(Ok({ repositoryLocation }));
    const extra = getMockRequestHandlerExtra();
    extra.config.dataAppWorkspaceDir = configured;
    extra.getExecutor = vi.fn().mockResolvedValue(
      makeExecutorMock({
        getApp,
        listWorkbookDatasources: vi.fn().mockResolvedValue(
          Ok({
            datasources: [{ id: 'Sales%20West', name: 'Sales West', caption: 'Sales West' }],
          }),
        ),
        listWorksheets: vi
          .fn()
          .mockResolvedValue(Ok({ worksheets: [{ id: '{SHEET-GUID-1}', name: 'Sheet 1' }] })),
      }),
    );
    const callback = await Provider.from(getScaffoldDataAppTool(new DesktopMcpServer()).callback);
    const result = await callback(
      {
        session: undefined,
        datappName: 'Sales Demo',
        worksheetId: '{SHEET-GUID-1}',
        datasourceId: 'Sales%20West',
        template,
      },
      extra,
    );
    return { result, getApp };
  }

  function payload(result: CallToolResult): ScaffoldDesktopDataAppResult {
    invariant(result.content[0].type === 'text');
    return JSON.parse(result.content[0].text);
  }

  function sourceDir(result: CallToolResult): string {
    return payload(result).sourceDir;
  }
});
