---
sidebar_position: 4
---

# Get Asset Details

{/* availability _/} <span className="toolAvailability">Preview. Available when
`KNOWLEDGE_TOOLS_V2_ENABLED` is set to `true`.</span> {/_ /availability */}

Lets agents get the full details of one asset: its properties, the business preferences attached to
it, and the assets directly connected to it.

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Tableau Knowledge

## Required arguments

### `graph_id`

_string_. The id of the graph.

### `node_id`

_string_. The `id` of a node from an earlier search or list result. A name, a number, a graph id or
a Tableau id is not a node id: search for the node first.

## Optional arguments

### `include_children`

_boolean_. Set false to skip the connected nodes when only the node's own fields are needed.
Default: `true`.

{/* tool-details */}

## What it does to your data

Reads asset metadata in the graph. Changes nothing.

## Turn it on or off

List `knowledge-get-asset`, or its group `query-knowledge-context`, in
[`INCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#include_tools) or
[`EXCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#exclude_tools). The group name is the
name of the v1 tool it replaces, so lists written for v1 keep working.

## Who sees what

Results hold only the assets and business preferences the signed-in user can see in Tableau.

## Tool description

The text the model reads when it decides to call this tool:

```text
Get ONE node by its exact id with its full detail: its properties, the business preferences on it and its directly connected nodes.
```

{/* /tool-details */}
