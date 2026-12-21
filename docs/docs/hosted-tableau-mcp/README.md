---
sidebar_position: 0
---

# Hosted Tableau MCP

Tableau MCP is available as a managed service on every Tableau Cloud pod, accessible at a single URL: **`https://mcp.tableau.com`**. It is the fastest way to get an AI agent talking to your Tableau Cloud site — no servers to deploy, no credentials to manage, and no infrastructure to maintain.

## Who it's for

The hosted service is intended for **Tableau Cloud customers** who want to connect AI agents (Claude, ChatGPT, Cursor, Slack, custom agents, etc.) to their Tableau site without standing up infrastructure. Tableau Server customers and Cloud customers who require self-hosted infrastructure should see [Enterprise Deployment](../enterprise/README.md).

## What you get

- **OAuth 2.1 authentication out of the box.** Every user signs in to their own Tableau Cloud identity. The MCP server then makes Tableau REST API calls *as that user*, so every existing per-user permission and access control is enforced automatically.
- **Pod-aware routing.** A single URL (`https://mcp.tableau.com`) works for every Tableau Cloud pod. Tableau Routing layer routes an authenticated OAuth request to the correct pod by inspecting OAuth token. See [Architecture](architecture.md) for details.
- **The full Tableau MCP tool catalog.** All tools documented in the [Web Tools](./category/web-tools) section are available, subject to your site's SKU entitlements and the signed-in user's permissions.
- **Continuously updated.** New tools and fixes ship to the hosted service automatically — no client-side upgrade required.

## Availability and scope

- Available to **Tableau Cloud customers on any SKU**.
- Not available for Tableau Server. Server customers should [self-host](../enterprise/tableau-server.md).
- Some tools require additional entitlements (e.g. Pulse Insight Briefs and Tableau Knowledge require Tableau+; the full Metadata API surface requires Data Management). Tools that require entitlements the signed-in user lacks will return an error at call time.

## Switching Tableau Cloud sites

A hosted Tableau MCP connection stays on one Tableau Cloud site: the site you approved at sign-in. To use a different site, disconnect that connection and sign in again.

Clients name this differently. Use the option that matches yours.

- Ask the client to reset the connection. This prompt is usually enough: `Reset my Tableau MCP connection so I can authenticate again`. The client then tells you the next step.
- In Slack, use the prompt above, then open the Tableau app and disconnect it. Then reconnect it and complete the sign-in prompt.
- In Claude, go to **Customize** → **Connectors**, select **Tableau**, and choose **Disconnect**. Then choose **Connect** to start sign-in again.
- In Claude Code, type `/mcp`, select **Tableau**, and choose **Re-authenticate**.
- In ChatGPT, go to **Settings** → **Plugins**, select **Tableau**, and choose **Reconnect**.

The Tableau Cloud consent page shows the site and username that will be used. Choose **Switch site** or **Switch username** if either is wrong, then approve access.

![Tableau Cloud OAuth consent page](./images/tableau-cloud-consent.png)

## Connect a client

See [Popular Client Integrations](./client-integrations.md) for step-by-step instructions for Slack, Claude, ChatGPT, and other common AI clients. In general, point any MCP-compatible client at `https://mcp.tableau.com` and complete the OAuth sign-in flow when prompted.

## Admin controls

- **Disable per site.** Tableau Cloud site administrators cannot disable the Tableau MCP hosted service. However, you can prevent hosted Tableau MCP from issuing tool calls against your site through the `EXCLUDE_TOOLS` variable in site settings. Use the [REST API](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_tableau_mcp.htm) to exclude all tool groups exposed in the Hosted Tableau MCP Server. You would supply the following payload: 

```json title="JSON"
{
  "mcpSiteSettings": {
    "settings": [
      {
        "key": "EXCLUDE_TOOLS",
        "value": "admin-insights,authoring,content,content-exploration,datasource,flow,insights,jobs,knowledge,mcp-apps,project,pulse,tasks,token-management,users,view,workbook"
      }
    ]
  }
}
```

```xml title="XML"
<tsRequest>
    <mcpSiteSettings>
        <settings>
            <key>EXCLUDE_TOOLS</key>
            <value>admin-insights,authoring,content,content-exploration,datasource,flow,insights,jobs,knowledge,mcp-apps,project,pulse,tasks,token-management,users,view,workbook</value>
        </settings>
    </mcpSiteSettings>
</tsRequest>
```

- **Per-user access.** Hosted MCP respects each user's existing site role and permissions; no separate provisioning is required.
- **Audit.** OAuth sign-ins and tool calls are logged via Tableau's standard activity and audit pipelines. Tool calls on the hosted service are described in [Activity logging](activity-logging.md).

## Data handling

The hosted service does not store your Tableau data. Each tool call is proxied to the same Tableau REST, VDS, Metadata, Pulse, and Knowledge APIs your Tableau Cloud site already exposes, using the signed-in user's access token. See the [Privacy Policy](../privacy.md) for the umbrella data-handling policy.

In this section:

- [Architecture](architecture.md): How hosted MCP routes each agent request to the signed-in user's Tableau Cloud pod.
- [Popular Client Integrations](client-integrations.md): Connect Slack, Claude, ChatGPT, and other MCP clients to `https://mcp.tableau.com`.
- [Activity logging](activity-logging.md): How hosted tool calls are recorded in Tableau Cloud Activity Log.
