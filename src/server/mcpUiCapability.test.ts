import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';

import {
  capabilitiesDeclareMcpApps,
  getRequestMcpAppsSupport,
  MCP_APPS_EXTENSION_ID,
} from './mcpUiCapability.js';

vi.unmock('@modelcontextprotocol/server');

const uiCapabilities = {
  extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } },
};

function envelope(protocolVersion: unknown, capabilities?: unknown): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: protocolVersion,
    ...(capabilities === undefined ? {} : { [CLIENT_CAPABILITIES_META_KEY]: capabilities }),
  };
}

describe('MCP_APPS_EXTENSION_ID', () => {
  it('matches the ext-apps extension id and the MCP App MIME type', () => {
    expect(MCP_APPS_EXTENSION_ID).toBe(EXTENSION_ID);
    expect(RESOURCE_MIME_TYPE).toBe('text/html;profile=mcp-app');
  });
});

describe('capabilitiesDeclareMcpApps', () => {
  it('is true when the UI extension lists the MCP App MIME type', () => {
    expect(capabilitiesDeclareMcpApps(uiCapabilities)).toBe(true);
    expect(
      capabilitiesDeclareMcpApps({
        extensions: {
          [MCP_APPS_EXTENSION_ID]: { mimeTypes: ['text/plain', RESOURCE_MIME_TYPE] },
          'example/other': {},
        },
      }),
    ).toBe(true);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'ui'],
    ['no extensions', {}],
    ['extensions that is not an object', { extensions: 'ui' }],
    [
      'another extension only',
      { extensions: { 'example/other': { mimeTypes: [RESOURCE_MIME_TYPE] } } },
    ],
    ['the UI extension as an empty object', { extensions: { [MCP_APPS_EXTENSION_ID]: {} } }],
    ['the UI extension as true', { extensions: { [MCP_APPS_EXTENSION_ID]: true } }],
    [
      'mimeTypes that is not an array',
      { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: RESOURCE_MIME_TYPE } } },
    ],
    [
      'mimeTypes without the MCP App type',
      { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: ['text/html'] } } },
    ],
    ['an empty mimeTypes', { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [] } } }],
  ])('is false for %s', (_label, capabilities) => {
    expect(capabilitiesDeclareMcpApps(capabilities)).toBe(false);
  });
});

describe('getRequestMcpAppsSupport', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', '2026-07-28'],
    ['an empty object', {}],
    ['a 2025 protocol version', envelope('2025-11-25', uiCapabilities)],
    ['a 2025-06-18 protocol version', envelope('2025-06-18', uiCapabilities)],
    ['a non-date protocol version', envelope('latest', uiCapabilities)],
    ['a numeric protocol version', envelope(20260728, uiCapabilities)],
    ['capabilities without a protocol version', { [CLIENT_CAPABILITIES_META_KEY]: uiCapabilities }],
  ])('treats %s as the legacy era', (_label, meta) => {
    expect(getRequestMcpAppsSupport(meta)).toEqual({ era: 'legacy' });
  });

  it('reports MCP Apps support for a 2026-07-28 request that declares it', () => {
    expect(getRequestMcpAppsSupport(envelope('2026-07-28', uiCapabilities))).toEqual({
      era: 'modern',
      protocolVersion: '2026-07-28',
      clientSupportsMcpApps: true,
    });
  });

  it('treats a later dated protocol version as the modern era', () => {
    expect(getRequestMcpAppsSupport(envelope('2027-01-15', uiCapabilities))).toEqual({
      era: 'modern',
      protocolVersion: '2027-01-15',
      clientSupportsMcpApps: true,
    });
  });

  it.each([
    ['no capabilities', undefined],
    ['empty capabilities', {}],
    [
      'the UI extension without the MCP App MIME type',
      { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: ['text/html'] } } },
    ],
    ['malformed capabilities', 'not-an-object'],
  ])('reports no MCP Apps support for a 2026-07-28 request with %s', (_label, capabilities) => {
    expect(getRequestMcpAppsSupport(envelope('2026-07-28', capabilities))).toEqual({
      era: 'modern',
      protocolVersion: '2026-07-28',
      clientSupportsMcpApps: false,
    });
  });

  it('decides each envelope on its own, with no memory of earlier calls', () => {
    const withUi = envelope('2026-07-28', uiCapabilities);
    const withoutUi = envelope('2026-07-28', {});

    expect(getRequestMcpAppsSupport(withUi)).toMatchObject({ clientSupportsMcpApps: true });
    expect(getRequestMcpAppsSupport(withoutUi)).toMatchObject({ clientSupportsMcpApps: false });
    expect(getRequestMcpAppsSupport(withUi)).toMatchObject({ clientSupportsMcpApps: true });
    expect(getRequestMcpAppsSupport({})).toEqual({ era: 'legacy' });
    expect(getRequestMcpAppsSupport(withoutUi)).toMatchObject({ clientSupportsMcpApps: false });
  });
});
