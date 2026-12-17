const queryRules20263 = `## Query rules
- Pass "query" as a JSON object, never as a string.
- Every "fields" entry with "calculation" needs "fieldCaption" set to a NEW name, not an existing field. "fieldAlias" is only a display label.
- Null checks: ISNULL([X]) or NOT ISNULL([X]). SQL "IS NULL" / "IS NOT NULL" is a syntax error.
- Aggregate plus {FIXED ...}: wrap the LOD in an aggregate, e.g. SUM([Sales]) / MIN({FIXED [Region] : SUM([Sales])}).
- Table calculation functions (RANK, RUNNING_SUM, WINDOW_*) in "calculation" need "tableCalculation" with "tableCalcType": "CUSTOM".
- One filter per field. Drop nulls with a SET filter, "values": [null], "exclude": true, except on a field with a CONDITION or TOP filter (below). Merge two CONDITIONs into one calculation.
- YEAR and MONTH of one date are one field; use one QUANTITATIVE_DATE range (YYYY-MM-DD). On a datetime field filter {"calculation": "DATE([X])"}; a raw maxDate is midnight and drops that day.
- Aggregate thresholds (e.g. customers with 10+ orders): don't put the aggregate on the filter's field. Use a CONDITION filter with comparison and value INSIDE "condition":
  {"field": {"fieldCaption": "Customer ID"}, "filterType": "CONDITION", "condition": {"fieldCaption": "Order ID", "function": "COUNTD", "comparison": ">=", "value": 10}}
  CONDITION and TOP keep a passing null member; drop it with {"field": {"calculation": "NOT ISNULL([Customer ID])"}, "filterType": "SET", "values": [true], "context": true}.
- SET filters need at least one value; omit an empty one.
- sortDirection and sortPriority go on a field, not on "query". Parameters go inside "query"; "limit" stays outside it.
- binSize works only on measure fields. Otherwise bin with a calculation such as FLOOR([X] / 5) * 5.`;

export const queryDatasourceToolSummary20263 = `Run VizQL queries on published or embedded data sources. Prefer queryable embedded copies from \`get-workbook\` and pass \`workbookLuid\`. Send a query directly. For examples and the full guide, optionally send \`{"action":"instructions"}\`.

${queryRules20263}`;

