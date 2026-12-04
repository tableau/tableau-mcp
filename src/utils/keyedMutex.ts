import { AsyncLocalStorage } from 'node:async_hooks';

// `active`: currently holding (gates re-entrancy). `acquired`: ever got the lock (vs. aborted while
// queued), which decides how the queue entry is cleaned up.
type HeldLock = { key: string; active: boolean; acquired: boolean };

/**
 * An in-process, per-key mutual-exclusion lock.
 *
 * Callers sharing a key run one at a time in arrival (FIFO) order; different keys never block each
 * other. The lock is re-entrant within one async call chain (tracked via AsyncLocalStorage), so a
 * holder that calls back into {@link KeyedMutex.runExclusive} for the same key runs immediately
 * instead of deadlocking on itself.
 *
 * A queued waiter honors its optional AbortSignal: aborting it rejects that waiter with the
 * signal's reason without disturbing the order of the others.
 */
export class KeyedMutex {
  // Tail of each key's queue; a new caller waits on the current tail, then becomes the tail.
  private readonly _tails = new Map<string, Promise<void>>();
  private readonly _held = new AsyncLocalStorage<ReadonlyArray<HeldLock>>();

  /** Number of keys with a holder or waiters. Exposed for tests and diagnostics. */
  get size(): number {
    return this._tails.size;
  }

  runExclusive = async <T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const heldLocks = this._held.getStore() ?? [];
    if (heldLocks.some((lock) => lock.key === key && lock.active)) {
      return await fn();
    }

    const previous = this._tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    // Chain on `previous`, not just `current`: if this caller aborts while queued and releases
    // early, the next caller must still wait for everyone ahead of it.
    const tail = previous.then(() => current);
    this._tails.set(key, tail);

    const lock: HeldLock = { key, active: false, acquired: false };
    try {
      await waitUnlessAborted(previous, signal);
      lock.active = lock.acquired = true;
      return await this._held.run([...heldLocks, lock], fn);
    } finally {
      // Deactivate so async work that escaped the holder (fire-and-forget) can't bypass the lock.
      lock.active = false;
      release();
      if (lock.acquired) {
        // Everyone ahead has finished, so nothing is left behind this tail: drop it now.
        this._dropTail(key, tail);
      } else {
        // Aborted while queued: callers ahead may still be running, and a new caller must keep
        // waiting on them, so drop the tail only once it settles. `tail` never rejects.
        void tail.then(() => this._dropTail(key, tail));
      }
    }
  };

  /** Removes the key's queue entry unless a later caller has since become the tail. */
  private _dropTail(key: string, tail: Promise<void>): void {
    if (this._tails.get(key) === tail) {
      this._tails.delete(key);
    }
  }
}

function waitUnlessAborted(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) {
    return promise;
  }

  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}
