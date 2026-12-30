---
sidebar_position: 9
---

# Delete Business Preference

{/* availability _/} <span className="toolAvailability">Preview. Available when
`KNOWLEDGE_TOOLS_V2_ENABLED` is set to `true`.</span> {/_ /availability */}

Lets agents delete saved business preferences. A deleted preference cannot be restored.

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Tableau Knowledge

## Required arguments

### `graph_id`

_string_. The id of the graph.

### `ids`

_list of string_. The `semctx:` ids of the business preferences to delete.

## Optional arguments

None.

{/* tool-details */}

## What it does to your data

Deletes from the graph. The agent shows which preferences it will delete and deletes only after the
user confirms. To block all writes, list manage-knowledge-context in EXCLUDE_TOOLS.

## Turn it on or off

List `knowledge-delete-business-preference`, or its group `manage-knowledge-context`, in
[`INCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#include_tools) or
[`EXCLUDE_TOOLS`](../../configuration/mcp-config/env-vars.md#exclude_tools). The group name is the
name of the v1 tool it replaces, so lists written for v1 keep working.

## Who sees what

Results hold only the assets and business preferences the signed-in user can see in Tableau.

## Tool description

The text the model reads when it decides to call this tool:

```text
Delete saved business preferences by their `semctx:` id. This deletes from the graph and cannot be undone: show the user which preferences will be deleted and call this only after they say yes in a later message, even when they asked for it.
```

{/* /tool-details */}
