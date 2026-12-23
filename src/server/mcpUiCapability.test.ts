import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';

import {
  ClientCapabilitiesWithUiExtension,
  clientSupportsMcpUi,
  isKnownNoUiClient,
  resolveMcpAppsRenderable,
} from './mcpUiCapability.js';

describe('clientSupportsMcpUi', () => {
  it('returns undefined when capabilities are unknown', () => {
    expect(clientSupportsMcpUi(undefined)).toBeUndefined();
  });

  it('returns false when capabilities omit the UI extension (Claude Code CLI shape)', () => {
    expect(
      clientSupportsMcpUi({ roots: { listChanged: true }, elicitation: { form: {}, url: {} } }),
    ).toBe(false);
    expect(clientSupportsMcpUi({})).toBe(false);
    expect(clientSupportsMcpUi({ extensions: {} })).toBe(false);
  });

  it('returns true when the UI extension lists the MCP Apps MIME type', () => {
    expect(
      clientSupportsMcpUi({ extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } }),
    ).toBe(true);
  });

  it('returns true when the UI extension is advertised without a mimeTypes list', () => {
    expect(clientSupportsMcpUi({ extensions: { [EXTENSION_ID]: {} } })).toBe(true);
  });

  it('returns false when the UI extension lists only other MIME types', () => {
    expect(
      clientSupportsMcpUi({ extensions: { [EXTENSION_ID]: { mimeTypes: ['text/html'] } } }),
    ).toBe(false);
  });
});

describe('isKnownNoUiClient', () => {
  const ids = new Set(['https://cli.example.com/oauth/client-metadata.json', 'opaque-client-id']);

  it('is false for a missing client_id or an empty list', () => {
    expect(isKnownNoUiClient(undefined, ids)).toBe(false);
    expect(isKnownNoUiClient('https://cli.example.com/oauth/client-metadata.json')).toBe(false);
  });

  it('matches a listed metadata URL on origin + pathname, ignoring query, hash and host case', () => {
    expect(isKnownNoUiClient('https://CLI.example.com/oauth/client-metadata.json?v=2#x', ids)).toBe(
      true,
    );
  });

  it('does not match another path on the same host', () => {
    expect(isKnownNoUiClient('https://cli.example.com/oauth/web-client.json', ids)).toBe(false);
  });

  it('matches a non-URL client_id exactly', () => {
    expect(isKnownNoUiClient('opaque-client-id', ids)).toBe(true);
    expect(isKnownNoUiClient('opaque-client-id-2', ids)).toBe(false);
  });
});

describe('resolveMcpAppsRenderable', () => {
  const uiCapable: ClientCapabilitiesWithUiExtension = {
    extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } },
  };
  const noUi: ClientCapabilitiesWithUiExtension = { roots: { listChanged: true } };

  it.each<{
    label: string;
    headerOverride: false | undefined;
    capabilities: ClientCapabilitiesWithUiExtension | undefined;
    knownNoUiClient: boolean;
    unknownDefault: boolean;
    expected: boolean;
  }>([
    // 1. The header wins over everything, including advertised UI support.
    {
      label: 'header false beats UI-capable caps',
      headerOverride: false,
      capabilities: uiCapable,
      knownNoUiClient: false,
      unknownDefault: true,
      expected: false,
    },
    {
      label: 'header false with unknown caps',
      headerOverride: false,
      capabilities: undefined,
      knownNoUiClient: false,
      unknownDefault: true,
      expected: false,
    },
    // 2. Caps sent without the UI extension.
    {
      label: 'caps without the UI extension',
      headerOverride: undefined,
      capabilities: noUi,
      knownNoUiClient: false,
      unknownDefault: true,
      expected: false,
    },
    // 3. Known-no-UI client_id, even when caps say the client renders apps.
    {
      label: 'known-no-UI client beats UI-capable caps',
      headerOverride: undefined,
      capabilities: uiCapable,
      knownNoUiClient: true,
      unknownDefault: true,
      expected: false,
    },
    {
      label: 'known-no-UI client with unknown caps',
      headerOverride: undefined,
      capabilities: undefined,
      knownNoUiClient: true,
      unknownDefault: true,
      expected: false,
    },
    // 4. Advertised UI support beats the unknown default.
    {
      label: 'UI-capable caps with unknownDefault false',
      headerOverride: undefined,
      capabilities: uiCapable,
      knownNoUiClient: false,
      unknownDefault: false,
      expected: true,
    },
    // 5. Nothing decides: the config default.
    {
      label: 'unknown caps, default true',
      headerOverride: undefined,
      capabilities: undefined,
      knownNoUiClient: false,
      unknownDefault: true,
      expected: true,
    },
    {
      label: 'unknown caps, default false',
      headerOverride: undefined,
      capabilities: undefined,
      knownNoUiClient: false,
      unknownDefault: false,
      expected: false,
    },
  ])('$label → $expected', ({ expected, ...inputs }) => {
    expect(resolveMcpAppsRenderable(inputs)).toBe(expected);
  });
});
