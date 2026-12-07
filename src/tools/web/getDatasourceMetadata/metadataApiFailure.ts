import { ZodiosError } from '@zodios/core';
import { z } from 'zod';
import { isZodErrorLike } from 'zod-validation-error/v4';

import { parseTableauApiError } from '../../../sdks/tableau/tableauApiError.js';
import { isAxiosError } from '../../../utils/axios.js';
import { getExceptionMessage } from '../../../utils/getExceptionMessage.js';

// Logged when Metadata API enrichment is skipped. Zod issue paths and codes only: values can be
// customer data (descriptions, formulas).
export type MetadataApiFailure = {
  reason: 'http-error' | 'graphql-errors' | 'invalid-response' | 'no-match' | 'request-failed';
  httpStatus?: number;
  tableauErrorCode?: string;
  graphqlErrors?: string[];
  invalidPaths?: string[];
  message?: string;
};

const MAX_DETAILS = 5;
const MAX_MESSAGE_LENGTH = 200;

const graphqlErrorsSchema = z.object({
  errors: z.array(z.object({ message: z.string() }).passthrough()).nonempty(),
});

export function getGraphqlErrorMessages(body: unknown): string[] | undefined {
  const parsed = graphqlErrorsSchema.safeParse(body);
  if (!parsed.success) return undefined;
  return parsed.data.errors
    .slice(0, MAX_DETAILS)
    .map((error) => error.message.slice(0, MAX_MESSAGE_LENGTH));
}

export function describeMetadataApiError(error: unknown): MetadataApiFailure {
  if (isAxiosError(error) && error.response) {
    const tableauError = parseTableauApiError(error);
    return {
      reason: 'http-error',
      httpStatus: error.response.status,
      ...(tableauError?.code && { tableauErrorCode: tableauError.code }),
      ...withGraphqlErrors(error.response.data),
    };
  }

  if (error instanceof ZodiosError) {
    const graphqlErrors = getGraphqlErrorMessages(error.data);
    if (graphqlErrors) {
      return { reason: 'graphql-errors', graphqlErrors };
    }
    if (isZodErrorLike(error.cause)) {
      return {
        reason: 'invalid-response',
        invalidPaths: error.cause.issues
          .slice(0, MAX_DETAILS)
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.code}`),
      };
    }
  }

  return {
    reason: 'request-failed',
    message: getExceptionMessage(error).slice(0, MAX_MESSAGE_LENGTH),
  };
}

function withGraphqlErrors(body: unknown): Pick<MetadataApiFailure, 'graphqlErrors'> {
  const graphqlErrors = getGraphqlErrorMessages(body);
  return graphqlErrors ? { graphqlErrors } : {};
}
