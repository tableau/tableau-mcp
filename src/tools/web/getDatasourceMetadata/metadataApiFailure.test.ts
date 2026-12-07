import { ZodiosError } from '@zodios/core';
import { AxiosError } from 'axios';

import { graphqlResponse } from '../../../sdks/tableau/apis/metadataApi.js';
import { describeMetadataApiError } from './metadataApiFailure.js';

function zodiosErrorFor(body: unknown): ZodiosError {
  return new ZodiosError(
    'Invalid response',
    undefined,
    body,
    graphqlResponse.safeParse(body).error,
  );
}

describe('describeMetadataApiError', () => {
  it('reports the HTTP status and Tableau error code', () => {
    const error = new AxiosError('Request failed with status code 403');
    error.response = { status: 403, data: { error: { code: '403157' } } } as AxiosError['response'];
    expect(describeMetadataApiError(error)).toEqual({
      unavailableReason: 'http-error',
      httpStatus: 403,
      tableauErrorCode: '403157',
    });
  });

  it('reports GraphQL errors from a data: null response', () => {
    const error = zodiosErrorFor({ data: null, errors: [{ message: 'Catalog unavailable' }] });
    expect(describeMetadataApiError(error)).toEqual({
      unavailableReason: 'graphql-errors',
      graphqlErrors: ['Catalog unavailable'],
    });
  });

  it('reports schema mismatch paths without values', () => {
    const error = zodiosErrorFor({
      data: {
        publishedDatasources: [{ name: 'Sales', description: 'secret', owner: null, fields: [] }],
      },
    });
    const failure = describeMetadataApiError(error);
    expect(failure).toEqual({
      unavailableReason: 'invalid-response',
      invalidPaths: ['data.publishedDatasources.0.owner: invalid_type'],
    });
    expect(JSON.stringify(failure)).not.toContain('secret');
  });

  it('falls back to request-failed', () => {
    expect(describeMetadataApiError(new Error('boom'))).toEqual({
      unavailableReason: 'request-failed',
      message: 'boom',
    });
  });
});
