---
sidebar_position: 3
---

# Activity logging

Starting in December 2026, when a user works with Tableau through an AI assistant on hosted Tableau MCP, each tool call can be written as one audit event. The event is attributed to the user who made the call and sent to the Tableau Cloud [Activity Log](https://help.tableau.com/current/online/en-us/activity_log_overview.htm).

Recording does not change the result of a tool call. If logging fails, the tool call still succeeds. 

For field details, see the **[Activity Log site event type reference](https://help.tableau.com/current/online/en-us/activity_log_schema.htm)**.


## What is recorded

Hosted Tableau MCP records tool calls that run on the common tool path.

These calls are not recorded:

- A call that fails before a tool runs, for example during registration or a scope check.
- A call whose site or user could not be determined.

Only `mcp_tool_call` is recorded. Session events and settings changes are not.

## How an event is delivered

The hosted service writes each event on the Tableau Cloud pod. A log shipper on the pod forwards the event into the Activity Log pipeline, which stores it with the site's other Activity Log events.

This happens only when activity logging is turned on for that pod.

## Limits and Reliability

Delivery is best effort. Do not treat the log as a complete record of every tool call.

- Events are buffered and written about once a second. An event can be dropped if the buffer exceeds 8MB or a single line is larger than 15K. 
- The event buffer holds 10,000 in-progress events. Any new events after the first 9,000 are not recorded until the buffer drops below that number.
- A request that is stopped before it finishes, for example because the pod restarts, writes no event. 
- Calls that fail before a tool-call executes or where the user cannot be determined are not recorded.
- The shipper's queue is fixed in size. When the queue is full, new events are discarded.
- Events still in the buffer are flushed when the service shuts down.

## Where to look

- [Activity Log overview](https://help.tableau.com/current/online/en-us/activity_log_overview.htm)
- [Site event reference](https://help.tableau.com/current/online/en-us/activity_log_schema.htm), the reference for site Activity Log event types
- [Tenant event reference](https://help.tableau.com/current/online/en-us/activity_log_tenant_schema.htm)
- [Set up Activity Log with Amazon S3](https://help.tableau.com/current/online/en-us/activity_log_setup.htm)
- [Tableau Cloud Manager REST API](https://help.tableau.com/current/api/cloud-manager/en-us/docs/platform_data.html), for reading Activity Log data
