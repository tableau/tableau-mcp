import { decodeConversationToken, encodeConversationToken } from './cabuConversationToken.js';

describe('encodeConversationToken / decodeConversationToken', () => {
  const fields = {
    conversationId: 'conversation-1',
    scope: 'tenant-123',
    datasources: [
      {
        sdmName: 'Superstore',
        datasourceLuid: 'ds-luid-1',
        datasourceName: 'Superstore',
        vdsDatasourceLuid: 'vds-luid-1',
      },
    ],
    localization: { locale: 'en-US', language: 'en' },
    embedded: false,
  };

  it('round-trips the conversation fields, including workbookLuid and parentLuid', () => {
    const withTurnFields = { ...fields, workbookLuid: 'wb-luid-1', parentLuid: 'chat-luid-1' };

    expect(decodeConversationToken(encodeConversationToken(withTurnFields))).toEqual(
      withTurnFields,
    );
  });

  it('round-trips businessPreferences, and leaves them out when empty', () => {
    const withPreferences = {
      ...fields,
      businessPreferences: ['Fiscal year starts Feb 1.', 'Pipe means open pipeline.'],
    };
    expect(decodeConversationToken(encodeConversationToken(withPreferences))).toEqual(
      withPreferences,
    );

    const empty = encodeConversationToken({ ...fields, businessPreferences: [] });
    expect(JSON.parse(Buffer.from(empty, 'base64url').toString('utf8'))).not.toHaveProperty(
      'businessPreferences',
    );
  });

  // The token is unsigned, so a caller can edit the list between turns.
  it.each([
    ['more than 50 entries', Array.from({ length: 51 }, (_, i) => `Rule ${i}`), 'at most 50'],
    ['a rule over 8000 characters', ['a'.repeat(8001)], 'at most 8000'],
    ['an empty entry', ['Rule', '  '], 'must not be empty'],
    ['a multi-line entry', ['Rule\n# Another heading'], 'single line'],
  ])('rejects a token whose businessPreferences have %s', (_, businessPreferences, message) => {
    const token = encodeConversationToken({ ...fields, businessPreferences });
    expect(() => decodeConversationToken(token)).toThrow(message);
    expect(() => decodeConversationToken(token)).toThrow(/Start a new conversation/);
  });

  it('rejects businessPreferences that are a string instead of a list', () => {
    const token = Buffer.from(
      JSON.stringify({ ...fields, businessPreferences: '# Rule' }),
      'utf8',
    ).toString('base64url');
    expect(() => decodeConversationToken(token)).toThrow(/invalid or corrupted/);
  });

  it('encodes as base64url and leaves out null fields', () => {
    const encoded = encodeConversationToken({
      ...fields,
      datasources: [{ datasourceLuid: 'ds-luid-1', workbookDatasourceId: null, sdmName: '?>?>' }],
    });

    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeConversationToken(encoded).datasources).toEqual([
      { datasourceLuid: 'ds-luid-1', sdmName: '?>?>' },
    ]);
  });

  it('leaves out the default localization and embedded, and restores them on decode', () => {
    const encoded = encodeConversationToken(fields);
    const json = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));

    expect(json).not.toHaveProperty('localization');
    expect(json).not.toHaveProperty('embedded');
    expect(decodeConversationToken(encoded)).toEqual(fields);
  });

  it('keeps a non-default localization and embedded', () => {
    const custom = { ...fields, localization: { locale: 'fr-FR', language: 'fr' }, embedded: true };

    expect(decodeConversationToken(encodeConversationToken(custom))).toEqual(custom);
  });

  // Tokens issued before this change carry the defaults and use the standard alphabet.
  it('round-trips the embedded data source marker, and leaves it out when false', () => {
    const marked = { ...fields, workbookLuid: 'wb-luid-1', embeddedDatasource: true };
    expect(decodeConversationToken(encodeConversationToken(marked))).toEqual(marked);

    const unmarked = encodeConversationToken({ ...fields, embeddedDatasource: false });
    expect(Buffer.from(unmarked, 'base64url').toString()).not.toContain('embeddedDatasource');
    expect(decodeConversationToken(unmarked)).not.toHaveProperty('embeddedDatasource');
  });

  it('still decodes a standard-base64 token', () => {
    const token = Buffer.from(JSON.stringify({ ...fields, scope: '?>?>' }), 'utf8').toString(
      'base64',
    );
    expect(token).toMatch(/[+/]/);

    expect(decodeConversationToken(token)).toEqual({ ...fields, scope: '?>?>' });
  });

  it('produces an opaque (non-JSON-looking) string', () => {
    const encoded = encodeConversationToken(fields);

    expect(() => JSON.parse(encoded)).toThrow();
  });

  it('throws a clear error when the token is not valid base64 JSON', () => {
    expect(() => decodeConversationToken('not-valid-base64-json')).toThrow(
      /conversationToken.*invalid|corrupt/i,
    );
  });

  it.each([
    ['does not match the expected shape', { foo: 'bar' }],
    ['is missing the conversationId', { ...fields, conversationId: undefined }],
  ])('throws a clear error when the decoded JSON %s', (_, value) => {
    const token = Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

    expect(() => decodeConversationToken(token)).toThrow(/conversationToken.*invalid|corrupt/i);
  });
});
