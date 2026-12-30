---
sidebar_position: 0
---

# Move from the v1 Knowledge Tools

The nine v2 Tableau Knowledge tools replace the three v1 Knowledge tools. Each v2 tool does one job,
so agents pick the right tool more reliably and you can turn each job on or off.

## What changes

| v1 tool                                                                                              | v2 tools                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Inspect Knowledge Context](../knowledge/inspect-knowledge-context.md) (`inspect-knowledge-context`) | [List Graphs](./knowledge-list-graphs.md) (`knowledge-list-graphs`), [List Business Preferences](./knowledge-list-business-preferences.md) (`knowledge-list-business-preferences`)                                                                                                                                                                                 |
| [Query Knowledge Context](../knowledge/query-knowledge-context.md) (`query-knowledge-context`)       | [Query Assets](./knowledge-query-graph.md) (`knowledge-query-graph`), [Get Asset Details](./knowledge-get-asset.md) (`knowledge-get-asset`), [Trace Lineage and Impact](./knowledge-get-lineage.md) (`knowledge-get-lineage`), [Find Duplicate and Conflicting Calculations](./knowledge-find-duplicate-calculations.md) (`knowledge-find-duplicate-calculations`) |
| [Manage Knowledge Context](../knowledge/manage-knowledge-context.md) (`manage-knowledge-context`)    | [Create Business Preference](./knowledge-create-business-preference.md) (`knowledge-create-business-preference`), [Update Business Preference](./knowledge-update-business-preference.md) (`knowledge-update-business-preference`), [Delete Business Preference](./knowledge-delete-business-preference.md) (`knowledge-delete-business-preference`)               |

A v2 tool is offered only when its v1 tool is turned on, so
[`KNOWLEDGE_TOOLS_ENABLED`](../../configuration/mcp-config/env-vars.md#knowledge_tools_enabled) and
[`KNOWLEDGE_WRITE_TOOLS_ENABLED`](../../configuration/mcp-config/env-vars.md#knowledge_write_tools_enabled)
still apply.

## Turn on the v2 tools

**Self-hosted Tableau MCP:** `KNOWLEDGE_TOOLS_V2_ENABLED` is off by default. Upgrade Tableau MCP,
set `KNOWLEDGE_TOOLS_V2_ENABLED=true`, and restart the server. To keep the v1 tools, set it to
`false`. The v1 tools will be removed in a later release.

**Tableau Cloud:** when the v2 tools are available on your site, they follow your current Knowledge
tool settings.

## `INCLUDE_TOOLS` and `EXCLUDE_TOOLS`

Each v1 tool name is now a group name for its v2 tools, so lists written for v1 keep working. For
example, `EXCLUDE_TOOLS=manage-knowledge-context` still blocks all three write tools. You can also
list v2 tools one by one, such as `INCLUDE_TOOLS=knowledge-query-graph`.

If Tableau Knowledge can't be reached, that request uses the v1 tools instead. A v1 tool is shown
only when your lists allow all of its v2 tools. With `INCLUDE_TOOLS=knowledge-query-graph`, Query
Knowledge Context stays hidden, so the fallback never gives an agent more than your lists allow.

## Result limits

[`MAX_RESULT_LIMIT`](../../configuration/mcp-config/env-vars.md#max_result_limit) and
[`MAX_RESULT_LIMITS`](../../configuration/mcp-config/env-vars.md#max_result_limits) apply to the v1
Knowledge tools.
