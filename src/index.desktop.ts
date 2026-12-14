#!/usr/bin/env node
import dotenv from 'dotenv';

import { getConfig } from './config.js';
import desktopPkg from './desktop/version.json';
import { FileLogger, setFileLogger } from './logging/fileLogger.js';
import { log } from './logging/logger.js';
import { isNotificationLevel } from './logging/notification.js';
import { startExpressServer } from './server/express.js';
import { initializeWebRuntime } from './server/webRuntime.js';
import { runServer, startDesktopProfile } from './startup.desktop.js';
import { resolveTransportProfile } from './transportProfile.js';

const serverVersion = desktopPkg.version;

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
// The npm package (index.desktop-npm.ts) serves only the stdio profile.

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

runServer(async () => {
  dotenv.config();
  // Profile is selected (and TRANSPORT validated) before any profile-specific config is
  // loaded: getDesktopConfig() requires stdio, getConfig() (web) requires SERVER/auth, so
  // we must not construct the wrong one — and an invalid transport must not fail open to
  // the HTTP path (see resolveTransportProfile).
  if (resolveTransportProfile(process.env.TRANSPORT) === 'desktop') {
    await startDesktopProfile();
  } else {
    await startWebProfile();
  }
});
