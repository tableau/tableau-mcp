---
sidebar_position: 18
---

# Publish Workbook

{/* availability */}
<span className="toolAvailability">Available November 2026 and later.</span>
{/* /availability */}

Publishes a TWB or TWBX workbook from a local file path or staged upload id to Tableau. TWB workbooks are validated up front and uploaded only when validation succeeds, with any blocking errors returned instead of publishing. TWBX workbooks are uploaded directly and validated by Tableau as part of publishing.

:::note[Not read-only]
This tool is not read-only and is not idempotent. Publishing reaches a remote Tableau site (`openWorld`).
:::

## APIs called

Talks to Tableau Cloud or Tableau Server.

- Validates and uploads a TWB, or uploads a TWBX, then publishes it.
- For project publishes, reads the published workbook's permission rules. This read is optional; see [Permissions after a project publish](#permissions-after-a-project-publish).

## Required arguments

### `name`

The name to give the published workbook.

## Optional arguments

### `overwrite`

Whether to overwrite an existing workbook with the same name in the selected destination. Defaults to `false`.

### `embedPublishedDataSourceCredentials`

Embeds the publishing user's identity in every connection from the workbook to a published data
source, like **Embed password** in Tableau Desktop. Unset means `false`.

Use it when viewers have no Tableau account of their own, for example On Demand Access users of an
embedded data app. Without an embedded identity, Tableau cannot authorize their queries to the
workbook's published data sources.

:::warning[Viewers query with your permissions]
Anyone who can view the published workbook queries its published data sources with the publishing
user's permissions, even if they have no access to those data sources themselves. Viewers who can
also web edit the workbook or download full data can run their own queries that way. The embedded
identity stays with the workbook, also if its owner changes, until the workbook is republished with
this parameter set to `false` or from Tableau Desktop without embedding. Database passwords are not
embedded.
:::

