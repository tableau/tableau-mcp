/**
 * Each group is one Tableau API scope that grants every scope listed for it. Advertised in place of
 * those scopes when scope groupings are on, so the list clients request stays short. A group must
 * not list MCP scopes, `tableau:mcp_site_settings:read` or another group.
 */
export const GROUP_SCOPES: Readonly<Record<string, ReadonlyArray<string>>> = {};
