import { ZodiosError } from '@zodios/core';
import { AxiosError, AxiosHeaders, AxiosResponse } from 'axios';

import { graphqlResponse } from '../../../sdks/tableau/apis/metadataApi.js';
import { describeMetadataApiError, getGraphqlErrorMessages } from './metadataApiFailure.js';

function axiosErrorWith(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() };
  const response: AxiosResponse = { status, statusText: '', data, headers: {}, config };
  return new AxiosError(
    `Request failed with status code ${status}`,
    'ERR_BAD_REQUEST',
    config,
    {},
    response,
  );
}

function zodiosValidationErrorFor(body: unknown): ZodiosError {
  const parsed = graphqlResponse.safeParse(body);
  if (parsed.success) throw new Error('expected the body to fail the schema');
  return new ZodiosError('Zodios: Invalid response', undefined, body, parsed.error);
}

describe('describeMetadataApiError', () => {
  it('reports the HTTP status and Tableau error code of a REST-style error body', () => {
    const error = axiosErrorWith(403, { error: { code: '403157', summary: 'Forbidden' } });
    expect(describeMetadataApiError(error)).toEqual({
      unavailableReason: 'http-error',
      httpStatus: 403,
      tableauErrorCode: '403157',
    });
  });

  it('keeps GraphQL error messages from a non-2xx body', () => {
    const error = axiosErrorWith(400, { errors: [{ message: 'Validation error' }] });
    expect(describeMetadataApiError(error)).toEqual({
      unavailableReason: 'http-error',
      httpStatus: 400,
      graphqlErrors: ['Validation error'],
    });
  });

  it('classifies a 200 with data: null and errors as graphql-errors, not invalid-response', () => {
    const error = zodiosValidationErrorFor({
      data: null,
      errors: [{ message: 'Catalog is unavailable', path: ['publishedDatasources'] }],
    });
    expect(describeMetadataApiError(error)).toEqual({
      unavailableReason: 'graphql-errors',
      graphqlErrors: ['Catalog is unavailable'],
    });
  });

  it('reports only issue paths for a schema mismatch, never the values', () => {
    const error = zodiosValidationErrorFor({
      data: {
        publishedDatasources: [
          {
            name: 'Sales',
            description: 'secret description',
            owner: null,
            fields: [
              {
                name: 'Profit',
                isHidden: false,
                description: 'secret field description',
                descriptionInherited: null,
                fullyQualifiedName: null,
                __typename: 'ColumnField',
              },
            ],
          },
        ],
      },
    });
    const failure = describeMetadataApiError(error);
    expect(failure).toEqual({
      unavailableReason: 'invalid-response',
      invalidPaths: [
        'data.publishedDatasources.0.owner: invalid_type',
        'data.publishedDatasources.0.fields.0.fullyQualifiedName: invalid_type',
      ],
    });
    expect(JSON.stringify(failure)).not.toContain('secret');
  });

  it('falls back to request-failed with a bounded message for anything else', () => {
    const failure = describeMetadataApiError(new Error('x'.repeat(500)));
    expect(failure.unavailableReason).toBe('request-failed');
    expect(failure.message).toHaveLength(200);
  });

  it('treats an axios error without a response (network failure) as request-failed', () => {
    const error = new AxiosError('socket hang up', 'ECONNRESET');
    expect(describeMetadataApiError(error)).toEqual({
      unavailableReason: 'request-failed',
      message: 'socket hang up',
    });
  });
});

describe('getGraphqlErrorMessages', () => {
  it('returns undefined when there are no errors', () => {
    expect(getGraphqlErrorMessages({ data: {} })).toBeUndefined();
    expect(getGraphqlErrorMessages({ errors: [] })).toBeUndefined();
    expect(getGraphqlErrorMessages(undefined)).toBeUndefined();
  });

  it('caps the number and length of messages', () => {
    const errors = Array.from({ length: 8 }, () => ({ message: 'y'.repeat(300) }));
    const messages = getGraphqlErrorMessages({ errors });
    expect(messages).toHaveLength(5);
    expect(messages?.[0]).toHaveLength(200);
  });
});
