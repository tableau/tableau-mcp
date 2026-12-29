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
   * Whether an MCP-Apps card can ACTUALLY render for THIS client this session — i.e. the `mcp-apps`
   * feature is enabled AND the client advertised the UI capability AND it is not a known-incompatible
   * renderer. Distinct from the global `mcp-apps` flag: a tool is registered as an app-tool only when
   * all three hold (see server.web.ts registerTools). Tools that return an app-shaped card in their
   * app path (e.g. delete-content) MUST key that decision on THIS signal, not on the flag alone —
   * otherwise a plain-registered-but-flag-on client receives an unrenderable app payload that
   * degrades to a raw JSON blob (W-24212898). Absent/false ⇒ fall back to a readable text result.
   */
  mcpAppToolsRenderable?: boolean;
  /**
   * True when this call arrived on the 2026-07-28 per-request path, where `mcpAppToolsRenderable`
   * also reflects whether THIS request's client capabilities declare the MCP Apps UI extension.
   * Absent/false on the 2025 path. Lets a tool that still keys its 2025 behaviour on the global
   * `mcp-apps` flag switch to the per-request signal on 2026 only.
   */
  perRequestClientCapabilities?: boolean;
};

// An extension of the request fields that includes the TableauWebToolContext
export type TableauWebRequestHandlerExtra = TableauWebToolContext & {
  config: Config;
} & TableauRequestFields;

// An extension of ToolCallback that includes additional context in the extra parameter
export type TableauWebToolCallback<Args extends undefined | ToolParamsSchema = undefined> =
  TableauToolCallback<WebMcpServer, TableauWebRequestHandlerExtra, Args>;
