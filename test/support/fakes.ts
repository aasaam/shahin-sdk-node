import type { WireRequest } from '../../src/batch';
import { classify } from '../../src/transport';
import type { AttemptOutcome, Transport } from '../../src/types';
import type { ExpectedRequest } from './fixtures';

export interface FakeClock {
  now: () => number;
  advance: (ms: number) => void;
}

/** Absolute time: only `advance` moves it. */
export function fakeClock(start: number): FakeClock {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

export interface RandomCursor {
  random: (n: number) => Uint8Array;
  /** Fails if the SDK read past the list or left bytes unread. */
  assertConsumed: () => void;
}

/**
 * Randomness as a byte list consumed strictly in order. Reading past the end
 * returns zeros (so the SDK keeps going) and is reported by `assertConsumed`.
 */
export function randomCursor(bytes: readonly number[]): RandomCursor {
  let at = 0;
  let overrun = 0;
  return {
    random: (n) => {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const b = bytes[at + i];
        if (b === undefined) overrun++;
        else out[i] = b;
      }
      at += n;
      return out;
    },
    assertConsumed: () => {
      if (overrun > 0) {
        throw new Error(`random: the SDK read ${String(overrun)} byte(s) past the ${String(bytes.length)} listed`);
      }
      if (at !== bytes.length) {
        throw new Error(`random: the SDK consumed ${String(at)} of ${String(bytes.length)} listed bytes`);
      }
    },
  };
}

/** One scripted answer (spec/README.md "Backend delivery fixtures"): a status, or no response at all. */
export interface ScriptedResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  error?: 'network' | 'timeout';
}

/**
 * A transport double that records each attempt in the fixture's shape and
 * answers from `script`, one entry per attempt, then 200 once it runs out. A
 * status goes through the real transport's `classify` (with `clock` for an
 * HTTP-date), so the double never decides a class itself; `error` is no
 * response. `onAttempt(k)` runs while attempt k is in flight, before its answer
 * (a fixture's `during`). The `content-type` it records is the transport's wire
 * contract (`wire.md` §2): the real header is pinned by the HTTP transport's own
 * test, not here.
 */
export class RecordingTransport {
  readonly requests: ExpectedRequest[] = [];
  onAttempt: ((k: number) => void) | undefined;
  readonly #script: readonly ScriptedResponse[];
  readonly #clock: () => number;

  constructor(script: readonly ScriptedResponse[] = [], clock: () => number = Date.now) {
    this.#script = script;
    this.#clock = clock;
  }

  readonly send: Transport = (req) => {
    const k = this.requests.length;
    this.requests.push(recorded(req));
    this.onAttempt?.(k);
    return Promise.resolve(answerOf(this.#script[k], this.#clock()));
  };
}

/** One attempt in the fixture's request shape. */
export function recorded(req: WireRequest): ExpectedRequest {
  const url = new URL(req.url);
  return {
    method: 'POST',
    url: { base: `${url.origin}${url.pathname}`, query: Object.fromEntries(url.searchParams) },
    headers: { 'content-type': 'application/json' },
    body: JSON.parse(req.body.toString('utf8')) as unknown,
  };
}

/** The outcome of a scripted answer (absent: 200), classified by the real transport's rules at `nowMs`. */
export function answerOf(r: ScriptedResponse | undefined, nowMs: number): AttemptOutcome {
  if (r === undefined) return { kind: 'success', status: 200 };
  if (r.error !== undefined) return { kind: 'retryable', cause: r.error, snippet: '' };
  return classify(r.status ?? 200, r.headers?.['retry-after'], r.body ?? '', nowMs);
}

/** An attempt a `HeldTransport` holds in flight. */
export interface HeldAttempt {
  /** Its index in start order. */
  readonly k: number;
  readonly req: WireRequest;
  readonly signal: AbortSignal;
}

/**
 * A transport whose attempts stay in flight until the test answers them, so a
 * test decides which response lands when. Records every attempt as
 * `RecordingTransport` does, the attempts in flight, and the most ever in
 * flight together. An abort is no response: the attempt ends at once.
 */
export class HeldTransport {
  readonly requests: ExpectedRequest[] = [];
  readonly inFlight: HeldAttempt[] = [];
  maxInFlight = 0;
  readonly #answers = new Map<number, (o: AttemptOutcome) => void>();

  readonly send: Transport = (req, signal) => {
    const attempt: HeldAttempt = { k: this.requests.length, req, signal };
    this.requests.push(recorded(req));
    return new Promise<AttemptOutcome>((resolve) => {
      const cut = (): void => {
        this.answer(attempt.k, { kind: 'retryable', cause: 'network', snippet: '' });
      };
      this.#answers.set(attempt.k, (o) => {
        signal.removeEventListener('abort', cut);
        resolve(o);
      });
      this.inFlight.push(attempt);
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight.length);
      signal.addEventListener('abort', cut, { once: true });
    });
  };

  /** Answers attempt `k`, which must be in flight. */
  answer(k: number, outcome: AttemptOutcome = { kind: 'success', status: 200 }): void {
    const reply = this.#answers.get(k);
    if (reply === undefined) throw new Error(`attempt ${String(k)} is not in flight`);
    this.#answers.delete(k);
    this.inFlight.splice(
      this.inFlight.findIndex((a) => a.k === k),
      1,
    );
    reply(outcome);
  }
}