- Only available when both the MCP server operator and a site administrator enable
  [`PUBLISH_EMBED_PUBLISHED_DATASOURCE_CREDENTIALS_ENABLED`](../../configuration/mcp-config/env-vars.md#publish_embed_published_datasource_credentials_enabled).
  Otherwise the tool returns an error. These settings control embedding through this tool only:
  publishing from Tableau Desktop or directly through the REST API can still embed.
- When `overwrite` is `true` and this parameter is not set, the tool checks the workbook being
  replaced, whether or not embedding is enabled. If it embeds an identity for a published data
  source, or the check cannot be sure, the tool returns an error and asks you to choose. `true`
  embeds your identity instead, replacing the existing one (which may be another user's); `false`
  removes the embedding. On a site where embedding is not enabled, only `false` is possible through
  this tool. The check needs the optional `tableau:content:read` scope; without it, every such
  overwrite asks you to choose.
- The tool reads the server address of each published data source connection in the TWB (or the
  root TWB of a TWBX) and asks Tableau to embed credentials for it. Tableau always embeds the
  identity of the signed-in user; the request cannot name another user. If a published data source
  connection does not match any of those addresses, Tableau rejects the publish.
- With this parameter set to `true`, the tool returns an error instead of publishing when the
  workbook XML is larger than 64 MB, or when a TWBX does not have exactly one `.twb` at its root.
- The result lists the servers in `embeddedCredentialsForServers`. A warning is returned when the
  workbook has no published data source connections, or when some of them have no server address.
- Each publish request that asks Tableau to embed credentials writes a
  `publish-embed-credentials-audit` record to the `audit` logger.

{/* tool-details */}
## One of `workbookUploadId` or `workbookFilePath`

Exactly one of these must be provided — providing both, or neither, returns an error.

### `workbookUploadId`

The staged workbook upload id returned by [Request Workbook Upload](../../web-tools/workbooks/request-workbook-upload.md). Use
this for hosted clients that cannot pass a local path. Requires `MCP_S3_BUCKET` to be configured.

Example: `123e4567-e89b-42d3-a456-426614174000`

### `workbookFilePath`

Path to a local TWB or TWBX workbook file on the MCP server's filesystem. Only supported when staged
S3 uploads are not configured (i.e. `MCP_S3_BUCKET` is unset).

Example: `/path/to/Superstore.twbx`

## Destination: `projectId` or Personal Space

### `projectId`

The Tableau project LUID to publish the workbook into. Use
List Projects with
`capability: "Write"` to discover the projects you can
publish to. If this MCP server is configured with a bounded project context,
publishing to a project outside that context returns an error instead of publishing. When
provided, it is always used and `personalSpace` is ignored.

Example: `cbec32db-a4a2-4308-b5f0-4fc67322f359`

### `personalSpace`

Defaults to `true`. When `projectId` is omitted, the workbook is published into your **Personal
Space**. The tool resolves the caller's Personal Space LUID automatically and sends it as a location
to Tableau; do not pass a Personal Space LUID as `projectId`.

- `projectId` provided: published to that project; `personalSpace` is ignored.
- `projectId` omitted and `personalSpace` true or omitted: published to your Personal Space.
- `projectId` omitted and `personalSpace: false`: returns an error asking for `projectId`.

The tool never falls back to a shared or default project.

The bounded project context is not applied to the caller's own Personal Space; it continues to gate
only `projectId`. Personal Space resolution requires the `tableau:projects:read` OAuth scope, which
is included in the tool's publish scope set.

Example Personal Space request:

```json
{
  "name": "Q3 Sales Overview",
  "workbookFilePath": "/path/to/Superstore.twbx"
}
```

For Personal Space publishes, the tool returns an error without publishing anything if:

- your Personal Space could not be resolved,
- your Personal Space is read-only, or
- the site has direct-to-personal-space publishing disabled.

In addition, some servers accept the request but silently land the workbook in a default project
instead of honoring the Personal Space target. In that case the workbook **is** actually published —
just to an unintended location — and the tool still returns an error so you can delete it there if
unwanted, or republish by passing an explicit `projectId`.

## Response behavior

The tool returns one of two result shapes:

- **`status: "published"`:** the workbook was validated (TWB) or uploaded (TWBX) and published
  successfully. Includes the published workbook's data, its `url`, and any non-blocking `warnings`
  from validation.
- **`status: "invalid"`:** validation found blocking `errors` (TWB only). Nothing was published.
  `warnings` are still included alongside `errors`.

### Permissions after a project publish

A successful project publish attempts an optional permissions read and returns
`permissions`: the workbook's configured user/group permission rules. These rules are returned
unchanged in both `structuredContent` and the JSON text content. The tool does not select an
access message or append a published-data-source reminder; the authoring skill interprets the
output using existing task context.

If the optional read fails, publishing still succeeds and `permissionsNote` explains that the
rules could not be retrieved. Personal Space publishes skip the read and omit both permission
fields.

| Publish outcome | Permission fields |
| --- | --- |
| Project publish; permission read succeeds | `permissions` contains the returned rules, including an empty array if none were returned. |
| Project publish; permission read fails or consent is unavailable | `permissionsNote` explains the unavailable read; `permissions` is absent. |
| Personal Space publish | Neither field is returned; no permission read occurs. |

An omitted capability is not rewritten as a denial. An empty array means no configured rules
were returned, not that nobody has access. The rules do not determine each viewer's effective
access, and successful publishing does not verify permissions on a published parent data source.

## Example result (published)

```json
{
  "status": "published",
  "data": {
    "id": "222ea993-9391-4910-a167-56b3d19b4e3b",
    "name": "Q3 Sales Overview",
    "webpageUrl": "https://10ax.online.tableau.com/#/site/mcp-test/workbooks/1412200",
    "contentUrl": "Q3SalesOverview",
    "project": {
      "id": "cbec32db-a4a2-4308-b5f0-4fc67322f359",
      "name": "Marketing Analytics"
    }
  },
  "url": "https://10ax.online.tableau.com/#/site/mcp-test/views/Q3SalesOverview/Overview",
  "warnings": [
    {
      "severity": "WARNING",
      "message": "Unknown map source is used",
      "line": 245,
      "column": 18,
      "elementName": "map"
    }
  ],
  "permissions": []
}
```

## Example result (invalid)

```json
{
  "status": "invalid",
  "errors": [
    {
      "severity": "ERROR",
      "message": "Unable to connect to the data source",
      "line": 12,
      "column": 4,
      "elementName": "preferences"
    }
  ],
  "warnings": []
}
```
{/* /tool-details */}
