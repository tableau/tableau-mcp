import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';

import { clientSupportsMcpUi } from './mcpUiCapability.js';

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
