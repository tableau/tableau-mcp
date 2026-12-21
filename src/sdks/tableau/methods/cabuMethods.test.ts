import { AxiosError, AxiosHeaders } from 'axios';
import { Readable } from 'stream';
import { describe, expect, it, vi } from 'vitest';

import CabuMethods from './cabuMethods.js';

function fakeStream(chunks: Array<string>): Readable {
  const stream = new Readable({ read() {} });
  for (const chunk of chunks) {
    stream.push(Buffer.from(chunk));
  }
  stream.push(null);
  return stream;
}

const BASE_URL = 'https://tableau.example/content-exploration/analytics-assistant/cabu';

const makeMethods = (axiosConfig = {}): CabuMethods =>
  new CabuMethods(BASE_URL, { type: 'Bearer', token: 'token' }, axiosConfig);

const STREAM_HEADERS = {
  Authorization: 'Bearer token',
  Cookie: 'XSRF-TOKEN=tableau-mcp',
  'X-XSRF-TOKEN': 'tableau-mcp',
};

describe('CabuMethods.getAvailability', () => {
  it.each([
    [{ enabled: true, reason: 'ENABLED' }],
    [{ enabled: false, reason: 'NOT_LICENSED' }],
    // A reason added to CES later must not fail the parse.
    [{ enabled: false, reason: 'SOME_NEW_REASON' }],
  ])('gets availability and returns %o', async (data) => {
    const cabuMethods = makeMethods();
    const get = vi.fn().mockResolvedValue({ data, headers: {} });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = get;

    await expect(cabuMethods.getAvailability()).resolves.toEqual(data);
    expect(get).toHaveBeenCalledWith('/availability', {
      headers: { Authorization: 'Bearer token' },
    });
  });

  it('rejects a body without `enabled`', async () => {
    const cabuMethods = makeMethods();
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = vi.fn().mockResolvedValue({ data: {}, headers: {} });

    await expect(cabuMethods.getAvailability()).rejects.toThrow();
  });
});

describe('CabuMethods.startConversation', () => {
  it('posts the conversation request and returns the parsed response', async () => {
    const cabuMethods = makeMethods();
    const post = vi.fn().mockResolvedValue({
      data: {
        conversationId: 'conv-1',
        scope: 'tenant-1',
        datasources: [{ datasourceLuid: 'ds-1', datasourceName: 'Superstore' }],
        b3TraceId: 'trace-1',
      },
      headers: {},
    });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.post = post;

    const result = await cabuMethods.startConversation({
      dashboardDatasources: [{ datasourceLuid: 'ds-1' }],
    });

    expect(result).toEqual({
      conversationId: 'conv-1',
      scope: 'tenant-1',
      datasources: [{ datasourceLuid: 'ds-1', datasourceName: 'Superstore' }],
      b3TraceId: 'trace-1',
    });
    expect(post).toHaveBeenCalledWith(
      '/conversations',
      { dashboardDatasources: [{ datasourceLuid: 'ds-1' }] },
      { headers: { Authorization: 'Bearer token' } },
    );
  });

  it('parses a response whose datasource entries carry explicit nulls for workbook-only fields (PDS-only conversation)', async () => {
    const cabuMethods = makeMethods();
    const post = vi.fn().mockResolvedValue({
      data: {
        conversationId: 'conv-1',
        scope: 'tenant-1',
        datasources: [
          {
            sdmName: 'Superstore',
            workbookDatasourceId: null,
            datasourceLuid: 'ds-1',
            datasourceName: null,
            vdsDatasourceLuid: null,
          },
        ],
        b3TraceId: null,
      },
      headers: {},
    });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.post = post;

    const result = await cabuMethods.startConversation({
      dashboardDatasources: [{ datasourceLuid: 'ds-1' }],
    });

    expect(result.datasources).toEqual([
      {
        sdmName: 'Superstore',
        workbookDatasourceId: null,
        datasourceLuid: 'ds-1',
        datasourceName: null,
        vdsDatasourceLuid: null,
      },
    ]);
    expect(result.b3TraceId).toBeNull();
  });
});

describe('CabuMethods.askUtterance', () => {
  it('posts the utterance request with the time left before the deadline as its timeout', async () => {
    const cabuMethods = makeMethods();
    const post = vi.fn().mockResolvedValue({
      data: { utteranceId: 'utt-1', b3TraceId: 'trace-2' },
      headers: {},
    });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.post = post;

    const result = await cabuMethods.askUtterance(
      'conv-1',
      {
        utterance: { content: 'How many orders in the West region?' },
        localization: { locale: 'en_US', language: 'en' },
        datasources: [{ datasourceLuid: 'ds-1' }],
      },
      Date.now() + 60_000,
    );

    expect(result).toEqual({ utteranceId: 'utt-1', b3TraceId: 'trace-2' });
    expect(post).toHaveBeenCalledWith(
      '/conversations/conv-1/utterances',
      {
        utterance: { content: 'How many orders in the West region?' },
        localization: { locale: 'en_US', language: 'en' },
        datasources: [{ datasourceLuid: 'ds-1' }],
      },
      { headers: { Authorization: 'Bearer token' }, timeout: expect.any(Number) },
    );
    const { timeout } = post.mock.calls[0][2];
    expect(timeout).toBeGreaterThan(59_000);
    expect(timeout).toBeLessThanOrEqual(60_000);
  });

  it('parses explicit nulls in the response', async () => {
    const cabuMethods = makeMethods();
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.post = vi.fn().mockResolvedValue({
      data: { utteranceId: null, b3TraceId: null },
      headers: {},
    });

    await expect(
      cabuMethods.askUtterance('conv-1', {
        utterance: { content: 'q' },
        localization: { locale: 'en_US', language: 'en' },
        datasources: [{ datasourceLuid: 'ds-1' }],
      }),
    ).resolves.toEqual({ utteranceId: null, b3TraceId: null });
  });
});

