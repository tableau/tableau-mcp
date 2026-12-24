---
sidebar_position: 5
---

# Refine Worksheet

{/* availability */}
<span className="toolAvailability">Available September 2026 and later.</span>
{/* /availability */}

Applies one bounded, validated refinement to an existing worksheet without hand-editing whole-workbook XML. It reads the worksheet once, computes the smallest change needed, validates and applies it once, then re-reads the worksheet to confirm the change landed. The `operation` argument selects which refinement to make:

- `topN` — apply a Top/Bottom-N filter to the worksheet.
- `sortDirection` — flip the direction of the worksheet's existing sort.
- `sortByField` — sort a categorical axis by a measure.
- `markType` — change the worksheet's mark type.
- `roundBar` — rebuild the worksheet as subtle rounded bars (_available November 2026 and later_).
- `roundStackedBar` — rebuild the worksheet as subtle rounded stacked bars.

If the request falls outside what this tool supports, it refuses with a precise reason and hands back to the full authoring path (`get-xml` + `apply-worksheet`); it never retries and never applies twice.

:::warning[Destructive]
This tool mutates the named worksheet in the active workbook. It is not read-only and is not idempotent.
:::

## APIs called

This tool acts on the workbook open in the local %product_name% instance, communicating with %product_name% directly rather than calling the Tableau Cloud or Server REST API. Under the hood these are calls to the local **%product_name% %ecapi_name%** — a REST API the running %product_name% instance serves at `http://127.0.0.1:<port>/v<x>`, where `<x>` is the latest API version. These loopback calls carry **no OAuth scopes**; each is authorized by the running %product_name% instance's **per-session bearer token** over the loopback interface. All `operation` variants use the same read → validate → apply → confirm sequence below.

- Reads the target worksheet's XML once. Requires a workbook to be open in the target session, and the given name must resolve to exactly one worksheet.
  - `GET /v<x>/workbook/worksheets` — list worksheets to resolve the name to an id. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/listWorksheets)
  - `GET /v<x>/workbook/worksheets/{id}/document` — read that worksheet's XML. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/getWorksheetDocument)
- Validates the planned change before anything is sent to %product_name% — validated in-process (not an API call). An error-severity issue is a refusal; nothing is applied.
- Applies the change once to that worksheet only.
  - `POST /v<x>/workbook/worksheets/{id}/document` (`Content-Type: application/xml`) — replace that worksheet with the refined document. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/applyWorksheetDocument)
- `roundBar` and `roundStackedBar` also read the data behind the bars, before and after the apply, to build and check the rounded geometry.
  - `GET /v<x>/workbook/worksheets/{id}/summaryData` — read the worksheet's summary data. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/getWorksheetSummaryData)
  - `GET /v<x>/workbook/worksheets/{id}/logicalTables` — list the worksheet's logical tables. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/listWorksheetLogicalTables)
  - `GET /v<x>/workbook/worksheets/{id}/logicalTables/{logicalTableId}/data` — read the logical table's underlying data. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/getWorksheetUnderlyingData)
  - `GET /v<x>/workbook/document` — read the open workbook document. [API reference](ext://eca/reference/index.html#tag/Workbook/operation/getWorkbookDocument)
- Re-reads the worksheet up to 8 times, 250 ms apart, to confirm the change actually took effect.
  - `GET /v<x>/workbook/worksheets` — re-resolve the worksheet id. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/listWorksheets)
  - `GET /v<x>/workbook/worksheets/{id}/document` — re-read the worksheet to confirm. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/getWorksheetDocument)

## Required arguments

### `worksheetId`

Id of the worksheet to refine, as listed by `get-sheets`. Must resolve to exactly one worksheet in the open workbook; a worksheet name is still matched when no id matches.

#### Example

```json
{ "worksheetId": "sheet-sales" }
```

:::note
A blank or whitespace-only id is refused with `worksheetId is required.`
:::

<hr />

### `operation`

The refinement type — an enum that selects which change is made and which additional argument is required. One of `topN`, `sortDirection`, `sortByField`, `markType`, `roundBar`, or `roundStackedBar`.

#### Example

`"topN"`

#### `topN` operation

