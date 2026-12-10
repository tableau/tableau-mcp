import { addAbortSignal, Readable } from 'stream';
import { z } from 'zod';

import { log } from '../../../logging/logger.js';
import { SseParser } from '../../../utils/sse.js';
import {
  CabuResponseCompleteEvent,
  cabuResponseCompleteEventSchema,
  CabuStreamErrorEvent,
  cabuStreamErrorEventSchema,
} from '../types/cabu.js';

export type CabuStreamResult =
  | { status: 'complete'; responseComplete?: CabuResponseCompleteEvent }
  | { status: 'error'; error: CabuStreamErrorEvent }
  | { status: 'incomplete'; responseComplete?: CabuResponseCompleteEvent };

export type DrainOptions = {
  /**
   * Ends the drain. A `TimeoutError` reason (from `AbortSignal.timeout`) resolves `incomplete`;
   * any other reason, such as the caller cancelling the tool call, rejects.
   */
  signal?: AbortSignal;
  /** Called with each event's name as it arrives, e.g. to report progress. */
  onEvent?: (eventName: string) => void;
};

/**
 * Drains CABU's `/stream` SSE body to its terminal event. Event order is `traceId` →
 * `classification_complete`(?) → `reasoning_complete` → `action_complete` → `response_complete`
 * → terminal `complete` (`{}`) or `error`. Only `response_complete` (the answer payload) and the
 * terminal events are parsed.
 *
 * A stream that ends without `complete`/`error`, or runs out of time, resolves `incomplete`: the
 * caller should treat any answer as unconfirmed. A transport failure (socket reset, caller abort)
 * rejects.
 */
export async function drainSseStream(
  stream: Readable,
  { signal, onEvent }: DrainOptions = {},
): Promise<CabuStreamResult> {
  // Decode as UTF-8 across chunks, so a multi-byte character split between two chunks survives.
  stream.setEncoding('utf8');
  if (signal) {
    addAbortSignal(signal, stream);
  }

  const parser = new SseParser();
  let responseComplete: CabuResponseCompleteEvent | undefined;

  try {
    // Returning from inside the loop destroys the stream.
    for await (const chunk of stream as AsyncIterable<string>) {
      for (const event of parser.push(chunk)) {
        onEvent?.(event.event);
        if (event.event === 'response_complete') {
          responseComplete = parseEvent(
            'response_complete',
            cabuResponseCompleteEventSchema,
            event.data,
          );
        } else if (event.event === 'complete') {
          return { status: 'complete', responseComplete };
        } else if (event.event === 'error') {
          return {
            status: 'error',
            error: parseEvent('error', cabuStreamErrorEventSchema, event.data) ?? {},
          };
        }
      }
    }
  } catch (error) {
    if (isTimeoutAbort(signal)) {
      return { status: 'incomplete', responseComplete };
    }
    throw error;
  }

  return { status: 'incomplete', responseComplete };
}

/** True when `signal` fired because an `AbortSignal.timeout` ran out, not because a caller cancelled. */
export function isTimeoutAbort(signal: AbortSignal | undefined): boolean {
  return (
    !!signal?.aborted && signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
  );
}

function parseEvent<T>(eventName: string, schema: z.ZodType<T>, data: string): T | undefined {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch (error) {
    logParseFailure(eventName, error);
    return undefined;
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    logParseFailure(eventName, result.error);
    return undefined;
  }
  return result.data;
}

function logParseFailure(eventName: string, error: unknown): void {
  log({
    level: 'warning',
    logger: 'rest-api',
    message: `Tableau Agent sent a ${eventName} event that failed to parse`,
    data: { error: error instanceof Error ? error.message : String(error) },
  });
}
