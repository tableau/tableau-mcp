#!/usr/bin/env node
/* eslint-disable no-console */

import { MANIFEST_SCHEMAS } from '@anthropic-ai/mcpb';
import { writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';

import packageJson from '../../package.json';
import { ProcessEnvWeb } from '../../types/process-env.js';
import { WebMcpServer } from '../server.web.js';
import { webToolFactories } from '../tools/web/tools.js';
import { Provider } from '../utils/provider.js';

// @ts-expect-error - import.meta is not allowed in CommonJS output, this script is run with tsx as ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

type McpbUserConfigurationOption = {
  type: 'string' | 'number' | 'boolean' | 'directory' | 'file';
  title: string;
  description: string;
  required: boolean;
  sensitive: boolean;
  default?: string | number | boolean | string[] | undefined;
};
type McpbManifest = z.infer<(typeof MANIFEST_SCHEMAS)['0.3']>;

type EnvVars = {
  [TKey in keyof ProcessEnvWeb]: McpbUserConfigurationOption & {
    includeInUserConfig: boolean;
  };
};

const envVars = {
  AUTH: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Authentication Method',
    description:
      'The authentication method to use by the server. Possible values are `pat` or `direct-trust`.',
    required: false,
    sensitive: false,
  },
  SERVER: {
    includeInUserConfig: true,
    type: 'string',
    title: 'Server',
    description: 'The URL of the Tableau server e.g. https://tableau.example.com',
    required: true,
    sensitive: false,
  },
  SITE_NAME: {
    includeInUserConfig: true,
    type: 'string',
    title: 'Site Name',
    description:
      'The name of the Tableau site to use. For Tableau Server, leave this empty to specify the default site.',
    required: false,
    sensitive: false,
  },
  PAT_NAME: {
    includeInUserConfig: true,
    type: 'string',
    title: 'PAT Name',
    description: 'The name of the Tableau Personal Access Token to use for authentication.',
    required: true,
    sensitive: false,
  },
  PAT_VALUE: {
    includeInUserConfig: true,
    type: 'string',
    title: 'PAT Value',
    description: 'The value of the Tableau Personal Access Token to use for authentication.',
    required: true,
    sensitive: true,
  },
  JWT_SUB_CLAIM: {
    includeInUserConfig: false,
    type: 'string',
    title: 'JWT Sub Claim',
    description: 'The username for the `sub` claim of the JWT.',
    required: false,
    sensitive: false,
  },
  CONNECTED_APP_CLIENT_ID: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Connected App Client ID',
    description: 'The client ID of the Tableau Connected App.',
    required: false,
    sensitive: false,
  },
  CONNECTED_APP_SECRET_ID: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Connected App Secret ID',
    description: 'The secret ID of the Tableau Connected App.',
    required: false,
    sensitive: false,
  },
  CONNECTED_APP_SECRET_VALUE: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Connected App Secret Value',
    description: 'The secret value of the Tableau Connected App.',
    required: false,
    sensitive: true,
  },
  UAT_TENANT_ID: {
    includeInUserConfig: false,
    type: 'string',
    title: 'UAT JWT Tenant ID',
    description: 'The tenant ID of the Tableau UAT JWT.',
    required: false,
    sensitive: false,
  },
  UAT_ISSUER: {
    includeInUserConfig: false,
    type: 'string',
    title: 'UAT JWT Issuer',
    description: 'The issuer of the Tableau UAT JWT.',
    required: false,
    sensitive: false,
  },
  UAT_USERNAME_CLAIM_NAME: {
    includeInUserConfig: false,
    type: 'string',
    title: 'UAT JWT Username Claim Name',
    description:
      'The name of the claim of the Tableau UAT JWT that maps to the Tableau username. Defaults to `email`.',
    required: false,
    sensitive: false,
  },
  UAT_USERNAME_CLAIM: {
    includeInUserConfig: false,
    type: 'string',
    title: 'UAT JWT Username Claim',
    description:
      'The username for the claim of the JWT specified by the `UAT_USERNAME_CLAIM_NAME` environment variable.',
    required: false,
    sensitive: false,
  },
  UAT_PRIVATE_KEY: {
    includeInUserConfig: false,
    type: 'string',
    title: 'UAT JWT Private Key',
    description: 'The private key of the Tableau UAT JWT.',
    required: false,
    sensitive: true,
  },
  UAT_PRIVATE_KEY_PATH: {
    includeInUserConfig: false,
    type: 'string',
    title: 'UAT JWT Private Key Path',
    description: 'The path to the UAT JWT private key.',
    required: false,
    sensitive: true,
  },
  UAT_KEY_ID: {
    includeInUserConfig: false,
    type: 'string',
    title: 'UAT JWT Key ID',
    description: 'The key ID of the Tableau UAT JWT.',
    required: false,
    sensitive: false,
  },
  JWT_ADDITIONAL_PAYLOAD: {
    includeInUserConfig: false,
    type: 'string',
    title: 'JWT Additional Payload',
    description:
      'A JSON string that includes any additional user attributes to include on the JWT.',
    required: false,
    sensitive: false,
  },
  TRANSPORT: {
    includeInUserConfig: false,
    type: 'string',
    title: 'MCP Transport',
    description: 'The MCP transport type to use for the server.',
    required: false,
    sensitive: false,
  },
  ENABLED_LOGGERS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Logging',
    description:
      'Comma-separated list of loggers to enable. Valid values: fileLogger, appLogger. Example: "fileLogger,appLogger". Note: appLogger logs to stdout and only has effect when TRANSPORT is set to "http"; it is ignored on stdio transport.',
    required: false,
    sensitive: false,
  },
  FILE_LOGGER_DIRECTORY: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Server Log Directory',
    description: 'The directory to write the server logs to when fileLogger is enabled.',
    required: false,
    sensitive: false,
  },
  TELEMETRY_PROVIDER: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Telemetry Provider',
    description: 'The telemetry provider to use for server telemetry.',
    required: false,
    sensitive: false,
  },
  TELEMETRY_PROVIDER_CONFIG: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Telemetry Provider Config',
    description: 'Provider-specific configuration for telemetry.',
    required: false,
    sensitive: false,
  },
  DEFAULT_NOTIFICATION_LEVEL: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Default Notification Level',
    description: 'The default notification level for MCP client notifications.',
    required: false,
    sensitive: false,
  },
  LOG_LEVEL: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Log Level',
    description: 'The minimum severity level for server log output.',
    required: false,
    sensitive: false,
  },
  DATASOURCE_CREDENTIALS: {
    includeInUserConfig: true,
    type: 'string',
    title: 'Datasource Credentials',
    description:
      'A JSON string that includes usernames and passwords for any datasources that require them. See the README for details on how to format this string.',
    required: false,
    sensitive: true,
  },
  INCLUDE_TOOLS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Included Tools',
    description:
      'A comma-separated list of tool names to include in the server. Only these tools will be available.',
    required: false,
    sensitive: false,
  },
  EXCLUDE_TOOLS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Excluded Tools',
    description:
      'A comma-separated list of tool names to exclude from the server. All other tools will be available.',
    required: false,
    sensitive: false,
  },
  INCLUDE_PROJECT_IDS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'IDs of projects to constrain tool results by',
    description: 'A comma-separated list of project IDs to constrain tool results by.',
    required: false,
    sensitive: false,
  },
  INCLUDE_DATASOURCE_IDS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'IDs of datasources to constrain tool results by',
    description: 'A comma-separated list of datasource IDs to constrain tool results by.',
    required: false,
    sensitive: false,
  },
  INCLUDE_WORKBOOK_IDS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'IDs of workbooks to constrain tool results by',
    description: 'A comma-separated list of workbook IDs to constrain tool results by.',
    required: false,
    sensitive: false,
  },
  INCLUDE_VIEW_IDS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'IDs of views to constrain tool results by',
    description: 'A comma-separated list of view IDs to constrain tool results by.',
    required: false,
    sensitive: false,
  },
  INCLUDE_TAGS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Tags to constrain tool results by',
    description: 'A comma-separated list of tags to constrain tool results by.',
    required: false,
    sensitive: false,
  },
  IS_HYPERFORCE: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Is Hyperforce',
    description: 'Whether the deployment is Hyperforce.',
    required: false,
    sensitive: false,
  },
  MAX_REQUEST_TIMEOUT_MS: {
    includeInUserConfig: false,
    type: 'number',
    title: 'Max Request Timeout (ms)',
    description: 'The maximum timeout for requests to the Tableau Server REST API.',
    required: false,
    sensitive: false,
  },
  TOOL_PROFILE: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Tool Profile',
    description:
      'This Web bundle registers tools eagerly; TOOL_PROFILE does not change its tool surface.',
    required: false,
    sensitive: false,
  },
  MAX_RESULT_LIMIT: {
    includeInUserConfig: false,
    type: 'number',
    title: 'Max Result Limit',
    description:
      'If a tool has a "limit" parameter and returns an array of items, the maximum length of that array.',
    required: false,
    sensitive: false,
  },
  MAX_RESULT_LIMITS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Max Result Limits',
    description:
      'A comma-separated list of tool names and maximum result limits. The format is `toolName:maxResultLimit`.',
    required: false,
    sensitive: false,
  },
  DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Disable Query Datasource Validation Requests',
    description:
      'Disable requests made to the VizQL Data Service used for validating queries provided to the query-datasource tool. Does not disable the ability to query the datasource.',
    required: false,
    sensitive: false,
  },
  DISABLE_METADATA_API_REQUESTS: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Disable Metadata API Requests',
    description:
      'Disable requests to the Tableau Metadata API in the get-datasource-metadata tool.',
    required: false,
    sensitive: false,
  },
  DISABLE_SESSION_MANAGEMENT: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Disable Session Management',
    description: 'Disable session management.',
    required: false,
    sensitive: false,
  },
  SSL_KEY: {
    includeInUserConfig: false,
    type: 'string',
    title: 'SSL Key Path',
    description: 'The path to the SSL key file to use for the HTTP server.',
    required: false,
    sensitive: false,
  },
  SSL_CERT: {
    includeInUserConfig: false,
    type: 'string',
    title: 'SSL Certificate Path',
    description: 'The path to the SSL certificate file to use for the HTTP server.',
    required: false,
    sensitive: false,
  },
  HTTP_PORT_ENV_VAR_NAME: {
    includeInUserConfig: false,
    type: 'string',
    title: 'HTTP Port Environment Variable Name',
    description: 'The environment variable name to use for the HTTP server port.',
    required: false,
    sensitive: false,
  },
  HTTP_HOST: {
    includeInUserConfig: false,
    type: 'string',
    title: 'HTTP Host',
    description:
      'The network interface address the HTTP server binds to. Defaults to all interfaces, except in the Desktop web profile, which defaults to 127.0.0.1.',
    required: false,
    sensitive: false,
  },
  CORS_ORIGIN_CONFIG: {
    includeInUserConfig: false,
    type: 'string',
    title: 'CORS Origin Config',
    description: 'The origin or origins to allow CORS requests from.',
    required: false,
    sensitive: false,
  },
  DISABLE_LOG_MASKING: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Disable Log Masking',
    description: 'Disable masking of credentials in logs. For debug purposes only.',
    required: false,
    sensitive: false,
  },
  NOTIFICATION_PAYLOAD_MAX_BYTES: {
    includeInUserConfig: false,
    type: 'number',
    title: 'Notification Payload Max Bytes',
    description:
      'The maximum string length included in MCP client notifications and server logs before large payloads are redacted or truncated.',
    required: false,
    sensitive: false,
  },
  TABLEAU_SERVER_VERSION_CHECK_INTERVAL_IN_HOURS: {
    includeInUserConfig: false,
    type: 'number',
    title: 'Tableau Server Version Check Interval in Hours',
    description: 'The interval in hours to check the Tableau server version.',
    required: false,
    sensitive: false,
  },
  PASSTHROUGH_AUTH_USER_SESSION_CHECK_INTERVAL_IN_MINUTES: {
    includeInUserConfig: false,
    type: 'number',
    title: 'Passthrough Auth Info Expiration Time in Minutes',
    description: 'The expiration time in minutes for the passthrough auth info.',
    required: false,
    sensitive: false,
  },
  MCP_SITE_SETTINGS_CHECK_INTERVAL_IN_MINUTES: {
    includeInUserConfig: false,
    type: 'number',
    title: 'MCP Site Settings Check Interval in Minutes',
    description: 'The interval in minutes to check the MCP site settings.',
    required: false,
    sensitive: false,
  },
  ENABLE_MCP_SITE_SETTINGS: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable MCP Site Settings',
    description: 'Enable MCP site settings.',
    required: false,
    sensitive: false,
  },
  ALLOW_SITES_TO_CONFIGURE_REQUEST_OVERRIDES: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Allow Sites to Configure Request Overrides',
    description: 'Allow sites to configure request overrides.',
    required: false,
    sensitive: false,
  },
  ALLOWED_REQUEST_OVERRIDES: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Allowed Request Overrides',
    description:
      'A comma-separated list of request override variables to allow. The format is `overridableVariableName:restrictionType`.',
    required: false,
    sensitive: false,
  },
  ENABLE_PASSTHROUGH_AUTH: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable Passthrough Auth',
    description: 'Enable passthrough auth.',
    required: false,
    sensitive: false,
  },
  DANGEROUSLY_DISABLE_OAUTH: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Dangerously Disable OAuth',
    description: 'Dangerously disable OAuth when transport is http.',
    required: false,
    sensitive: false,
  },
  OAUTH_EMBEDDED_AUTHZ_SERVER: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'OAuth Embedded Authz Server',
    description:
      'When true (default), the MCP server runs the embedded OAuth authz server (authorize, token, callback). When false, the issuer is an external authz server (e.g. Tableau).',
    required: false,
    sensitive: false,
  },
  OAUTH_ISSUER: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth Issuer',
    description: 'The OAuth issuer.',
    required: false,
    sensitive: false,
  },
  OAUTH_JWE_PRIVATE_KEY: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth JWE Private Key',
    description: 'The OAuth JWE private key.',
    required: false,
    sensitive: true,
  },
  OAUTH_JWE_PRIVATE_KEY_PATH: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth JWE Private Key Path',
    description: 'The path to the OAuth JWE private key.',
    required: false,
    sensitive: true,
  },
  OAUTH_JWE_PRIVATE_KEY_PASSPHRASE: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth JWE Private Key Passphrase',
    description: 'The passphrase for the OAuth JWE private key.',
    required: false,
    sensitive: true,
  },
  OAUTH_REDIRECT_URI: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth Redirect URI',
    description: 'The OAuth redirect URI.',
    required: false,
    sensitive: false,
  },
  OAUTH_RESOURCE_URI: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth Resource URI',
    description: 'The OAuth resource URI.',
    required: false,
    sensitive: false,
  },
  OAUTH_GLOBAL_RESOURCE_URIS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth Global Resource URIs',
    description:
      "One or more additional resource URIs (comma-separated) accepted in a token's 'aud' claim, e.g. the environment's global Tableau URL alongside the pod-specific one.",
    required: false,
    sensitive: false,
  },
  OAUTH_LOCK_SITE: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'OAuth Lock Site',
    description: 'Whether to lock the site when using OAuth.',
    required: false,
    sensitive: false,
  },
  OAUTH_CLIENT_ID_SECRET_PAIRS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth Client ID Secret Pairs',
    description:
      'A comma-separated list of client ID and secret pairs for the OAuth client. The format is `clientId:secret`.',
    required: false,
    sensitive: true,
  },
  OAUTH_CIMD_DNS_SERVERS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'OAuth CIMD DNS Servers',
    description:
      'A comma-separated list of DNS server IP addresses to resolve the IP addresses of the client metadata document URLs.',
    required: false,
    sensitive: false,
  },
  ADVERTISE_API_SCOPES: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Advertise API Scopes',
    description: 'Include Tableau API scopes in scopes_supported and scope challenges.',
    required: false,
    sensitive: false,
  },
  ENABLE_SCOPE_GROUPINGS: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable Scope Groupings',
    description: 'Advertise group API scopes in place of the individual API scopes they grant.',
    required: false,
    sensitive: false,
  },
  OAUTH_DISABLE_SCOPES: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'OAuth Disable Scopes',
    description: 'Disable scope enforcement and scope challenges when set to true.',
    required: false,
    sensitive: false,
  },
  OAUTH_AUTHORIZATION_CODE_TIMEOUT_MS: {
    includeInUserConfig: false,
    type: 'number',
    title: 'OAuth Authorization Code Timeout',
    description: 'The OAuth authorization code timeout.',
    required: false,
    sensitive: false,
  },
  OAUTH_ACCESS_TOKEN_TIMEOUT_MS: {
    includeInUserConfig: false,
    type: 'number',
    title: 'OAuth Access Token Timeout',
    description: 'The OAuth access token timeout.',
    required: false,
    sensitive: false,
  },
  OAUTH_REFRESH_TOKEN_TIMEOUT_MS: {
    includeInUserConfig: false,
    type: 'number',
    title: 'OAuth Refresh Token Timeout',
    description: 'The OAuth refresh token timeout.',
    required: false,
    sensitive: false,
  },
  PRODUCT_TELEMETRY_ENABLED: {
    includeInUserConfig: true,
    type: 'boolean',
    title: 'Enable Product Telemetry',
    description: 'Send basic product data to Tableau for each tool call.',
    required: false,
    sensitive: false,
    default: true,
  },
  PRODUCT_TELEMETRY_ENDPOINT: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Product Telemetry Endpoint',
    description: 'The endpoint URL for product telemetry.',
    required: false,
    sensitive: false,
  },
  LATENCY_METRIC_NAME: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Latency Metric Name',
    description:
      'The histogram metric name used to record HTTP request latency for tool calls. Defaults to "http_server_1agg1_request_duration".',
    required: false,
    sensitive: false,
  },
  EPISODE_EVENTS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Episode Events',
    description: 'Set to "on" to emit Desktop eval episode JSONL events. Defaults to off.',
    required: false,
    sensitive: false,
  },
  EPISODE_EVENTS_DIR: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Episode Events Directory',
    description:
      'Optional directory for Desktop eval episode JSONL events. Defaults to FILE_LOGGER_DIRECTORY. Files persist until an operator removes them; use a dedicated directory with external retention.',
    required: false,
    sensitive: false,
  },
  BREAK_GLASS_DISABLE_GLOBALLY: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Break Glass Disable Globally',
    description: 'Force all MCP tools to return a "service unavailable" error message.',
    required: false,
    sensitive: false,
  },
  ADMIN_TOOLS_ENABLED: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable admin-only MCP tools',
    description:
      'When "true", registers admin-only MCP tools and prompts (e.g. Admin Insights queries, stale-content cleanup). Defaults to "false".',
    required: false,
    sensitive: false,
  },
  FLOW_READ_TOOLS_ENABLED: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable read-only Tableau Prep flow MCP tools',
    description:
      'list-flows, get-flow, list-flow-runs, list-flow-tasks, describe-flow, and get-flow-task are enabled by default. Set to "false" to disable them. describe-flow also requires Tableau Server 2026.3 or later and the server feature flag features.getFlowDocumentRestApi.',
    required: false,
    sensitive: false,
  },
  FLOW_WRITE_TOOLS_ENABLED: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable content-mutating Tableau Prep flow MCP tools',
    description:
      'run-flow, run-flow-task, and cancel-flow-run are enabled by default. Set to "false" to disable them. Each tool previews the change and returns a short-lived token bound to this change. The change happens only when the tool is called again with that token, after the user approves the preview.',
    required: false,
    sensitive: false,
  },
  KNOWLEDGE_TOOLS_ENABLED: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable read-only Tableau Knowledge MCP tools',
    description:
      'Set to "true" to enable query-knowledge-context and inspect-knowledge-context, or "false" to disable them. When "true", the tools appear only on sites where Tableau Knowledge is available, which is checked when tools register.',
    required: false,
    sensitive: false,
  },
  KNOWLEDGE_TOOLS_V2_ENABLED: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Build the Tableau Knowledge tools from the Tableau Knowledge tool list',
    description:
      'Set to "true" to replace query-knowledge-context, inspect-knowledge-context and manage-knowledge-context with the tools that Tableau Knowledge lists, or "false" to keep them. When unset, the knowledge-tools-v2 feature flag decides. The read tools also need KNOWLEDGE_TOOLS_ENABLED; the write tools also need KNOWLEDGE_WRITE_TOOLS_ENABLED and the Creator site role. They use the same Knowledge scopes.',
    required: false,
    sensitive: false,
  },
  KNOWLEDGE_TOOLS_V2_MANIFEST_CACHE_TTL_SECONDS: {
    includeInUserConfig: false,
    type: 'number',
    title: 'Tableau Knowledge tool list cache time in seconds',
    description:
      'How long a Tableau Knowledge tool list is reused for the same user before it is fetched again. Default 60, 0 to fetch it on every request, at most 3600. If a fetch fails, the last list fetched is used.',
    required: false,
    sensitive: false,
  },
  KNOWLEDGE_WRITE_TOOLS_ENABLED: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable content-mutating Tableau Knowledge MCP tools',
    description:
      'Set to "true" to enable manage-knowledge-context, or "false" to disable it. The tool also requires the read-only Knowledge tools to be enabled.',
    required: false,
    sensitive: false,
  },
  INSIGHTS_TOOLS_ENABLED: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Enable insight-cards MCP tools',
    description:
      'Registers the datasource-context insight tools (generate-insight-cards). Disabled by default; set to "true" to enable them.',
    required: false,
    sensitive: false,
  },
  PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED: {
    includeInUserConfig: false,
    type: 'boolean',
    title: 'Allow publish-workbook to embed published data source credentials',
    description:
      'Set to "true" to allow sites to use the embedPublishedDataSourceCredentials parameter of publish-workbook; a site administrator must also set it to "true" in the site\'s MCP settings. Viewers of a workbook published with it query its published data sources with the publisher\'s permissions. Disabled by default.',
    required: false,
    sensitive: false,
  },
  ADMIN_GATE_CACHE_TTL_MINUTES: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Admin tools cache TTL (minutes)',
    description:
      'TTL for caches used by admin-only tools (assertAdmin, Admin Insights dataset LUID, project name resolution). Defaults to 5; range 1-1440.',
    required: false,
    sensitive: false,
  },
  STALE_CONTENT_MIN_AGE_DAYS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Stale content min age (days)',
    description:
      'Minimum days since last access for content to be considered stale by the stale-content-cleanup-inform prompt. Defaults to 90.',
    required: false,
    sensitive: false,
  },
  PENDING_DELETION_MAX_AGE_DAYS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Pending deletion max batch age (days)',
    description:
      'Oldest cleanup batch (days) a delete-content confirm still accepts for a workbook or data source; older pending-deletion markers can no longer authorize a delete. Defaults to 30; range 1-90.',
    required: false,
    sensitive: false,
  },
  MUTATION_TOKEN_SECRET: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Mutation confirmation token secret',
    description:
      'Shared secret (at least 32 characters, surrounding whitespace trimmed) that signs the short-lived HITL confirmation and approval tokens, so a token verifies on any replica with the same secret. Defaults to empty: each process signs with its own random key, which is sufficient for a single local server.',
    required: false,
    sensitive: true,
  },
  MUTATION_TOKEN_SECRET_PREVIOUS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Previous mutation confirmation token secret',
    description:
      'Previous value of MUTATION_TOKEN_SECRET, accepted for verification only during a secret rotation. Requires MUTATION_TOKEN_SECRET to be set.',
    required: false,
    sensitive: true,
  },
  STALE_CONTENT_MAX_ROWS: {
    includeInUserConfig: false,
    type: 'string',
    title: 'Stale content max rows',
    description:
      'Maximum number of stale-content rows query-admin-insights (kind: stale-content) will return in one call. Above this the tool withholds rows and returns the true count with a ROW_CAP_EXCEEDED warning so callers narrow scope. Defaults to 100; range 1-10000.',
    required: false,
    sensitive: false,
  },
} satisfies EnvVars;

