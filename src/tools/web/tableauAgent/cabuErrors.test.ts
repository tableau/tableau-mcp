import { AxiosError } from 'axios';

import { asTableauAgentError } from './cabuErrors.js';

function cesError(status: number, data?: unknown): AxiosError {
  return new AxiosError('failed', String(status), undefined, undefined, {
    status,
    data,
  } as never);
}

describe('asTableauAgentError', () => {
  it.each([
    ['the server flag', '403 FORBIDDEN "CABU WAII functionality is disabled"'],
    ['the site setting', 'The Tableau Agent Dashboard site setting is not enabled for this site.'],
  ])('maps a 403 for %s to not-enabled', (_label, errorMsg) => {
    const error = asTableauAgentError(
      cesError(403, { errorId: 'e1', errorMsg, errorCode: 'UNKNOWN_ERROR' }),
      { tool: 'ask' },
    );

    expect(error?.type).toBe('tableau-agent-not-enabled');
  });

  it.each(['start', 'ask'] as const)('maps a not-licensed 403 on %s to not-licensed', (tool) => {
    const error = asTableauAgentError(
      cesError(403, {
        errorId: 'e1',
        errorMsg: 'Tableau Agent is not licensed for this site.',
        errorCode: 'UNKNOWN_ERROR',
      }),
      { tool },
    );

    expect(error?.type).toBe('tableau-agent-not-licensed');
    expect(error?.getErrorText()).toContain('not licensed');
    expect(error?.getErrorText()).not.toContain('administrator must turn it on');
  });

  it.each([
    ['another errorMsg', { errorMsg: '403 FORBIDDEN "CABU worksheet viewing is disabled"' }],
    ['a workbook authorization error', { errorCode: 'WORKBOOK_AUTHORIZATION_ERROR' }],
    ['no body', undefined],
  ])('maps a 403 with %s to forbidden, not not-enabled', (_label, data) => {
    const error = asTableauAgentError(cesError(403, data), { tool: 'start' });

    expect(error?.type).toBe('tableau-agent-forbidden');
    expect(error?.getErrorText()).toContain('missing a scope');
    expect(error?.getErrorText()).not.toContain('CABU');
  });

  it('maps a 404 on ask to conversation-not-found, and leaves a 404 on start alone', () => {
    expect(asTableauAgentError(cesError(404), { tool: 'ask' })?.type).toBe(
      'tableau-agent-conversation-not-found',
    );
    expect(asTableauAgentError(cesError(404), { tool: 'start' })).toBeUndefined();
  });

  it('maps a 400 "Invalid conversationId" on ask to conversation-not-found', () => {
    const invalidConversation = cesError(400, {
      errorId: 'e1',
      errorMsg: '400 Invalid conversationId',
      errorCode: 'UNKNOWN_ERROR',
    });

    expect(asTableauAgentError(invalidConversation, { tool: 'ask' })?.type).toBe(
      'tableau-agent-conversation-not-found',
    );
  });

  it('leaves other 400s alone', () => {
    const parseError = cesError(400, { errorMsg: 'There was a problem parsing the request.' });

    expect(asTableauAgentError(parseError, { tool: 'ask' })).toBeUndefined();
    expect(asTableauAgentError(cesError(400), { tool: 'ask' })).toBeUndefined();
  });

  // Bodies as CES sent them in live probes, except the RLS one, which is taken from the CES source.
  it.each(['start', 'ask'] as const)(
    'maps the 400 for workbook data sources being off on %s to not-enabled',
    (tool) => {
      const error = asTableauAgentError(
        cesError(400, {
          errorCode: 'UNKNOWN_ERROR',
          errorMsg: '400 A vizql session is required for workbook datasources.',
        }),
        { tool },
      );

      expect(error?.type).toBe('tableau-agent-workbook-datasources-not-enabled');
    },
  );

  it.each(['start', 'ask'] as const)(
    'maps a row-level security 403 on %s to rls-blocked',
    (tool) => {
      const error = asTableauAgentError(
        cesError(403, {
          errorCode: 'WORKBOOK_RLS_BLOCKED',
          errorMsg: 'Workbook view filters reference user or passthrough functions',
        }),
        { tool },
      );

      expect(error?.type).toBe('tableau-agent-rls-blocked');
      expect(error?.getErrorText()).toContain('row-level security');
    },
  );

  it('maps a 403 for an unmatched embedded data source name to embedded-datasource-unresolved', () => {
    const error = asTableauAgentError(
      cesError(403, {
        errorCode: 'WORKBOOK_AUTHORIZATION_ERROR',
        errorMsg: 'No workbook connection matches a requested datasource',
      }),
      { tool: 'start' },
    );

    expect(error?.type).toBe('tableau-agent-embedded-datasource-unresolved');
  });

  it('maps a 429 to busy', () => {
    expect(asTableauAgentError(cesError(429), { tool: 'ask' })?.type).toBe('tableau-agent-busy');
  });

  it.each([
    ['a 500', cesError(500)],
    ['a non-axios error', new Error('boom')],
  ])('leaves %s alone', (_label, error) => {
    expect(asTableauAgentError(error, { tool: 'ask' })).toBeUndefined();
  });
});