/** One macrotask turn: every microtask queued before it has run. */
export function quiet(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A wait the test ends itself: `HeldSleep.waits` lists those running. */
export interface HeldWait {
  readonly ms: number;
  /** Clock time at which it would end on its own. */
  readonly until: number;
  readonly end: () => void;
}

/**
 * The `sleep` seam held by the test: a wait ends only when the test calls its
 * `end` (or its signal aborts). `endEarliest` moves the clock to the earliest
 * deadline (`now = max(now, until)`) and ends that wait.
 */
export function heldSleep(clock: FakeClock): { sleep: (ms: number, signal?: AbortSignal) => Promise<void>; waits: HeldWait[]; endEarliest: () => void } {
  const waits: HeldWait[] = [];
  return {
    waits,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        const w: HeldWait = {
          ms,
          until: clock.now() + ms,
          end: () => {
            const i = waits.indexOf(w);
            if (i >= 0) waits.splice(i, 1);
            signal?.removeEventListener('abort', w.end);
            resolve();
          },
        };
        waits.push(w);
        if (signal?.aborted === true) w.end();
        else signal?.addEventListener('abort', w.end, { once: true });
      }),
    endEarliest: () => {
      const w = [...waits].sort((a, b) => a.until - b.until)[0];
      if (w === undefined) throw new Error('no wait is running');
      clock.advance(Math.max(0, w.until - clock.now()));
      w.end();
    },
  };
}

export interface FakeTimers {
  /** The `setTimer` seam: a one-shot timer on the fake clock. */
  set: (fire: () => void, ms: number) => { cancel(): void };
  /** Moves the clock by `ms` and fires every timer now due, earliest first. */
  advance: (ms: number) => void;
  /** Timers armed and neither fired nor cancelled. */
  armed: () => number;
}

/** One-shot timers driven by a `FakeClock`: nothing fires until `advance` reaches it. */
export function fakeTimers(clock: FakeClock): FakeTimers {
  const timers: { at: number; fire: () => void }[] = [];
  return {
    set: (fire, ms) => {
      const t = { at: clock.now() + ms, fire };
      timers.push(t);
      return {
        cancel: () => {
          const i = timers.indexOf(t);
          if (i >= 0) timers.splice(i, 1);
        },
      };
    },
    advance: (ms) => {
      clock.advance(ms);
      for (;;) {
        const due = timers.filter((t) => t.at <= clock.now()).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) return;
        timers.splice(timers.indexOf(due), 1);
        due.fire();
      }
    },
    armed: () => timers.length,
  };
}
