---
sidebar_position: 2
---

# Query Assets

{/* availability _/} <span className="toolAvailability">Preview. Available when
`KNOWLEDGE_TOOLS_V2_ENABLED` is set to `true`.</span> {/_ /availability */}

Lets agents search the site's Knowledge graph for data sources, workbooks, sheets, fields and
tables: by properties (owner, project, certified, updated date, view counts), by how assets connect,
and by topic. Agents use it to pick a trusted data source and to list or count assets.

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Tableau Knowledge

## Required arguments

### `graph_id`

_string_. The id of the graph.

## Optional arguments

### `where`

_object_. The conditions every returned asset meets: its properties, how it connects to other
assets, or its topic. Leave it out to get every asset.

### `sort`

_list_. The properties to sort by, most important first. Example:
`[{"field": "updated_at", "order": "desc"}]`.

### `limit`

_integer_. Rows per page.

### `offset`

_integer_. Rows to skip, for the next page. The result says when there are more rows.

### `properties`

_list of string_. The properties to return for each asset. Leave it out for the usual set.

### `count`

_boolean_. True: return only how many assets match, no rows. Default: `false`.

### `group_by`

_string_. A property to group by: each value with how many assets have it, and no rows.

{/* tool-details */}

## What it does to your data

Reads asset metadata in the graph. Changes nothing.

## Turn it on or off

List `knowledge-query-graph`, or its group `query-knowledge-context`, in
[`INCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#include_tools) or
[`EXCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#exclude_tools). The group name is the
name of the v1 tool it replaces, so lists written for v1 keep working.

## Who sees what

Results hold only the assets and business preferences the signed-in user can see in Tableau.

## Limits

Results come in pages: 50 rows by default, up to 200 per page. Very large or deeply nested
conditions are refused with an error that names the problem.

{/* /tool-details */}
