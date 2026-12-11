---
sidebar_position: 1
---

# Scaffold a Desktop data app

{/* availability */}
<span className="toolAvailability">Available November 2026 and later.</span>
{/* /availability */}

Prepares a data app package and worksheet file for an open sheet. The fragment uses that sheet's live name and stamps `worksheetId` as `simple-id`. Apply it with [`apply-worksheet`](../worksheet/apply-worksheet.md); pass `worksheetId` as `worksheetName` (the stable id). This replaces that sheet. It does not create or rename a sheet.

## APIs called

This tool acts on the workbook open in the local %product_name% instance, not on the Tableau Cloud or Tableau Server REST API. Under the hood these are calls to the local **%product_name% %ecapi_name%**. There are no OAuth scopes: each call is authorized by the running %product_name% instance's per-session bearer token over the loopback interface.

- Lists the workbook's datasources to match `datasourceId`.
  - `GET /v<x>/workbook/datasources` — datasource ids in the open workbook. [API reference](ext://eca/reference/index.html#tag/Workbook/operation/listWorkbookDatasources)
- Lists the workbook's worksheets to match `worksheetId`.
  - `GET /v<x>/workbook/worksheets` — worksheet ids in the open workbook. [API reference](ext://eca/reference/index.html#tag/Worksheets/operation/listWorksheets)
- Reads the repository location of the running instance when `TABLEAU_DATA_APP_WORKSPACE_DIR` is not set.
  - `GET /v<x>/app` — the application information of the running instance. [API reference](ext://eca/reference/index.html#tag/Application/operation/getApp)
- Copies the template package into the data app folder and writes the worksheet fragment to the local cache. Local filesystem; no %ecapi_name% call.

## Required arguments

### `datappName`

Display name for the new data app. 1–100 characters.

### `worksheetId`

Stable External Client API worksheet id. Stamped as `simple-id` for apply.

### `datasourceId`

External Client API datasource id.

## Optional arguments

### `session`

Session ID; optional if pinned or unique. A session id is the %product_name% process id, for example `12345`.

## Notes and caveats

- **Data app folder.** The tool uses `TABLEAU_DATA_APP_WORKSPACE_DIR`, or the `DataApps` folder in My Tableau Repository when it is not set. It refuses a relative `TABLEAU_DATA_APP_WORKSPACE_DIR`, and it refuses when the variable is not set and %product_name% reports no repository location.
- **Template package.** The tool refuses when this build does not include `templates/data-app-template.zip`.
- **Name.** `datappName` must be a data-app name: letters, digits, spaces, dot, underscore, and hyphen only, with no path separators.

## Related

- [`apply-worksheet`](../worksheet/apply-worksheet.md) — applies the worksheet file this tool writes.
- [`scaffold-data-app`](../../web-tools/data-apps/scaffold-data-app.md) — the web build of this tool, which scaffolds a workspace for a published datasource.

{/* tool-details */}
## Derived values

From `datappName` the tool derives the following identity:

- **package id**: `com.tableau.mcp.<slug(datappName)>.<suffix>` — lowercase, non-alphanumeric runs collapsed
  to a single hyphen; `<suffix>` is 8 random hex characters.
- **display name**: `datappName` verbatim.

- **version**: `1.0.0`.
- **author**: `Tableau MCP`.

The version and author are fixed defaults, not derived per call. All four values are placeholders
in the template (`TODO-MANIFEST-ID`, `TODO App Name`, `TODO-MANIFEST-VERSION`, `TODO Author Name`),
filled by the tool in `data-app.trex` and `manifest.json` when it copies the package, so they always agree.

## Package manifest

The extension package ships a JSON manifest at `<sourceDir>/manifest.json`. After the tool fills in
the placeholders, its `id`, `version`, `name`, and `author` match `data-app.trex`:

```json
{
  "id": "com.tableau.mcp.sales-demo.3f9a1c2e",
  "version": "1.0.0",
  "manifestVersion": "0.1",
  "name": "Sales Demo",
  "author": "Tableau MCP",
  "requestedOrigins": ""
}
```

`requestedOrigins` is always scaffolded empty. To let the app call external origins, set it to a
space-separated list of them, the same form as a Content-Security-Policy source list (for example
`"https://api.example.com https://cdn.example.com"`).

## Response behavior

The tool copies the template package to a new `<slug>-<suffix>` folder in the data app folder,
binds it to the datasource, and writes the worksheet fragment to `worksheetFile` in the cache. The
data app folder is
[`TABLEAU_DATA_APP_WORKSPACE_DIR`](../../configuration/mcp-config/env-vars.md#tableau_data_app_workspace_dir)
when it is set. Otherwise it is the `DataApps` folder in My Tableau Repository, which the tool
creates if needed. The workbook refers to the package folder by its absolute path, so keep the
folder where it is. The result is a single object with `packageId`, `sourceDir`, `worksheetFile`,
`extensionsDatasourceId`, `worksheetId`, and `worksheetName`.

## Example result

```json
{
  "packageId": "com.tableau.mcp.sales-demo.3f9a1c2e",
  "sourceDir": "/Users/me/Documents/My Tableau Repository/DataApps/sales-demo-3f9a1c2e",
  "worksheetFile": "/Users/me/.tableau-mcp/cache/data-app-worksheet-1795046400000-k3j9x.xml",
  "extensionsDatasourceId": "federated.0abc123",
  "worksheetId": "sheet-sales",
  "worksheetName": "Sales by Region"
}
```
{/* /tool-details */}
