---
sidebar_position: 6
---

# Find Duplicate and Conflicting Calculations

{/* availability _/} <span className="toolAvailability">Preview. Available when
`KNOWLEDGE_TOOLS_V2_ENABLED` is set to `true`.</span> {/_ /availability */}

Lets agents find calculated fields that are defined more than once, or that share a name but use
different formulas, across the graph. Results are candidates for review, not confirmed problems. It
checks calculated fields only; other asset types, such as dimensions and business preferences, are
planned.

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Tableau Knowledge

## Required arguments

### `graph_id`

_string_. The id of the graph.

## Optional arguments

### `limit`

_integer_. The most groups to return. Leave it out for each check's own default.

{/* tool-details */}

## What it does to your data

Reads calculated fields and their formulas. Changes nothing.

## Turn it on or off

List `knowledge-find-duplicate-calculations`, or its group `query-knowledge-context`, in
[`INCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#include_tools) or
[`EXCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#exclude_tools). The group name is the
name of the v1 tool it replaces, so lists written for v1 keep working.

## Who sees what

Results hold only the assets and business preferences the signed-in user can see in Tableau.

## Limits

Returns the top 20 groups by default, at most 50. Each analysis stops after 7 seconds, 20,000 fields
or 8 million formula characters; a result cut short says so (`resource_limited`).

## Tool description

The text the model reads when it decides to call this tool:

```text
Find candidate duplicate or conflicting calculated fields across the WHOLE graph: the same formula under other names, the same name with different formulas, or near-identical formulas. Results are ranked CANDIDATES, not confirmed duplicates: present the issues first and report coverage once. A group's uncertain_signals can name more fields that may belong to it: list them too, marked as possible. It checks calculated fields only: for other asset types, list them with knowledge-query-graph and compare their names and descriptions.
```

{/* /tool-details */}
