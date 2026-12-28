export const issuer = 'https://idp.example.test';
export const resource = 'https://mcp.example.test';

export const testEnv = {
  AUTH: 'oauth',
  TRANSPORT: 'http',
  SERVER: 'https://tableau.example.test',
  SITE_NAME: 'tc25',
  OAUTH_ISSUER: issuer,
  OAUTH_RESOURCE_URI: resource,
  OAUTH_EXTERNAL_DISCOVERY: 'true',
  OAUTH_EXTERNAL_USERNAME_CLAIM_NAME: 'sub',
  OAUTH_EMBEDDED_AUTHZ_SERVER: 'false',

  // Limit registration to the tool under test and skip site settings lookups.
  ENABLE_MCP_SITE_SETTINGS: 'false',
  INCLUDE_TOOLS: 'list-datasources',
};