export const queryDatasourceToolDescription20263 = `# Query Tableau Data Source Tool

Executes VizQL queries against a Tableau data source (identified by \`datasourceLuid\`) to answer business questions, retrieving aggregated and filtered data with proper sorting and grouping.

${queryRules20263}

The \`datasourceLuid\` may be a published or an embedded (workbook) data source — including embedded LUIDs from \`get-workbook\`'s \`upstreamDatasources\` (\`datasourceType: 'embedded'\`); prefer the embedded copy when both exist, as it carries the workbook's local field semantics and calculations. Embedded querying must be enabled on the site — when a LUID comes from \`get-workbook\`, its \`queryability.isQueryable\` flag tells you up front whether you can query it (\`false\` → skip, and \`queryability.reason\` explains why); otherwise, querying a data source that isn't enabled returns a clear "not enabled" error. When querying an embedded data source, also pass \`workbookLuid\`: the LUID of the workbook it belongs to (the workbook LUID you passed to \`get-workbook\`). The server configuration may restrict access to embedded data sources based on their workbook.

## Error Prevention
- **Profile first** (COUNT) for "all records" asks, high-cardinality fields without filters, or likely row-level results on large tables
- **Suggest aggregation** when a profile returns more than 10,000 records or a summary answers the question
- **Don't call this tool** when the needed fields or data are not in this data source, or field types don't fit the operation. Use metadata tools instead, and suggest a question the available data can answer

## Limitations
- **QUANTITATIVE_NUMERICAL min/max operators are inclusive** - For strictly greater-than or less-than logic, use a small offset (for example, min: 10.01 for > 10, or max: 9.99 for < 10).
- **MATCH filters cannot apply functions to a field** - Unlike all other filters, which can filter on fields with functions applied to them, MATCH filters can only filter by field name or ad hoc calculations.

## Best Practices
- **Prefer existing fields** over custom calculations, and check field metadata before building a query
- **Aggregate** (SUM, COUNT, AVG, etc.) instead of returning row-level data; return individual records only when the user asks for them
- **Profile large results** - 1) COUNT a primary key, 2) COUNT by key dimensions (e.g. Category), 3) aggregate or filter based on the counts:
  \`\`\`json
  { "fields": [{ "fieldCaption": "Order ID", "function": "COUNT", "fieldAlias": "Total Records" }] }
  \`\`\`
- **Narrow early** with SET, QUANTITATIVE, or DATE filters, and use a TOP filter for "top N" asks so the database limits the rows
- **Use table calculations** for a rank, running total, or share of total next to each row, and **bins** to group continuous values into ranges (e.g. price ranges)
- **Group and sort for the question** - Use sortDirection and sortPriority, and pick the date function that fits (YEAR, QUARTER, MONTH, WEEK, DAY, or TRUNC_* variants)

### Field Types

#### Dimension Fields
Basic fields without aggregation:
\`\`\`json
{ "fieldCaption": "Category", "fieldAlias": "Product Category" }
\`\`\`

#### Measure Fields
Fields with aggregation functions (SUM, AVG, COUNT, etc.):
\`\`\`json
{ "fieldCaption": "Sales", "function": "SUM", "fieldAlias": "Total Sales", "maxDecimalPlaces": 2 }
\`\`\`

#### Calculated Fields
Custom fields defined using Tableau calculation syntax:
\`\`\`json
{ "fieldCaption": "Profit Margin", "calculation": "SUM([Profit]) / SUM([Sales])", "fieldAlias": "Margin %" }
\`\`\`

#### Bin Fields
Group continuous data into discrete ranges. See Bins below.

#### Table Calculation Fields
Compute over the query result, such as rank, running total, or percent of total. Add a \`tableCalculation\` to a measure field. See Table Calculations below.

## Filter Types and Usage
### Filter Context Property
All filters support an optional \`context\` property (boolean) that controls how filters are applied:
- **\`context: true\`** - Filter applies to the overall query context (dimension/scope filters)
- **\`context: false\`** - Filter applies after context is established (ranking/limiting filters)

**When to use:**
- Set \`context: true\` on dimension filters (SET, DATE, QUANTITATIVE) that define the scope of analysis
- Set \`context: false\` on TOP and CONDITION filters to rank/limit results within the established context
- Omit \`context\` property for simple queries with single filters

**Example: top product in California** (the SET filter sets the context; TOP ranks within it):
\`\`\`json
{
  "filters": [
    { "field": { "fieldCaption": "State" }, "filterType": "SET", "values": ["California"], "context": true },
    {
      "field": { "fieldCaption": "Product Name" },
      "filterType": "TOP",
      "howMany": 1,
      "direction": "TOP",
      "context": false,
      "fieldToMeasure": { "fieldCaption": "Sales", "function": "SUM" }
    }
  ]
}
\`\`\`

### SET Filters
Filter by specific values:
\`\`\`json
{ "field": { "fieldCaption": "Region" }, "filterType": "SET", "values": ["North", "South", "East"], "exclude": false }
\`\`\`
Values must match the field's data type. Include \`null\` to match null values.

### MATCH Filters
Filter strings using patterns:
\`\`\`json
{ "field": { "fieldCaption": "City" }, "filterType": "MATCH", "startsWith": "San" }
\`\`\`

### TOP Filters
Get top/bottom N records by a measure:
\`\`\`json
{
  "field": { "fieldCaption": "Customer Name" },
  "filterType": "TOP",
  "howMany": 10,
  "direction": "TOP",
  "fieldToMeasure": { "fieldCaption": "Sales", "function": "SUM" }
}
\`\`\`

### CONDITION Filters
See Query rules for an example. Provide exactly one of \`condition\` or \`calculation\`. \`comparison\` is one of =, <>, <, <=, >, >=. For logic a single comparison can't express, use a boolean \`calculation\`:
\`\`\`json
{ "field": { "fieldCaption": "Customer Name" }, "filterType": "CONDITION", "calculation": "SUM([Sales]) > 1000 AND SUM([Profit]) < 0" }
\`\`\`
Like TOP filters, CONDITION filters run before regular dimension filters, so the condition is tested against the full data. To test it within a subset, set \`context: true\` on the filters that define the subset.

### QUANTITATIVE Filters
Filter numeric ranges:
\`\`\`json
{
  "field": { "fieldCaption": "Sales" },
  "filterType": "QUANTITATIVE_NUMERICAL",
  "quantitativeFilterType": "RANGE",
  "min": 1000,
  "max": 50000,
  "includeNulls": false
}
\`\`\`

### DATE Filters
Filter relative date periods:
\`\`\`json
{ "field": { "fieldCaption": "Order Date" }, "filterType": "DATE", "periodType": "MONTHS", "dateRangeType": "LAST" }
\`\`\`

## Calculations

**Create calculations** to segment or categorize data in ways existing fields don't, convert data types (e.g., string to date), apply custom aggregation logic, derive ratios or metrics no field holds, or filter results based on computed conditions.

**Avoid calculations** when standard aggregations (SUM, AVG, COUNT, etc.) of existing fields, or existing fields combined with filters, give the same result.

Note: Calculated Fields created as part of a query cannot be referenced in other calculations or filters.

## Table Calculations

Table calculations compute over the query result, after aggregation and filtering. Use them for ranks, running totals, moving averages, percent of total, and period-over-period change.

### Creating Table Calculation Fields
A table calculation field is a measure field (\`fieldCaption\` and \`function\`) plus a \`tableCalculation\`:
- **\`tableCalcType\`** - The kind of calculation (see the types below)
- **\`dimensions\`** - The dimensions the calculation computes along, e.g. \`[{ "fieldCaption": "Order Date", "function": "YEAR" }]\`. Each must also be a field in the query. Query dimensions not listed split the calculation, so it restarts for each of their values
- **Always set \`fieldAlias\`** - Without one, the output column gets a generated name such as "Rank Sales"
- To show the plain measure too, add it as a separate field with the same \`fieldCaption\` and a different \`fieldAlias\`

**Example: Rank categories by sales**
\`\`\`json
{
  "fields": [
    { "fieldCaption": "Category" },
    { "fieldCaption": "Sales", "function": "SUM", "fieldAlias": "Sales" },
    {
      "fieldCaption": "Sales",
      "function": "SUM",
      "fieldAlias": "Sales Rank",
      "tableCalculation": { "tableCalcType": "RANK", "dimensions": [{ "fieldCaption": "Category" }] }
    }
  ]
}
\`\`\`

### Table Calculation Types
- **RANK** - Rank of each value. Optional \`rankType\` (COMPETITION, MODIFIED COMPETITION, DENSE, UNIQUE) and \`direction\` (ASC or DESC)
- **PERCENTILE** - Percentile of each value. Optional \`direction\`
- **RUNNING_TOTAL** - Cumulative value. Optional \`aggregation\` (SUM, AVG, MIN, MAX) and \`restartEvery\` (a dimension to restart at)
- **MOVING_CALCULATION** - Aggregate over a sliding window. Optional \`aggregation\`, \`previous\`, \`next\`, \`includeCurrent\`, and \`fillInNull\`
- **PERCENT_OF_TOTAL** - Share of the total, as a fraction (0.25 means 25%)
- **DIFFERENCE_FROM**, **PERCENT_DIFFERENCE_FROM**, **PERCENT_FROM** - Compare each value with another. \`relativeTo\` is PREVIOUS, NEXT, FIRST, or LAST. Percent results are fractions, and values with nothing to compare against (e.g. the first year for PREVIOUS) are null. Use PERCENT_DIFFERENCE_FROM with PREVIOUS for year-over-year growth
- **CUSTOM** - Use with a \`calculation\`, or to query a table calculation field defined in the data source (\`columnClass\` TABLE_CALCULATION in the metadata) by its \`fieldCaption\` alone

**Example: 3-year moving average**
\`\`\`json
{
  "fieldCaption": "Sales",
  "function": "SUM",
  "fieldAlias": "3-Year Moving Avg",
  "tableCalculation": {
    "tableCalcType": "MOVING_CALCULATION",
    "dimensions": [{ "fieldCaption": "Order Date", "function": "YEAR" }],
    "aggregation": "AVG",
    "previous": 2,
    "next": 0,
    "includeCurrent": true
  }
}
\`\`\`
\`previous\` and \`next\` are non-negative counts of values before and after the current one.

### Custom Table Calculations
With a \`calculation\`, omit \`function\`:
\`\`\`json
{
  "fieldCaption": "Sales Rank",
  "calculation": "RANK(SUM([Sales]))",
  "fieldAlias": "Sales Rank",
  "tableCalculation": { "tableCalcType": "CUSTOM", "dimensions": [{ "fieldCaption": "Category" }] }
}
\`\`\`

### Secondary Calculations
RUNNING_TOTAL and MOVING_CALCULATION accept a \`secondaryTableCalculation\` that applies to their result, e.g. the percent of total of a running sum. The secondary must be DIFFERENCE_FROM, PERCENT_DIFFERENCE_FROM, PERCENT_FROM, PERCENT_OF_TOTAL, RANK, or PERCENTILE, and can't have its own secondary.

### Table Calculation Restrictions
- **NESTED and \`nestedTableCalculations\` are for data source table calculations** - Use them only when a data source table calculation references another table calculation. Prefer the other types otherwise

## Parameters

Parameters are values defined in the data source that control its calculations, filters, and query behavior. Use them for user-controlled values: date ranges, regions, what-if rates or targets, metric switches, currency or units. Take each parameter's \`name\` and type from the data source metadata, and pass the \`name\` as \`parameterCaption\`.

### Parameter Types
- **LIST** - Predefined values (e.g., regions, categories)
- **ANY_VALUE** - Free-form values matching data type
- **QUANTITATIVE_RANGE** - Numeric values with optional min/max/step
- **QUANTITATIVE_DATE** - Date values with optional range constraints

### Usage Example
\`\`\`json
{
  "datasourceLuid": "abc123",
  "query": {
    "fields": [...],
    "filters": [...],
    "parameters": [{ "parameterCaption": "Selected Year", "value": 2024 }, { "parameterCaption": "Currency", "value": "USD" }]
  }
}
\`\`\`

- Parameters affect entire query; filters restrict returned data

## Bins

Bins group continuous numbers into discrete ranges for distributions and histograms. Unlike parameters, they are created in the query.

### Creating Bin Fields

To create a bin field in a query, you **must** include:
1. A **measure field** with the base field and aggregation function
2. A **bin field** with the same fieldCaption and a binSize property

**Example:**
\`\`\`json
{
  "fields": [
    { "fieldCaption": "Sales", "function": "SUM", "fieldAlias": "Total Sales" },
    { "fieldCaption": "Sales", "binSize": 1000, "fieldAlias": "Sales Range" }
  ]
}
\`\`\`

### Bin Restrictions
- **Cannot override existing bin fields** - Query them without binSize
- **binSize must be positive** - Only values > 0 are allowed
- **Measure fields only**
- **Choose appropriate bin sizes** - Consider your data range (e.g., bin size 100 for values 0-10,000)

### Querying Existing Bin Fields

Query an existing bin field (e.g., "Profit (bin)") as a regular dimension field:

\`\`\`json
{ "fields": [{ "fieldCaption": "Profit (bin)" }, { "fieldCaption": "Profit", "function": "SUM" }] }
\`\`\`

To control existing bin field behavior, use parameters if available (e.g., "Profit Bin Size").

## Running a Stored VDS Request
To run a VizQL Data Service QueryRequest, pass its \`datasource\`, \`query\`, and \`options\` as-is. Unknown keys at any level are rejected.
- Forwarded options: \`disaggregate\`, \`bypassMetadataCache\`, \`withNewSession\`.
- \`options.rowLimit\` acts like \`limit\`; the smaller wins.
- The tool always sets \`returnFormat\`, \`debug\`, and \`returnServerSentEvents\` itself. Differing values are ignored with a warning in \`mcp.warnings\`, as are \`datasource.connections\` and \`datasource.workbookDatasourceId\`.
- \`disaggregate: true\` returns one row per underlying record and ignores aggregation functions, though column names still show them (e.g. \`SUM(Sales)\` holds one record's value). Profile the record count first.

## Example Queries

### Example 1: Time Series with Aggregation
**Question:** "What are our monthly sales trends?"

\`\`\`json
{
  "datasourceLuid": "abc123",
  "query": {
    "fields": [
      { "fieldCaption": "Order Date", "function": "TRUNC_MONTH", "fieldAlias": "Month", "sortDirection": "ASC", "sortPriority": 1 },
      { "fieldCaption": "Sales", "function": "SUM", "fieldAlias": "Monthly Sales" },
      { "fieldCaption": "Order ID", "function": "COUNT", "fieldAlias": "Order Count" }
    ]
  }
}
\`\`\`

### Example 2: Distribution Analysis Using Bins
**Question:** "How are our sales distributed across different price ranges?"

\`\`\`json
{
  "datasourceLuid": "abc123",
  "query": {
    "fields": [
      { "fieldCaption": "Sales", "binSize": 1000, "fieldAlias": "Sales Range", "sortDirection": "ASC", "sortPriority": 1 },
      { "fieldCaption": "Order ID", "function": "COUNT", "fieldAlias": "Number of Orders" },
      { "fieldCaption": "Sales", "function": "SUM", "fieldAlias": "Total Sales in Range" }
    ]
  }
}
\`\`\``;