const userConfig = Object.entries(envVars).reduce<Record<string, McpbUserConfigurationOption>>(
  (acc, [key, value]) => {
    if (value.includeInUserConfig) {
      acc[key.toLowerCase()] = {
        type: value.type,
        title: value.required ? value.title : `${value.title} (Optional)`,
        description: value.description,
        required: value.required,
        sensitive: value.sensitive,
        ...('default' in value ? { default: value.default } : {}),
      };
    }

    return acc;
  },
  {},
);

const manifestEnvObject = Object.entries(envVars).reduce<Record<string, string>>(
  (acc, [key, value]) => {
    if (value.includeInUserConfig) {
      acc[key] = `\${user_config.${key.toLowerCase()}}`;
    }
    return acc;
  },
  {},
);

(async () => {
  const manifest = {
    manifest_version: '0.3',
    name: 'Tableau',
    version: packageJson.version,
    description: packageJson.description,
    author: {
      name: 'Tableau',
    },
    repository: {
      type: 'git',
      url: 'https://github.com/tableau/tableau-mcp',
    },
    homepage: packageJson.homepage,
    documentation: 'https://tableau.github.io/tableau-mcp/',
    license: packageJson.license,
    support: 'https://github.com/tableau/tableau-mcp/issues',
    privacy_policies: ['https://www.salesforce.com/company/legal/privacy/'],
    icon: 'icon.png',
    server: {
      type: 'node',
      entry_point: 'build/index.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/build/index.js'],
        env: manifestEnvObject,
      },
    },
    tools: (await getEnabledTools()).map((name) => ({ name })),
    user_config: userConfig,
  } satisfies McpbManifest;

  const manifestPath = join(__dirname, '../../manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`✅ Manifest file generated successfully at ${manifestPath}`);
})();

async function getEnabledTools(): Promise<Array<string>> {
  const PLACEHOLDER_ENV: Record<string, string> = {
    SERVER: 'https://placeholder.tableau.com',
    PAT_NAME: 'placeholder',
    PAT_VALUE: 'placeholder',
  };

  const saved = Object.fromEntries(
    Object.keys(PLACEHOLDER_ENV).map((key) => [key, process.env[key]]),
  );

  try {
    // Add placeholder values to satisfy Config requirements
    for (const [key, value] of Object.entries(PLACEHOLDER_ENV)) {
      process.env[key] = value;
    }

    // Best effort to get enabled tools.
    // Won't work if any tools are disabled based off some user config value,
    // like Tableau Server version. This script should fail if there was ever the case.
    const tools = await Promise.all(
      webToolFactories.map((toolFactory) =>
        toolFactory({} as unknown as WebMcpServer, { value: '0.0.0', build: '0.0.0' }),
      ),
    );

    const disabledResults = await Promise.all(tools.map((tool) => Provider.from(tool.disabled)));
    return tools.filter((_, i) => !disabledResults[i]).map((tool) => tool.name);
  } finally {
    for (const key of Object.keys(PLACEHOLDER_ENV)) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
}
