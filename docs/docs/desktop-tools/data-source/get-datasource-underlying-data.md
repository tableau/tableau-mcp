---
sidebar_position: 19
---

# Get Datasource Underlying Data

{/* availability _/} <span className="toolAvailability">Available November 2026 and later.</span>
{/_ /availability */}

Read raw rows from a datasource's logical table, independent of any worksheet. truncated: true means
more rows exist; null means unknown.

## APIs called

Talks to the open %product_name% workbook through the External Client API.

- Read raw rows from a datasource's logical table, independent of any worksheet. truncated: true
  means more rows exist; null means unknown.

## Required arguments

### `datasourceName`

Datasource name/id.

:::note A name or id that matches more than one datasource is refused because that datasource
matched multiple datasources. Specify one id: each match is its caption, or its name when it has no
caption, and its inventory id. A value that matches nothing is refused because that datasource was
not found. Available datasources: the same caption-or-name and inventory id list.

- `Datasource "<name>" matched multiple datasources. Specify one id: <caption (id), ...>`
- `Datasource "<name>" was not found. Available datasources: <caption (id), ...>` :::

### `logicalTable`

A logical table caption or id from the datasource's logical tables.

## Optional arguments

### `session`

Session ID; optional if pinned or unique.

### `maxRows`

Maximum number of rows to return. A positive integer. Defaults to `200`. The tool limits the result
to at most `1000` rows and requests one extra row to detect truncation.

### `columns`

Source column names to restrict the columns (e.g. "Region").

## Result

`maxRows` is the limit applied to the result. When `truncated` is `true`, more rows exist. A value
of `null` means Desktop returned columns but could not count rows from the first column. A value of
`false` assumes the default Desktop row limit. A lower server limit can silently cut rows.
