---
sidebar_position: 25
---

# Get Datasource Aggregate

{/* availability */}
<span className="toolAvailability">Available December 2026 and later.</span>
{/* /availability */}

Aggregates one measure by one dimension over the whole data source in the workbook open in the connected %product_name% instance, without touching any worksheet. Use it to answer a data question when no existing worksheet already holds the answer. It works only on data sources under 10000 rows, only on base fields (not calculations, groups, bins or LODs), and only on text, number or boolean dimensions without aliases. It refuses, and returns no numbers, when the data source has filters, when the dimension has more than 50 groups, when the two fields are on different logical tables, when the read returns exactly 1000, 2000, 2500 or 5000 rows (a likely row limit, so the read may be cut short), or when the data returned does not match the two requested columns. This is a read-only operation that makes no changes to the workbook.

## APIs called

Talks to the open %product_name% workbook through the External Client API.

- Reads the datasource inventory to resolve the data source, then its document to resolve the fields and detect data source filters.
- Reads the datasource's logical tables to confirm the table that holds both fields.
- Reads the two columns of that logical table at the 10000-row maximum.

## Required arguments

### `datasourceName`

Datasource name/id.

### `dimension`

Dimension name. Matched by caption first, then by local name.

### `measure`

Measure name. Matched by caption first, then by local name.

## Optional arguments

### `session`

Session ID; optional if pinned or unique.

### `agg`

`SUM` (default), `COUNT` (counts non-null values), `COUNTD`, `AVG`, `MIN` or `MAX`.

### `logicalTable`

Logical table; only needed when the fields do not settle it.

## Result

The result carries the data source name, the dimension, measure and aggregate, a `receipt` (`rowsScanned`, `complete`, `rowCapAssumed`, and `dataSourceFilters` as `none` or `unknown`), and `summaryData` with the same shape as `get-summary-data`. Rows are sorted by value, largest first; a null dimension value stays null.
