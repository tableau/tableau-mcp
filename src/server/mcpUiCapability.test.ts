import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';

import { clientSupportsMcpUi, isKnownNoUiClient } from './mcpUiCapability.js';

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