describe('CabuMethods.streamUtterance', () => {
  it('requests the stream with the constant XSRF cookie/header and an abort signal, and drains it', async () => {
    const cabuMethods = makeMethods();
    const stream = fakeStream([
      'event: response_complete\ndata: {"node":"response","response":"42 orders"}\n\n',
      'event: complete\ndata: {}\n\n',
    ]);
    const get = vi.fn().mockResolvedValue({ data: stream });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = get;
    const onEvent = vi.fn();

    const result = await cabuMethods.streamUtterance('conv-1', 'utt-1', { onEvent });

    expect(result).toEqual({
      status: 'complete',
      responseComplete: { node: 'response', response: '42 orders' },
    });
    expect(get).toHaveBeenCalledWith('/conversations/conv-1/utterances/utt-1/stream', {
      headers: STREAM_HEADERS,
      responseType: 'stream',
      timeout: 0,
      signal: expect.any(AbortSignal),
    });
    expect(onEvent).toHaveBeenCalledWith('response_complete');
  });

  it('resolves incomplete when the deadline passes on a body that never ends', async () => {
    const cabuMethods = makeMethods();
    const stream = new Readable({ read() {} });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = vi.fn().mockResolvedValue({ data: stream });

    await expect(
      cabuMethods.streamUtterance('conv-1', 'utt-1', { deadline: Date.now() + 20 }),
    ).resolves.toEqual({ status: 'incomplete', responseComplete: undefined });
    expect(stream.destroyed).toBe(true);
  });

  it('resolves incomplete when the deadline passes before the response headers arrive', async () => {
    const cabuMethods = makeMethods();
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = vi.fn(
      (_path: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('canceled')));
        }),
    );

    await expect(
      cabuMethods.streamUtterance('conv-1', 'utt-1', { deadline: Date.now() + 20 }),
    ).resolves.toEqual({ status: 'incomplete' });
  });

  it('rejects when the request signal is aborted by the caller', async () => {
    const controller = new AbortController();
    const cabuMethods = makeMethods({ signal: controller.signal });
    const stream = new Readable({ read() {} });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = vi.fn().mockResolvedValue({ data: stream });

    const promise = cabuMethods.streamUtterance('conv-1', 'utt-1');
    controller.abort();

    await expect(promise).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
  });

  it('reads and closes the error body, then rethrows when the stream request fails', async () => {
    const cabuMethods = makeMethods();
    const errorBody = fakeStream([
      '{"errorId":"e1","errorMsg":"403 FORBIDDEN \\"CABU WAII functionality is disabled\\""}',
    ]);
    const error = new AxiosError('Forbidden', 'ERR_BAD_REQUEST', undefined, undefined, {
      status: 403,
      statusText: 'Forbidden',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: errorBody,
    });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = vi.fn().mockRejectedValue(error);

    await expect(cabuMethods.streamUtterance('conv-1', 'utt-1')).rejects.toBe(error);
    expect(errorBody.destroyed).toBe(true);
    expect(error.response?.data).toEqual({
      errorId: 'e1',
      errorMsg: '403 FORBIDDEN "CABU WAII functionality is disabled"',
    });
  });

  it('gives up on an error body that never ends once the deadline passes', async () => {
    const cabuMethods = makeMethods();
    const errorBody = new Readable({ read() {} });
    errorBody.push(Buffer.from('partial'));
    const error = new AxiosError('Forbidden', 'ERR_BAD_REQUEST', undefined, undefined, {
      status: 403,
      statusText: 'Forbidden',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: errorBody,
    });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = vi.fn().mockRejectedValue(error);

    // The deadline aborts the body read, so the stream reports incomplete rather than the 403.
    await expect(
      cabuMethods.streamUtterance('conv-1', 'utt-1', { deadline: Date.now() + 20 }),
    ).resolves.toEqual({ status: 'incomplete' });
    expect(errorBody.destroyed).toBe(true);
  });
});

describe('CabuMethods.waitForSampling', () => {
  it('requests the sampling stream and resolves complete on its terminal event', async () => {
    const cabuMethods = makeMethods();
    const stream = fakeStream([
      'event: status\ndata: {"status":"IN_PROGRESS"}\n\n',
      'event: status\ndata: {"status":"COMPLETED"}\n\n',
      'event: complete\ndata: {}\n\n',
    ]);
    const get = vi.fn().mockResolvedValue({ data: stream });
    // @ts-expect-error - Replacing the Axios client for transport configuration coverage.
    cabuMethods._apiClient.axios.get = get;

    const result = await cabuMethods.waitForSampling('conv-1', 10_000);

    expect(result).toEqual({ status: 'complete', responseComplete: undefined });
    expect(get).toHaveBeenCalledWith('/conversations/conv-1/sampling/stream', {
      headers: STREAM_HEADERS,
      responseType: 'stream',
      timeout: 0,
      signal: expect.any(AbortSignal),
    });
  });
});
