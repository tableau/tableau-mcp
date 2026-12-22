---
sidebar_position: 1
---

# List Servers

Lists the Tableau servers this MCP server can connect to. Use it to find a server's `id` when the
user refers to a server by name, or to see which servers are available.

This tool takes no arguments.

:::note[Your own identity provider only]
Registered only when both are true:

- The MCP server uses [your own identity provider](../../configuration/mcp-config/oauth.md#use-your-own-identity-provider-self-hosted-only)
  with [`AUTH`](../../configuration/mcp-config/env-vars.md#auth)`=oauth`, so it signs in to Tableau
  with the user's token.
- A [server list](#server-list-file) is configured.
:::

## APIs called

None. The tool reads the server list the MCP server loaded at startup and makes no Tableau call. No
OAuth scope is required.

## Server list file

Set `SERVER_LIST_PATH` to the path of a JSON file that lists the servers:

```json
{
  "servers": [
    { "id": "prod", "url": "https://tableau.example.com", "description": "Production" },
    { "id": "finance", "url": "https://finance.example.com" }
  ]
}
```

- `servers` holds 1 to 50 entries. No other keys are allowed, in the file or in an entry.
- `id` is 1 to 64 letters, digits, `_` or `-`, starting with a letter or digit. Ids must be unique,
  ignoring case.
- `url` is an `http` or `https` origin: no username, password, path, query or fragment. URLs must
  be unique after normalization.
- `description` is optional, 1 to 200 characters.
- The list must include [`SERVER`](../../configuration/mcp-config/env-vars.md#server).

The file is read once at startup. If it is invalid, the MCP server does not start, and the error
names the file and the field but not its contents. Restart the MCP server to apply changes.

The list is also an allowlist. The MCP server sends the user's token only to servers on the list.
A sign-in to any other server fails with a `server-not-allowed` error before any request is sent.

Without `SERVER_LIST_PATH`, the MCP server connects only to `SERVER` and this tool is not
registered.

## Example result

```json
{
  "servers": [
    {
      "id": "prod",
      "url": "https://tableau.example.com",
      "description": "Production",
      "isDefault": true
    },
    {
      "id": "finance",
      "url": "https://finance.example.com",
      "isDefault": false
    }
  ]
}
```

- Servers are returned in file order.
- URLs are normalized: scheme and host are lowercased, and a default port and trailing slash are
  removed.
- `isDefault` is `true` only for `SERVER`, the server tools use when none is given.
