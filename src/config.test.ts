import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { Config, isExternalJwtAuth } from './config.js';
import * as logger from './logging/logger.js';
import { resetServerListCacheForTests } from './serverList.js';
import { stubDefaultEnvVars } from './testShared.js';
import { milliseconds } from './utils/milliseconds.js';

describe('Config', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should throw error when SERVER is missing', () => {
    vi.stubEnv('SERVER', undefined);

    expect(() => new Config()).toThrow('The environment variable SERVER is not set');
  });

  it.each(['http://foo.com', 'HTTPS://foo.com'])('accepts %s for SERVER', (server) => {
    vi.stubEnv('SERVER', server);

    const config = new Config();
    expect(config.server).toBe(server);
  });

  it('should throw error when SERVER is not HTTP/HTTPS', () => {
    vi.stubEnv('SERVER', 'gopher://foo.com');

    expect(() => new Config()).toThrow(
      'The environment variable SERVER must start with "http://" or "https://": gopher://foo.com',
    );
  });

  it('should throw error when SERVER is not a valid URL', () => {
    vi.stubEnv('SERVER', 'https://');

    expect(() => new Config()).toThrow(
      'The environment variable SERVER is not a valid URL: https:// -- Invalid URL',
    );
  });

  it('should set siteName to empty string when SITE_NAME is "${user_config.site_name}"', () => {
    vi.stubEnv('SITE_NAME', '${user_config.site_name}');

    const config = new Config();
    expect(config.siteName).toBe('');
  });

  it('should throw error when PAT_NAME is missing', () => {
    vi.stubEnv('PAT_NAME', undefined);

    expect(() => new Config()).toThrow('The environment variable PAT_NAME is not set');
  });

  it('should throw error when PAT_VALUE is missing', () => {
    vi.stubEnv('PAT_VALUE', undefined);

    expect(() => new Config()).toThrow('The environment variable PAT_VALUE is not set');
  });

  it('should configure PAT authentication when PAT credentials are provided', () => {
    const config = new Config();
    expect(config.patName).toBe('sponge');
    expect(config.patValue).toBe('bob');
    expect(config.siteName).toBe('tc25');
  });

  it('should set default notification level to debug when not specified', () => {
    const config = new Config();
    expect(config.defaultNotificationLevel).toBe('debug');
  });

  it('should set custom notification level when specified', () => {
    vi.stubEnv('DEFAULT_NOTIFICATION_LEVEL', 'info');

    const config = new Config();
    expect(config.defaultNotificationLevel).toBe('info');
  });

  it('should set enableLogging to appLogger by default', () => {
    const config = new Config();
    expect(config.loggers).toEqual(new Set(['appLogger']));
  });

  it('should set enableLogging to fileLogger when specified', () => {
    vi.stubEnv('ENABLED_LOGGERS', 'fileLogger');

    const config = new Config();
    expect(config.loggers).toEqual(new Set(['fileLogger']));
  });

  it('should set enableLogging to appLogger when specified', () => {
    vi.stubEnv('ENABLED_LOGGERS', 'appLogger');

    const config = new Config();
    expect(config.loggers).toEqual(new Set(['appLogger']));
  });

  it('should set enableLogging to both when both are specified', () => {
    vi.stubEnv('ENABLED_LOGGERS', 'fileLogger,appLogger');

    const config = new Config();
    expect(config.loggers).toEqual(new Set(['fileLogger', 'appLogger']));
  });

  it('should ignore unknown values in ENABLED_LOGGERS', () => {
    vi.stubEnv('ENABLED_LOGGERS', 'fileLogger,unknown,appLogger');

    const config = new Config();
    expect(config.loggers).toEqual(new Set(['fileLogger', 'appLogger']));
  });

  it('should set maxRequestTimeoutMs to the default value when not specified', () => {
    const config = new Config();
    expect(config.maxRequestTimeoutMs).toBe(10 * 60 * 1000);
  });

  it('should set maxRequestTimeoutMs to the specified value when specified', () => {
    vi.stubEnv('MAX_REQUEST_TIMEOUT_MS', '123456');

    const config = new Config();
    expect(config.maxRequestTimeoutMs).toBe(123456);
  });

  it('should set maxRequestTimeoutMs to the default value when specified as a non-number', () => {
    vi.stubEnv('MAX_REQUEST_TIMEOUT_MS', 'abc');

    const config = new Config();
    expect(config.maxRequestTimeoutMs).toBe(milliseconds.fromMinutes(10));
  });

  it('should set maxRequestTimeoutMs to the default value when specified as a negative number', () => {
    vi.stubEnv('MAX_REQUEST_TIMEOUT_MS', '-100');

    const config = new Config();
    expect(config.maxRequestTimeoutMs).toBe(milliseconds.fromMinutes(10));
  });

  it('should set maxRequestTimeoutMs to the default value when specified as a number greater than one hour', () => {
    vi.stubEnv('MAX_REQUEST_TIMEOUT_MS', `${milliseconds.fromHours(1) + 1}`);

    const config = new Config();
    expect(config.maxRequestTimeoutMs).toBe(milliseconds.fromMinutes(10));
  });

  it('should set disableSessionManagement to false by default', () => {
    const config = new Config();
    expect(config.disableSessionManagement).toBe(false);
  });

  it('should set disableMetadataApiRequests to true when specified', () => {
    vi.stubEnv('DISABLE_SESSION_MANAGEMENT', 'true');

    const config = new Config();
    expect(config.disableSessionManagement).toBe(true);
  });

  it('should default transport to stdio when not specified', () => {
    const config = new Config();
    expect(config.transport).toBe('stdio');
  });

  it('should set transport to http when specified', () => {
    vi.stubEnv('TRANSPORT', 'http');
    vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', 'true');

    const config = new Config();
    expect(config.transport).toBe('http');
  });

  it('accepts AUTH case and whitespace variants', () => {
    vi.stubEnv('TRANSPORT', 'http');
    vi.stubEnv('AUTH', ' Passthrough ');
    vi.stubEnv('PAT_NAME', undefined);
    vi.stubEnv('PAT_VALUE', undefined);

    const config = new Config();
    expect(config.auth).toBe('passthrough');
    expect(config.enablePassthroughAuth).toBe(true);
  });

  it('warns and falls back to the default for an unknown AUTH value', () => {
    const logSpy = vi.spyOn(logger, 'log');
    vi.stubEnv('AUTH', 'passthru');

    const config = new Config();

    expect(config.auth).toBe('pat');
    expect(config.enablePassthroughAuth).toBe(false);
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        message: expect.stringContaining('Unknown AUTH "passthru"'),
      }),
    );
  });

  it('should set tableauServerVersionCheckIntervalInHours to default when not specified', () => {
    const config = new Config();
    expect(config.tableauServerVersionCheckIntervalInHours).toBe(1);
  });

  it('should set tableauServerVersionCheckIntervalInHours to the specified value when specified', () => {
    vi.stubEnv('TABLEAU_SERVER_VERSION_CHECK_INTERVAL_IN_HOURS', '2');

    const config = new Config();
    expect(config.tableauServerVersionCheckIntervalInHours).toBe(2);
  });

  it('should set passthroughAuthUserSessionCheckIntervalInMinutes to default when not specified', () => {
    const config = new Config();
    expect(config.passthroughAuthUserSessionCheckIntervalInMinutes).toBe(10);
  });

  it('should set passthroughAuthUserSessionCheckIntervalInMinutes to the specified value when specified', () => {
    vi.stubEnv('PASSTHROUGH_AUTH_USER_SESSION_CHECK_INTERVAL_IN_MINUTES', '2');

    const config = new Config();
    expect(config.passthroughAuthUserSessionCheckIntervalInMinutes).toBe(2);
  });

  it('should set mcpSiteSettingsCheckIntervalInMinutes to default when not specified', () => {
    const config = new Config();
    expect(config.mcpSiteSettingsCheckIntervalInMinutes).toBe(10);
  });

  it('should set mcpSiteSettingsCheckIntervalInMinutes to the specified value when specified', () => {
    vi.stubEnv('MCP_SITE_SETTINGS_CHECK_INTERVAL_IN_MINUTES', '2');

    const config = new Config();
    expect(config.mcpSiteSettingsCheckIntervalInMinutes).toBe(2);
  });

  describe('PENDING_DELETION_MAX_AGE_DAYS', () => {
    it('defaults to 30 days', () => {
      expect(new Config().pendingDeletionMaxAgeDays).toBe(30);
    });

    it('accepts a value within 1-90', () => {
      vi.stubEnv('PENDING_DELETION_MAX_AGE_DAYS', '14');
      expect(new Config().pendingDeletionMaxAgeDays).toBe(14);
      vi.stubEnv('PENDING_DELETION_MAX_AGE_DAYS', '90');
      expect(new Config().pendingDeletionMaxAgeDays).toBe(90);
    });

    it('falls back to the default when out of range or not a number', () => {
      for (const raw of ['0', '91', '-5', 'abc']) {
        vi.stubEnv('PENDING_DELETION_MAX_AGE_DAYS', raw);
        expect(new Config().pendingDeletionMaxAgeDays).toBe(30);
      }
    });

    it('truncates a fractional value to whole days', () => {
      vi.stubEnv('PENDING_DELETION_MAX_AGE_DAYS', '7.9');
      expect(new Config().pendingDeletionMaxAgeDays).toBe(7);
    });
  });

  it('should set enableMcpSiteSettings to true by default', () => {
    const config = new Config();
    expect(config.enableMcpSiteSettings).toBe(true);
  });

  it('should set enableMcpSiteSettings to false when specified', () => {
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');

    const config = new Config();
    expect(config.enableMcpSiteSettings).toBe(false);
  });

  it('should set allowSitesToConfigureRequestOverrides to false by default', () => {
    const config = new Config();
    expect(config.allowSitesToConfigureRequestOverrides).toBe(false);
  });

  it('should set allowSitesToConfigureRequestOverrides to true when specified', () => {
    vi.stubEnv('ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES', 'true');

    const config = new Config();
    expect(config.allowSitesToConfigureRequestOverrides).toBe(true);
  });

  it('should set allowSitesToConfigureRequestOverrides to false when set to an invalid value', () => {
    vi.stubEnv('ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES', 'yes');

    const config = new Config();
    expect(config.allowSitesToConfigureRequestOverrides).toBe(false);
  });

  it('should throw error when ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES is true but ENABLE_MCP_SITE_SETTINGS is false', () => {
    vi.stubEnv('ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES', 'true');
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');

    expect(() => new Config()).toThrow(
      'ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES is "true", but MCP site settings are not enabled.',
    );
  });

  it('should set enablePassthroughAuth to false by default', () => {
    const config = new Config();
    expect(config.enablePassthroughAuth).toBe(false);
  });

  it('should set enablePassthroughAuth to true when specified', () => {
    vi.stubEnv('ENABLE_PASSTHROUGH_AUTH', 'true');

    const config = new Config();
    expect(config.enablePassthroughAuth).toBe(true);
  });

  it('should set breakGlassDisableGlobally to false by default', () => {
    const config = new Config();
    expect(config.breakGlassDisableGlobally).toBe(false);
  });

  it('should set breakGlassDisableGlobally to true when specified', () => {
    vi.stubEnv('BREAK_GLASS_DISABLE_GLOBALLY', 'true');

    const config = new Config();
    expect(config.breakGlassDisableGlobally).toBe(true);
  });

  it.each([
    { value: undefined, expected: undefined },
    { value: '', expected: undefined },
    { value: 'yes', expected: undefined },
    { value: 'true', expected: true },
    { value: 'false', expected: false },
  ])(
    'sets the flow read environment override only when FLOW_READ_TOOLS_ENABLED is true or false ($value)',
    ({ value, expected }) => {
      vi.stubEnv('FLOW_READ_TOOLS_ENABLED', value);

      expect(new Config().flowReadToolsEnabled).toBe(expected);
    },
  );

  it('should default insightsToolsEnabled to false', () => {
    const config = new Config();
    expect(config.insightsToolsEnabled).toBe(false);
  });

  it('should set insightsToolsEnabled to true when INSIGHTS_TOOLS_ENABLED is "true"', () => {
    vi.stubEnv('INSIGHTS_TOOLS_ENABLED', 'true');

    const config = new Config();
    expect(config.insightsToolsEnabled).toBe(true);
  });

  it('should default enableScopeGroupings to false', () => {
    expect(new Config().enableScopeGroupings).toBe(false);
  });

  it('should set enableScopeGroupings to true when ENABLE_SCOPE_GROUPINGS is "true"', () => {
    vi.stubEnv('ENABLE_SCOPE_GROUPINGS', 'true');

    expect(new Config().enableScopeGroupings).toBe(true);
  });

  it.each([
    { value: undefined, expected: undefined },
    { value: '', expected: undefined },
    { value: 'yes', expected: undefined },
    { value: 'true', expected: true },
    { value: 'false', expected: false },
  ])(
    'sets the flow write environment override only when FLOW_WRITE_TOOLS_ENABLED is true or false ($value)',
    ({ value, expected }) => {
      vi.stubEnv('FLOW_WRITE_TOOLS_ENABLED', value);

      expect(new Config().flowWriteToolsEnabled).toBe(expected);
    },
  );

  it.each([
    { value: undefined, expected: '' },
    { value: '', expected: '' },
    { value: ' \n\t ', expected: '' },
    { value: '  padded-test-value\n', expected: 'padded-test-value' },
  ])('trims MUTATION_TOKEN_SECRET(_PREVIOUS) ($value)', ({ value, expected }) => {
    vi.stubEnv('MUTATION_TOKEN_SECRET', value);
    vi.stubEnv('MUTATION_TOKEN_SECRET_PREVIOUS', value);

    const config = new Config();
    expect(config.mutationTokenSecret).toBe(expected);
    expect(config.mutationTokenSecretPrevious).toBe(expected);
  });

  it.each([
    { value: undefined, expected: undefined },
    { value: '', expected: undefined },
    { value: 'yes', expected: undefined },
    { value: 'true', expected: true },
    { value: 'false', expected: false },
  ])(
    'sets the knowledge read environment override only when KNOWLEDGE_TOOLS_ENABLED is true or false ($value)',
    ({ value, expected }) => {
      vi.stubEnv('KNOWLEDGE_TOOLS_ENABLED', value);

      expect(new Config().knowledgeToolsEnabled).toBe(expected);
    },
  );

  it.each([
    { value: undefined, expected: undefined },
    { value: '', expected: undefined },
    { value: 'yes', expected: undefined },
    { value: 'true', expected: true },
    { value: 'false', expected: false },
  ])(
    'sets the knowledge tools v2 environment override only when KNOWLEDGE_TOOLS_V2_ENABLED is true or false ($value)',
    ({ value, expected }) => {
      vi.stubEnv('KNOWLEDGE_TOOLS_V2_ENABLED', value);

      expect(new Config().knowledgeToolsV2Enabled).toBe(expected);
    },
  );

  it.each([
    { value: undefined, expected: 60 },
    { value: '0', expected: 0 },
    { value: '3600', expected: 3600 },
    { value: '3601', expected: 60 },
    { value: '-1', expected: 60 },
    { value: 'abc', expected: 60 },
  ])(
    'reads KNOWLEDGE_TOOLS_V2_MANIFEST_CACHE_TTL_SECONDS=$value as $expected',
    ({ value, expected }) => {
      vi.stubEnv('KNOWLEDGE_TOOLS_V2_MANIFEST_CACHE_TTL_SECONDS', value);

      expect(new Config().knowledgeToolsV2ManifestCacheTtlSeconds).toBe(expected);
    },
  );

  it.each([
    { value: undefined, expected: undefined },
    { value: '', expected: undefined },
    { value: 'yes', expected: undefined },
    { value: 'true', expected: true },
    { value: 'false', expected: false },
  ])(
    'sets the knowledge write environment override only when KNOWLEDGE_WRITE_TOOLS_ENABLED is true or false ($value)',
    ({ value, expected }) => {
      vi.stubEnv('KNOWLEDGE_WRITE_TOOLS_ENABLED', value);

      expect(new Config().knowledgeWriteToolsEnabled).toBe(expected);
    },
  );

  it.each([
    { value: undefined, expected: undefined },
    { value: '', expected: undefined },
    { value: 'yes', expected: undefined },
    { value: 'true', expected: true },
    { value: 'false', expected: false },
  ])(
    'sets the tableau agent tools environment override only when TABLEAU_AGENT_TOOLS_ENABLED is true or false ($value)',
    ({ value, expected }) => {
      vi.stubEnv('TABLEAU_AGENT_TOOLS_ENABLED', value);

      expect(new Config().tableauAgentToolsEnabled).toBe(expected);
    },
  );

  describe('HTTP server config parsing', () => {
    it('should set sslKey to default when SSL_KEY is not set', () => {
      const config = new Config();
      expect(config.sslKey).toBe('');
    });

    it('should set sslKey to the specified value when SSL_KEY is set', () => {
      vi.stubEnv('SSL_KEY', 'path/to/ssl-key.pem');

      const config = new Config();
      expect(config.sslKey).toBe('path/to/ssl-key.pem');
    });

    it('should set httpHost to default when HTTP_HOST is not set', () => {
      const config = new Config();
      expect(config.httpHost).toBe('');
    });

    it('should set httpHost to the trimmed value when HTTP_HOST is set', () => {
      vi.stubEnv('HTTP_HOST', ' 127.0.0.1 ');

      const config = new Config();
      expect(config.httpHost).toBe('127.0.0.1');
    });

    it('should set sslCert to default when SSL_CERT is not set', () => {
      const config = new Config();
      expect(config.sslCert).toBe('');
    });

    it('should set sslCert to the specified value when SSL_CERT is set', () => {
      vi.stubEnv('SSL_CERT', 'path/to/ssl-cert.pem');

      const config = new Config();
      expect(config.sslCert).toBe('path/to/ssl-cert.pem');
    });

    it('should set httpPort to default when HTTP_PORT_ENV_VAR_NAME and PORT are not set', () => {
      const config = new Config();
      expect(config.httpPort).toBe(3927);
    });

    it('should set httpPort to the value of PORT when set', () => {
      vi.stubEnv('PORT', '8080');

      const config = new Config();
      expect(config.httpPort).toBe(8080);
    });

    it('should set httpPort to the value of the environment variable specified by HTTP_PORT_ENV_VAR_NAME when set', () => {
      vi.stubEnv('HTTP_PORT_ENV_VAR_NAME', 'CUSTOM_PORT');
      vi.stubEnv('CUSTOM_PORT', '41664');

      const config = new Config();
      expect(config.httpPort).toBe(41664);
    });

    it('should set httpPort to default when HTTP_PORT_ENV_VAR_NAME is set and custom port is not set', () => {
      vi.stubEnv('HTTP_PORT_ENV_VAR_NAME', 'CUSTOM_PORT');

      const config = new Config();
      expect(config.httpPort).toBe(3927);
    });

    it('should set httpPort to default when PORT is set to an invalid value', () => {
      vi.stubEnv('PORT', 'invalid');

      const config = new Config();
      expect(config.httpPort).toBe(3927);
    });

    it('should set httpPort to default when HTTP_PORT_ENV_VAR_NAME is set and custom port is invalid', () => {
      vi.stubEnv('HTTP_PORT_ENV_VAR_NAME', 'CUSTOM_PORT');
      vi.stubEnv('CUSTOM_PORT', 'invalid');

      const config = new Config();
      expect(config.httpPort).toBe(3927);
    });
  });

  describe('CORS origin config parsing', () => {
    it('should set corsOriginConfig to true when CORS_ORIGIN_CONFIG is not set', () => {
      const config = new Config();
      expect(config.corsOriginConfig).toBe(true);
    });

    it('should set corsOriginConfig to true when CORS_ORIGIN_CONFIG is "true"', () => {
      vi.stubEnv('CORS_ORIGIN_CONFIG', 'true');

      const config = new Config();
      expect(config.corsOriginConfig).toBe(true);
    });

    it('should set corsOriginConfig to "*" when CORS_ORIGIN_CONFIG is "*"', () => {
      vi.stubEnv('CORS_ORIGIN_CONFIG', '*');

      const config = new Config();
      expect(config.corsOriginConfig).toBe('*');
    });

    it('should set corsOriginConfig to false when CORS_ORIGIN_CONFIG is "false"', () => {
      vi.stubEnv('CORS_ORIGIN_CONFIG', 'false');

      const config = new Config();
      expect(config.corsOriginConfig).toBe(false);
    });

    it('should set corsOriginConfig to the specified origin when CORS_ORIGIN_CONFIG is a valid URL', () => {
      vi.stubEnv('CORS_ORIGIN_CONFIG', 'https://example.com:8080');

      const config = new Config();
      expect(config.corsOriginConfig).toBe('https://example.com:8080');
    });

    it('should set corsOriginConfig to the specified origins when CORS_ORIGIN_CONFIG is an array of URLs', () => {
      vi.stubEnv('CORS_ORIGIN_CONFIG', '["https://example.com", "https://example.org"]');

      const config = new Config();
      expect(config.corsOriginConfig).toEqual(['https://example.com', 'https://example.org']);
    });

    it('should throw error when CORS_ORIGIN_CONFIG is not a valid URL', () => {
      vi.stubEnv('CORS_ORIGIN_CONFIG', 'invalid');

      expect(() => new Config()).toThrow(
        'The environment variable CORS_ORIGIN_CONFIG is not a valid URL: invalid',
      );
    });

    it('should throw error when CORS_ORIGIN_CONFIG is not a valid array of URLs', () => {
      vi.stubEnv('CORS_ORIGIN_CONFIG', '["https://example.com", "invalid"]');

      expect(() => new Config()).toThrow(
        'The environment variable CORS_ORIGIN_CONFIG is not a valid array of URLs: ["https://example.com", "invalid"]',
      );
    });
  });

  describe('Connected App config parsing', () => {
    function stubDefaultDirectTrustEnvVars(): void {
      vi.stubEnv('AUTH', 'direct-trust');
      vi.stubEnv('JWT_SUB_CLAIM', 'test-jwt-sub-claim');
      vi.stubEnv('CONNECTED_APP_CLIENT_ID', 'test-client-id');
      vi.stubEnv('CONNECTED_APP_SECRET_ID', 'test-secret-id');
      vi.stubEnv('CONNECTED_APP_SECRET_VALUE', 'test-secret-value');
    }

    beforeEach(() => {
      stubDefaultDirectTrustEnvVars();
    });

    it('should configure direct-trust authentication when all required variables are provided', () => {
      const config = new Config();
      expect(config.auth).toBe('direct-trust');
      expect(config.jwtUsername).toBe('test-jwt-sub-claim');
      expect(config.connectedAppClientId).toBe('test-client-id');
      expect(config.connectedAppSecretId).toBe('test-secret-id');
      expect(config.connectedAppSecretValue).toBe('test-secret-value');
      expect(config.jwtAdditionalPayload).toBe('{}');
    });

    it('should set jwtAdditionalPayload to the specified value when JWT_ADDITIONAL_PAYLOAD is set', () => {
      vi.stubEnv('JWT_ADDITIONAL_PAYLOAD', '{"custom":"payload"}');

      const config = new Config();
      expect(JSON.parse(config.jwtAdditionalPayload)).toEqual({ custom: 'payload' });
    });

    it('should throw error when JWT_SUB_CLAIM is missing for direct-trust auth', () => {
      vi.stubEnv('JWT_SUB_CLAIM', undefined);

      expect(() => new Config()).toThrow('The environment variable JWT_SUB_CLAIM is not set');
    });

    it('should throw error when CONNECTED_APP_CLIENT_ID is missing for direct-trust auth', () => {
      vi.stubEnv('CONNECTED_APP_CLIENT_ID', undefined);

      expect(() => new Config()).toThrow(
        'The environment variable CONNECTED_APP_CLIENT_ID is not set',
      );
    });

    it('should throw error when CONNECTED_APP_SECRET_ID is missing for direct-trust auth', () => {
      vi.stubEnv('CONNECTED_APP_SECRET_ID', undefined);

      expect(() => new Config()).toThrow(
        'The environment variable CONNECTED_APP_SECRET_ID is not set',
      );
    });

    it('should throw error when CONNECTED_APP_SECRET_VALUE is missing for direct-trust auth', () => {
      vi.stubEnv('CONNECTED_APP_SECRET_VALUE', undefined);

      expect(() => new Config()).toThrow(
        'The environment variable CONNECTED_APP_SECRET_VALUE is not set',
      );
    });

    it('should allow PAT_NAME and PAT_VALUE to be empty when AUTH is "direct-trust"', () => {
      vi.stubEnv('PAT_NAME', undefined);
      vi.stubEnv('PAT_VALUE', undefined);

      const config = new Config();
      expect(config.patName).toBe('');
      expect(config.patValue).toBe('');
    });

    it('should allow all direct-trust fields to be empty when AUTH is not "direct-trust"', () => {
      vi.stubEnv('AUTH', 'pat');
      vi.stubEnv('JWT_SUB_CLAIM', undefined);
      vi.stubEnv('CONNECTED_APP_CLIENT_ID', undefined);
      vi.stubEnv('CONNECTED_APP_SECRET_ID', undefined);
      vi.stubEnv('CONNECTED_APP_SECRET_VALUE', undefined);
      vi.stubEnv('JWT_ADDITIONAL_PAYLOAD', undefined);

      const config = new Config();
      expect(config.auth).toBe('pat');
      expect(config.jwtUsername).toBe('');
      expect(config.connectedAppClientId).toBe('');
      expect(config.connectedAppSecretId).toBe('');
      expect(config.connectedAppSecretValue).toBe('');
      expect(config.jwtAdditionalPayload).toBe('{}');
    });
  });

  describe('UAT configuration config parsing', () => {
    function stubDefaultUatEnvVars(): void {
      vi.stubEnv('AUTH', 'uat');
      vi.stubEnv('UAT_TENANT_ID', 'test-tenant-id');
      vi.stubEnv('UAT_ISSUER', 'test-issuer');
      vi.stubEnv('UAT_USERNAME_CLAIM', 'test-username');
      vi.stubEnv('UAT_PRIVATE_KEY', 'test-private-key');
      vi.stubEnv('UAT_KEY_ID', 'test-key-id');
    }

    beforeEach(() => {
      stubDefaultUatEnvVars();
    });

    it('should configure uat authentication when all required variables are provided', () => {
      const config = new Config();
      expect(config.auth).toBe('uat');
      expect(config.uatTenantId).toBe('test-tenant-id');
      expect(config.uatIssuer).toBe('test-issuer');
      expect(config.uatUsernameClaimName).toBe('email');
      expect(config.jwtUsername).toBe('test-username');
      expect(config.uatPrivateKey).toBe('test-private-key');
      expect(config.uatKeyId).toBe('test-key-id');
    });

    it('should fall back to JWT_SUB_CLAIM when UAT_USERNAME_CLAIM is not set', () => {
      vi.stubEnv('UAT_USERNAME_CLAIM', undefined);
      vi.stubEnv('JWT_SUB_CLAIM', 'test-jwt-sub-claim');

      const config = new Config();
      expect(config.jwtUsername).toBe('test-jwt-sub-claim');
    });

    it('should set uatUsernameClaimName to the specified value when UAT_USERNAME_CLAIM_NAME is set', () => {
      vi.stubEnv('UAT_USERNAME_CLAIM_NAME', 'test-username-claim-name');

      const config = new Config();
      expect(config.uatUsernameClaimName).toBe('test-username-claim-name');
    });

    it('should throw error when UAT_TENANT_ID is missing', () => {
      vi.stubEnv('UAT_TENANT_ID', undefined);

      expect(() => new Config()).toThrow('The environment variable UAT_TENANT_ID is not set');
    });

    it('should throw error when UAT_ISSUER is missing', () => {
      vi.stubEnv('UAT_ISSUER', undefined);

      expect(() => new Config()).toThrow('The environment variable UAT_ISSUER is not set');
    });

    it('should throw error when UAT_USERNAME_CLAIM is missing and JWT_SUB_CLAIM is not set', () => {
      vi.stubEnv('UAT_USERNAME_CLAIM', undefined);
      vi.stubEnv('JWT_SUB_CLAIM', undefined);

      expect(() => new Config()).toThrow(
        'One of the environment variables: UAT_USERNAME_CLAIM or JWT_SUB_CLAIM must be set',
      );
    });

    it('should throw error when UAT_PRIVATE_KEY and UAT_PRIVATE_KEY_PATH is not set', () => {
      vi.stubEnv('UAT_PRIVATE_KEY', undefined);
      vi.stubEnv('UAT_PRIVATE_KEY_PATH', undefined);

      expect(() => new Config()).toThrow(
        'One of the environment variables: UAT_PRIVATE_KEY_PATH or UAT_PRIVATE_KEY must be set',
      );
    });

    it('should throw error when UAT_PRIVATE_KEY and UAT_PRIVATE_KEY_PATH are both set', () => {
      vi.stubEnv('UAT_PRIVATE_KEY', 'hamburgers');
      vi.stubEnv('UAT_PRIVATE_KEY_PATH', 'hotdogs');

      expect(() => new Config()).toThrow(
        'Only one of the environment variables: UAT_PRIVATE_KEY or UAT_PRIVATE_KEY_PATH must be set',
      );
    });
  });

  describe('OAuth configuration', () => {
    function stubDefaultOAuthEnvVars(): void {
      vi.stubEnv('OAUTH_ISSUER', 'https://example.com');
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY_PATH', 'path/to/private.pem');
      vi.stubEnv('TABLEAU_MCP_TEST', 'true');
    }

    const defaultOAuthTimeoutMs = {
      authzCodeTimeoutMs: 10 * 60 * 1000,
      accessTokenTimeoutMs: 1 * 60 * 60 * 1000,
      refreshTokenTimeoutMs: 30 * 24 * 60 * 60 * 1000,
    };

    const defaultOAuthConfig = {
      enabled: true,
      embeddedAuthzServer: true,
      clientIdSecretPairs: null,
      issuer: 'https://example.com',
      redirectUri: 'https://example.com/Callback',
      resourceUri: 'http://127.0.0.1:3927',
      globalResourceUris: [],
      lockSite: true,
      jwePrivateKey: '',
      jwePrivateKeyPath: 'path/to/private.pem',
      jwePrivateKeyPassphrase: undefined,
      dnsServers: ['1.1.1.1', '1.0.0.1'],
      enforceScopes: true,
      advertiseApiScopes: false,
      external: null,
      ...defaultOAuthTimeoutMs,
    } as const;

    it('should default to disabled', () => {
      const config = new Config();
      expect(config.oauth).toEqual({
        enabled: false,
        embeddedAuthzServer: true,
        issuer: '',
        clientIdSecretPairs: null,
        redirectUri: '',
        resourceUri: 'http://127.0.0.1:3927',
        globalResourceUris: [],
        lockSite: true,
        jwePrivateKey: '',
        jwePrivateKeyPath: '',
        jwePrivateKeyPassphrase: undefined,
        dnsServers: ['1.1.1.1', '1.0.0.1'],
        enforceScopes: true,
        advertiseApiScopes: false,
        external: null,
        ...defaultOAuthTimeoutMs,
      });
    });

    it('should enable OAuth when OAUTH_ISSUER is set', () => {
      stubDefaultOAuthEnvVars();

      const config = new Config();
      expect(config.oauth).toEqual(defaultOAuthConfig);
    });

    it('should disable OAuth when DANGEROUSLY_DISABLE_OAUTH is "true"', () => {
      vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', 'true');

      const config = new Config();
      expect(config.oauth.enabled).toEqual(false);
    });

    it('should set redirectUri to the specified value when OAUTH_REDIRECT_URI is set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_REDIRECT_URI', 'https://example.com/CustomCallback');

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        redirectUri: 'https://example.com/CustomCallback',
      });
    });

    it('should set redirectUri to the default value when OAUTH_REDIRECT_URI is not set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_REDIRECT_URI', '');

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        redirectUri: 'https://example.com/Callback',
      });
    });

    it('should set lockSite to the specified value when OAUTH_LOCK_SITE is set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_LOCK_SITE', 'false');

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        lockSite: false,
      });
    });

    it('should set globalResourceUris to the specified value when OAUTH_GLOBAL_RESOURCE_URIS is set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_GLOBAL_RESOURCE_URIS', 'https://global.example.com');

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        globalResourceUris: ['https://global.example.com'],
      });
    });

    it('should parse comma-separated OAUTH_GLOBAL_RESOURCE_URIS into multiple audiences', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv(
        'OAUTH_GLOBAL_RESOURCE_URIS',
        'https://global.example.com, https://other.example.com',
      );

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        globalResourceUris: ['https://global.example.com', 'https://other.example.com'],
      });
    });

    it('should ignore empty entries in OAUTH_GLOBAL_RESOURCE_URIS', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_GLOBAL_RESOURCE_URIS', 'https://global.example.com,,  ,');

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        globalResourceUris: ['https://global.example.com'],
      });
    });

    it('should set jwePrivateKey to the specified value when OAUTH_JWE_PRIVATE_KEY is set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY', 'hamburgers');
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY_PATH', '');

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        jwePrivateKey: 'hamburgers',
        jwePrivateKeyPath: '',
        jwePrivateKeyPassphrase: undefined,
      });
    });

    it('should set authzCodeTimeoutMs to the specified value when OAUTH_AUTHORIZATION_CODE_TIMEOUT_MS is set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_AUTHORIZATION_CODE_TIMEOUT_MS', '5678');

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        authzCodeTimeoutMs: 5678,
      });
    });

    it('should set accessTokenTimeoutMs to the specified value when OAUTH_ACCESS_TOKEN_TIMEOUT_MS is set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_ACCESS_TOKEN_TIMEOUT_MS', '1234');

      const config = new Config();
      expect(config.oauth).toEqual({
        ...defaultOAuthConfig,
        accessTokenTimeoutMs: 1234,
      });
    });

    it('should set refreshTokenTimeoutMs to the specified value when OAUTH_REFRESH_TOKEN_TIMEOUT_MS is set', () => {
      vi.stubEnv('OAUTH_REFRESH_TOKEN_TIMEOUT_MS', '1234');

      const config = new Config();
      expect(config.oauth.refreshTokenTimeoutMs).toBe(1234);
    });

    it('should throw error when TRANSPORT is "http" and OAUTH_ISSUER is not set', () => {
      vi.stubEnv('TRANSPORT', 'http');
      vi.stubEnv('OAUTH_ISSUER', undefined);

      expect(() => new Config()).toThrow(
        'OAUTH_ISSUER must be set when TRANSPORT is "http" unless DANGEROUSLY_DISABLE_OAUTH is "true"',
      );
    });

    it('should throw error when OAUTH_JWE_PRIVATE_KEY and OAUTH_JWE_PRIVATE_KEY_PATH is not set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY_PATH', '');

      expect(() => new Config()).toThrow(
        'One of the environment variables: OAUTH_JWE_PRIVATE_KEY_PATH or OAUTH_JWE_PRIVATE_KEY must be set',
      );
    });

    it('should throw error when OAUTH_JWE_PRIVATE_KEY and OAUTH_JWE_PRIVATE_KEY_PATH are both set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY', 'hamburgers');
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY_PATH', 'hotdogs');

      expect(() => new Config()).toThrow(
        'Only one of the environment variables: OAUTH_JWE_PRIVATE_KEY or OAUTH_JWE_PRIVATE_KEY_PATH must be set',
      );
    });

    it('should throw error when AUTH is "oauth" and OAUTH_ISSUER is not set', () => {
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('OAUTH_ISSUER', '');

      expect(() => new Config()).toThrow('When AUTH is "oauth", OAUTH_ISSUER must be set');
    });

    it('should throw error when AUTH is "oauth" and DANGEROUSLY_DISABLE_OAUTH is set', () => {
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', 'true');

      expect(() => new Config()).toThrow(
        'When AUTH is "oauth", DANGEROUSLY_DISABLE_OAUTH cannot be "true"',
      );
    });

    it('should default transport to "http" when OAUTH_ISSUER is set', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('TRANSPORT', undefined);

      const config = new Config();
      expect(config.transport).toBe('http');
    });

    it('should default auth to "oauth" when OAUTH_ISSUER is set', () => {
      stubDefaultOAuthEnvVars();
      const config = new Config();
      expect(config.auth).toBe('oauth');
    });

    it('should throw error when transport is stdio and auth is "oauth"', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('TRANSPORT', 'stdio');

      expect(() => new Config()).toThrow('TRANSPORT must be "http" when OAUTH_ISSUER is set');
    });

    it('should allow PAT_NAME and PAT_VALUE to be empty when AUTH is "oauth"', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('PAT_NAME', undefined);
      vi.stubEnv('PAT_VALUE', undefined);
      vi.stubEnv('AUTH', 'oauth');

      const config = new Config();
      expect(config.patName).toBe('');
      expect(config.patValue).toBe('');
    });

    it('should allow SITE_NAME to be empty when AUTH is "oauth"', () => {
      stubDefaultOAuthEnvVars();
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('SITE_NAME', '');

      const config = new Config();
      expect(config.siteName).toBe('');
    });

    it('should set clientIdSecretPairs to the specified value when OAUTH_CLIENT_ID_SECRET_PAIRS is set', () => {
      vi.stubEnv('OAUTH_CLIENT_ID_SECRET_PAIRS', 'client1:secret1,client2:secret2');

      const config = new Config();
      expect(config.oauth.clientIdSecretPairs).toEqual({
        client1: 'secret1',
        client2: 'secret2',
      });
    });

    it('should throw when OAUTH_CLIENT_ID_SECRET_PAIRS is in an invalid format', () => {
      vi.stubEnv('OAUTH_CLIENT_ID_SECRET_PAIRS', 'client1-client2');

      expect(() => new Config()).toThrow(
        'OAUTH_CLIENT_ID_SECRET_PAIRS is in an invalid format: client1-client2. Should be in the format: clientId:secret',
      );
    });

    it('should set dnsServers to the specified value when OAUTH_CIMD_DNS_SERVERS is set', () => {
      vi.stubEnv('OAUTH_CIMD_DNS_SERVERS', '8.8.8.8,8.8.4.4');

      const config = new Config();
      expect(config.oauth.dnsServers).toEqual(['8.8.8.8', '8.8.4.4']);
    });

    describe('external authorization server', () => {
      function stubExternalEnvVars(): void {
        vi.stubEnv('OAUTH_ISSUER', 'https://idp.example.com');
        vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
        vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'true');
        vi.stubEnv('AUTH', 'direct-trust');
        vi.stubEnv('JWT_SUB_CLAIM', '{OAUTH_USERNAME}');
        vi.stubEnv('CONNECTED_APP_CLIENT_ID', 'client-id');
        vi.stubEnv('CONNECTED_APP_SECRET_ID', 'secret-id');
        vi.stubEnv('CONNECTED_APP_SECRET_VALUE', 'secret-value');
      }

      const enableError =
        'OAUTH_EXTERNAL_* variables require OAUTH_ISSUER to be set and OAUTH_EMBEDDED_AUTHZ_SERVER to be "false"';
      const authError =
        'When OAUTH_EXTERNAL_DISCOVERY="true" is set, AUTH must be "direct-trust" or "oauth"';
      const requireDiscoveryError =
        'OAUTH_EXTERNAL_* variables require OAUTH_EXTERNAL_DISCOVERY to be "true"';

      it('parses a discovery configuration', () => {
        stubExternalEnvVars();

        expect(new Config().oauth.external).toEqual({
          discovery: true,
          usernameClaimName: 'sub',
        });
      });

      it.each(['false', 'TRUE', '1', ''])('treats OAUTH_EXTERNAL_DISCOVERY %j as off', (value) => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', value);
        vi.stubEnv('OAUTH_EXTERNAL_USERNAME_CLAIM_NAME', 'sub');

        expect(() => new Config()).toThrow(requireDiscoveryError);
      });

      it('does not enable external mode when OAUTH_EXTERNAL_DISCOVERY is not "true"', () => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'false');

        expect(new Config().oauth.external).toBeNull();
      });

      it.each(['http://localhost:8080', 'http://127.0.0.1:8080/realms/mcp', 'http://[::1]'])(
        'allows a loopback http OAUTH_ISSUER %s with discovery',
        (issuer) => {
          stubExternalEnvVars();
          vi.stubEnv('OAUTH_ISSUER', issuer);

          expect(new Config().oauth.issuer).toBe(issuer);
        },
      );

      it('throws when OAUTH_ISSUER uses http on a non-loopback host with discovery', () => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_ISSUER', 'http://idp.example.com');

        expect(() => new Config()).toThrow(
          'The environment variable OAUTH_ISSUER must use https unless its host is loopback',
        );
      });

      it.each([
        'https://mcp:s3cret@idp.example.com',
        'https://mcp@idp.example.com',
        'https://:s3cret@idp.example.com',
      ])('throws when OAUTH_ISSUER %s has credentials with discovery', (issuer) => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_ISSUER', issuer);

        expect(() => new Config()).toThrow(
          'The environment variable OAUTH_ISSUER must not contain a username or password',
        );
      });

      it.each([
        ['   ', 'sub'],
        [' tableau_username ', 'tableau_username'],
      ])('trims OAUTH_EXTERNAL_USERNAME_CLAIM_NAME %j to %j', (claimName, expected) => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_EXTERNAL_USERNAME_CLAIM_NAME', claimName);

        expect(new Config().oauth.external?.usernameClaimName).toBe(expected);
      });

      it('throws when OAUTH_ISSUER is not set', () => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_ISSUER', '');

        expect(() => new Config()).toThrow(enableError);
      });

      it('throws when DANGEROUSLY_DISABLE_OAUTH is "true"', () => {
        stubExternalEnvVars();
        vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', 'true');

        expect(() => new Config()).toThrow(enableError);
      });

      it('throws when OAUTH_EMBEDDED_AUTHZ_SERVER is not "false"', () => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', undefined);

        expect(() => new Config()).toThrow(enableError);
      });

      it('throws when only OAUTH_EXTERNAL_USERNAME_CLAIM_NAME is set', () => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', '');
        vi.stubEnv('OAUTH_EXTERNAL_USERNAME_CLAIM_NAME', 'sub');

        expect(() => new Config()).toThrow(requireDiscoveryError);
      });

      it('throws when OAUTH_ISSUER is not a valid URL', () => {
        stubExternalEnvVars();
        vi.stubEnv('OAUTH_ISSUER', 'not a url');

        expect(() => new Config()).toThrow(
          'The environment variable OAUTH_ISSUER is not a valid URL',
        );
      });

      it.each([
        ['"uat"', 'uat'],
        ['"pat"', 'pat'],
      ])('throws when AUTH is %s', (_, auth) => {
        stubExternalEnvVars();
        vi.stubEnv('AUTH', auth);

        expect(() => new Config()).toThrow(authError);
      });

      describe('JWT sign-in with AUTH=oauth', () => {
        beforeEach(() => {
          stubExternalEnvVars();
          vi.stubEnv('AUTH', 'oauth');
          vi.stubEnv('JWT_SUB_CLAIM', undefined);
          vi.stubEnv('CONNECTED_APP_CLIENT_ID', undefined);
          vi.stubEnv('CONNECTED_APP_SECRET_ID', undefined);
          vi.stubEnv('CONNECTED_APP_SECRET_VALUE', undefined);
        });

        it('requires SERVER for external OAuth', () => {
          vi.stubEnv('SERVER', undefined);

          expect(() => new Config()).toThrow('The environment variable SERVER is not set');
        });

        it('rejects passthrough combined with external OAuth at initialization', () => {
          vi.stubEnv('ENABLE_PASSTHROUGH_AUTH', 'true');

          expect(() => new Config()).toThrow(
            'ENABLE_PASSTHROUGH_AUTH cannot be "true" with external OAuth authentication',
          );
        });

        it.each(['tableau', 'tableau/', 'https://mcp.example.com, tableau:site-luid'])(
          'rejects Tableau audiences in OAUTH_GLOBAL_RESOURCE_URIS=%s',
          (audiences) => {
            vi.stubEnv('OAUTH_GLOBAL_RESOURCE_URIS', audiences);

            expect(() => new Config()).toThrow(
              'OAUTH_GLOBAL_RESOURCE_URIS cannot include "tableau" or values starting with "tableau:" when using external OAuth',
            );
          },
        );

        it('allows MCP-specific global audiences with external OAuth', () => {
          vi.stubEnv('OAUTH_GLOBAL_RESOURCE_URIS', 'https://mcp.example.com, tableau-mcp-client');

          expect(new Config().oauth.globalResourceUris).toEqual([
            'https://mcp.example.com',
            'tableau-mcp-client',
          ]);
        });

        it('accepts external OAuth without Direct Trust signing material', () => {
          const config = new Config();

          expect(config.auth).toBe('oauth');
          expect(config.oauth.external?.discovery).toBe(true);
          expect(config.connectedAppSecretValue).toBe('');
        });
      });

      it('throws when JWT_SUB_CLAIM does not contain {OAUTH_USERNAME} for direct-trust', () => {
        stubExternalEnvVars();
        vi.stubEnv('JWT_SUB_CLAIM', 'shared-user@example.com');

        expect(() => new Config()).toThrow(
          'When OAUTH_EXTERNAL_* is set and AUTH is "direct-trust", JWT_SUB_CLAIM must contain {OAUTH_USERNAME}',
        );
      });
    });

    // Scope defaults (enforced, not advertised, site settings on) must boot: requiring the
    // site-settings scope with API scopes unadvertised once made this config refuse to start.
    it('starts the embedded authz server with the default scope settings', () => {
      vi.stubEnv('OAUTH_ISSUER', 'https://example.com');
      vi.stubEnv('OAUTH_JWE_PRIVATE_KEY_PATH', 'path/to/private.pem');
      vi.stubEnv('TABLEAU_MCP_TEST', 'true');

      const config = new Config();
      expect(config.oauth).toMatchObject({
        embeddedAuthzServer: true,
        enforceScopes: true,
        advertiseApiScopes: false,
      });
      expect(config.enableMcpSiteSettings).toBe(true);
    });
  });

  describe('SERVER_LIST_PATH', () => {
    let dir: string;

    function stubExternalJwtEnvVars(): void {
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('OAUTH_ISSUER', 'https://idp.example.com');
      vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
      vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'true');
    }

    function writeServerList(contents: string, name = 'servers.json'): string {
      const path = join(dir, name);
      writeFileSync(path, contents);
      vi.stubEnv('SERVER_LIST_PATH', path);
      return path;
    }

    const validList = JSON.stringify({
      servers: [
        { id: 'prod', url: 'HTTPS://My-Tableau-Server.com:443/', description: 'Production' },
        { id: 'finance', url: 'https://finance.example.com' },
      ],
    });

    beforeEach(() => {
      resetServerListCacheForTests();
      dir = mkdtempSync(join(tmpdir(), 'config-server-list-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('is null when unset', () => {
      expect(new Config().serverList).toBeNull();

      stubExternalJwtEnvVars();
      expect(new Config().serverList).toBeNull();
    });

    it('loads a valid file that lists SERVER', () => {
      stubExternalJwtEnvVars();
      writeServerList(validList);

      const config = new Config();
      expect(config.serverList).toEqual({
        servers: [
          { id: 'prod', url: 'https://my-tableau-server.com', description: 'Production' },
          { id: 'finance', url: 'https://finance.example.com' },
        ],
      });
      expect(config.server).toBe('https://my-tableau-server.com');
    });

    const externalOAuthEnv = {
      OAUTH_ISSUER: 'https://idp.example.com',
      OAUTH_EMBEDDED_AUTHZ_SERVER: 'false',
      OAUTH_EXTERNAL_DISCOVERY: 'true',
    };

    it.each<[string, Record<string, string>]>([
      ['pat', { AUTH: 'pat' }],
      [
        'direct-trust with external OAuth',
        {
          ...externalOAuthEnv,
          AUTH: 'direct-trust',
          JWT_SUB_CLAIM: '{OAUTH_USERNAME}',
          CONNECTED_APP_CLIENT_ID: 'c',
          CONNECTED_APP_SECRET_ID: 's',
          CONNECTED_APP_SECRET_VALUE: 'v',
        },
      ],
      [
        'Tableau OAuth',
        {
          AUTH: 'oauth',
          OAUTH_ISSUER: 'https://idp.example.com',
          OAUTH_EMBEDDED_AUTHZ_SERVER: 'false',
        },
      ],
    ])('requires external JWT auth (rejects %s)', (_name, env) => {
      for (const [key, value] of Object.entries(env)) {
        vi.stubEnv(key, value);
      }
      writeServerList(validList);

      expect(() => new Config()).toThrow(
        'SERVER_LIST_PATH requires AUTH="oauth" with OAUTH_EXTERNAL_DISCOVERY="true"',
      );
    });

    it('throws when the file does not exist', () => {
      stubExternalJwtEnvVars();
      const path = join(dir, 'missing.json');
      vi.stubEnv('SERVER_LIST_PATH', path);

      expect(() => new Config()).toThrow(
        `SERVER_LIST_PATH points to a file that does not exist: ${path}`,
      );
    });

    it('throws when the file cannot be read', () => {
      stubExternalJwtEnvVars();
      vi.stubEnv('SERVER_LIST_PATH', dir);

      expect(() => new Config()).toThrow(`SERVER_LIST_PATH could not be read: ${dir} (EISDIR)`);
    });

    it('throws when the file is not valid JSON', () => {
      stubExternalJwtEnvVars();
      const path = writeServerList('{ not json');

      expect(() => new Config()).toThrow(`SERVER_LIST_PATH is not valid JSON: ${path}`);
    });

    it('throws when the file violates the schema', () => {
      stubExternalJwtEnvVars();
      const path = writeServerList(JSON.stringify({ servers: [] }));

      expect(() => new Config()).toThrow(
        `SERVER_LIST_PATH is invalid: ${path} -- servers: must contain at least one server`,
      );
    });

    it('throws when SERVER is not listed', () => {
      stubExternalJwtEnvVars();
      vi.stubEnv('SERVER', 'HTTPS://Other.example.com/');
      const path = writeServerList(validList);

      expect(() => new Config()).toThrow(
        `SERVER (https://other.example.com) is not listed in SERVER_LIST_PATH (${path}). Add it to the file.`,
      );
    });

    it('treats a blank value as unset', () => {
      vi.stubEnv('SERVER_LIST_PATH', '  ');

      expect(new Config().serverList).toBeNull();
    });
  });

  describe('isExternalJwtAuth', () => {
    it.each([
      ['oauth', { discovery: true, usernameClaimName: 'sub' }, true],
      ['oauth', null, false],
      ['direct-trust', { discovery: true, usernameClaimName: 'sub' }, false],
      ['pat', null, false],
    ] as const)('auth=%s, external=%j → %s', (auth, external, expected) => {
      const oauth = { ...new Config().oauth, external };
      expect(isExternalJwtAuth({ auth, oauth })).toBe(expected);
    });
  });

  describe('CSP allowed domains', () => {
    it('should use default CSP domains when CSP_ALLOWED_DOMAINS is not set', () => {
      const config = new Config();
      expect(config.cspAllowedDomains).toEqual([
        'https://*.online.tableau.com',
        'https://*.tableau.com',
        'https://my-tableau-server.com',
      ]);
    });

    it('should parse custom CSP domains when CSP_ALLOWED_DOMAINS is set', () => {
      vi.stubEnv('CSP_ALLOWED_DOMAINS', 'https://*.example.com,https://test.com');

      const config = new Config();
      expect(config.cspAllowedDomains).toEqual([
        'https://*.online.tableau.com',
        'https://*.tableau.com',
        'https://my-tableau-server.com',
        'https://*.example.com',
        'https://test.com',
      ]);
    });
  });

  describe('Feature gate provider configuration', () => {
    it('should default to "server" when FEATURE_GATE_PROVIDER is not set', () => {
      const config = new Config();
      expect(config.featureGate.provider).toBe('server');
    });

    it('should use "server" when FEATURE_GATE_PROVIDER is "server"', () => {
      vi.stubEnv('FEATURE_GATE_PROVIDER', 'server');

      const config = new Config();
      expect(config.featureGate.provider).toBe('server');
    });

    it('should use "custom" when FEATURE_GATE_PROVIDER is "custom" with valid config', () => {
      vi.stubEnv('FEATURE_GATE_PROVIDER', 'custom');
      vi.stubEnv('FEATURE_GATE_PROVIDER_CONFIG', '{"module":"./my-feature-gate.js"}');

      const config = new Config();
      expect(config.featureGate.provider).toBe('custom');
      if (config.featureGate.provider === 'custom') {
        expect(config.featureGate.providerConfig.module).toBe('./my-feature-gate.js');
      }
    });

    it('should throw error when FEATURE_GATE_PROVIDER is "custom" without config', () => {
      vi.stubEnv('FEATURE_GATE_PROVIDER', 'custom');

      expect(() => new Config()).toThrow(
        'FEATURE_GATE_PROVIDER_CONFIG is required when FEATURE_GATE_PROVIDER is "custom"',
      );
    });

    it('should fall back to "server" when FEATURE_GATE_PROVIDER is invalid', () => {
      vi.stubEnv('FEATURE_GATE_PROVIDER', 'invalid');

      const config = new Config();
      expect(config.featureGate.provider).toBe('server');
    });
  });

  describe('Passthrough auth', () => {
    beforeEach(() => {
      vi.stubEnv('AUTH', 'passthrough');
      vi.stubEnv('TRANSPORT', 'http');
      vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', undefined);
      vi.stubEnv('OAUTH_ISSUER', undefined);
      vi.stubEnv('PAT_NAME', undefined);
      vi.stubEnv('PAT_VALUE', undefined);
    });

    it('should accept AUTH=passthrough with only SERVER configured', () => {
      const config = new Config();
      expect(config.auth).toBe('passthrough');
      expect(config.server).toBe('https://my-tableau-server.com');
      expect(config.oauth.enabled).toBe(false);
    });

    it('should keep OAuth disabled when AUTH=passthrough and OAUTH_ISSUER is stale', () => {
      vi.stubEnv('OAUTH_ISSUER', 'https://stale-issuer.example.com');

      const config = new Config();

      expect(config.auth).toBe('passthrough');
      expect(config.oauth.enabled).toBe(false);
    });

    it('should imply enablePassthroughAuth=true when AUTH=passthrough', () => {
      vi.stubEnv('ENABLE_PASSTHROUGH_AUTH', undefined);

      const config = new Config();
      expect(config.auth).toBe('passthrough');
      expect(config.enablePassthroughAuth).toBe(true);
    });

    it('should not require PAT_NAME when AUTH=passthrough', () => {
      expect(() => new Config()).not.toThrow('The environment variable PAT_NAME is not set');
    });

    it('should not require PAT_VALUE when AUTH=passthrough', () => {
      expect(() => new Config()).not.toThrow('The environment variable PAT_VALUE is not set');
    });

    it('should reject AUTH=passthrough with TRANSPORT=stdio', () => {
      vi.stubEnv('TRANSPORT', 'stdio');

      expect(() => new Config()).toThrow('TRANSPORT must be "http" when AUTH is "passthrough"');
    });

    it('should still require SERVER when AUTH=passthrough', () => {
      vi.stubEnv('SERVER', undefined);

      expect(() => new Config()).toThrow('The environment variable SERVER is not set');
    });

    it('should preserve optional passthrough fallback when AUTH=pat', () => {
      vi.stubEnv('AUTH', 'pat');
      vi.stubEnv('TRANSPORT', 'stdio');
      vi.stubEnv('ENABLE_PASSTHROUGH_AUTH', 'true');
      vi.stubEnv('PAT_NAME', 'sponge');
      vi.stubEnv('PAT_VALUE', 'bob');

      const config = new Config();

      expect(config.auth).toBe('pat');
      expect(config.enablePassthroughAuth).toBe(true);
      expect(config.oauth.enabled).toBe(false);
    });
  });

  describe('Activity Log provider configuration', () => {
    it('should default to "noop" when ACTIVITY_LOG_PROVIDER is not set', () => {
      const config = new Config();
      expect(config.activityLog.provider).toBe('noop');
    });

    it('should use "custom" when ACTIVITY_LOG_PROVIDER is "custom" with valid config', () => {
      vi.stubEnv('ACTIVITY_LOG_PROVIDER', 'custom');
      vi.stubEnv(
        'ACTIVITY_LOG_PROVIDER_CONFIG',
        '{"module":"./my-activity-log.js","directory":"/home/nodejs/logs"}',
      );

      const config = new Config();
      expect(config.activityLog).toEqual({
        provider: 'custom',
        providerConfig: { module: './my-activity-log.js', directory: '/home/nodejs/logs' },
      });
    });

    it('should throw error when ACTIVITY_LOG_PROVIDER is "custom" without config', () => {
      vi.stubEnv('ACTIVITY_LOG_PROVIDER', 'custom');

      expect(() => new Config()).toThrow(
        'ACTIVITY_LOG_PROVIDER_CONFIG is required when ACTIVITY_LOG_PROVIDER is "custom"',
      );
    });

    it('should fall back to "noop" when ACTIVITY_LOG_PROVIDER is invalid', () => {
      vi.stubEnv('ACTIVITY_LOG_PROVIDER', 'invalid');

      const config = new Config();
      expect(config.activityLog.provider).toBe('noop');
    });
  });
});
