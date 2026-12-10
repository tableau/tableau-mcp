import { Readable } from 'stream';
import { describe, expect, it, vi } from 'vitest';

import { log } from '../../../logging/logger.js';
import { drainSseStream } from './cabuStream.js';

vi.mock('../../../logging/logger.js', () => ({ log: vi.fn() }));

function fakeStream(chunks: Array<string | Buffer>): Readable {
  const stream = new Readable({ read() {} });
  for (const chunk of chunks) {
    stream.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  stream.push(null);
  return stream;
}

describe('drainSseStream', () => {
  it('resolves complete with the parsed response_complete payload once `complete` arrives', async () => {
    const stream = fakeStream([
      'event: response_complete\ndata: {"node":"response","response":"42 orders"}\n\n',
      'event: complete\ndata: {}\n\n',
    ]);

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'complete',
      responseComplete: { node: 'response', response: '42 orders' },
    });
  });

  it('reports every event name to onEvent, in order', async () => {
    const stream = fakeStream([
      'event: traceId\ndata: {"traceId":"abc"}\n\n',
      'event: classification_complete\ndata: {}\n\n',
      'event: reasoning_complete\ndata: {}\n\n',
      'event: action_complete\ndata: {}\n\n',
      'event: response_complete\ndata: {"node":"response","response":"ok"}\n\n',
      'event: complete\ndata: {}\n\n',
    ]);
    const onEvent = vi.fn();

    await expect(drainSseStream(stream, { onEvent })).resolves.toEqual({
      status: 'complete',
      responseComplete: { node: 'response', response: 'ok' },
    });
    expect(onEvent.mock.calls.map(([name]) => name)).toEqual([
      'traceId',
      'classification_complete',
      'reasoning_complete',
      'action_complete',
      'response_complete',
      'complete',
    ]);
  });

  it('accepts explicit nulls in the response_complete payload', async () => {
    const stream = fakeStream([
      'event: response_complete\ndata: {"node":"response","response":null,"datatables":null,"chatLuid":null,"error_code":null}\n\n',
      'event: complete\ndata: {}\n\n',
    ]);

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'complete',
      responseComplete: {
        node: 'response',
        response: null,
        datatables: null,
        chatLuid: null,
        error_code: null,
      },
    });
  });

  it('keeps a multi-byte character that is split across two chunks', async () => {
    const bytes = Buffer.from(
      'event: response_complete\ndata: {"node":"response","response":"Café €5"}\n\nevent: complete\ndata: {}\n\n',
    );
    // Split inside "é" (2 bytes) and inside "€" (3 bytes).
    const eAt = bytes.indexOf(Buffer.from('é'));
    const euroAt = bytes.indexOf(Buffer.from('€'));
    const stream = fakeStream([
      bytes.subarray(0, eAt + 1),
      bytes.subarray(eAt + 1, euroAt + 1),
      bytes.subarray(euroAt + 1),
    ]);

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'complete',
      responseComplete: { node: 'response', response: 'Café €5' },
    });
  });

  it('resolves error with the parsed error payload', async () => {
    const stream = fakeStream([
      'event: error\ndata: {"error_code":"WAII_TIMEOUT","error_details":"took too long"}\n\n',
    ]);

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'error',
      error: { error_code: 'WAII_TIMEOUT', error_details: 'took too long' },
    });
  });

  it('logs a malformed event and carries on without it', async () => {
    const stream = fakeStream([
      'event: response_complete\ndata: {not json\n\n',
      'event: complete\ndata: {}\n\n',
    ]);

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'complete',
      responseComplete: undefined,
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        message: 'Tableau Agent sent a response_complete event that failed to parse',
      }),
    );
  });

  it('logs an event that fails the schema', async () => {
    const stream = fakeStream([
      'event: response_complete\ndata: {"node":"response","response":42}\n\n',
      'event: complete\ndata: {}\n\n',
    ]);

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'complete',
      responseComplete: undefined,
    });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
  });

  it('resolves incomplete when the stream ends without a terminal event', async () => {
    const stream = fakeStream([
      'event: response_complete\ndata: {"node":"response","response":"partial"}\n\n',
    ]);

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'incomplete',
      responseComplete: { node: 'response', response: 'partial' },
    });
  });

  it('rejects when the underlying stream errors', async () => {
    const stream = new Readable({ read() {} });
    const promise = drainSseStream(stream);
    stream.destroy(new Error('socket hang up'));

    await expect(promise).rejects.toThrow('socket hang up');
  });

  it('destroys the stream once it returns on a terminal event', async () => {
    const stream = new Readable({ read() {} });
    stream.push(Buffer.from('event: complete\ndata: {}\n\n'));

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'complete',
      responseComplete: undefined,
    });
    expect(stream.destroyed).toBe(true);
  });

  it('splits one record across two chunks and still parses it', async () => {
    const stream = fakeStream([
      'event: response_comp',
      'lete\ndata: {"node":"response","response":"chunked"}\n\n',
      'event: complete\ndata: {}\n\n',
    ]);

    await expect(drainSseStream(stream)).resolves.toEqual({
      status: 'complete',
      responseComplete: { node: 'response', response: 'chunked' },
    });
  });

  // AbortSignal.timeout runs on real timers, so these use a short real timeout.
  describe('when the body stalls', () => {
    it('resolves incomplete and destroys the stream when a timeout signal fires', async () => {
      const stream = new Readable({ read() {} });
      stream.push(
        Buffer.from('event: response_complete\ndata: {"node":"response","response":"stalled"}\n\n'),
      );

      await expect(drainSseStream(stream, { signal: AbortSignal.timeout(20) })).resolves.toEqual({
        status: 'incomplete',
        responseComplete: { node: 'response', response: 'stalled' },
      });
      expect(stream.destroyed).toBe(true);
    });

    it('rejects when the caller aborts', async () => {
      const stream = new Readable({ read() {} });
      const controller = new AbortController();
      const promise = drainSseStream(stream, { signal: controller.signal });
      controller.abort();

      await expect(promise).rejects.toThrow();
      expect(stream.destroyed).toBe(true);
    });
  });
});
