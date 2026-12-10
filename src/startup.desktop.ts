#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import dotenv from 'dotenv';

import pkg from '../package.json';
import { getDesktopConfig } from './config.desktop.js';
import { getConfig } from './config.js';
import { FileLogger, setFileLogger } from './logging/fileLogger.js';
import { log } from './logging/logger.js';
import { isNotificationLevel, notifier, setNotificationLevel } from './logging/notification.js';
import { DesktopMcpServer } from './server.desktop.js';
import { startExpressServer } from './server/express.js';
import { initializeWebRuntime } from './server/webRuntime.js';
import { resolveTransportProfile } from './transportProfile.js';

// Replaced at build time; undefined when run from source.
declare const NPM_PACKAGE: boolean | undefined;

const serverVersion = pkg.version;

const DESKTOP_LOG_RETENTION_DAYS = 14;

// The shipped tableau-mcp-desktop binary now serves BOTH profiles from one artifact,
// selected purely by TRANSPORT — so Tableau Agent can spawn the web/insights profile
// from the very same installed binary it launches for desktop authoring, without a
// second bundled artifact (Chiron insights "B1"):
//
//   TRANSPORT=stdio (default) -> desktop authoring profile: DesktopMcpServer over
//     stdio, driving the local Tableau Desktop via the External Client API. No
//     Tableau Server credentials.
//   TRANSPORT=http            -> web/insights profile: the Express server calling
//     Tableau Server/Cloud REST (OAuth or passthrough wg_session auth), mirroring the
//     http case of src/index.ts.
//
// stdio behaviour is unchanged for existing desktop consumers; http is additive.

async function startDesktopProfile(): Promise<void> {
  const config = getDesktopConfig();

  const notificationLevel = isNotificationLevel(config.defaultNotificationLevel)
    ? config.defaultNotificationLevel
    : 'debug';
  if (config.loggers.has('fileLogger')) {
    const fileLogger = new FileLogger({
      logDirectory: config.fileLoggerDirectory,
      fileNamePrefix: 'desktop-mcp-',
    });
    setFileLogger(fileLogger);
    void fileLogger.pruneOldLogs({ maxAgeDays: DESKTOP_LOG_RETENTION_DAYS });
  }

  const server = new DesktopMcpServer();
  await server.registerTools();
  await server.registerResources();
  server.mcpServer.server.setRequestHandler('logging/setLevel', async (request) => {
    setNotificationLevel(server.mcpServer, request.params.level);
    return {};
  });

  const transport = new StdioServerTransport();
  await server.mcpServer.connect(transport);

  setNotificationLevel(server.mcpServer, notificationLevel);
  notifier.info(server.mcpServer, `${server.name} v${server.version} running on stdio`);
}

async function startWebProfile(): Promise<void> {
  const config = getConfig();
  const { serverInfoReady } = await initializeWebRuntime(config);

  const notificationLevel = isNotificationLevel(config.defaultNotificationLevel)
    ? config.defaultNotificationLevel
    : 'debug';
  if (config.loggers.has('fileLogger')) {
    setFileLogger(new FileLogger({ logDirectory: config.fileLoggerDirectory }));
  }

  const { url } = await startExpressServer({
    basePath: 'tableau-mcp',
    config,
    logLevel: notificationLevel,
    // The bundled binary is spawned locally and may run without a base credential (passthrough
    // auth), so default to loopback even if the spawner doesn't set HTTP_HOST.
    host: config.httpHost || '127.0.0.1',
  });

  // Port is now open. Wait for server info before logging the ready message.
  await serverInfoReady;

  if (!config.oauth.enabled && config.auth !== 'passthrough') {
    log({
      message:
        '⚠️ TRANSPORT is "http" but OAuth is disabled! Your MCP server may not be protected from unauthorized access. Non-OAuth HTTP usage is intended only for testing/prototyping or deployments that are licensed and approved for user-based licensing (UBL). For general multi-user HTTP deployments, prefer OAuth. By explicitly disabling OAuth with DANGEROUSLY_DISABLE_OAUTH="true", confirm this matches your Tableau licensing/security guidance.',
      level: 'info',
      logger: 'startup',
    });
  }

  log({
    message: `tableau-mcp v${serverVersion} ${config.disableSessionManagement ? 'stateless ' : ''}streamable HTTP server available at ${url}`,
    level: 'info',
    logger: 'startup',
  });

  if (config.disableLogMasking) {
    log({ message: '⚠️ Log masking is disabled!', level: 'info', logger: 'startup' });
  }

  if (config.breakGlassDisableGlobally) {
    log({
      message:
        '⚠️ BREAK_GLASS_DISABLE_GLOBALLY is enabled! This means that the MCP server will be disabled globally and will return errors to all users!',
      level: 'info',
      logger: 'startup',
    });
  }
}

async function startServer(): Promise<void> {
  const npmPackage = typeof NPM_PACKAGE !== 'undefined' && NPM_PACKAGE;
  // The npm package starts in the user's project folder, whose .env is not ours to read.
  if (!npmPackage) {
    dotenv.config();
  }
  // Profile is selected (and TRANSPORT validated) before any profile-specific config is
  // loaded: getDesktopConfig() requires stdio, getConfig() (web) requires SERVER/auth, so
  // we must not construct the wrong one — and an invalid transport must not fail open to
  // the HTTP path (see resolveTransportProfile).
  const profile = resolveTransportProfile(process.env.TRANSPORT);
  if (npmPackage && profile !== 'desktop') {
    throw new Error(
      '@tableau/mcp-server-desktop runs over stdio only. For TRANSPORT=http, use @tableau/mcp-server.',
    );
  }
  if (profile === 'desktop') {
    await startDesktopProfile();
  } else {
    await startWebProfile();
  }
}

startServer().catch((error) => {
  log({
    message: 'Fatal error when starting the server',
    level: 'error',
    logger: 'startup',
    data: error,
  });
  process.exit(1);
});
