export type SseEvent = {
  event: string;
  data: string;
};

const DEFAULT_MAX_BUFFER_CHARS = 10 * 1024 * 1024;

/**
 * Incremental parser for a `text/event-stream` body (SSE), fed one chunk at a time as it arrives
 * off a streaming HTTP response. Chunk boundaries never align with record boundaries, so the
 * parser buffers partial input across `push()` calls and only emits a record once its terminating
 * blank line has been seen.
 *
 * Accepts `\n`, `\r\n` and `\r` line endings, per spec. Supports `event:` and `data:` fields,
 * multi-line `data:` joined with `\n`, and `:` comment lines. `id:`/`retry:` are ignored.
 */
export class SseParser {
  private buffer = '';
  // A chunk ending in `\r` may be the first half of a `\r\n` pair split across chunks. The `\r`
  // already ended the line, so drop a `\n` that starts the next chunk.
  private skipLeadingLf = false;

  constructor(private readonly maxBufferChars = DEFAULT_MAX_BUFFER_CHARS) {}

  push(chunk: string): Array<SseEvent> {
    const text = this.skipLeadingLf && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
    if (chunk.length > 0) {
      this.skipLeadingLf = chunk.endsWith('\r');
    }
    this.buffer += text.replace(/\r\n?/g, '\n');

    const events: Array<SseEvent> = [];
    let boundary = this.buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const record = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const parsed = parseRecord(record);
      if (parsed) {
        events.push(parsed);
      }
      boundary = this.buffer.indexOf('\n\n');
    }

    if (this.buffer.length > this.maxBufferChars) {
      throw new Error(
        `SSE record exceeded ${this.maxBufferChars} characters without a terminating blank line`,
      );
    }

    return events;
  }
}

function parseRecord(record: string): SseEvent | undefined {
  let event: string | undefined;
  const dataLines: Array<string> = [];

  for (const line of record.split('\n')) {
    if (line.startsWith(':')) {
      continue;
    }
    if (line.startsWith('event:')) {
      event = fieldValue(line, 'event:');
    } else if (line.startsWith('data:')) {
      dataLines.push(fieldValue(line, 'data:'));
    }
  }

  if (dataLines.length === 0) {
    return undefined;
  }

  return { event: event ?? 'message', data: dataLines.join('\n') };
}

// The spec strips exactly one space after the colon.
function fieldValue(line: string, prefix: string): string {
  const value = line.slice(prefix.length);
  return value.startsWith(' ') ? value.slice(1) : value;
}
