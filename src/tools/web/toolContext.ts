import { Config } from '../../config.js';
import { OverridableConfig } from '../../overridableConfig.js';
import { WebMcpServer } from '../../server.web.js';
import { TableauAuthInfo } from '../../server/oauth/schemas.js';
import {
  TableauRequestFields,
  TableauToolCallback,
  TableauToolContext,
  ToolParamsSchema,
} from '../toolContext.js';

// Additional context available to all web tool callbacks
export type TableauWebToolContext = TableauToolContext<WebMcpServer> & {
  _userLuid?: string;
  _siteLuid?: string;

  tableauAuthInfo: TableauAuthInfo | undefined;
  getConfigWithOverrides: () => Promise<OverridableConfig>;
  getSiteLuid: () => string;
  getSiteName: () => string;
  getUserLuid: () => string;
  setSiteLuid?: (siteLuid: string) => void;
  setUserLuid?: (userLuid: string) => void;
  /**
   * Whether an MCP-Apps card can ACTUALLY render for THIS client: the `mcp-apps` feature is
   * enabled, the client is not a known-incompatible renderer, and it is not known to lack MCP-Apps
   * UI support (its `X-Tableau-MCP-Config` header holds `MCP_APPS_RENDERABLE=false`, it sent
   * capabilities without the UI extension, or its client_id is on the known-no-UI list). Unknown
   * capabilities (stateless HTTP) follow `config.unknownUiCapabilityRendersApps`, true by default
   * (see resolveMcpAppsRenderable in server/mcpUiCapability.ts). Distinct from the
   * global `mcp-apps` flag: a tool is registered as an app-tool only when this holds (see
   * server.web.ts `_registerWebTool`). Tools that return an app-shaped card in their
   * app path (e.g. delete-content) MUST key that decision on THIS signal, not on the flag alone —
   * otherwise a plain-registered-but-flag-on client receives an unrenderable app payload that
   * degrades to a raw JSON blob (W-24212898). Absent/false ⇒ fall back to a readable text result.
   */
  mcpAppToolsRenderable?: boolean;
};

// An extension of the request fields that includes the TableauWebToolContext
export type TableauWebRequestHandlerExtra = TableauWebToolContext & {
  config: Config;
} & TableauRequestFields;

// An extension of ToolCallback that includes additional context in the extra parameter
export type TableauWebToolCallback<Args extends undefined | ToolParamsSchema = undefined> =
  TableauToolCallback<WebMcpServer, TableauWebRequestHandlerExtra, Args>;
