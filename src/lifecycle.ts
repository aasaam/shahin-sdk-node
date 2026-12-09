// The client's lifecycle (verbs.md flush "Automatic flush"): the one
// automatic-flush interval, ref'd only while there is something to deliver; the
// flushAt trigger; and close(), which stops new calls, drops an automatic flush
// that has not started, flushes by a deadline (a running automatic flush is cut
// only by that deadline) and releases the default transport. Nothing here throws
// out or leaves a promise floating.

import { MAX_TIMER_MS } from './config';
import type { Delivery } from './delivery';
import type { Logger } from './log';
import type { CloseOptions, FlushOptions, FlushResult } from './types';

/** @internal */
/** The interval seam. `stop` clears it for good. */
export interface Ticker {
  ref(): void;
  unref(): void;
  stop(): void;
}

/** @internal */
export type StartTicker = (tick: () => void, ms: number) => Ticker;

/** @internal */
/** The default interval: unref'd from the start, so an idle client never holds the process. */
export const defaultTicker: StartTicker = (tick, ms) => {
  const timer = setInterval(tick, ms);
  timer.unref();
  return {
    ref: () => {
      timer.ref();
    },
    unref: () => {
      timer.unref();
    },
    stop: () => {
      clearInterval(timer);
    },
  };
};

/** What close reads from a host signal; any AbortSignal (of any realm) has it. */
interface SignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/**
 * Calls `cut` when `signal` aborts (at once if it already has) and returns the
 * unwatch. A host signal whose methods throw is simply not watched.
 */
function watch(signal: SignalLike | undefined, cut: () => void): () => void {
  const none = (): void => undefined;
  if (signal === undefined) return none;
  try {
    if (signal.aborted) {
      cut();
      return none;
    }
    signal.addEventListener('abort', cut, { once: true });
  } catch {
    return none;
  }
  return () => {
    try {
      signal.removeEventListener('abort', cut);
    } catch {
      // Nothing to release: the host's signal broke its own contract.
    }
  };
}

function isSignal(v: unknown): v is SignalLike {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Record<string, unknown>;
  return typeof s['aborted'] === 'boolean' && typeof s['addEventListener'] === 'function' && typeof s['removeEventListener'] === 'function';
}

/** A deadline as read from the host's options: either part may be absent. */
interface Deadline {
  timeoutMs?: number;
  signal?: SignalLike;
}

/** @internal */
/** The one-shot timer seam (the deadline of close and of a bounded flush). */
export type SetTimer = (fire: () => void, ms: number) => { cancel(): void };

/** @internal */
/**
 * The default one-shot timer, ref'd: close's deadline exists only while
 * close is pending and is cancelled when it resolves; unref'd, it would let
 * `await close()` end the process before close resolves.
 */
export const defaultSetTimer: SetTimer = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  return {
    cancel: () => {
      clearTimeout(timer);
    },
  };
};

/** @internal */
export interface LifecycleOptions {
  delivery: Pick<Delivery, 'flush' | 'bufferedCount' | 'pendingCalls'>;
  /** Automatic flush period, ms; 0 is off. */
  flushInterval: number;
  /** Automatic flush at this many buffered calls; 0 is off. */
  flushAt: number;
  /** False in fixture mode and in disabled mode: neither trigger exists. */
  automatic: boolean;
  startTicker: StartTicker;
  setTimer: SetTimer;
  /** Releases the default transport's sockets; `undefined` for a host transport. */
  destroy: (() => void) | undefined;
  /** Already throttled and guarded. */
  log: Logger;
}

/** @internal */
export class Lifecycle {
  readonly #o: LifecycleOptions;
  #closed = false;
  #ticker: Ticker | undefined;
  #refd = false;
  /**
   * The automatic flush that is queued or running; at most one exists. `cut`
   * ends it queued or running; `drop` ends it only while it is still queued.
   */
  #auto: { cut: AbortController; drop: AbortController } | undefined;