Applies a Top/Bottom-N filter to the worksheet. Requires [`topN`](#topn); optionally set its `end` to filter from the bottom. Refuses (for example) when `n` is outside `1`–`50`.

#### `sortDirection` operation

Flips the direction of the worksheet's existing sort. Requires [`sortDirection`](#sortdirection). Refuses when there is no existing sort on the worksheet to flip.

#### `sortByField` operation

Sorts a categorical axis by a measure. Requires [`sortByField`](#sortbyfield); optionally set [`targetField`](#targetfield) (the axis) and [`direction`](#direction). When `targetField` is omitted, the axis is auto-detected only if the worksheet has exactly one categorical axis.

#### `markType` operation

Changes the worksheet's mark type. Requires [`markType`](#marktype).

#### `roundBar` operation

Rebuilds the worksheet as subtle rounded bars (_available November 2026 and later_). Requires [`preset`](#preset) `subtle`.

#### `roundStackedBar` operation

Rebuilds the worksheet as subtle rounded stacked bars. Requires [`preset`](#preset) `subtle`.

:::note
`markType is required when operation=markType.` `topN is required when operation=topN.`
:::

## Optional arguments

Each operation has a matching argument below (enforced by the tool, not the JSON schema). Arguments that belong to a different operation are ignored, except that `sortByField` uses `sortDirection.direction` when [`direction`](#direction) is omitted.

### `topN`

**Applies to the `topN` operation.** Top/Bottom N — an object describing the filter:

- `n` — number of members to keep. `Range: 1-50`.
- `end` — `"top"` or `"bottom"`. Optional; defaults to `top`.

#### Example

```json
{ "topN": { "n": 5, "end": "top" } }
```

<hr />

### `sortDirection`

**Applies to the `sortDirection` operation.** An object (numeric `desc` = largest first):

- `direction` — `"asc"` or `"desc"`, applied to the worksheet's existing sort.

#### Example

```json
{ "sortDirection": { "direction": "desc" } }
```

:::note
Omitting `sortDirection` when `operation` is `sortDirection` is refused with `sortDirection is required when operation=sortDirection.`
:::

<hr />

### `sortByField`

**Applies to the `sortByField` operation.** Measure to sort by.

#### Example

`"Sales"`

:::note
Omitting `sortByField` when `operation` is `sortByField` is refused with `sortByField is required when operation=sortByField.`
:::

<hr />

### `session`

%product_name% session; omit if only one %product_name% instance is connected.

#### Example

`"12345"`

<hr />

### `targetField`

Used only when `operation` is `sortByField`: the axis to sort. Omit to auto-detect the categorical axis when the worksheet has exactly one.

#### Example

`"Region"`

<hr />

### `direction`

Used only when `operation` is `sortByField`: `"asc"` or `"desc"`. Defaults to `asc`; for numeric fields `desc` is largest first.

#### Example

`"desc"`

<hr />

### `markType`

**Applies to the `markType` operation.** The mark type to set. One of `automatic`, `bar`, `line`, `area`, `square`, `circle`, `shape`, `text`, `pie`, `ganttBar`, or `polygon`.

:::note
`markType` is required when `operation` is `markType`.
:::

#### Example

`"bar"`

<hr />

### `preset`

**Applies to `roundBar` and `roundStackedBar`.** The rounded-bar style. The only value is `subtle`.

:::note
`roundBar` and `roundStackedBar` require `preset` `subtle`; any other value (or omitting it) is refused and no worksheet change is sent.
:::

#### Example

`"subtle"`

## Notes and caveats

- **Refusals are not errors.** When the request is something this tool can't do (for example, no existing sort to flip, no single categorical axis to auto-detect, or the change fails validation), the tool returns `refined: false` with a precise `reason` and applies nothing.
- **No retry.** The change is applied at most once; if it is not confirmed within the re-read attempts, the tool returns an error with `applied: true` and `retrySafe: false`.
- **Direction mismatch is reported precisely.** For `sortByField`, if the sort is applied but %product_name% uses a different direction than requested, the tool returns an error with a direction-mismatch reason rather than reporting success.

## Example results

### Refined (`operation: "topN"`)

```json
{
  "refined": true,
  "applied": true,
  "retrySafe": false,
  "operation": "topN",
  "worksheetId": "sheet-sales",
  "worksheetName": "Sales by Region",
  "message": "Applied topN to worksheet \"Sales by Region\" and confirmed the Top-N filter (function=\"end\") on [Region] on readback.",
  "verification": { "ok": true, "status": "passed" }
}
```

### Refused (unsupported request)

```json
{
  "refined": false,
  "operation": "sortDirection",
  "worksheetId": "sheet-sales",
  "worksheetName": "Sales by Region",
  "reason": "no existing sort on the worksheet to flip. ..."
}
```

## Related

- [`sort-worksheet`](sort-worksheet.md) — applies or clears a native field sort without opening the sort dialog.
- `get-xml` — read worksheet structure.
- [`apply-worksheet`](apply-worksheet.md) — apply an edited cached worksheet file for edits outside the refine envelope.
