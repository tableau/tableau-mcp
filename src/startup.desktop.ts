import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

import { getDesktopConfig } from './config.desktop.js';
import { FileLogger, setFileLogger } from './logging/fileLogger.js';
import { log } from './logging/logger.js';
import { isNotificationLevel, notifier, setNotificationLevel } from './logging/notification.js';
import { DesktopMcpServer } from './server.desktop.js';

const DESKTOP_LOG_RETENTION_DAYS = 14;

export async function startDesktopProfile(): Promise<void> {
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

export function runServer(startServer: () => Promise<void>): void {
  startServer().catch((error) => {
    log({
      message: 'Fatal error when starting the server',
      level: 'error',
      logger: 'startup',
      data: error,
    });
    process.exit(1);
  });
}