  constructor(options: LifecycleOptions) {
    this.#o = options;
    if (options.automatic && options.flushInterval > 0) {
      this.#ticker = options.startTicker(() => {
        this.#tick();
      }, options.flushInterval);
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** After a call was buffered: ref the timer if it was idle, and the flushAt trigger. */
  afterCommit(): void {
    this.#refresh();
    if (this.#atFlushAt()) this.#startAuto();
  }

  /**
   * After every flush run (Delivery's hook). Open: the timer's ref follows what is
   * left. Closed: once no run is queued, the default transport's sockets go.
   */
  afterRun(idle: boolean): void {
    if (!this.#closed) {
      this.#refresh();
      return;
    }
    if (idle) this.#o.destroy?.();
  }

  /**
   * New calls return `closed`, the timer stops, an automatic flush that has not
   * started never runs, and one flush sends what is left. A running automatic
   * flush finishes, unless close's deadline passes first: then it is cut too, so
   * an attempt in flight is never cut (and later resent) without a deadline. It
   * resolves when the flush ends or, at `timeoutMs` / `signal`, with what is
   * undelivered (`pending` + `buffered`); an attempt cut short there counts
   * nowhere. Calling it again retries what is pending. Never throws, never rejects.
   */
  close(options?: CloseOptions): Promise<FlushResult> {
    const read = this.#readDeadline(options, (field) => {
      this.#o.log.warn('close: an option is unusable and was ignored', { code: 'invalid_close_options', field });
    });
    this.#closed = true;
    this.#ticker?.stop();
    this.#ticker = undefined;
    const auto = this.#auto;
    auto?.drop.abort();
    return this.#flushBy(read, () => {
      auto?.cut.abort();
    });
  }

  /**
   * A host flush, bounded by `timeoutMs` / `signal` when given.
   * At the deadline it resolves with what is pending and buffered; an attempt cut
   * there counts nowhere. Without a deadline it is the plain flush. Never rejects.
   */
  flush(options?: FlushOptions): Promise<FlushResult> {
    const read = this.#readDeadline(options, (field) => {
      this.#o.log.warn('flush: an option is unusable and was ignored', { code: 'invalid_flush_options', field });
    });
    if (read.timeoutMs === undefined && read.signal === undefined) return this.#o.delivery.flush();
    return this.#flushBy(read);
  }

  /** One flush ended by whichever comes first: `timeoutMs`, or `signal` aborting; `alsoCut` runs then too. */
  #flushBy({ timeoutMs, signal }: Deadline, alsoCut?: () => void): Promise<FlushResult> {
    const deadline = new AbortController();
    const cut = (): void => {
      deadline.abort();
      alsoCut?.();
    };
    // 0 is a deadline already past: cut now, before the flush could reach the wire.
    if (timeoutMs === 0) cut();
    const timer = timeoutMs === undefined || timeoutMs === 0 ? undefined : this.#o.setTimer(cut, timeoutMs);
    const unwatch = watch(signal, cut);
    return this.#o.delivery.flush(deadline.signal).finally(() => {
      timer?.cancel();
      unwatch();
    });
  }

  /** The ref of the interval: on while anything is buffered or pending. Called on transitions only. */
  #refresh(): void {
    const ticker = this.#ticker;
    if (ticker === undefined) return;
    const busy = this.#o.delivery.bufferedCount() + this.#o.delivery.pendingCalls() > 0;
    if (busy === this.#refd) return;
    this.#refd = busy;
    if (busy) ticker.ref();
    else ticker.unref();
  }

  /**
   * flushAt reached, and nothing pending. While a request is pending the collector
   * is failing: the interval retries, and a stream of calls must not start a flush each
   * (a retry storm against a down collector). The buffer bound still caps memory.
   */
  #atFlushAt(): boolean {
    const { flushAt, automatic, delivery } = this.#o;
    return automatic && flushAt > 0 && delivery.pendingCalls() === 0 && delivery.bufferedCount() >= flushAt;
  }

  #tick(): void {
    if (this.#o.delivery.bufferedCount() + this.#o.delivery.pendingCalls() === 0) return;
    this.#startAuto();
  }

  /** One automatic flush at a time: a trigger while one is queued or running is already covered by it. */
  #startAuto(): void {
    if (this.#auto !== undefined || this.#closed) return;
    const auto = { cut: new AbortController(), drop: new AbortController() };
    this.#auto = auto;
    const done = (): void => {
      if (this.#auto !== auto) return;
      this.#auto = undefined;
      // Calls that reached flushAt while this flush ran go now (not after a failure).
      if (this.#atFlushAt()) this.#startAuto();
    };
    this.#o.delivery.flush(auto.cut.signal, auto.drop.signal).then(done, done);
  }

  /**
   * The deadline options of `close` and `flush`. `timeoutMs`: a number ≥ 0 (above
   * 2^31−1 ms it is that; Infinity is none). `signal`: an AbortSignal. Anything
   * else is reported through `bad` (once per field) and ignored, so the flush
   * still runs; options that are not an object, or a getter that throws, are
   * reported as `options` and count as none given.
   */
  #readDeadline(options: unknown, bad: (field: string) => void): Deadline {
    const out: Deadline = {};
    if (options === undefined || options === null) return out;
    if (typeof options !== 'object') {
      bad('options');
      return out;
    }
    try {
      const o = options as Readonly<Record<string, unknown>>;
      const t = o['timeoutMs'];
      if (typeof t === 'number' && t >= 0) {
        if (t !== Number.POSITIVE_INFINITY) out.timeoutMs = Math.min(t, MAX_TIMER_MS);
      } else if (t !== undefined && t !== null) {
        bad('timeoutMs');
      }
      const s = o['signal'];
      if (isSignal(s)) out.signal = s;
      else if (s !== undefined && s !== null) bad('signal');
    } catch {
      bad('options');
      return {};
    }
    return out;
  }
}
