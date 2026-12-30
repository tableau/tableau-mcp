---
sidebar_position: 5
---

# Trace Lineage and Impact

{/* availability _/} <span className="toolAvailability">Preview. Available when
`KNOWLEDGE_TOOLS_V2_ENABLED` is set to `true`.</span> {/_ /availability */}

Lets agents trace where an asset comes from and what depends on it: how a calculated field is built,
and which workbooks, sheets and fields would change if a table column, field or data source changes.

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Tableau Knowledge

## Required arguments

### `graph_id`

_string_. The id of the graph.

### `direction`

_string_. `up`: how the asset is built and the sheets that use it. `down`: every asset that depends
on it ("what breaks if it changes"). `both`: the two.

## Optional arguments

### `node_ids`

_list of string_. Nodes the change touches. Leave empty when you give table. The `id` of a node from
an earlier search or list result. A name, a number, a graph id or a Tableau id is not a node id:
search for the node first. Default: `[]`.

### `table`

_string_. A database table name: the tool finds the table in every data source that reads it.

### `column`

_string_. With table: a column name. The tool finds every field of that table with this name or
caption; when none matches it uses the whole table.

{/* tool-details */}

## What it does to your data

Reads lineage in the graph. Changes nothing.

## Turn it on or off

List `knowledge-get-lineage`, or its group `query-knowledge-context`, in
[`INCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#include_tools) or
[`EXCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#exclude_tools). The group name is the
name of the v1 tool it replaces, so lists written for v1 keep working.

## Who sees what

Results hold only the assets and business preferences the signed-in user can see in Tableau.

## Limits

Very large lineages are cut short, and the result says so.

{/* /tool-details */}
