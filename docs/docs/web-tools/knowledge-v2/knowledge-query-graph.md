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

_Where_. The condition every returned asset meets. Leave out for every asset. At most 20 conditions
in all, nested at most 6 levels.

### `sort`

_list of SortField_. Optional, most important key first; assets without the property come last. Text
sorts by code point, so upper case comes before lower case. Example:
`[{"field": "updated_at", "order": "desc"}]`.

### `limit`

_integer_. Rows per page, at most 200. Default: `50`.

### `offset`

_integer_. Rows to skip: 0 for the first page, then the previous next_offset. While has_more is true
the list is not complete; when it is false, the rows read are the whole list. Default: `0`.

### `properties`

_list of string_. Properties to return for each asset. Leave out for all except long text such as
description and formula: when the question needs one, name it here in the same call rather than
reading each asset again.

### `count`

_boolean_. True: only how many match (total), no rows; stops at 10,000 (total_capped), group_by
node_type is exact. Default: `false`.

### `group_by`

_one of `node_type`, `name`, `connector_type`, `project_path`, `owner`, `owner_email`,
`usage.hits_total`, `usage.hits_2w`, `usage.hits_1m`, `usage.hits_3m`, `usage.hits_12m`,
`is_extract`, `database_type`, `certified`, `certifier_name`, `column_count`, `caption`, `role`,
`datatype`, `field_type`, `hidden`, `default_aggregation`, `semantic_type`, `is_nullable`, `origin`,
`sheet_count`, `viz_type`, `min_width`, `min_height`, `max_width`, `max_height`, `table_count`,
`is_global`, `kind`, `updated_by`, `filename`_. No rows: each value with its count, biggest first;
null: no value or other kind. Set node_type in where; each type needs it.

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

`limit` defaults to 50 and is capped at 200. `where` holds at most 20 conditions, nested at most 6
levels deep.

## Tool description

The text the model reads when it decides to call this tool:

```text
Find assets in a knowledge graph by their stored properties, by how they connect to other assets, and by meaning, in ONE call: exact lists and filters ("dashboards updated this month", "workbooks owned by Boris"), relationships ("workbooks that have a dashboard", "what uses this data source") and topics ("fields about revenue", with similar_to).
Use it before you answer a business question or pick a data source, even when a view or data source title matches the question: it shows which sources are certified, which carry quality warnings and which workbooks use each.

- Name the asset types in where as node_type whenever you can: the properties you may use depend on them.
- where holds only conditions. properties, sort, limit, offset, count and group_by go at the top level, next to where, never inside where or a relationship.
- properties sets the fields returned for the matching assets only. To get the details of a related asset, query that asset in its own call.
- Operators: eq and ne match text exactly (case-sensitive); contains ignores case; in and not_in take a list; gt, gte, lt and lte compare numbers and dates; is_null and is_not_null take true, and blank text is not null; on a list property, eq and has_all need every item, has_any one of them, and contains matches an item.
- A relationship (has_child, has_parent, has_upstream, has_downstream, joins) puts the conditions of the related asset inside where, for example {"has_parent": {"where": {"node_type": {"eq": "WORKBOOK"}}}}. max_hops is optional (4 when left out).
- For a relationship question ("sheets that use this field"), put the related asset's conditions in one call, not one asset at a time. When it returns no rows for an asset you already found, check that asset's links with knowledge-get-lineage before you say nothing uses or holds it.
- has_upstream and has_downstream follow the whole lineage (up to max_hops), so name only the far asset: do not spell out each path with or.
- For an exact condition (an owner, a project, certified, a date, a name), filter on that property, not similar_to: the rows are then every asset that meets it. For a name the user typed, use contains unless they gave the exact full name.
- Use only the properties of the named node types: when none of them has the property the question needs (for example FIELD has no updated_at), the graph cannot answer it.
- usage.hits_2w, usage.hits_1m, usage.hits_3m, usage.hits_12m and usage.hits_total are view counts of workbooks, views (sheets, dashboards) and data sources: sort by one for "most viewed", or compare it for "not viewed" (eq 0). An asset with no usage property has no count yet: it is not zero. To show the counts, add the usage keys you need, such as usage.hits_2w, to properties.
- A date alone covers its whole day (UTC). {"hidden": {"eq": false}} also matches an asset that stores no hidden flag.
- For "the closest matches", set k in similar_to to 10 to 20. A similar_to match is a best match, not the complete set.
- similar_to does not reach business rules. With node_type SEMANTIC_CONTEXT and SEMANTIC_CONTEXT_EXTERNAL (use both, and leave is_global out unless the user asks for one scope), it lists, counts and filters them by name, is_global or updated_at, without their rule text: to read the rule text, use knowledge-list-business-preferences.
- While has_more is true the list is not complete: before you group, compare or count the rows, call again with the same request and offset set to next_offset. When offset_capped is true there is no next_offset: stop paging and narrow the request with a condition.
- count and group_by return the number (total) and the groups instead of rows: read those, not nodes. Use one of them, not both: group_by also returns total. With either, limit, offset, sort and properties are ignored.
- For "how many", use count or group_by rather than paging through rows.
- When a list comes with total, that is how many rows it has: say that number, never count the rows yourself.
- No rows means none that the user can see: never say none exist.
- A request the graph cannot run comes back as an error that names the problem: fix the request and call again.
```

{/* /tool-details */}
