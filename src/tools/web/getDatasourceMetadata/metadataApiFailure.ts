import { ZodiosError } from '@zodios/core';
import { z } from 'zod';
import { isZodErrorLike } from 'zod-validation-error/v4';

import { parseTableauApiError } from '../../../sdks/tableau/tableauApiError.js';
import { isAxiosError } from '../../../utils/axios.js';
import { getExceptionMessage } from '../../../utils/getExceptionMessage.js';

export const metadataApiUnavailableReasonSchema = z.enum([
  'disabled-by-config',
  'http-error',
  'graphql-errors',
  'invalid-response',
  'no-match',
  'request-failed',
]);
export type MetadataApiUnavailableReason = z.infer<typeof metadataApiUnavailableReasonSchema>;

// What the tool result carries. Details that help support but not the model stay in the log.
export const metadataApiStatusSchema = z.object({
  unavailableReason: metadataApiUnavailableReasonSchema,
  httpStatus: z.number().optional(),
});
export type MetadataApiStatus = z.infer<typeof metadataApiStatusSchema>;

export type MetadataApiFailure = MetadataApiStatus & {
  tableauErrorCode?: string;
  graphqlErrors?: string[];
  // Zod issue paths and codes only: values can be customer data (descriptions, formulas).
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
      unavailableReason: 'http-error',
      httpStatus: error.response.status,
      ...(tableauError?.code && { tableauErrorCode: tableauError.code }),
      ...withGraphqlErrors(error.response.data),
    };
  }

  if (error instanceof ZodiosError) {
    const graphqlErrors = getGraphqlErrorMessages(error.data);
    if (graphqlErrors) {
      return { unavailableReason: 'graphql-errors', graphqlErrors };
    }
    if (isZodErrorLike(error.cause)) {
      return {
        unavailableReason: 'invalid-response',
        invalidPaths: error.cause.issues
          .slice(0, MAX_DETAILS)
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.code}`),
      };
    }
  }

  return {
    unavailableReason: 'request-failed',
    message: getExceptionMessage(error).slice(0, MAX_MESSAGE_LENGTH),
  };
}

function withGraphqlErrors(body: unknown): Pick<MetadataApiFailure, 'graphqlErrors'> {
  const graphqlErrors = getGraphqlErrorMessages(body);
  return graphqlErrors ? { graphqlErrors } : {};
}
