#!/usr/bin/env node
import { runServer, startDesktopProfile } from './startup.desktop.js';
import { resolveTransportProfile } from './transportProfile.js';

// The npm package starts in the user's project folder, whose .env is not ours to read.
runServer(async () => {
  if (resolveTransportProfile(process.env.TRANSPORT) !== 'desktop') {
    throw new Error(
      '@tableau/mcp-server-desktop runs over stdio only. For TRANSPORT=http, use @tableau/mcp-server.',
    );
  }
  await startDesktopProfile();
});
