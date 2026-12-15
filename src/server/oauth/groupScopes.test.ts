import { GROUP_SCOPES } from './groupScopes.js';
import { isMcpScope, MCP_SITE_SETTINGS_READ_SCOPE } from './scopes.js';

describe('GROUP_SCOPES', () => {
  it('ships with no groups', () => {
    expect(GROUP_SCOPES).toEqual({});
  });

  it('keeps MCP scopes, the site settings scope and other groups out of every group', () => {
    const groups = Object.keys(GROUP_SCOPES);
    const members = Object.values(GROUP_SCOPES).flat();

    expect(
      members.filter(
        (scope) =>
          isMcpScope(scope) || scope === MCP_SITE_SETTINGS_READ_SCOPE || groups.includes(scope),
      ),
    ).toEqual([]);
  });
});
