import { ZodiosEndpointDefinitions } from '@zodios/core';
import { addAbortSignal, Readable } from 'stream';

import { AxiosRequestConfig, isAxiosError } from '../../../utils/axios.js';
import { milliseconds } from '../../../utils/milliseconds.js';
import { buildRestPath } from '../../routeSafety/core.js';
import { createGuardedZodios } from '../../routeSafety/zodios.js';
import { RestApiCredentials } from '../restApi.js';
import {
  CabuAvailabilityResponse,
  cabuAvailabilityResponseSchema,
  CabuConversationRequest,
  CabuConversationResponse,
  cabuConversationResponseSchema,
  CabuUtteranceRequest,
  CabuUtteranceResponse,
  cabuUtteranceResponseSchema,
} from '../types/cabu.js';
import AuthenticatedMethods from './authenticatedMethods.js';
import { CabuStreamResult, drainSseStream, isTimeoutAbort } from './cabuStream.js';

// CABU's `/stream` endpoints are guarded by `StreamEndpointFilter`, which requires a `Cookie:
// XSRF-TOKEN=...` paired with a matching `X-XSRF-TOKEN` header. The filter checks the two match
// each other, not any particular value, so this is a fixed double-submit token, not a secret.
const XSRF_TOKEN_VALUE = 'tableau-mcp';

// Every CABU call is a raw POST/GET (the stream GETs need a raw streaming response), so there
// are no typed Zodios aliases to declare.
const cabuApis = [] as const satisfies ZodiosEndpointDefinitions;

/**
 * A point in time (`Date.now()` ms) by which a whole multi-request operation must finish. One
 * deadline shared across a turn's POST and stream GET keeps the turn within one timeout budget.
 */
export type Deadline = number;

/**
 * CABU (Tableau Agent) methods of the CES REST API. CES keeps conversation context server-side,
 * keyed by `conversationId`, so no cookie is captured or replayed between calls.
 */
export default class CabuMethods extends AuthenticatedMethods<typeof cabuApis> {
  private readonly _timeoutMs: number;
  private readonly _signal?: AbortSignal;

  constructor(baseUrl: string, creds: RestApiCredentials, axiosConfig: AxiosRequestConfig) {
    super(createGuardedZodios(baseUrl, cabuApis, { axiosConfig }), creds);
    this._timeoutMs = axiosConfig.timeout || milliseconds.fromMinutes(10);
    this._signal = axiosConfig.signal instanceof AbortSignal ? axiosConfig.signal : undefined;
  }

  /** A deadline one request timeout from now. */
  newDeadline = (): Deadline => Date.now() + this._timeoutMs;

  /** Whether Tableau Agent is available to the signed-in user on the current site. */
  getAvailability = async (): Promise<CabuAvailabilityResponse> => {
    const response = await this._apiClient.axios.get(buildRestPath('availability'), {
      headers: this.authHeader.headers,
    });

    return cabuAvailabilityResponseSchema.parse(response.data);
  };

  /** Starts a CABU conversation and returns the server's `conversationId` plus the datasource entries it resolved. */
  startConversation = async (body: CabuConversationRequest): Promise<CabuConversationResponse> => {
    const response = await this._apiClient.axios.post(buildRestPath('conversations'), body, {
      headers: this.authHeader.headers,
    });

    return cabuConversationResponseSchema.parse(response.data);
  };

  /** Sends one utterance on an existing conversation and returns the `utteranceId` to pass to `streamUtterance`. */
  askUtterance = async (
    conversationId: string,
    body: CabuUtteranceRequest,
    deadline: Deadline = this.newDeadline(),
  ): Promise<CabuUtteranceResponse> => {
    const response = await this._apiClient.axios.post(
      buildRestPath('conversations', conversationId, 'utterances'),
      body,
      { headers: this.authHeader.headers, timeout: remainingMs(deadline) },
    );

    return cabuUtteranceResponseSchema.parse(response.data);
  };

  /** Opens the SSE stream for one utterance and drains it to its terminal event or the deadline. */
  streamUtterance = async (
    conversationId: string,
    utteranceId: string,
    {
      deadline = this.newDeadline(),
      onEvent,
    }: { deadline?: Deadline; onEvent?: (eventName: string) => void } = {},
  ): Promise<CabuStreamResult> => {
    return this._drain(
      ['conversations', conversationId, 'utterances', utteranceId, 'stream'],
      deadline,
      onEvent,
    );
  };

  /**
   * Waits on a conversation's field-value sampling stream until CES reports it finished, or until
   * `timeoutMs`. CES samples in the background with the caller's session, so a caller that signs
   * out right after `startConversation` cancels it.
   */
  waitForSampling = async (
    conversationId: string,
    timeoutMs: number,
  ): Promise<CabuStreamResult> => {
    return this._drain(
      ['conversations', conversationId, 'sampling', 'stream'],
      Date.now() + timeoutMs,
    );
  };

  private async _drain(
    pathSegments: Array<string>,
    deadline: Deadline,
    onEvent?: (eventName: string) => void,
  ): Promise<CabuStreamResult> {
    const signal = this._deadlineSignal(deadline);
    let stream: Readable;
    try {
      stream = await this._getStream(pathSegments, signal);
    } catch (error) {
      // The deadline can run out before the response headers arrive.
      if (isTimeoutAbort(signal)) {
        return { status: 'incomplete' };
      }
      throw error;
    }
    return drainSseStream(stream, { signal, onEvent });
  }

  // For a `responseType: 'stream'` request, axios's `timeout` covers only the wait for the
  // response to start. An abort signal covers both the headers and the body.
  private _deadlineSignal(deadline: Deadline): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(remainingMs(deadline));
    return this._signal ? AbortSignal.any([this._signal, timeoutSignal]) : timeoutSignal;
  }

  private async _getStream(pathSegments: Array<string>, signal: AbortSignal): Promise<Readable> {
    try {
      const response = await this._apiClient.axios.get(buildRestPath(...pathSegments), {
        headers: {
          ...this.authHeader.headers,
          Cookie: `XSRF-TOKEN=${XSRF_TOKEN_VALUE}`,
          'X-XSRF-TOKEN': XSRF_TOKEN_VALUE,
        },
        responseType: 'stream',
        // The signal enforces the deadline; turn off the instance-wide timeout.
        timeout: 0,
        signal,
      });
      return response.data;
    } catch (error) {
      // On a 4xx/5xx, axios leaves the error body as an unread stream that holds the socket. Read
      // it so callers can tell CES's 403s apart, then close it.
      if (isAxiosError(error) && error.response?.data instanceof Readable) {
        error.response.data = await readErrorBody(error.response.data, signal);
      }
      throw error;
    }
  }
}

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const ERROR_BODY_TIMEOUT_MS = 5_000;

/** Reads a small error body as JSON (or text), giving up on a slow or oversized one. */
async function readErrorBody(stream: Readable, signal: AbortSignal): Promise<unknown> {
  addAbortSignal(AbortSignal.any([signal, AbortSignal.timeout(ERROR_BODY_TIMEOUT_MS)]), stream);
  const chunks: Array<Buffer> = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
      size += chunk.length;
      if (size >= MAX_ERROR_BODY_BYTES) {
        break;
      }
    }
  } catch {
    // An unreadable body leaves just the status to go on.
  } finally {
    stream.destroy();
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return text || undefined;
  }
}

function remainingMs(deadline: Deadline): number {
  return Math.max(deadline - Date.now(), 1);
}
