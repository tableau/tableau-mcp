export const issuer = 'https://idp.example.test';
export const resource = 'https://mcp.example.test';

export function setEnv(): void {
  vi.stubEnv('SERVER', 'https://tableau.example.test');
  vi.stubEnv('SITE_NAME', 'tc25');
  vi.stubEnv('AUTH', 'oauth');
  vi.stubEnv('TRANSPORT', 'http');
  vi.stubEnv('OAUTH_ISSUER', issuer);
  vi.stubEnv('OAUTH_RESOURCE_URI', resource);
  vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'true');
  vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
  vi.stubEnv('OAUTH_GLOBAL_RESOURCE_URIS', '');
  vi.stubEnv('OAUTH_EXTERNAL_USERNAME_CLAIM_NAME', 'sub');
  vi.stubEnv('OAUTH_DISABLE_SCOPES', 'false');
  vi.stubEnv('DISABLE_SESSION_MANAGEMENT', 'false');
  vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
  vi.stubEnv('INCLUDE_TOOLS', 'list-projects');
}
