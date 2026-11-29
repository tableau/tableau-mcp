# Native Prep authoring with compact JSON

The optional Prep authoring tools prepare strict authoring JSON, keep that document on the server,
and generate new native Prep files:

- `prepare-prep-flow-edit` starts a new JSON project, exports a local TFL/TFLX, or downloads an
  authorized published flow. It returns a source handle, revision, hashes, summary and resource
  metadata rather than the full document.
- `inspect-prep-flow` returns small exploration views: summary, node list, one node, upstream or
  downstream impact, bound requirement IDs, or the complete document only as an explicit escape hatch.
- `edit-prep-flow` applies a bounded RFC 6902-inspired JSON Patch to the server-side document.
  Patch paths can be relative to one node or absolute document paths.
- `validate-prep-calculation` checks one calculated field expression or lists the available function
  signatures for Tableau Prep 2026.3.
- `generate-prep-flow` validates a preview of the current server-side revision, then releases its
  exact reviewed bytes as a new TFL/TFLX.

Strict Zod models and non-mutating Ajv validation preserve unknown metadata in imported native Prep
documents.

## Enable in self-hosted stdio

The feature is disabled by default. Configure the MCP process with:

| Variable                   | Meaning                                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PREP_AUTHORING_ENABLED`   | Set exactly `true` to opt in.                                                                                                                               |
| `PREP_AUTHORING_WORKSPACE` | Existing dedicated local directory containing the selected flows/data and owned cache projects. On Windows choose a short path, such as `C:/PrepWorkspace`. |

The existing Node.js runtime runs a self-contained bundled worker. No Python interpreter, Python
packages, subprocess, native Tableau binaries or extra runtime setup is required. The normal Tableau
server/auth configuration is still needed to start the existing web MCP server. Windows verification
uses a short workspace because deeply nested paths can exceed platform limits; Mac/Linux execution
has not been verified.

HTTP cannot register or execute these tools. The dedicated MCP scope is `tableau:mcp:prep:author`.
Published origins additionally follow `FLOW_READ_TOOLS_ENABLED`, current resource restrictions, and
standard native download permission with `tableau:flows:download`, `tableau:flows:read` and
`tableau:mcp_site_settings:read`. Local/new projects make no Tableau requests. Flow Document API or
its experimental flag is not needed here.

## Prepare, inspect, edit, preview, generate

For an existing local file:

```json
{
  "source": { "type": "local", "path": "flows/sales.tflx" },
  "format": "tflx",
  "resources": ["data/new-values.json"]
}
```

Paths are relative to the configured workspace. Use `{"type":"published","flowId":"<flow LUID>"}`
for a published snapshot, or `{"type":"new"}` to create starter authoring JSON and sample CSV without
an existing native file. Optional `resources` imports up to 20 selected file/JSON resources under
`user-resources/`; the response gives their relative names and fingerprints, not row data. CSV, TSV,
XLS/XLSX, JSON, Hyper/TDE and text resources are accepted.

Use `inspect-prep-flow` with `view="summary"` or `view="nodes"` first. Fetch one node with
`view="node"` and `node="<authoring node key>"`. Use `view="impact"` with `direction` and
`maxDepth` to limit upstream/downstream exploration. The complete document is available only through
`view="document"` when a full replacement or migration truly requires it.

Edit with `edit-prep-flow`. For a node-relative edit, pass `node` and a JSON string patch such as:

```json
[
  { "op": "test", "path": "/expression", "value": "[Sales] * 1.1" },
  { "op": "replace", "path": "/expression", "value": "ROUND([Sales] * 1.1, 2)" }
]
```

Supported operations are `add`, `remove`, `replace`, `move`, `copy` and `test`. Paths use
RFC 6901 JSON Pointer escaping. Omit `node` for document-level structural edits such as adding a
node under `/flow/nodes`. Pass `expectedRevision` to reject an edit when another operation has
already advanced the server-side revision. The response returns only the applied count, revision,
document hash, affected paths and affected nodes; validate the edit with a preview.

Call `generate-prep-flow` with the `sourceHandle`, `format`, `target` (`builder`, `cloud` or
`server`) and `mode="preview"`. A successful compact preview displays `Prep preview passed.` on
one line. Read `previewSha256`, `revision`, `documentSha256` and `compatibility` from
`structuredContent`. To generate, use `mode="generate"` and put that fingerprint in
`expectedPreviewSha256`. The fingerprint is valid only for the unchanged server-side document,
format and target.

A failed compact preview shows the total and up to three distinct issues, one line per issue. Each
line gives a path and a reason, with the requirement ID when applicable. Paths use JSON Pointer with
known authoring aliases for node and connection IDs. The structured response includes `valid=false`
and `errorCount`.

Use `responseFormat="detailed"` for a JSON list of up to eight diagnostics with codes, ranges,
requirement IDs, bypass routes, and canvas palette guidance when applicable. Use
`responseFormat="legacy"` for clients that expect the original JSON response.

The native artifact is returned as a workspace-relative path plus byte count/SHA256. It is a new
local file; no source is overwritten and nothing is published or run. Prepare and preview create
private local files and are annotated as non-destructive writes. Calculation checks are read-only.

A TFL still depends on its external files at the saved paths. Retain the matching project resources
when moving outputs or cleaning caches; copying only the TFL does not carry those files. TFLX embeds
the declared attachments when the JSON packaging settings are consistent.

The prepared source is an immutable snapshot. Its base/resources and the reviewed candidate are
fingerprinted. A fresh published-resource authorization check precedes later use, but server
revisions are not automatically merged or assumed current. Prepare again for a newer source. Modify
the authoring JSON through `edit-prep-flow`; editing its private base files invalidates the handle.
To change a large externalized value list, import a replacement JSON resource or inline the edited
values in the authoring JSON.

## Compact authoring format

The `tableau-prep-flow/v1` format is strict JSON. It uses three reference objects:

- `{"$id":"name"}` preserves a saved UUID mapping or generates a stable UUID from the project
  namespace/name.
- `{"$include":"relative.json"}` restores unchanged metadata/value lists from project resources.
- `{"$path":"relative.csv"}` binds a selected file within that private project.

Node and connection IDs are object keys in `flow.nodes`, `flow.connections`,
`flow.dataConnections`, and display-settings node layout maps; use the plain authoring alias as the
key and reference it with `{"$id":"alias"}` in values. JSON object keys cannot themselves be
reference objects.

Native export preserves the saved ID map and metadata, externalizes `values` arrays/objects of at
least 256 bytes, and retains display/compatibility metadata and attachments in resources.
`displaySettings` is externalized even when small. Exact UUID values are shortened; arbitrary text
and calculation strings are not rewritten. New projects use schema-declared defaults. Unknown
retained attributes are not silently dropped. Changing TFL/TFLX packaging may require matching
JSON/connection/resource edits; a suffix change does not authorize dropping data.

## Validation and target notices

The compiler checks the authoring schema, value types, graph references, and local resources. Its
strict JSON rules preserve arbitrary integers, integral floats, and strings such as `08`. It serializes and
rereads the archive to check metadata and ZIP CRC. Source, resource, and candidate fingerprints
ensure the generated file matches the reviewed preview.

New Rows increments must be whole numbers from 1 through 10,000. Manually assigned columns-to-rows
pivot groups must have equal field counts. When automatic naming is disabled, provide one label for
each position in the manual groups.

For a published Tableau data source input, the compiler writes `nodeType` before the other node
properties in the package so Tableau Cloud can open the generated flow. JSON property order is flexible except where the native
consumer requires a specific order.

Input sampling uses an integer `debugModeRowLimit`, a Boolean `randomSampling` flag and a string
`samplingType`. Supply a field metadata object for each entry in `groupByFields`, for example
`{ name: Region, type: string }`. The server applies its sampling limits when displaying an editing
preview. A flow run reads the available input rows according to the configured flow and filters.
[Tableau Prep input sampling](https://help.tableau.com/current/prep/en-us/prep_configure_dastaset.htm#set-your-data-sample-size)

### Calculated fields

Call `validate-prep-calculation` while editing a formula. For example:

```json
{ "expression": "ROUND([Sales], 2)" }
```

Omit `expression` to list functions. An optional case-insensitive prefix narrows the LSP completion
items. Each item includes the signature and argument limits.

```json
{ "prefix": "datep" }
```

The validator checks syntax, function names and argument counts. It checks operand and argument
types when it can infer them from the expression, including types returned by nested calls.
Use an aggregate such as `SUM` in a standalone `{FIXED [Region]: SUM([Sales])}` calculation.
`MIN` and `MAX` with two arguments are scalar calls. Use one analytic call directly in
`ORDERBY`, with field references as the sort keys. If you use `PARTITION`, place its
`ORDERBY` inside it. Tableau resolves field types that depend on the input data or connector.
[Tableau Prep Functions Reference](https://help.tableau.com/current/prep/en-us/prep_function_reference.htm) ·
[Level of Detail, Rank, and Tile calculations](https://help.tableau.com/current/prep/en-us/prep_calculations.htm) ·
[Spatial calculations and joins](https://help.tableau.com/current/prep/en-us/prep_spatial_calculations_and_joins.htm)

Preview checks new or edited calculated fields and filter expressions, including those saved in
input nodes and nested steps. It also checks join expressions and formulas saved by quick cleaning,
type changes such as locale-specific date conversion, and custom fiscal year calculations. An invalid
expression blocks generation. Filter expressions must return Boolean values. Preview rejects a known
non-Boolean result such as a bare `LEN` call.
For a visual moving average over one value, use an expression such as
`{ORDERBY [Day] ASC: LOOKUP([Sales], 0)}`. If a `MultiRowCalc` expression adds `/ 1` to the
parenthesized lookup, preview reports `PREP_CALC_MOVING_AVERAGE`.
For Cloud, use the two-argument form of `MAKEPOINT` instead of passing the literal `4326` as
the optional SRID. Cloud-target preview rejects that explicit value because the verified Cloud run
could not initialize EPSG:4326. The two-argument form uses the default coordinate system.
In detailed output,
`source="expression"` identifies the diagnostic and its zero-based UTF-16 range is relative to the
expression. When an upstream Keep Only step establishes the available fields, preview checks
that calculations and calculation filters reference retained field names. If an edit newly
excludes a referenced field, preview reports it even when the formula stays the same. Imported
expressions can round-trip with their original formula and input fields.

Preview uses the field type from an upstream standard type conversion when it can follow the
field through the intervening steps. For example, `ROUND([AmountText], 2)` fails if a prior
step converted that column to text. A type edit can make an unchanged expression fail preview.
Tableau resolves types inferred from source data and results of custom conversions at runtime.

Prep requires Boolean `IF` and `ELSEIF` conditions and compatible types for `CASE` matches and
`IF` or `CASE` results. Integer and real results can be combined. A `NULL` branch leaves the
result type to the other branches. Date and time literals must specify valid calendar or clock values.
For example, use `#2024-02-29#`, `#2024-02-29 08:00:00.123#`, or `#08:00:00#`.
Use `[RowId] = 1 OR [RowId] = 7` in a Prep calculation filter. The `IN` operator fails compilation.
Write each field or parameter reference in one pair of brackets, use `//` for comments, and write
signed exponents with a decimal mantissa such as `1.0e-2`.

