---
sidebar_position: 7
---

# Create Business Preference

{/* availability _/} <span className="toolAvailability">Preview. Available when
`KNOWLEDGE_TOOLS_V2_ENABLED` is set to `true`.</span> {/_ /availability */}

Lets agents save new business preferences on a graph, such as "revenue excludes refunds". Saved
preferences apply to every later answer on that graph, for every user.

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Tableau Knowledge

## Required arguments

### `business_preferences`

_list of objects_. The business preferences to save.

### `graph_id`

_string_. The id of the graph.

## Optional arguments

None.

{/* tool-details */}

## What it does to your data

Writes to the graph. The agent shows the exact wording and saves only after the user confirms. To
block all writes, list manage-knowledge-context in EXCLUDE_TOOLS.

## Turn it on or off

List `knowledge-create-business-preference`, or its group `manage-knowledge-context`, in
[`INCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#include_tools) or
[`EXCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#exclude_tools). The group name is the
name of the v1 tool it replaces, so lists written for v1 keep working.

## Who sees what

Results hold only the assets and business preferences the signed-in user can see in Tableau.

## Limits

Each preference's content is at most 1,000 characters.

{/* /tool-details */}
