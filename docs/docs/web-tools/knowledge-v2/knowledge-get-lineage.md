---
sidebar_position: 5
---

# Trace Lineage and Impact

{/* availability _/} <span className="toolAvailability">Preview. Available when
`KNOWLEDGE_TOOLS_V2_ENABLED` is set to `true`.</span> {/_ /availability */}

Lets agents trace one asset up, down or both ways: up shows how the asset is built, down shows every
asset that depends on it and would be affected if it changes.

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Tableau Knowledge

## Required arguments

### `graph_id`

_string_. The id of the graph.

### `node_id`

_string_. The `id` of a node from an earlier search or list result. A name, a number, a graph id or
a Tableau id is not a node id: search for the node first.

### `direction`

_string_. `up`: how the asset is built and the sheets that use it. `down`: every asset that depends
on it ("what breaks if it changes"). `both`: the two.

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

Follows up to 10 links in each direction.

{/* /tool-details */}