Preview also checks saved parameter IDs in formulas, filters, and published data source names. A
reference becomes an error when its declaration is removed, even when the formula or name stays
the same. Preview reports each missing ID once per affected expression or name.

### File discovery in input unions

The native CSV and Excel input union nodes can store ordered file filters in `inputFileFilters`.
Excel also supports `inputSheetFilters`. For a packaged input union, declare each selected file
under `Data/<base-connection-id>/` in `files` and reference its relative name under
`generatedInputs[].inputNode.connectionAttributes.filename`. Preview checks that each referenced
file is attached. For worksheet table references, preview also checks the sheet name against the
selected XLSX workbook's sheet catalog when available. Prep drops file timestamp filters when
packaging selected files. Use TFL with access to the source directory for flows with timestamp
filters. A TFLX runs with the files saved with the flow.
[Tableau input unions](https://help.tableau.com/current/prep/en-us/prep_add_input_data.htm#union-files-and-database-tables-in-the-input-step)

An explicit start-of-week string must use a full weekday name, such as `"monday"` or `"SUNDAY"`.
`NTILE` rejects zero, negative, decimal-form, and null literals. Tableau resolves computed arguments,
including fields whose expressions reduce to constants, when it runs the flow.

### Validate Prep Alloy requirements

Pass the contents of a requirements JSON file as the optional `requirementsJson` string when calling
`prepare-prep-flow-edit`. The response includes `requirementCount`. Every preview for that source
handle checks the same requirements against the compiled flow, after resolving authoring JSON references and
defaults. To change the requirements, prepare a new source handle.

The example below requires an output column to use a specific calculation and checks that all data
paths from the CSV input to the output pass through that calculation.

```json
{
  "net_sales": {
    "assert": "calculation",
    "step": { "id": "calculate" },
    "column": "SalesWithTax",
    "expression": "ROUND([Sales] * 1.1, 2)"
  },
  "required_step": {
    "assert": "through",
    "from": "Sales",
    "to": "Result",
    "via": { "id": "calculate" }
  }
}
```

Use a step's saved name, an ID such as `{"id":"calculate"}`, or a nested path such as
`{"path":["Clean Orders","Keep Paid"]}`. IDs may be native IDs or aliases from the prepared authoring JSON.
Use a unique ID or an unambiguous path if a selector matches several steps. Input actions can be
selected the same way, for example `{"path":["Orders CSV","Keep Paid"]}`. A route from the input
includes these actions in the order saved under `actions`.

For CSV inputs saved as `.v2022_4_1.LoadCsv` in Tableau Cloud, create calculation filters as
`.v1.FilterOperation` records under `actions`, with the formula in `filterExpression`.
Use the same target when previewing and generating an archive. A Cloud preview rejects a legacy
CSV `filters` array in a version 1.9 flow that also contains modern CSV nodes. In the verified
Cloud execution, the legacy input returned every row in that configuration. Use filter
`actions` on a modern CSV node for each input in that flow.

Cloud-target preview rejects `charSet: ibm-1388_P103-2001` on a CSV input. The verified Cloud run
could not open that text converter.

For Excel input nodes saved as `.v2022_4_1.LoadExcel`, a manual `row-locator` of `h3d5` selects
header row 3 and data start row 5. Keep the locator in sync where the input and its query connection
both store it. Preview rejects a data start row at or before the header. When Data Interpreter is
active, Tableau selects the layout and the manual row locator is inactive.

Select a change saved inside a step by its name, ID, or full path. To require a specific phase and
input branch, use a `node` assertion on the containing step. For example, check that
`/beforeActionAnnotations/0/namespace` is `Left` and check the saved operation under
`/beforeActionAnnotations/0/annotationNode`. Use `afterActionAnnotations` for changes after the
step's main operation.

Preview checks the Tableau syntax of string formulas saved as the left and right operands of a join
condition. Use `join.keys` for field-to-field equality pairs. For a calculated operand, use a `node`
check with `op: "expression"`, for example on `/actionNode/conditions/0/leftExpression`.

For Tableau Cloud, calculate keys on their respective inputs before joining when a clause uses
several fields on either side. Cloud-target preview rejects a direct multi-field clause because the
Cloud editor could not resolve it in the tested flow. Match the types of the two keys. For example,
use `DATE(DATEADD('day', 1, [Day]))` for a date key paired with another date.

| `assert`      | Required fields and supported checks                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `join`        | `step` and any of `join_type`, `keys` (exact field pairs and comparison operators), `left_input`, or `right_input`.                                                                                                                                                                                                                                                                                                                    |
| `aggregate`   | `step` and one or more checks. `group_by` lists exact, untransformed grouping columns. `groupings` specifies exact native grouping operations and output names, for example `{"column":"Order Date","function":"GroupByMonthStart","output":"Order Month"}`. Use either `group_by` or `groupings`. `measures` lists entries such as `{"column":"Sales","function":"SUM"}`, with optional `output` and `special_type`. Order is immaterial. |
| `through`     | `from`, `to`, and `via`. Requires at least one route from start to end and checks every route for the required step, including nested containers with resolved input and output bindings. A bypass returns a shortest counterexample.                                                                                                                                                                                                      |
| `union`       | `step` and `inputs`. Each input has a `step` and optional `field_mappings` matching the saved `fieldMappings` object for that input. List all incoming steps.                                                                                                                                                                                                                                                                              |
| `pivot`       | `step` and `direction` (`columns-to-rows` or `rows-to-columns`). Column-to-row rules can specify the exact set of manually selected source `columns`. Use `checks` for wildcard settings and generated field names. These pointers start at the pivot's action node.                                                                                                                                                                       |
| `filter`      | `step` and an expected `expression` or `checks` on settings such as `ranges` and `exclude`.                                                                                                                                                                                                                                                                                                                                                |
| `calculation` | `step`, expected `expression`, and optionally the calculated `column` name.                                                                                                                                                                                                                                                                                                                                                                |
| `node`        | `step` and `checks` on any saved node settings. Use this for renaming, type changes, column selection, splitting, sorting, structured filters, or a node type that has no dedicated assertion.                                                                                                                                                                                                                                             |
| `connection`  | `step` and `checks` on the connection referenced by that step. Use `target: "base"` to check the physical connection behind a data connection.                                                                                                                                                                                                                                                                                             |
| `document`    | `checks` on the compiled document, including flow parameters and metadata shared by multiple steps.                                                                                                                                                                                                                                                                                                                                        |

Each entry in join `keys` is `[leftField, rightField]` for equality. Append the comparator to check
a different operator, such as `["StorePoint", "ServiceArea", "st_intersects"]` for a spatial join.
The supported comparison codes are `==`, `!=`, `<`, `<=`, `>`, `>=`, and `st_intersects`.

Each setting check takes a JSON Pointer `path` and an `op`. Use `equals` for an exact JSON value,
`contains` for an object subset or a matching array member, and `exists` or `absent` for presence.
Use `expression` to compare formula tokens while ignoring line comments and whitespace, or `resource` to
match the project-relative path of a resolved `{"$path":"..."}` resource. Supply a `value` with `equals`,
`contains`, `expression`, or `resource`. Escape `/` as `~1` and `~` as `~0` in property names.

Use `integer_range` with a `value` containing `min` and `max` to require a saved integer between
the two values, including both endpoints. The relative date editor in the Cloud test supported counts
from 1 through 1000. A flow with a required editor-compatible count can check the active stored count.
For a `Last` filter, check `filterSelection` for `3` and add the count check at `/lastTimeIntervalAmount`.
For a `Next` filter, use `4` and `/nextTimeIntervalAmount`.

```json
{
  "assert": "filter",
  "step": { "id": "keep-recent-days" },
  "checks": [
    { "path": "/filterSelection", "op": "equals", "value": 3 },
    { "path": "/lastTimeIntervalAmount", "op": "integer_range", "value": { "min": 1, "max": 1000 } }
  ]
}
```

For an Excel input type conversion, check the saved `.v1.ChangeColumnType` action. For example,
check `/actions/1/fields/AccountCode/type` for a conversion to `string` in the second action.
The input `fields` list records field metadata. When a flow needs independent type settings for the
same worksheet, package separate workbook files and check each base connection's `filename`.
In the Cloud test, two inputs sharing one workbook connection and worksheet both picked up a type
change. The comparison with separate packaged workbooks kept the two results independent.

For example, an output requirement can compare a saved Hyper destination.

```json
{
  "assert": "node",
  "step": "Result",
  "checks": [{ "path": "/hyperOutputFile", "op": "equals", "value": "sales-output.hyper" }]
}
```

Successful previews include `requirementSummary` in the structured response. A failed or
undetermined requirement blocks generation. Requirement diagnostics show the ID and affected path.
When an invalid expression also fails a requirement at the same path, the compact preview displays
the expression error and includes the failed requirement in its summary. The MCP's bundled Node
worker validates every requirement in a JSON document of up to 128 KiB against the saved settings.
Data-dependent assertions such as actual row counts, uniqueness, and output values require running
the flow with data.

Preview requires at least one condition in a native join. If the empty list also fails a join
requirement, the preview reports one issue at the conditions.

When a CSV or Excel branch has known field names, preview rejects a single-field rename or a new
field created by New Rows if the target is already used by another field. It reports one
`DUPLICATE_FIELD_NAME` diagnostic at the setting, even if a requirement also fails at that path.
For a bulk rename, preview applies the field selection and checks the resulting names together.
An operation that would produce a duplicate or blank name receives one diagnostic at its settings.
For a field merge, preview requires a source when the list is empty and flags a source excluded by
an immediately preceding Keep Only operation. Each issue appears once at `mergeColumnsList`.
For the Cloud target, preview also rejects mixing spatial and nonspatial fields when both kinds can
be determined from the input schema or calculation results.

A rows-to-columns `pivot` requirement can specify `group_by`. Preview checks the fields selected
by Keep Only before the pivot, excluding the heading field and measure. It follows a single input
route through containers and calculation filters. If the input selection cannot be established,
the requirement remains pending.

### CSV and Excel output steps

Authoring JSON can define file output steps in addition to Hyper/TDS and published data source
outputs. The MCP writes these steps into the generated TFL/TFLX; it does not run the flow or write
the result data itself. Prep Builder or the selected runtime executes the output when the flow runs.

```json
{
  "nodeType": ".v1.WriteToCsv",
  "baseType": "output",
  "name": "Result CSV",
  "csvOutputFile": "sales-output.csv",
  "separator": ","
}
```

```json
{
  "nodeType": ".v2021_1_1.WriteToExcel",
  "baseType": "output",
  "name": "Result Excel",
  "excelOutputFile": "sales-output.xlsx",
  "excelOutputSheetName": "Sheet1"
}
```

The node names and property names are established from the document model distributed with Prep
Builder 2026.3. The optional CSV separator is the field separator added in Prep 2026.3; omit it for
the default comma. File output behavior remains target-dependent: web flow editing does not support
file outputs, XLSX output does not support incremental refresh, and CSV output is create-only. Use
the generated file's target compatibility notices as execution guidance, not as proof that a native
run succeeded. [Tableau Prep output documentation](https://help.tableau.com/current/prep/en-us/prep_save_share.htm)

### Target compatibility

After successful static validation, the response returns official target-specific notices.

- Python/R script steps are unsupported for flows authored or published to Cloud. Server support
  requires the appropriate TabPy/Rserve connection/configuration; web authoring/editing requires a
  supported version (2020.4.1+). Scripts are not universally local-only.
  [Tableau script documentation](https://help.tableau.com/current/prep/en-us/prep_scripts.htm).
- Input unions are created/edited in Builder and can be scheduled to run on the web. Additional file
  filters have version/scheduling limits. A packaged TFLX does not automatically pick up newly
  matching files. Cloud file inputs require refreshing in Builder and republishing when needed.
  [Tableau input documentation](https://help.tableau.com/current/prep/en-us/prep_add_input_data.htm).
- CSV/XLSX file outputs are Prep Builder file outputs. Server/Cloud web flow editing does not
  support file outputs; use the Builder target when file output is required and verify execution on
  the intended runtime.
  [Tableau output documentation](https://help.tableau.com/current/prep/en-us/prep_save_share.htm).
- For a cleaning step whose filter settings can be edited in Cloud, use
  `.v2018_2_3.SuperTransform` with `actionNode: null` and ordered `beforeActionAnnotations`.
  Each annotation specifies its namespace and native operation. Preserve the saved field ID when
  editing a selected-value filter. For example, the field ID for `Amount` from a CSV input combines
  the input step ID, a hyphen, and `Amount`.
- Cloud skips wildcard patterns with empty text or text made of ASCII spaces. Cloud-target preview
  flags the pattern's `text` path. Use a calculated filter such as
  `NOT ISNULL([Label]) AND LEN([Label]) = 0` to select an empty string, `[Label] = " "` to select one
  ASCII space, or `ISNULL([Label])` to select a missing value.

`valid=true` means static checks passed. `nativeExecutionVerified` remains false, and
`publicationReadiness` is either `unsupported` or `requires-runtime-verification`. No formula,
script, model, database operation, publish or native flow run is executed.

## Boundaries

Detailed input scope is non-database files and published Tableau data sources. Detailed output scope
is Hyper/TDS, CSV, XLSX and published Tableau data sources. Known credential
attributes/inline authentication and provider-specific database/custom-SQL settings are rejected
before authoring JSON disclosure or artifact release. Private native bytes/resources stay in the operator
workspace. The fixed Node worker starts with an empty environment and bounded heap/output/deadline;
MCP PAT/UAT/session credentials are not passed to it. Authoring JSON is sent through the worker message
channel. Requirement and patch content are omitted from invocation logs.

Network/absolute input paths, parent escapes, links and duplicate JSON keys are
rejected. Archives are inspected without extracting their original paths. Limits include 32 MiB
native input/output, 64 MiB expanded/project data, 1 MiB authoring JSON, 4,096 entries and 100,000 values. One
authoring operation runs at a time, with a 60-second engine deadline. Handles expire after 30
minutes; each session/workspace admits at most 20 prepared projects and each handle permits 10
preview attempts. Stored files remain for operator review; retain wanted deliverables before
cleaning owned cache projects.
