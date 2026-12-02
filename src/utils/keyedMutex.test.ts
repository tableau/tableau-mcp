import { KeyedMutex } from './keyedMutex.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('KeyedMutex', () => {
  it('runs callers sharing a key one at a time, in arrival order', async () => {
    const mutex = new KeyedMutex();
    const events: string[] = [];
    const gate = deferred();

    const first = mutex.runExclusive('k', async () => {
      events.push('first:start');
      await gate.promise;
      events.push('first:end');
    });
    const second = mutex.runExclusive('k', async () => {
      events.push('second:start');
    });

    await Promise.resolve();
    expect(events).toEqual(['first:start']);
    gate.resolve();
    await Promise.all([first, second]);

    expect(events).toEqual(['first:start', 'first:end', 'second:start']);
    expect(mutex.size).toBe(0);
  });

  it('does not block callers on different keys', async () => {
    const mutex = new KeyedMutex();
    const gate = deferred();
    const held = mutex.runExclusive('a', () => gate.promise);

    await expect(mutex.runExclusive('b', async () => 'b-ran')).resolves.toBe('b-ran');
    gate.resolve();
    await held;
  });

  it('releases the lock when the holder throws', async () => {
    const mutex = new KeyedMutex();
    await expect(
      mutex.runExclusive('k', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    await expect(mutex.runExclusive('k', async () => 'next')).resolves.toBe('next');
    expect(mutex.size).toBe(0);
  });

  it('is re-entrant: a nested call for the same key in the same call chain does not deadlock', async () => {
    const mutex = new KeyedMutex();
    const result = await mutex.runExclusive('k', async () =>
      mutex.runExclusive('k', async () => 'nested'),
    );
    expect(result).toBe('nested');
    expect(mutex.size).toBe(0);
  });

  it('rejects a queued waiter whose signal aborts, without disturbing the others', async () => {
    const mutex = new KeyedMutex();
    const gate = deferred();
    const events: string[] = [];
    const holder = mutex.runExclusive('k', async () => {
      await gate.promise;
      events.push('holder');
    });
    const controller = new AbortController();
    const aborted = mutex.runExclusive('k', async () => events.push('aborted'), controller.signal);
    const third = mutex.runExclusive('k', async () => events.push('third'));

    controller.abort(new Error('cancelled'));
    await expect(aborted).rejects.toThrow('cancelled');
    // The third caller must still wait for the holder, even though the waiter between them left.
    expect(events).toEqual([]);

    gate.resolve();
    await Promise.all([holder, third]);
    expect(events).toEqual(['holder', 'third']);
    expect(mutex.size).toBe(0);
  });

  it('runs a waiter whose signal is never aborted once the holder releases', async () => {
    const mutex = new KeyedMutex();
    const gate = deferred();
    const holder = mutex.runExclusive('k', () => gate.promise);
    const signal = new AbortController().signal;
    const removeListener = vi.spyOn(signal, 'removeEventListener');

    const waiter = mutex.runExclusive('k', async () => 'waited', signal);
    gate.resolve();

    await expect(waiter).resolves.toBe('waited');
    await holder;
    // The abort listener is detached once the waiter gets the lock, so it cannot leak.
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(mutex.size).toBe(0);
  });

  it('ignores an abort that arrives after the waiter already holds the lock', async () => {
    const mutex = new KeyedMutex();
    const controller = new AbortController();
    const result = await mutex.runExclusive(
      'k',
      async () => {
        controller.abort(new Error('too late'));
        return 'finished';
      },
      controller.signal,
    );
    expect(result).toBe('finished');
  });

  it('does not let async work that outlives the holder bypass the lock', async () => {
    const mutex = new KeyedMutex();
    const events: string[] = [];
    const escaped = deferred();
    let escapedRun!: Promise<void>;

    await mutex.runExclusive('k', async () => {
      // Fire-and-forget: started inside the holder's call chain, but runs after it released.
      escapedRun = escaped.promise.then(() =>
        mutex.runExclusive('k', async () => {
          events.push('escaped');
        }),
      );
    });

    const gate = deferred();
    const nextHolder = mutex.runExclusive('k', async () => {
      events.push('next:start');
      await gate.promise;
      events.push('next:end');
    });
    escaped.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // The escaped call must queue behind the current holder instead of running re-entrantly.
    expect(events).toEqual(['next:start']);

    gate.resolve();
    await Promise.all([nextHolder, escapedRun]);
    expect(events).toEqual(['next:start', 'next:end', 'escaped']);
    expect(mutex.size).toBe(0);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const mutex = new KeyedMutex();
    const fn = vi.fn();
    await expect(
      mutex.runExclusive('k', fn, AbortSignal.abort(new Error('already'))),
    ).rejects.toThrow('already');
    expect(fn).not.toHaveBeenCalled();
  });
});
