# Tableau MCP for Tableau Desktop

[![npm](https://img.shields.io/npm/v/@tableau/mcp-server-desktop)](https://www.npmjs.com/package/@tableau/mcp-server-desktop)

An MCP server that lets an AI tool author workbooks in a running copy of Tableau Desktop. It talks
to Desktop on the same computer through the External Client API, over stdio.

For Tableau Server and Tableau Cloud, use [`@tableau/mcp-server`](https://www.npmjs.com/package/@tableau/mcp-server)
instead.

## Requirements

- [Node.js](https://nodejs.org/en/download) 22.7.5 or later.
- Tableau Desktop running on the same computer, with the External Client API turned on. Follow
  [Use Tableau Studio Headless](https://help.tableau.com/current/api/studio-dev-guide/en-us/use-tableau-studio-headless.html),
  then restart Desktop.

## Use it

Add the server to your AI tool's MCP configuration:

```json
{
  "mcpServers": {
    "tableau-desktop": {
      "command": "npx",
      "args": ["-y", "@tableau/mcp-server-desktop@latest"],
      "env": {
        "PRODUCT_TELEMETRY_ENABLED": "false"
      }
    }
  }
}
```

Write `@latest` out. Without a version, `npx` can keep reusing the copy it downloaded first.

The package does not read a `.env` file. Set its settings in the `env` block of your MCP client's
server config, as above.

If more than one AI tool runs this server, give each one its own cache folder: set
`TABLEAU_MCP_CACHE_DIR` to a different absolute path in each tool's `env` block. Otherwise, when
two tools edit the same worksheet, one can pick up the other's edits before they are applied.

In Claude Code, the `tableau-desktop` plugin from the
[Tableau plugin](https://github.com/tableau/tableau-plugin) marketplace runs this server for you.
If you use it, don't also add the server by hand.

The server starts without Desktop running. Tools that need Desktop say so when you call them. If
more than one Desktop is open, call `list-instances` and pass the session it returns.

## Configuration

This package reads settings from its environment only. It does not read a `.env` file from the
folder it starts in. For the settings it reads, see the
[environment variable reference](https://tableau.github.io/tableau-mcp/docs/configuration/mcp-config/env-vars#desktop).

The package runs over stdio only. To run the Web server over HTTP, use `@tableau/mcp-server` or
the hosted Tableau MCP server.

## More

- [Documentation](https://tableau.github.io/tableau-mcp/docs/getting-started/desktop)
- [Source](https://github.com/tableau/tableau-mcp)
