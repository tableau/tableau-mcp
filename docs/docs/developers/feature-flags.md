---
sidebar_position: 8
---

# Feature Flags

Control available features during development via `features.json` or a cloud-based feature flag service.

## Provider Selection

The feature gate system supports two providers, selected via the `FEATURE_GATE_PROVIDER` environment variable:

- **`server`** (default): File-based feature flags using `features.json` in the project root. Intended for on-premise Tableau Server deployments.
- **`cloud`**: Cloud-based feature flag service. Currently returns `false` for all features.

## Configuration

### Server Provider (File-Based)

Create a `features.json` file in the project root:

```json
{
  "mcpapps": true,
  "pulse": true,
  "oauth-embedded": false
}
```

**Location:** `features.json` in project root (no environment variable needed)

## Usage in Code

```typescript
import { getFeatureGate } from './features/init.js';

if (getFeatureGate().isFeatureEnabled('mcpapps')) {
  // MCP Apps logic here
}
```

## Behavior

- **Lazy initialization:** Feature gate loads config on first access
- **Features not listed:** Disabled by default
- **Invalid JSON or missing file:** All features disabled, error logged
- **Partial validation:** Invalid key-value pairs are skipped with a warning, valid pairs are loaded

## Adding a New Feature Flag

1. Add the feature name and default value to `features.json` (for server provider)
2. Use `getFeatureGate().isFeatureEnabled('your-feature')` in your code
3. No code changes needed to enable/disable - just update the JSON file (server provider) or the cloud service configuration (cloud provider)

## `mcp-protocol-2026`: per-request MCP Apps detection

`mcp-protocol-2026` (default `false`) lets the HTTP transport answer
[MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) requests. Each
such request is served by a server built for that request alone. A 2026-07-28 client sends its
capabilities in every request's `_meta`
([SEP-2575](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2575)), so the server
reads MCP Apps support from the request itself. It never relies on an earlier request or on a
handshake.

A request supports MCP Apps when both of these hold:

- `_meta["io.modelcontextprotocol/protocolVersion"]` is `2026-07-28` or later.
- `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/ui"].mimeTypes`
  includes `text/html;profile=mcp-app`.

This is the UI extension of
[SEP-1865 (MCP Apps)](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1865). See
also the [extensions overview](https://modelcontextprotocol.io/extensions/overview). A malformed
capabilities value means no support. The parser lives in `src/server/mcpUiCapability.ts`
(`getRequestMcpAppsSupport`).

### Gating matrix

| Request                                                 | `mcp-apps` | HITL tools (`delete-content`, `update-cloud-extract-refresh-task`)                                                      | App-only tools (`confirm-*`, `visibility: ['app']`)         |
| ------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Any request, `mcp-protocol-2026` off                    | any        | Unchanged: the 2025 behaviour below                                                                                     | Unchanged                                                   |
| 2025 (stdio, or HTTP `initialize`/session)              | off        | Plain tools, text preview + `confirmationToken`                                                                         | Not listed                                                  |
| 2025 (stdio, or HTTP `initialize`/session)              | on         | App tools with the confirm panel, unless the client is known not to render apps. Client capabilities are not consulted. | Listed, as before                                           |
| 2026-07-28, declares the UI extension and MIME type     | on         | App tools: the panel, and the model's `confirm: true` is closed                                                         | Listed                                                      |
| 2026-07-28, no UI extension (or no `mcp-app` MIME type) | on         | Plain tools: text preview + `confirmationToken`. `confirm: true` with the token applies the change.                     | Not listed. Nothing in a client without UI could call them. |
| 2026-07-28, any capabilities                            | off        | Plain tools, text preview + `confirmationToken`                                                                         | Not listed                                                  |

The known-incompatible client override (Claude without `mcp-apps-for-claude`) applies on both
protocol eras.

### Graceful degradation

A 2026-07-28 client without MCP Apps support never hits a dead end. The HITL tools fall back to the
two-phase text flow: the preview returns a `confirmationToken` in its text, and a `confirm: true`
call with that token applies the change. The model-driven confirm stays closed only for clients that
can render the panel, where the confirm tool is reachable through a human click. Tools read this
from `mcpAppToolsRenderable` on the tool context. The server folds the `mcp-apps` flag, the
known-incompatible client override and (on 2026-07-28) the request's capabilities into that one
value, on both eras, so a tool registered as a plain tool never returns the app panel.

On the 2025 path the server keys on the `mcp-apps` flag and the client-name override, as before.
Client capabilities are not consulted.

Each request is decided on its own, including `resources/read`: the `ui://` app resources are
registered only for a request that declares the UI extension, so a host fetching an app resource
must declare it on that request too.

### Transports and SDK

- **HTTP:** the 2026-07-28 path runs only when `mcp-protocol-2026` is on. It uses the SDK's
  `createMcpHandler`, and a request the SDK classifies as legacy stays on the 2025 path. The SDK
  validates the `_meta` envelope before the server is built, so a malformed `extensions` value is
  answered with `400`.
- **stdio:** the SDK serves only the 2025 protocol versions over stdio, so stdio is unchanged.
- **SDK:** `@modelcontextprotocol/server` 2.x exports the `_meta` keys (`PROTOCOL_VERSION_META_KEY`,
  `CLIENT_CAPABILITIES_META_KEY`). The MIME type comes from `@modelcontextprotocol/ext-apps`
  (`RESOURCE_MIME_TYPE`). No SDK upgrade is required.
