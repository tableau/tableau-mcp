---
sidebar_position: 1
---

# List Graphs

{/* availability _/} <span className="toolAvailability">Preview. Available when
`KNOWLEDGE_TOOLS_V2_ENABLED` is set to `true`.</span> {/_ /availability */}

Lists the Tableau Knowledge graphs on the site. Agents call it first to get the graph id the other
Knowledge tools need.

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Tableau Knowledge

## Required arguments

None.

## Optional arguments

None.

{/* tool-details */}

## What it does to your data

Reads the list of graphs. Changes nothing.

## Turn it on or off

List `knowledge-list-graphs`, or its group `inspect-knowledge-context`, in
[`INCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#include_tools) or
[`EXCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#exclude_tools). The group name is the
name of the v1 tool it replaces, so lists written for v1 keep working.

## Who sees what

Results hold only the assets and business preferences the signed-in user can see in Tableau.

## Tool description

The text the model reads when it decides to call this tool:

```text
List the knowledge graphs of the user's site, each with its `id`.
```

{/* /tool-details */}
