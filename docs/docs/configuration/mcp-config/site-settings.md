---
sidebar_position: 6
---

# Site Settings

Tableau MCP supports configuration on a per-site basis via [REST API](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_tableau_mcp.htm). When a Tableau MCP user is authenticated to a given site, the site's configuration is fetched and applied to their session such that each setting will override any current value set by the Tableau MCP server.

## Enabling Site Settings

Site settings are enabled by default, and are only available in Tableau versions 2026.2 or higher.

### `ENABLE_MCP_SITE_SETTINGS`

When `true`, the Tableau MCP server will fetch and apply site settings overrides for any user session.

- Default: `true`
- When `false`, the Tableau MCP server will not fetch or apply site settings overrides.

<hr />

### `MCP_SITE_SETTINGS_CHECK_INTERVAL_IN_MINUTES`

Rather than fetching site settings with every request, the MCP server will cache the settings and only refresh them after the interval specified by this environment variable.

- Default: `10` minutes
- Must be a positive number between `1` and `1440` (1 day).

## Configuring Site Settings

Only site and server administrators are able to configure Tableau MCP site settings.
Not every Tableau MCP configuration variable is overridable with site settings, only the ones listed as [Site Overridable Variables](#site-overridable-variables).

When creating or updating site settings via REST API:
- To use a variable's default value or clear limits and bounds set by the Tableau MCP server, you can provide an empty string as the override value.
- To remove an override variable from the list of site settings and restore its value back to what is set by the Tableau MCP server,
  you can `POST` the current list of site settings minus the variable you want to remove or include the variable in a `PUT` request with a null value or omit the value property entirely.

:::warning

When configuring site settings, make sure to validate your overrides have been applied successfully.
Tableau MCP will ignore any overrides if it does not recognize the variable being overridden, or if the override value is invalid.

You might not see changes take immediate effect due to caching, see [`MCP_SITE_SETTINGS_CHECK_INTERVAL_IN_MINUTES`](#mcp_site_settings_check_interval_in_minutes).

:::

## Site Overridable Variables

- ### [`ALLOWED_REQUEST_OVERRIDES`](request-overrides.md#allowed_request_overrides)
- ### [`DISABLE_METADATA_API_REQUESTS`](env-vars.md#disable_metadata_api_requests)
- ### [`DISABLE_QUERY_DATASOURCE_VALIDATION_REQUESTS`](env-vars.md#disable_query_datasource_validation_requests)
- ### [`EXCLUDE_TOOLS`](env-vars.md#exclude_tools)
- ### [`INCLUDE_DATASOURCE_IDS`](tool-scoping.md#include_datasource_ids)
- ### [`INCLUDE_PROJECT_IDS`](tool-scoping.md#include_project_ids)
- ### [`INCLUDE_TOOLS`](env-vars.md#include_tools)
- ### [`INCLUDE_TAGS`](tool-scoping.md#include_tags)
- ### [`INCLUDE_VIEW_IDS`](tool-scoping.md#include_view_ids)
- ### [`INCLUDE_WORKBOOK_IDS`](tool-scoping.md#include_workbook_ids)
- ### [`MAX_RESULT_LIMIT`](env-vars.md#max_result_limit)
- ### [`MAX_RESULT_LIMITS`](env-vars.md#max_result_limits)
- ### [`PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED`](env-vars.md#publish_embed_published_datasource_credentials_enabled)

  The site setting can only opt a site in: it has an effect only when the MCP server operator also
  sets this environment variable to `true`. A request override can never set it.

- ### [`STALE_CONTENT_MAX_ROWS`](env-vars.md#stale_content_max_rows)
- ### [`STALE_CONTENT_MIN_AGE_DAYS`](env-vars.md#stale_content_min_age_days)
