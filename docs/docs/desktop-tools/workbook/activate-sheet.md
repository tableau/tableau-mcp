---
sidebar_position: 2
---

# Activate Sheet

{/* availability */}
<span className="toolAvailability">Available September 2026 and later.</span>
{/* /availability */}

Activates an existing worksheet, dashboard, or storyboard in the open %product_name% workbook, bringing it to the foreground so it becomes the active sheet (_available September 2026 and later_ for storyboards and for matching by id). The target is matched by its stable id against a fresh read of the live workbook before any navigation is issued, so an id that no longer exists is refused rather than acted on.

## APIs called

This tool acts on the workbook open in the running %product_name% instance, not the Tableau Cloud or Server REST API. Under the hood these are calls to the local **%product_name% %ecapi_name%** — a REST API the running %product_name% instance serves at `http://127.0.0.1:<port>/v<x>`, where `<x>` is the latest API version. These calls carry no OAuth scopes; each is authorized instead by the running instance's **per-session bearer token over the loopback interface**, so only a caller on the same machine that holds the session's token can issue them.

- Reads the current worksheets, dashboards, and storyboards in the open workbook so the requested id can be resolved. Requires a connected %product_name% session with an open workbook; authorized by that session's loopback bearer token.
  - `GET /v<x>/workbook/worksheets` — list the worksheets in the open workbook. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/listWorksheets)
  - `GET /v<x>/workbook/dashboards` — list the dashboards in the open workbook. [API reference](ext://eca/reference/index.html#tag/Dashboards/operation/listDashboards)
  - `GET /v<x>/workbook/storyboards` — list the storyboards in the open workbook. [API reference](ext://eca/reference/index.html#tag/Storyboards/operation/listStoryboards)
- Confirms the requested value against that combined list, matching an exact id first and otherwise a unique exact name. Validated in-process (not an API call).
- Asks %product_name% to focus the resolved sheet. Issued only after the match succeeds — if the sheet is absent from the fresh read, no navigation is sent. The request settles asynchronously, so the tool reports that focus was requested rather than that the sheet has already repainted.
  - `POST /v<x>/workbook:goToSheet` — request focus on the resolved sheet by id. [API reference](ext://eca/reference/index.html#tag/Workbook/operation/goToSheet)

## Required arguments

### `sheetId`
The stable id of the worksheet, dashboard, or storyboard to make active (_available September 2026 and later_ for storyboards and for matching by id). The value must match a sheet present in the current workbook read. An exact id match wins; otherwise a unique, exact, case-sensitive name match is used. A name shared by more than one sheet is refused with the matching sheets and their ids. A value that matches nothing is refused, and the response lists the available sheets with their ids so you can retry with a valid id.

#### Example

```json
{ "sheetId": "sheet-sales" }
```

## Optional arguments

### `session`
Identifier of the target %product_name% session. When omitted, the session is resolved automatically (for example, when exactly one %product_name% instance is connected).

#### Example

`"12345"`

## Notes and caveats

- **Exact, case-sensitive matching.** `"beta"` does not match a sheet named `"Beta"`. Matching covers worksheets, dashboards, and storyboards.
- **Not read-only, but idempotent.** The tool changes which sheet is active, so it is not a read-only operation; however, requesting focus on a sheet that is already active is safe to repeat.
- **`focusRequested` is the outcome, not a confirmed repaint.** The go-to-sheet call settles asynchronously, so a successful result means %product_name% was asked to focus that sheet. The result's `sheetId` is the resolved sheet id and `sheetName` is its display name.

## Example results

### Focus requested (sheet found)

```json
{
  "focusRequested": true,
  "sheetId": "sheet-beta",
  "sheetName": "Beta",
  "message": "Requested focus on sheet \"Beta\".",
  "availableSheets": [
    { "id": "sheet-alpha", "name": "Alpha" },
    { "id": "sheet-beta", "name": "Beta" }
  ]
}
```

### Sheet not found

When the requested id is not present in the fresh workbook read, the tool reports an error and returns the available sheets, with their ids, as structured content:

```json
{
  "availableSheets": [
    { "id": "sheet-revenue", "name": "Revenue \"Q1\"" },
    { "id": "sheet-profit", "name": "Profit, YoY" }
  ]
}
```

## Related

- `get-sheets` — lists every sheet in the open workbook, including stable ids, so you can pick a valid target.
- `get-xml` — reads the structure of the open workbook, including which sheet is currently active.
