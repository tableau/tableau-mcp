---
sidebar_position: 7
---

# Analyze Flow Datasource Schedules

Investigates published Tableau data sources that are reused across multiple Tableau Prep flows to detect repeated updates, overlapping refresh schedules, and cross-flow timing skew that can cause numeric discrepancies between flows.

## When to use

- Investigate why numbers differ across Tableau Prep flows that consume the same published data source.
- Discover which published data sources on a site are consumed by multiple Prep flows and refreshed by multiple schedules or upstream flows.
- Check whether upstream writer flows and downstream consumer flows are coordinated inside a Prep Linked Task or running on independent schedules that straddle an intermediate refresh.

## APIs called

Talks to Tableau Cloud or Tableau Server:

- **Metadata API (`publishedDatasourcesConnection`)** — retrieves upstream writer Prep flows and downstream consumer Prep flows (`tableau:content:read`).
- **Get Flow Run Tasks (`GET /sites/:siteId/tasks/runFlow`)** — retrieves standalone Prep flow schedules (`tableau:flow_tasks:read`).
- **Get Linked Tasks (`GET /sites/:siteId/tasks/linked`, optional, REST API 3.15+)** — retrieves Prep Linked Task schedules and step order (`tableau:linked_tasks:read`).
- **List Extract Refresh Tasks (`GET /sites/:siteId/tasks/extractRefreshes`, optional)** — retrieves extract refresh schedules targeting the published data source (`tableau:tasks:read`).
- **Get Flow Runs (`GET /sites/:siteId/flows/runs`, optional, REST API 3.10+)** — retrieves recent execution history for related flows (`tableau:flow_runs:read`).

Optional signals run in isolated sessions. When a scope, Data Management license, REST API version, or permission is unavailable, the tool degrades gracefully and records the omission in `mcp.coverage` and `mcp.gaps`.

## Optional arguments

- `datasourceLuid` — LUID of a single published data source to investigate. Omit to run a site-wide scan for shared published data sources.
- `minDownstreamFlows` — Minimum downstream Prep flow count for site-wide scans (default: `2`, range `1–100`). Ignored when `datasourceLuid` is provided.
- `limit` — Maximum shared data sources returned in a site-wide scan (default: `10`, range `1–50`). Ignored when `datasourceLuid` is provided.
- `includeExtractRefreshes` — Include extract refresh schedules for the data source (default: `true`).
- `includeLinkedTasks` — Include Prep Linked Task schedules (default: `true`).
- `includeRecentRuns` — Include recent flow run history for observed interleaving/overlap checks (default: `true`).
- `lookbackHours` — Run history window in hours (default: `168`, range `1–720`).
- `runLimitPerFlow` — Maximum recent runs fetched per related flow (default: `20`, range `1–50`).

## Findings reported

| Finding code | Basis | Meaning |
| --- | --- | --- |
| `MULTIPLE_WRITER_FLOWS` | Mixed | Multiple upstream Prep flows feed the same published data source. |
| `MULTIPLE_ACTIVE_REFRESH_SCHEDULES` | Scheduled | Two or more active schedules (flow tasks, linked tasks, or extract refreshes) can refresh the data source. |
| `HIGH_FREQUENCY_MULTI_REFRESH` | Scheduled | Shared data source refreshes 2+ times/day across active schedules. |
| `CONSUMER_SCHEDULES_SPLIT_ACROSS_REFRESH` | Scheduled | Downstream consumer flows are scheduled both before and after an intermediate refresh occurrence in the same 24-hour cycle. |
| `REFRESH_CONSUMER_WINDOW_OVERLAP` | Scheduled | A consumer flow starts simultaneously with or within the writer refresh buffer without Linked Task serialization. |
| `UNCOORDINATED_FLOW_CHAIN` | Scheduled | Active upstream writer and downstream consumer schedules are not serialized inside a Prep Linked Task. |
| `OBSERVED_INTERLEAVED_REFRESH_AND_CONSUMERS` | Observed runs | A recent successful writer run completed between runs of different downstream consumer flows. |
| `OBSERVED_CONCURRENT_WRITER_AND_CONSUMER` | Observed runs | Recent writer/consumer or writer/writer execution windows overlapped. |
| `OBSERVED_MULTIPLE_WRITER_RUNS_IN_WINDOW` | Observed runs | Repeated successful writer refreshes occurred in the lookback window. |
| `WRITER_FAILURES_AFFECTING_SHARED_DATASOURCE` | Mixed | Upstream refresh tasks or runs failed, risking stale reads by downstream flows. |

## Visibility and limitations

- **Non-admin callers** only see flow run tasks for flows they own and flow runs for flows they have Execute permission on. Flows without visible tasks are labeled `unscheduled_or_hidden`, never "unscheduled".
- **Partial coverage does not prove consistency:** when optional signals are unavailable or flows have `unscheduled_or_hidden` schedules, `riskLevel` is reported as `unknown` rather than `low` if no findings are detected.
- **Metadata API requirement:** requires Metadata API access (`DISABLE_METADATA_API_REQUESTS` must not be `true`).
- **Bounded contexts:** honors `INCLUDE_DATASOURCE_IDS`, `INCLUDE_PROJECT_IDS`, and `INCLUDE_TAGS`, failing closed when flow membership cannot be verified.
