import {
  exportedForTesting,
  headerOnlyRequestVariables,
  isRequestHeaderVariable,
  isRequestOverridableVariable,
  requestOverridableVariables,
} from './overridableConfig.js';
import { stubDefaultEnvVars } from './testShared.js';

describe('OverridableConfig', () => {
  const { OverridableConfig } = exportedForTesting;

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should set disableQueryDatasourceValidationRequests to false by default', () => {
    const config = new OverridableConfig({});
    expect(config.disableQueryDatasourceValidationRequests).toBe(false);
  });

  it('should set disableQueryDatasourceValidationRequests to true when specified', () => {
    vi.stubEnv('DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS', 'true');

    const config = new OverridableConfig({});
    expect(config.disableQueryDatasourceValidationRequests).toBe(true);
  });

  it('should set disableMetadataApiRequests to false by default', () => {
    const config = new OverridableConfig({});
    expect(config.disableMetadataApiRequests).toBe(false);
  });

  it('should set disableMetadataApiRequests to true when specified', () => {
    vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');

    const config = new OverridableConfig({});
    expect(config.disableMetadataApiRequests).toBe(true);
  });

  describe('PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED', () => {
    const key = 'PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED';

    it.each([
      { env: undefined, site: undefined, expected: false },
      { env: 'true', site: undefined, expected: false },
      { env: undefined, site: 'true', expected: false },
      { env: 'false', site: 'true', expected: false },
      { env: 'true', site: 'false', expected: false },
      { env: 'true', site: 'TRUE', expected: false },
      { env: 'true', site: 'true', expected: true },
    ])('is $expected when the env is $env and the site is $site', ({ env, site, expected }) => {
      if (env !== undefined) {
        vi.stubEnv(key, env);
      }
      const config = new OverridableConfig(site === undefined ? {} : { [key]: site });
      expect(config.publishEmbedPublishedDataSourceCredentialsEnabled).toBe(expected);
    });

    it('stays off when MCP site settings are disabled', () => {
      vi.stubEnv(key, 'true');
      vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');

      const config = new OverridableConfig({ [key]: 'true' });
      expect(config.publishEmbedPublishedDataSourceCredentialsEnabled).toBe(false);
    });

    it('cannot be enabled by a request override', () => {
      vi.stubEnv(key, 'true');

      const config = new OverridableConfig({}, { [key]: 'true' });
      expect(config.publishEmbedPublishedDataSourceCredentialsEnabled).toBe(false);
      expect(requestOverridableVariables).not.toContain(key);
    });
  });

  describe('MCP_APPS_RENDERABLE', () => {
    // Read when the server is built (getMcpAppsRenderableOverride), not by OverridableConfig, so a
    // tool call that carries it in the header must not fail for lack of an ALLOWED_REQUEST_OVERRIDES
    // entry.
    it('is a header-only key that needs no ALLOWED_REQUEST_OVERRIDES entry', () => {
      expect(headerOnlyRequestVariables).toContain('MCP_APPS_RENDERABLE');
      expect(isRequestHeaderVariable('MCP_APPS_RENDERABLE')).toBe(true);
      expect(() => new OverridableConfig({}, { MCP_APPS_RENDERABLE: 'false' })).not.toThrow();
    });

    // It is always honoured, so an allow-list entry would validate but govern nothing.
    it('is not governed by ALLOWED_REQUEST_OVERRIDES', () => {
      expect(requestOverridableVariables).not.toContain('MCP_APPS_RENDERABLE');
      expect(isRequestOverridableVariable('MCP_APPS_RENDERABLE')).toBe(false);

      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MCP_APPS_RENDERABLE:restricted');
      expect(() => new OverridableConfig()).toThrow(
        'ALLOWED_REQUEST_OVERRIDES contains a request override variable that is not recognized: MCP_APPS_RENDERABLE',
      );

      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', '*');
      expect(
        new OverridableConfig().allowedRequestOverrides.has('MCP_APPS_RENDERABLE' as never),
      ).toBe(false);
    });

    it('invalidates a site ALLOWED_REQUEST_OVERRIDES that lists it', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');
      vi.stubEnv('ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES', 'true');

      const config = new OverridableConfig({ ALLOWED_REQUEST_OVERRIDES: 'MCP_APPS_RENDERABLE' });

      expect([...config.allowedRequestOverrides.keys()]).toEqual(['INCLUDE_PROJECT_IDS']);
    });
  });

  describe('Tool filtering', () => {
    it('should set empty arrays for includeTools and excludeTools when not specified', () => {
      const config = new OverridableConfig({});
      expect(config.includeTools).toEqual([]);
      expect(config.excludeTools).toEqual([]);
    });

    it('should parse INCLUDE_TOOLS into an array of valid tool names', () => {
      vi.stubEnv('INCLUDE_TOOLS', 'query-datasource,get-datasource-metadata');

      const config = new OverridableConfig({});
      expect(config.includeTools).toEqual(['query-datasource', 'get-datasource-metadata']);
    });

    it('should parse INCLUDE_TOOLS into an array of valid tool names when tool group names are used', () => {
      vi.stubEnv('INCLUDE_TOOLS', 'query-datasource,workbook');

      const config = new OverridableConfig({});
      expect(config.includeTools).toEqual([
        'query-datasource',
        'list-workbooks',
        'get-workbook',
        'download-workbook',
        'move-workbook',
      ]);
    });

    it('should parse EXCLUDE_TOOLS into an array of valid tool names', () => {
      vi.stubEnv('EXCLUDE_TOOLS', 'query-datasource');

      const config = new OverridableConfig({});
      expect(config.excludeTools).toEqual(['query-datasource']);
    });

    it('should parse EXCLUDE_TOOLS into an array of valid tool names when tool group names are used', () => {
      vi.stubEnv('EXCLUDE_TOOLS', 'query-datasource,workbook');

      const config = new OverridableConfig({});
      expect(config.excludeTools).toEqual([
        'query-datasource',
        'list-workbooks',
        'get-workbook',
        'download-workbook',
        'move-workbook',
      ]);
    });

    it('should parse INCLUDE_TOOLS into an array of valid tool names when the authoring group is used', () => {
      vi.stubEnv('INCLUDE_TOOLS', 'authoring');

      const config = new OverridableConfig({});
      expect(config.includeTools).toEqual([
        'request-workbook-upload',
        'publish-workbook',
        'request-datasource-upload',
        'publish-datasource',
      ]);
    });

    it('should filter out invalid tool names from INCLUDE_TOOLS', () => {
      vi.stubEnv('INCLUDE_TOOLS', 'query-datasource,order-hamburgers');

      const config = new OverridableConfig({});
      expect(config.includeTools).toEqual(['query-datasource']);
    });

    it('should filter out invalid tool names from EXCLUDE_TOOLS', () => {
      vi.stubEnv('EXCLUDE_TOOLS', 'query-datasource,order-hamburgers');

      const config = new OverridableConfig({});
      expect(config.excludeTools).toEqual(['query-datasource']);
    });

    it('should throw error when both INCLUDE_TOOLS and EXCLUDE_TOOLS are specified', () => {
      vi.stubEnv('INCLUDE_TOOLS', 'query-datasource');
      vi.stubEnv('EXCLUDE_TOOLS', 'get-datasource-metadata');

      expect(() => new OverridableConfig({})).toThrow(
        'Cannot include and exclude tools simultaneously',
      );
    });

    it('should throw error when both INCLUDE_TOOLS and EXCLUDE_TOOLS are specified with tool group names', () => {
      vi.stubEnv('INCLUDE_TOOLS', 'datasource');
      vi.stubEnv('EXCLUDE_TOOLS', 'workbook');
      expect(() => new OverridableConfig({})).toThrow(
        'Cannot include and exclude tools simultaneously',
      );
    });
  });

  describe('Bounded context parsing', () => {
    it('should set boundedContext to null sets when no project, datasource, workbook, or view IDs are provided', () => {
      const config = new OverridableConfig({});
      expect(config.boundedContext).toEqual({
        projectIds: null,
        datasourceIds: null,
        workbookIds: null,
        viewIds: null,
        tags: null,
      });
    });

    it('should set boundedContext to the specified tags and project, datasource, workbook, and view IDs when provided', () => {
      vi.stubEnv('INCLUDE_PROJECT_IDS', ' 123, 456, 123   '); // spacing is intentional here to test trimming
      vi.stubEnv('INCLUDE_DATASOURCE_IDS', '789,101');
      vi.stubEnv('INCLUDE_WORKBOOK_IDS', '112,113');
      vi.stubEnv('INCLUDE_VIEW_IDS', 'v1,v2');
      vi.stubEnv('INCLUDE_TAGS', 'tag1,tag2');

      const config = new OverridableConfig({});
      expect(config.boundedContext).toEqual({
        projectIds: new Set(['123', '456']),
        datasourceIds: new Set(['789', '101']),
        workbookIds: new Set(['112', '113']),
        viewIds: new Set(['v1', 'v2']),
        tags: new Set(['tag1', 'tag2']),
      });
    });

    it('should throw error when INCLUDE_PROJECT_IDS is set to an empty string', () => {
      vi.stubEnv('INCLUDE_PROJECT_IDS', '');

      expect(() => new OverridableConfig({})).toThrow(
        'When set, the environment variable INCLUDE_PROJECT_IDS must have at least one value',
      );
    });

    it('should throw error when INCLUDE_DATASOURCE_IDS is set to an empty string', () => {
      vi.stubEnv('INCLUDE_DATASOURCE_IDS', '');

      expect(() => new OverridableConfig({})).toThrow(
        'When set, the environment variable INCLUDE_DATASOURCE_IDS must have at least one value',
      );
    });

    it('should throw error when INCLUDE_WORKBOOK_IDS is set to an empty string', () => {
      vi.stubEnv('INCLUDE_WORKBOOK_IDS', '');

      expect(() => new OverridableConfig({})).toThrow(
        'When set, the environment variable INCLUDE_WORKBOOK_IDS must have at least one value',
      );
    });

    it('should throw error when INCLUDE_VIEW_IDS is set to an empty string', () => {
      vi.stubEnv('INCLUDE_VIEW_IDS', '');

      expect(() => new OverridableConfig({})).toThrow(
        'When set, the environment variable INCLUDE_VIEW_IDS must have at least one value',
      );
    });

    it('should throw error when INCLUDE_TAGS is set to an empty string', () => {
      vi.stubEnv('INCLUDE_TAGS', '');

      expect(() => new OverridableConfig({})).toThrow(
        'When set, the environment variable INCLUDE_TAGS must have at least one value',
      );
    });
  });

  describe('Max results limit parsing', () => {
    it('should return null when MAX_RESULT_LIMIT and MAX_RESULT_LIMITS are not set', () => {
      expect(new OverridableConfig({}).getMaxResultLimit('query-datasource')).toBeNull();
    });

    it('should return the max result limit when MAX_RESULT_LIMITS has a single tool', () => {
      vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

      expect(new OverridableConfig({}).getMaxResultLimit('query-datasource')).toEqual(100);
    });

    it('should return the max result limit when MAX_RESULT_LIMITS has a single tool group', () => {
      vi.stubEnv('MAX_RESULT_LIMITS', 'datasource:200');

      expect(new OverridableConfig({}).getMaxResultLimit('query-datasource')).toEqual(200);
    });

    it('should return the max result limit for the tool when a tool and a tool group are both specified', () => {
      vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100,datasource:200');

      expect(new OverridableConfig({}).getMaxResultLimit('query-datasource')).toEqual(100);
      expect(new OverridableConfig({}).getMaxResultLimit('list-datasources')).toEqual(200);
    });

    it('should fallback to MAX_RESULT_LIMIT when a tool-specific max result limit is not set', () => {
      vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');
      vi.stubEnv('MAX_RESULT_LIMIT', '300');

      expect(new OverridableConfig({}).getMaxResultLimit('query-datasource')).toEqual(100);
      expect(new OverridableConfig({}).getMaxResultLimit('list-datasources')).toEqual(300);
    });

    it('should return null when MAX_RESULT_LIMITS has a non-number', () => {
      vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:abc');

      const config = new OverridableConfig({});
      expect(config.getMaxResultLimit('query-datasource')).toBe(null);
    });

    it('should return null when MAX_RESULT_LIMIT is specified as a non-number', () => {
      vi.stubEnv('MAX_RESULT_LIMIT', 'abc');

      const config = new OverridableConfig({});
      expect(config.getMaxResultLimit('query-datasource')).toBe(null);
    });

    it('should return null when MAX_RESULT_LIMITS has a negative number', () => {
      vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:-100');

      const config = new OverridableConfig({});
      expect(config.getMaxResultLimit('query-datasource')).toBe(null);
    });

    it('should return null when MAX_RESULT_LIMIT is specified as a negative number', () => {
      vi.stubEnv('MAX_RESULT_LIMIT', '-100');

      const config = new OverridableConfig({});
      expect(config.getMaxResultLimit('query-datasource')).toBe(null);
    });
  });

  describe('Site Override behavior', () => {
    it('should override INCLUDE_TOOLS', () => {
      // positive override case
      vi.stubEnv('INCLUDE_TOOLS', 'list-views');
      const config = new OverridableConfig({
        INCLUDE_TOOLS: 'query-datasource',
      });
      expect(config.includeTools).toEqual(['query-datasource']);
      expect(config.excludeTools).toEqual([]);

      // clear tool scopes with empty string
      const config2 = new OverridableConfig({
        INCLUDE_TOOLS: '',
      });
      expect(config2.includeTools).toEqual([]);

      // should fall back to environment variable if both INCLUDE_TOOLS and EXCLUDE_TOOLS are set
      const config3 = new OverridableConfig({
        INCLUDE_TOOLS: 'query-datasource',
        EXCLUDE_TOOLS: 'list-views',
      });
      expect(config3.includeTools).toEqual(['list-views']);
      expect(config3.excludeTools).toEqual([]);

      // invalid overrides are ignored / treated same as empty string
      const config4 = new OverridableConfig({
        INCLUDE_TOOLS: 'invalid',
      });
      expect(config4.includeTools).toEqual([]);
      expect(config4.excludeTools).toEqual([]);

      // global EXCLUDE_TOOLS and site overrides INCLUDE_TOOLS should not conflict
      vi.unstubAllEnvs();
      vi.stubEnv('EXCLUDE_TOOLS', 'list-views');
      const config5 = new OverridableConfig({
        INCLUDE_TOOLS: 'query-datasource',
      });
      expect(config5.includeTools).toEqual(['query-datasource']);
      expect(config5.excludeTools).toEqual([]);
    });

    it('should override EXCLUDE_TOOLS', () => {
      // positive override case
      vi.stubEnv('EXCLUDE_TOOLS', 'list-views');
      const config = new OverridableConfig({
        EXCLUDE_TOOLS: 'query-datasource',
      });
      expect(config.excludeTools).toEqual(['query-datasource']);
      expect(config.includeTools).toEqual([]);

      // clear tool scopes with empty string
      const config2 = new OverridableConfig({
        EXCLUDE_TOOLS: '',
      });
      expect(config2.excludeTools).toEqual([]);
      expect(config2.includeTools).toEqual([]);

      // should fall back to environment variable if both INCLUDE_TOOLS and EXCLUDE_TOOLS are set
      const config3 = new OverridableConfig({
        INCLUDE_TOOLS: 'query-datasource',
        EXCLUDE_TOOLS: 'list-views',
      });
      expect(config3.excludeTools).toEqual(['list-views']);
      expect(config3.includeTools).toEqual([]);

      // invalid overrides are ignored / treated same as empty string
      const config4 = new OverridableConfig({
        EXCLUDE_TOOLS: 'invalid',
      });
      expect(config4.excludeTools).toEqual([]);
      expect(config4.includeTools).toEqual([]);

      // global EXCLUDE_TOOLS and site overrides INCLUDE_TOOLS should not conflict
      vi.unstubAllEnvs();
      vi.stubEnv('INCLUDE_TOOLS', 'list-views');
      const config5 = new OverridableConfig({
        EXCLUDE_TOOLS: 'query-datasource',
      });
      expect(config5.excludeTools).toEqual(['query-datasource']);
      expect(config5.includeTools).toEqual([]);
    });

    it('should override INCLUDE_PROJECT_IDS', () => {
      vi.stubEnv('INCLUDE_PROJECT_IDS', '999');

      const config = new OverridableConfig({
        INCLUDE_PROJECT_IDS: '123,456',
      });

      expect(config.boundedContext.projectIds).toEqual(new Set(['123', '456']));

      // should clear project IDs with empty string
      const config2 = new OverridableConfig({
        INCLUDE_PROJECT_IDS: '',
      });
      expect(config2.boundedContext.projectIds).toEqual(null);

      // should fall back to environment variable resulting override set is empty
      const config3 = new OverridableConfig({
        INCLUDE_PROJECT_IDS: ',,,,,,,',
      });
      expect(config3.boundedContext.projectIds).toEqual(new Set(['999']));
    });

    it('should override INCLUDE_DATASOURCE_IDS', () => {
      vi.stubEnv('INCLUDE_DATASOURCE_IDS', '999');

      const config = new OverridableConfig({
        INCLUDE_DATASOURCE_IDS: '123,456',
      });

      expect(config.boundedContext.datasourceIds).toEqual(new Set(['123', '456']));

      // should clear project IDs with empty string
      const config2 = new OverridableConfig({
        INCLUDE_DATASOURCE_IDS: '',
      });
      expect(config2.boundedContext.datasourceIds).toEqual(null);

      // should fall back to environment variable resulting override set is empty
      const config3 = new OverridableConfig({
        INCLUDE_DATASOURCE_IDS: ',,,,,,,',
      });
      expect(config3.boundedContext.datasourceIds).toEqual(new Set(['999']));
    });

    it('should override INCLUDE_WORKBOOK_IDS', () => {
      vi.stubEnv('INCLUDE_WORKBOOK_IDS', '999');

      const config = new OverridableConfig({
        INCLUDE_WORKBOOK_IDS: '123,456',
      });

      expect(config.boundedContext.workbookIds).toEqual(new Set(['123', '456']));

      // should clear workbook IDs with empty string
      const config2 = new OverridableConfig({
        INCLUDE_WORKBOOK_IDS: '',
      });
      expect(config2.boundedContext.workbookIds).toEqual(null);

      // should fall back to environment variable resulting override set is empty
      const config3 = new OverridableConfig({
        INCLUDE_WORKBOOK_IDS: ',,,,,,,',
      });
      expect(config3.boundedContext.workbookIds).toEqual(new Set(['999']));
    });

    it('should override INCLUDE_VIEW_IDS', () => {
      vi.stubEnv('INCLUDE_VIEW_IDS', '999');

      const config = new OverridableConfig({
        INCLUDE_VIEW_IDS: '123,456',
      });

      expect(config.boundedContext.viewIds).toEqual(new Set(['123', '456']));

      // should clear view IDs with empty string
      const config2 = new OverridableConfig({
        INCLUDE_VIEW_IDS: '',
      });
      expect(config2.boundedContext.viewIds).toEqual(null);

      // should fall back to environment variable resulting override set is empty
      const config3 = new OverridableConfig({
        INCLUDE_VIEW_IDS: ',,,,,,,',
      });
      expect(config3.boundedContext.viewIds).toEqual(new Set(['999']));
    });

    it('should override INCLUDE_TAGS', () => {
      vi.stubEnv('INCLUDE_TAGS', '999');

      const config = new OverridableConfig({
        INCLUDE_TAGS: '123,456',
      });

      expect(config.boundedContext.tags).toEqual(new Set(['123', '456']));

      // should clear tags with empty string
      const config2 = new OverridableConfig({
        INCLUDE_TAGS: '',
      });
      expect(config2.boundedContext.tags).toEqual(null);

      // should fall back to environment variable resulting override set is empty
      const config3 = new OverridableConfig({
        INCLUDE_TAGS: ',,,,,,,',
      });
      expect(config3.boundedContext.tags).toEqual(new Set(['999']));
    });

    it('should override MAX_RESULT_LIMIT', () => {
      vi.stubEnv('MAX_RESULT_LIMIT', '10');

      const config = new OverridableConfig({
        MAX_RESULT_LIMIT: '99',
      });

      expect(config.getMaxResultLimit('query-datasource')).toEqual(99);

      const config2 = new OverridableConfig({
        MAX_RESULT_LIMIT: '',
      });
      expect(config2.getMaxResultLimit('query-datasource')).toEqual(null);

      // should fall back to environment variable if MAX_RESULT_LIMIT is invalid
      const config3 = new OverridableConfig({
        MAX_RESULT_LIMIT: '-1',
      });
      expect(config3.getMaxResultLimit('query-datasource')).toEqual(10);
    });

    it('should override MAX_RESULT_LIMITS', () => {
      vi.stubEnv('MAX_RESULT_LIMIT', '10');
      vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

      const config = new OverridableConfig({
        MAX_RESULT_LIMIT: '99',
        MAX_RESULT_LIMITS: 'query-datasource:999',
      });

      expect(config.getMaxResultLimit('list-datasources')).toEqual(99);
      expect(config.getMaxResultLimit('query-datasource')).toEqual(999);

      // should fall back to MAX_RESULT_LIMITS enviroment variable is invalid
      const config2 = new OverridableConfig({
        MAX_RESULT_LIMIT: '99',
        MAX_RESULT_LIMITS: 'invalid',
      });
      expect(config2.getMaxResultLimit('query-datasource')).toEqual(100);

      // should allow unbounded tool specific limits
      const config3 = new OverridableConfig({
        MAX_RESULT_LIMIT: '99',
        MAX_RESULT_LIMITS: 'query-datasource:*',
      });
      expect(config3.getMaxResultLimit('query-datasource')).toEqual(null);
    });

    it('should override DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS', () => {
      vi.stubEnv('DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS', 'false');

      const config = new OverridableConfig({
        DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS: 'true',
      });

      expect(config.disableQueryDatasourceValidationRequests).toEqual(true);
    });

    it('should override DISABLE_METADATA_API_REQUESTS', () => {
      vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'false');

      const config = new OverridableConfig({
        DISABLE_METADATA_API_REQUESTS: 'true',
      });

      expect(config.disableMetadataApiRequests).toEqual(true);
    });
  });

  describe('ALLOWED_REQUEST_OVERRIDES', () => {
    it('should return an empty map when ALLOWED_REQUEST_OVERRIDES is not set', () => {
      const config = new OverridableConfig();
      expect(config.allowedRequestOverrides.size).toBe(0);
    });

    it('should enable all request-overridable variables as restricted when set to *', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', '*');

      const config = new OverridableConfig();
      expect(config.allowedRequestOverrides.size).toBe(requestOverridableVariables.length);
      for (const requestOverridableVariable of requestOverridableVariables) {
        expect(config.allowedRequestOverrides.has(requestOverridableVariable)).toBe(true);
        expect(config.allowedRequestOverrides.get(requestOverridableVariable)).toBe('restricted');
      }
    });

    it('should enable all request-overridable variables as unrestricted when set to *:unrestricted', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', '*:unrestricted');

      const config = new OverridableConfig();
      expect(config.allowedRequestOverrides.size).toBe(requestOverridableVariables.length);
      for (const requestOverridableVariable of requestOverridableVariables) {
        expect(config.allowedRequestOverrides.has(requestOverridableVariable)).toBe(true);
        expect(config.allowedRequestOverrides.get(requestOverridableVariable)).toBe('unrestricted');
      }
    });

    it('should enable a specific variable as restricted by default', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');

      const config = new OverridableConfig();
      expect(config.allowedRequestOverrides.size).toBe(1);
      expect(config.allowedRequestOverrides.get('INCLUDE_PROJECT_IDS')).toBe('restricted');
    });

    it('should enable a specific variable as unrestricted when specified', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS:unrestricted');

      const config = new OverridableConfig();
      expect(config.allowedRequestOverrides.size).toBe(1);
      expect(config.allowedRequestOverrides.get('INCLUDE_PROJECT_IDS')).toBe('unrestricted');
    });

    it('should allow * with per-variable unrestricted overrides', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', '*,INCLUDE_PROJECT_IDS:unrestricted');

      const config = new OverridableConfig();
      expect(config.allowedRequestOverrides.size).toBe(requestOverridableVariables.length);
      for (const requestOverridableVariable of requestOverridableVariables) {
        const expectedRestriction =
          requestOverridableVariable === 'INCLUDE_PROJECT_IDS' ? 'unrestricted' : 'restricted';
        expect(config.allowedRequestOverrides.get(requestOverridableVariable)).toBe(
          expectedRestriction,
        );
      }
    });

    it('should throw when an invalid restriction type is provided', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS:invalid');

      expect(() => new OverridableConfig()).toThrow(
        'ALLOWED_REQUEST_OVERRIDES provides invalid restriction type: invalid',
      );
    });

    it('should throw when a non-request-overridable variable is provided', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'NOT_A_REAL_VARIABLE');

      expect(() => new OverridableConfig()).toThrow(
        'ALLOWED_REQUEST_OVERRIDES contains a request override variable that is not recognized: NOT_A_REAL_VARIABLE',
      );
    });

    it('should use site overrides when ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES is set', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');
      vi.stubEnv('ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES', 'true');

      const config = new OverridableConfig({
        ALLOWED_REQUEST_OVERRIDES: '*:unrestricted',
      });

      expect(config.allowedRequestOverrides.size).toBe(requestOverridableVariables.length);
      for (const requestOverridableVariable of requestOverridableVariables) {
        expect(config.allowedRequestOverrides.get(requestOverridableVariable)).toBe('unrestricted');
      }
    });

    it('should ignore site overrides when ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES is not set', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');

      const config = new OverridableConfig({
        ALLOWED_REQUEST_OVERRIDES: '*:unrestricted',
      });

      expect(config.allowedRequestOverrides.size).toBe(1);
      expect(config.allowedRequestOverrides.get('INCLUDE_PROJECT_IDS')).toBe('restricted');
    });

    it('should fall back to env when site override is invalid (unrecognized key)', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');
      vi.stubEnv('ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES', 'true');

      const config = new OverridableConfig({
        ALLOWED_REQUEST_OVERRIDES: 'INCLUDE_TOOLS:restricted',
      });

      expect(config.allowedRequestOverrides.size).toBe(1);
      expect(config.allowedRequestOverrides.get('INCLUDE_PROJECT_IDS')).toBe('restricted');
    });

    it('should fall back to env when site override is invalid (bad restriction type)', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');
      vi.stubEnv('ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES', 'true');

      const config = new OverridableConfig({
        ALLOWED_REQUEST_OVERRIDES: 'INCLUDE_PROJECT_IDS:badtype',
      });

      expect(config.allowedRequestOverrides.size).toBe(1);
      expect(config.allowedRequestOverrides.get('INCLUDE_PROJECT_IDS')).toBe('restricted');
    });

    it('should allow site overrides to clear allowed request overrides with empty string', () => {
      vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', '*');
      vi.stubEnv('ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES', 'true');

      const config = new OverridableConfig({
        ALLOWED_REQUEST_OVERRIDES: '',
      });

      expect(config.allowedRequestOverrides.size).toBe(0);
    });
  });

  describe('Request overrides', () => {
    describe('bounded context', () => {
      it('should apply INCLUDE_PROJECT_IDS request override when allowed', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS:unrestricted');

        const config = new OverridableConfig({}, { INCLUDE_PROJECT_IDS: 'p1,p2' });
        expect(config.boundedContext.projectIds).toEqual(new Set(['p1', 'p2']));
      });

      it('should throw when INCLUDE_PROJECT_IDS request override is not allowed', () => {
        expect(() => new OverridableConfig({}, { INCLUDE_PROJECT_IDS: 'p1' })).toThrow(
          'INCLUDE_PROJECT_IDS is not an allowed request override',
        );
      });

      it('should restrict INCLUDE_PROJECT_IDS to a subset of current bounds', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');
        vi.stubEnv('INCLUDE_PROJECT_IDS', 'p1,p2,p3');

        const config = new OverridableConfig({}, { INCLUDE_PROJECT_IDS: 'p1,p2' });
        expect(config.boundedContext.projectIds).toEqual(new Set(['p1', 'p2']));
      });

      it('should throw when restricted INCLUDE_PROJECT_IDS override is not a subset of current bounds', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');
        vi.stubEnv('INCLUDE_PROJECT_IDS', 'p1,p2');

        expect(() => new OverridableConfig({}, { INCLUDE_PROJECT_IDS: 'p1,p99' })).toThrow(
          'INCLUDE_PROJECT_IDS can only be overridden to a subset of the current bounds',
        );
      });

      it('should allow unrestricted INCLUDE_PROJECT_IDS to set any bounds', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS:unrestricted');
        vi.stubEnv('INCLUDE_PROJECT_IDS', 'p1');

        const config = new OverridableConfig({}, { INCLUDE_PROJECT_IDS: 'p2,p99' });
        expect(config.boundedContext.projectIds).toEqual(new Set(['p2', 'p99']));
      });

      it('should throw when restricted INCLUDE_PROJECT_IDS tries to clear bounds', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');
        vi.stubEnv('INCLUDE_PROJECT_IDS', 'p1');

        expect(() => new OverridableConfig({}, { INCLUDE_PROJECT_IDS: '' })).toThrow(
          'INCLUDE_PROJECT_IDS is restricted and cannot be cleared',
        );
      });

      it('should allow unrestricted INCLUDE_PROJECT_IDS to clear bounds', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS:unrestricted');
        vi.stubEnv('INCLUDE_PROJECT_IDS', 'p1');

        const config = new OverridableConfig({}, { INCLUDE_PROJECT_IDS: '' });
        expect(config.boundedContext.projectIds).toBeNull();
      });

      it('should set project IDs when no current bounds exist and override is provided', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');

        const config = new OverridableConfig({}, { INCLUDE_PROJECT_IDS: 'p1,p2' });
        expect(config.boundedContext.projectIds).toEqual(new Set(['p1', 'p2']));
      });

      it('should leave project IDs null when no current bounds and override is empty', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_PROJECT_IDS');

        const config = new OverridableConfig({}, { INCLUDE_PROJECT_IDS: '' });
        expect(config.boundedContext.projectIds).toBeNull();
      });

      it('should throw when INCLUDE_DATASOURCE_IDS request override is not allowed', () => {
        expect(() => new OverridableConfig({}, { INCLUDE_DATASOURCE_IDS: 'd1' })).toThrow(
          'INCLUDE_DATASOURCE_IDS is not an allowed request override',
        );
      });

      it('should apply INCLUDE_DATASOURCE_IDS request override when allowed', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_DATASOURCE_IDS:unrestricted');

        const config = new OverridableConfig({}, { INCLUDE_DATASOURCE_IDS: 'd1,d2' });
        expect(config.boundedContext.datasourceIds).toEqual(new Set(['d1', 'd2']));
      });

      it('should throw when INCLUDE_WORKBOOK_IDS request override is not allowed', () => {
        expect(() => new OverridableConfig({}, { INCLUDE_WORKBOOK_IDS: 'w1' })).toThrow(
          'INCLUDE_WORKBOOK_IDS is not an allowed request override',
        );
      });

      it('should apply INCLUDE_WORKBOOK_IDS request override when allowed', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_WORKBOOK_IDS:unrestricted');

        const config = new OverridableConfig({}, { INCLUDE_WORKBOOK_IDS: 'w1,w2' });
        expect(config.boundedContext.workbookIds).toEqual(new Set(['w1', 'w2']));
      });

      it('should throw when INCLUDE_VIEW_IDS request override is not allowed', () => {
        expect(() => new OverridableConfig({}, { INCLUDE_VIEW_IDS: 'v1' })).toThrow(
          'INCLUDE_VIEW_IDS is not an allowed request override',
        );
      });

      it('should apply INCLUDE_VIEW_IDS request override when allowed', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_VIEW_IDS:unrestricted');

        const config = new OverridableConfig({}, { INCLUDE_VIEW_IDS: 'v1,v2' });
        expect(config.boundedContext.viewIds).toEqual(new Set(['v1', 'v2']));
      });

      it('should restrict INCLUDE_VIEW_IDS to a subset of current bounds', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_VIEW_IDS');
        vi.stubEnv('INCLUDE_VIEW_IDS', 'v1,v2,v3');

        const config = new OverridableConfig({}, { INCLUDE_VIEW_IDS: 'v1,v2' });
        expect(config.boundedContext.viewIds).toEqual(new Set(['v1', 'v2']));
      });

      it('should throw when restricted INCLUDE_VIEW_IDS override is not a subset of current bounds', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_VIEW_IDS');
        vi.stubEnv('INCLUDE_VIEW_IDS', 'v1,v2');

        expect(() => new OverridableConfig({}, { INCLUDE_VIEW_IDS: 'v1,v99' })).toThrow(
          'INCLUDE_VIEW_IDS can only be overridden to a subset of the current bounds',
        );
      });

      it('should throw when INCLUDE_TAGS request override is not allowed', () => {
        expect(() => new OverridableConfig({}, { INCLUDE_TAGS: 'tag1' })).toThrow(
          'INCLUDE_TAGS is not an allowed request override',
        );
      });

      it('should apply INCLUDE_TAGS request override when allowed', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'INCLUDE_TAGS:unrestricted');

        const config = new OverridableConfig({}, { INCLUDE_TAGS: 'tag1,tag2' });
        expect(config.boundedContext.tags).toEqual(new Set(['tag1', 'tag2']));
      });
    });

    describe('boolean variables', () => {
      it('should apply DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS request override when allowed', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS');

        const config = new OverridableConfig(
          {},
          { DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS: 'true' },
        );
        expect(config.disableQueryDatasourceValidationRequests).toBe(true);
      });

      it('should throw when DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS request override is not allowed', () => {
        expect(
          () => new OverridableConfig({}, { DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS: 'true' }),
        ).toThrow(
          'DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS is not an allowed request override',
        );
      });

      it('should throw when restricted boolean override violates allowed value', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS');

        expect(
          () =>
            new OverridableConfig({}, { DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS: 'false' }),
        ).toThrow(
          'DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS is restricted and can only be overridden to true',
        );
      });

      it('should allow unrestricted boolean override to be set to any valid value', () => {
        vi.stubEnv(
          'ALLOWED_REQUEST_OVERRIDES',
          'DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS:unrestricted',
        );
        vi.stubEnv('DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS', 'true');

        const config = new OverridableConfig(
          {},
          { DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS: 'false' },
        );
        expect(config.disableQueryDatasourceValidationRequests).toBe(false);
      });

      it('should throw when boolean request override has an invalid value', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'DISABLE_METADATA_API_REQUESTS:unrestricted');

        expect(
          () => new OverridableConfig({}, { DISABLE_METADATA_API_REQUESTS: 'notbool' }),
        ).toThrow('DISABLE_METADATA_API_REQUESTS was provided an invalid request override value');
      });
    });

    describe('MAX_RESULT_LIMIT', () => {
      it('should apply MAX_RESULT_LIMIT request override when allowed', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT:unrestricted');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMIT: '50' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when MAX_RESULT_LIMIT request override is not allowed', () => {
        expect(() => new OverridableConfig({}, { MAX_RESULT_LIMIT: '50' })).toThrow(
          'MAX_RESULT_LIMIT is not an allowed request override',
        );
      });

      it('should restrict MAX_RESULT_LIMIT override to values less than current limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT');
        vi.stubEnv('MAX_RESULT_LIMIT', '100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMIT: '50' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when restricted MAX_RESULT_LIMIT override exceeds current limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT');
        vi.stubEnv('MAX_RESULT_LIMIT', '100');

        expect(() => new OverridableConfig({}, { MAX_RESULT_LIMIT: '200' })).toThrow(
          'MAX_RESULT_LIMIT is restricted and can only be overriden to values less than 100',
        );
      });

      it('should throw when restricted MAX_RESULT_LIMIT override tries to clear the limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT');
        vi.stubEnv('MAX_RESULT_LIMIT', '100');

        expect(() => new OverridableConfig({}, { MAX_RESULT_LIMIT: '' })).toThrow(
          'MAX_RESULT_LIMIT is restricted and cannot be cleared',
        );
      });

      it('should throw when MAX_RESULT_LIMIT override is invalid', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT:unrestricted');

        expect(() => new OverridableConfig({}, { MAX_RESULT_LIMIT: '-5' })).toThrow(
          'MAX_RESULT_LIMIT was provided an invalid request override value',
        );
      });

      it('should allow unrestricted MAX_RESULT_LIMIT override to exceed current limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT:unrestricted');
        vi.stubEnv('MAX_RESULT_LIMIT', '100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMIT: '200' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(200);
      });

      it('should allow unrestricted MAX_RESULT_LIMIT override to clear the limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT:unrestricted');
        vi.stubEnv('MAX_RESULT_LIMIT', '100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMIT: '' });
        expect(config.getMaxResultLimit('query-datasource')).toBeNull();
      });

      it('should allow restricted MAX_RESULT_LIMIT override equal to current limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT');
        vi.stubEnv('MAX_RESULT_LIMIT', '100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMIT: '100' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(100);
      });

      it('should allow restricted MAX_RESULT_LIMIT override when no current limit is set', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMIT: '50' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should allow restricted MAX_RESULT_LIMIT to clear when no current limit is set', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMIT: '' });
        expect(config.getMaxResultLimit('query-datasource')).toBeNull();
      });

      it('should throw when MAX_RESULT_LIMIT override is zero', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT:unrestricted');

        expect(() => new OverridableConfig({}, { MAX_RESULT_LIMIT: '0' })).toThrow(
          'MAX_RESULT_LIMIT was provided an invalid request override value',
        );
      });

      it('should apply MAX_RESULT_LIMIT request override on top of site override', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT');
        vi.stubEnv('MAX_RESULT_LIMIT', '200');

        const config = new OverridableConfig(
          { MAX_RESULT_LIMIT: '100' },
          { MAX_RESULT_LIMIT: '50' },
        );
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when restricted MAX_RESULT_LIMIT override exceeds site override limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT');
        vi.stubEnv('MAX_RESULT_LIMIT', '200');

        expect(
          () => new OverridableConfig({ MAX_RESULT_LIMIT: '100' }, { MAX_RESULT_LIMIT: '150' }),
        ).toThrow(
          'MAX_RESULT_LIMIT is restricted and can only be overriden to values less than 100',
        );
      });
    });

    describe('MAX_RESULT_LIMITS', () => {
      it('should apply MAX_RESULT_LIMITS request override when unrestricted', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS:unrestricted');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:50' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when MAX_RESULT_LIMITS request override is not allowed', () => {
        expect(
          () => new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:50' }),
        ).toThrow('MAX_RESULT_LIMITS is not an allowed request override');
      });

      it('should throw when unrestricted MAX_RESULT_LIMITS override is invalid', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS:unrestricted');

        expect(() => new OverridableConfig({}, { MAX_RESULT_LIMITS: 'invalid' })).toThrow(
          'MAX_RESULT_LIMITS was provided an invalid request override value',
        );
      });

      it('should restrict MAX_RESULT_LIMITS override per-tool to current limits', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:50' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when restricted MAX_RESULT_LIMITS override exceeds current tool limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

        expect(
          () => new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:200' }),
        ).toThrow(
          'MAX_RESULT_LIMITS request override must include a limit for query-datasource that is less than or equal to 100',
        );
      });

      it('should throw when restricted override tries to unbind a bounded tool', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

        expect(
          () => new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:*' }),
        ).toThrow(
          'MAX_RESULT_LIMITS request override must include a limit for query-datasource that is less than or equal to 100',
        );
      });

      it('should allow restricted override when current tool is unbounded', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:*');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:50' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when restricted override omits a bounded tool and global limit is too high', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT,MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMIT', '200');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

        expect(() => new OverridableConfig({}, { MAX_RESULT_LIMITS: '' })).toThrow(
          'MAX_RESULT_LIMITS request override must include a limit for query-datasource that is less than or equal to 100',
        );
      });

      it('should allow restricted override to omit a bounded tool when global limit covers it', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMIT,MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMIT', '50');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMITS: '' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when restricted override adds a new tool limit exceeding global limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMIT', '50');

        expect(
          () => new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:100' }),
        ).toThrow(
          'MAX_RESULT_LIMITS request override must include a limit for query-datasource that is less than or equal to 50',
        );
      });

      it('should allow restricted override to add a new tool limit within global limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMIT', '100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:50' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when restricted override adds an unbounded new tool and global limit exists', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMIT', '100');

        expect(
          () => new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:*' }),
        ).toThrow(
          'MAX_RESULT_LIMITS request override must include a limit for query-datasource that is less than or equal to 100',
        );
      });

      it('should allow restricted override to add any new tool limit when no global limit exists', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:999' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(999);
      });

      it('should allow unrestricted override to clear all tool limits with empty string', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS:unrestricted');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMITS: '' });
        expect(config.getMaxResultLimit('query-datasource')).toBeNull();
      });

      it('should allow unrestricted override to exceed current tool limits', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS:unrestricted');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:100');

        const config = new OverridableConfig({}, { MAX_RESULT_LIMITS: 'query-datasource:500' });
        expect(config.getMaxResultLimit('query-datasource')).toBe(500);
      });

      it('should apply MAX_RESULT_LIMITS request override on top of site override', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:200');

        const config = new OverridableConfig(
          { MAX_RESULT_LIMITS: 'query-datasource:100' },
          { MAX_RESULT_LIMITS: 'query-datasource:50' },
        );
        expect(config.getMaxResultLimit('query-datasource')).toBe(50);
      });

      it('should throw when restricted override exceeds site-overridden tool limit', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'MAX_RESULT_LIMITS');
        vi.stubEnv('MAX_RESULT_LIMITS', 'query-datasource:200');

        expect(
          () =>
            new OverridableConfig(
              { MAX_RESULT_LIMITS: 'query-datasource:100' },
              { MAX_RESULT_LIMITS: 'query-datasource:150' },
            ),
        ).toThrow(
          'MAX_RESULT_LIMITS request override must include a limit for query-datasource that is less than or equal to 100',
        );
      });
    });
  });

  describe('STALE_CONTENT_MAX_ROWS', () => {
    it('defaults to 100 when unset', () => {
      const config = new OverridableConfig({});
      expect(config.staleContentMaxRows).toBe(100);
    });

    it('reads a valid value from the environment', () => {
      vi.stubEnv('STALE_CONTENT_MAX_ROWS', '250');
      const config = new OverridableConfig({});
      expect(config.staleContentMaxRows).toBe(250);
    });

    it('falls back to the default when the env value is not a number', () => {
      vi.stubEnv('STALE_CONTENT_MAX_ROWS', 'abc');
      const config = new OverridableConfig({});
      expect(config.staleContentMaxRows).toBe(100);
    });

    it('falls back to the default when the env value is out of range', () => {
      vi.stubEnv('STALE_CONTENT_MAX_ROWS', '0');
      expect(new OverridableConfig({}).staleContentMaxRows).toBe(100);

      vi.stubEnv('STALE_CONTENT_MAX_ROWS', '99999');
      expect(new OverridableConfig({}).staleContentMaxRows).toBe(100);
    });

    describe('site overrides', () => {
      it('applies a valid site override', () => {
        vi.stubEnv('STALE_CONTENT_MAX_ROWS', '250');
        const config = new OverridableConfig({ STALE_CONTENT_MAX_ROWS: '500' });
        expect(config.staleContentMaxRows).toBe(500);
      });

      it('reverts to the default when the site override is an empty string', () => {
        vi.stubEnv('STALE_CONTENT_MAX_ROWS', '250');
        const config = new OverridableConfig({ STALE_CONTENT_MAX_ROWS: '' });
        expect(config.staleContentMaxRows).toBe(100);
      });

      it('keeps the env value when the site override is invalid', () => {
        vi.stubEnv('STALE_CONTENT_MAX_ROWS', '250');
        const config = new OverridableConfig({ STALE_CONTENT_MAX_ROWS: '99999' });
        expect(config.staleContentMaxRows).toBe(250);
      });
    });

    describe('request overrides', () => {
      it('applies a valid request override when allowed', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'STALE_CONTENT_MAX_ROWS');
        const config = new OverridableConfig({}, { STALE_CONTENT_MAX_ROWS: '42' });
        expect(config.staleContentMaxRows).toBe(42);
      });

      it('throws when the request override is not allowed', () => {
        expect(() => new OverridableConfig({}, { STALE_CONTENT_MAX_ROWS: '42' })).toThrow(
          'STALE_CONTENT_MAX_ROWS is not an allowed request override',
        );
      });

      it('throws when the request override value is invalid', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'STALE_CONTENT_MAX_ROWS');
        expect(() => new OverridableConfig({}, { STALE_CONTENT_MAX_ROWS: '0' })).toThrow(
          'STALE_CONTENT_MAX_ROWS was provided an invalid request override value',
        );
        expect(() => new OverridableConfig({}, { STALE_CONTENT_MAX_ROWS: '99999' })).toThrow(
          'STALE_CONTENT_MAX_ROWS was provided an invalid request override value',
        );
      });

      it('reverts to the default when the request override is an empty string', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'STALE_CONTENT_MAX_ROWS');
        vi.stubEnv('STALE_CONTENT_MAX_ROWS', '250');
        const config = new OverridableConfig({}, { STALE_CONTENT_MAX_ROWS: '' });
        expect(config.staleContentMaxRows).toBe(100);
      });

      it('applies the request override on top of env and site overrides (precedence)', () => {
        vi.stubEnv('ALLOWED_REQUEST_OVERRIDES', 'STALE_CONTENT_MAX_ROWS');
        vi.stubEnv('STALE_CONTENT_MAX_ROWS', '250');
        const config = new OverridableConfig(
          { STALE_CONTENT_MAX_ROWS: '500' },
          { STALE_CONTENT_MAX_ROWS: '42' },
        );
        expect(config.staleContentMaxRows).toBe(42);
      });
    });
  });
});
