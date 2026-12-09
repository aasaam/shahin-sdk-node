// The delivery engine (wire.md §9, verbs.md flush): the call buffer, the queue of
// built requests still pending, and the flush that drains both. Flushes never
// overlap. Within a flush up to maxInFlight requests are in progress at once; a
// request starts only when no earlier unresolved request shares one of its
// ordering keys (at maxInFlight 1, when no earlier request is unresolved at all).
// A request is retried with the same bytes within a flush, kept pending in order
// (head-of-line per key) when it still fails, abandoned at its lifetime budget,
// and dropped when rejected. A Retry-After deadline holds every start. Nothing
// here throws out or leaves a promise floating.

import { verbOf } from './batch';
import type { BufferedCall, BuildResult, WireRequest } from './batch';
import type { DropCode } from './errors';
import { safeCall } from './log';
import type { Logger } from './log';
import type { AttemptOutcome, FlushResult, RequestFailure, Stats, Transport } from './types';

/** @internal */
/**
 * At this many attempts in total a request is abandoned. A fixed rule of the
 * protocol, not a knob: no option or seam changes it.
 */
export const LIFETIME_ATTEMPTS = 10;

/** @internal */
/** Waits `ms`, or less when `signal` aborts. Never rejects. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** @internal */
/**
 * The default wait: a **ref'd** timer. It exists only while a flush runs and
 * is cleared on abort, so it keeps a host that awaits `flush()` alive through the
 * backoff and `Retry-After` waits, and never outlives the flush. Unref'd, the
 * event loop could end mid-wait and lose the pending request.
 */
export const defaultSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

/** @internal */
export interface DeliveryOptions {
  /** Requests in progress at once, 1 to 16. */
  maxInFlight: number;
  retryMaxAttempts: number;
  retryBaseDelay: number;
  retryMaxDelay: number;
  transport: Transport;
  clock: () => number;
  /** A fraction in [0, 1] for full-jitter backoff. Never the event-id random source. */
  jitter: () => number;
  sleep: Sleep;
  /** Already throttled and guarded. */
  log: Logger;
  /** Builds the taken calls into frozen requests, `c_t` from `nowMs`. */
  build: (calls: readonly BufferedCall[], nowMs: number) => BuildResult;
  /** Typed `unknown`: a host may pass an `async` function, and `safeCall` handles the promise it returns. */
  onFlush: ((result: FlushResult) => unknown) | undefined;
  /**
   * Runs after every flush run, before its caller resumes. `idle`: no other run is
   * queued. The lifecycle uses it for the timer's ref and the transport's release.
   */
  afterRun?: (idle: boolean) => void;
}

/**
 * Where a queued request is in the running flush: not started yet (`waiting`),
 * an attempt on the wire (`sending`), waiting its own backoff (`backoff`), due
 * for its next attempt (`retry`), or done with this flush while still pending
 * (`pending`). The middle three are in progress: each holds one of the K places.
 */
type FlushState = 'waiting' | 'sending' | 'backoff' | 'retry' | 'pending';

/** A built request that has not reached an outcome yet. `WireRequest` itself stays frozen. */
interface PendingRequest {
  readonly req: WireRequest;
  /** Attempts that count toward `LIFETIME_ATTEMPTS`: every one, across flushes, except those the host cut short. */
  lifetimeAttempts: number;
  /** Clock time before which no attempt of any request may start (a capped `Retry-After`); live while queued. */
  retryAfterUntil?: number;
  state: FlushState;
  /** Attempts made in the running flush, cut ones included: the next is attempt `flushAttempts + 1`. */
  flushAttempts: number;
}

const IN_PROGRESS: ReadonlySet<FlushState> = new Set(['sending', 'backoff', 'retry']);

type Failed = Exclude<AttemptOutcome, { kind: 'success' }>;

/** A function, not an inline check: TypeScript would keep a narrowing of `signal.aborted` across an `await`. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** A flush result while it is being built; the public `FlushResult` is its readonly, frozen view. */
type MutableResult = { -readonly [K in keyof FlushResult]: FlushResult[K] } & { failures: RequestFailure[] };

function emptyResult(): MutableResult {
  return { sent: 0, rejected: 0, abandoned: 0, dropped: 0, pending: 0, buffered: 0, failures: [] };
}

/** Freezes a result deeply: the object, its `failures` array and every entry. */
function freezeResult(result: FlushResult): void {
  for (const f of result.failures) Object.freeze(f);
  Object.freeze(result.failures);
  Object.freeze(result);
}

function isOutcome(v: unknown): v is AttemptOutcome {
  if (typeof v !== 'object' || v === null) return false;
  const kind = (v as { kind?: unknown }).kind;
  return kind === 'success' || kind === 'retryable' || kind === 'rejected';
}

/** The kind of failure for logs and their throttle key: `4xx`, `5xx`, `network`, `timeout` or `transport`. */
function statusClass(outcome: Failed): string {
  if (outcome.status !== undefined && outcome.status > 0) return `${String(Math.floor(outcome.status / 100))}xx`;
  return outcome.kind === 'retryable' ? outcome.cause : 'transport';
}

/** What the transport outcome of a broken transport is: never retried, so a broken seam cannot hold the queue. */
const CONTRACT_VIOLATION: Failed = { kind: 'rejected', status: 0, snippet: 'transport error' };

/** An attempt the host's deadline cut short: no response. Being cut, it counts nowhere. */
const CUT: Failed = { kind: 'retryable', cause: 'network', snippet: '' };

/**
 * `sent`, or `CUT` as soon as `signal` aborts, so a transport that ignores the
 * abort cannot hold the host's deadline. Raced after the transport was called
 * and with `sent` first: an answer the transport gives as the abort lands (a
 * status already read) still decides.
 */
function untilCut(sent: unknown, signal: AbortSignal): Promise<unknown> {
  let cut: () => void = () => undefined;
  const cutShort = new Promise<Failed>((resolve) => {
    cut = () => {
      resolve(CUT);
    };
  });
  if (signal.aborted) cut();
  else signal.addEventListener('abort', cut, { once: true });
  return Promise.race([sent, cutShort]).finally(() => {
    signal.removeEventListener('abort', cut);
  });
}

/** @internal */
export class Delivery {
  readonly #o: DeliveryOptions;
  #buffer: BufferedCall[] = [];
  readonly #queue: PendingRequest[] = [];
  #pendingCalls = 0;
  /** Flushes run one at a time, in the order they were asked for. Never holds a rejection. */
  #tail: Promise<unknown> = Promise.resolve();
  /** Runs queued or running; 0 is idle. */
  #runs = 0;
  #sentCalls = 0;
  #rejectedCalls = 0;
  #abandonedCalls = 0;
  #retries = 0;
  readonly #droppedCalls: Partial<Record<DropCode, number>> = {};

  constructor(options: DeliveryOptions) {
    this.#o = options;
  }

  /** Buffers one validated call for the next flush. */
  push(call: BufferedCall): void {
    this.#buffer.push(call);
  }

  /** Counts one dropped call, at call time or at flush time. */
  countDrop(code: DropCode): void {
    this.#droppedCalls[code] = (this.#droppedCalls[code] ?? 0) + 1;
  }

  bufferedCount(): number {
    return this.#buffer.length;
  }

  /** Calls inside pending requests. */
  pendingCalls(): number {
    return this.#pendingCalls;
  }

  stats(): Stats {
    return {
      sentCalls: this.#sentCalls,
      rejectedCalls: this.#rejectedCalls,
      abandonedCalls: this.#abandonedCalls,
      droppedCalls: { ...this.#droppedCalls },
      bufferedCalls: this.#buffer.length,
      pendingCalls: this.#pendingCalls,
      pendingRequests: this.#queue.length,
      retries: this.#retries,
    };
  }

  /**
   * Queues a flush behind the running one and resolves with its result; never
   * rejects. `signal` is the host's deadline (`close`): once it aborts, nothing
   * more is sent and what is unfinished stays pending or buffered. A flush still
   * queued when its signal aborts resolves at once with a fresh result (what is
   * pending and buffered then), and its turn later does nothing. Either way the
   * result is reported once. `unstarted` does the same for a flush still queued,
   * and nothing once it runs. An `onFlush` that calls `flush()` only queues
   * another flush behind this one.
   */
  flush(signal?: AbortSignal, unstarted?: AbortSignal): Promise<FlushResult> {
    this.#runs++;
    return new Promise<FlushResult>((resolve) => {
      let started = false;
      let settled = false;
      const early = (): void => {
        if (started || settled) return;
        settled = true;
        resolve(this.#report(this.#finish(emptyResult())));
      };
      const job = async (): Promise<void> => {
        started = true;
        signal?.removeEventListener('abort', early);
        unstarted?.removeEventListener('abort', early);
        if (!settled) {
          settled = true;
          resolve(await this.#runReported(signal));
        }
        this.#runs--;
        this.#afterRun();
      };
      // `job` never rejects; as both handlers it keeps a rejection from ever sticking in the chain.
      this.#tail = this.#tail.then(job, job);
      for (const sig of [signal, unstarted]) {
        if (sig?.aborted === true) early();
        else sig?.addEventListener('abort', early, { once: true });
      }
    });
  }

  #afterRun(): void {
    const hook = this.#o.afterRun;
    if (hook === undefined) return;
    try {
      hook(this.#runs === 0);
    } catch {
      this.#o.log.error('flush: unexpected failure after a run', { code: 'flush_internal_error' });
    }
  }

  async #runReported(signal: AbortSignal | undefined): Promise<FlushResult> {
    let result: FlushResult;
    try {
      result = await this.#run(signal);
    } catch {
      this.#o.log.error('flush: unexpected failure', { code: 'flush_internal_error' });
      result = this.#finish(emptyResult());
    }
    return this.#report(result);
  }

  /** One frozen result for both the hook and the caller: a hook cannot change what the caller sees. */
  #report(result: FlushResult): FlushResult {
    freezeResult(result);
    const onFlush = this.#o.onFlush;
    if (onFlush !== undefined) safeCall(() => onFlush(result), this.#o.log);
    return result;
  }

  async #run(signal: AbortSignal | undefined): Promise<FlushResult> {
    const result = emptyResult();
    if (aborted(signal)) return this.#finish(result);
    this.#take(result);
    await this.#drive(result, signal);
    return this.#finish(result);
  }

  /**
   * Works the queue until nothing more can start in this flush and nothing is in
   * flight or waiting. Every attempt and every wait is a task; after each task
   * ends (one at a time, in the order they end) the queue is walked again and
   * whatever the rules allow starts, in queue order. Pending requests are
   * oldest first, then this flush's own, so at maxInFlight 1 this is the serial
   * head-of-line flush.
   */
  async #drive(result: MutableResult, signal: AbortSignal | undefined): Promise<void> {
    for (const rec of this.#queue) {
      rec.state = 'waiting';
      rec.flushAttempts = 0;
    }
    const ended: (() => void)[] = [];
    let wake: (() => void) | undefined;
    let tasks = 0;
    // `holding`: a hold wait is running. `waited`: the deadline the last hold waited for; one
    // already waited for never holds again, so a clock that stepped back, or a wait that ended
    // early, costs at most one wait of the cap.
    const hold = { holding: false, waited: Number.NEGATIVE_INFINITY };
    const task = <T>(work: Promise<T>, then: (value: T | undefined) => void): void => {
      tasks++;
      const end = (value: T | undefined): void => {
        ended.push(() => {
          then(value);
        });
        wake?.();
      };
      work.then(end, () => {
        end(undefined);
      });
    };
    const startAttempt = (rec: PendingRequest): void => {
      rec.state = 'sending';
      // The deadline is past (the hold waited for it); it ends with this attempt.
      delete rec.retryAfterUntil;
      task(this.#attempt(rec.req, signal), (outcome) => {
        this.#settle(rec, outcome ?? CONTRACT_VIOLATION, result, signal, (wait) => {
          rec.state = 'backoff';
          task(this.#o.sleep(wait, signal), () => {
            rec.state = 'retry';
          });
        });
      });
    };
    const startHold = (until: number, ms: number): void => {
      hold.holding = true;
      task(this.#o.sleep(ms, signal), () => {
        hold.holding = false;
        hold.waited = until;
      });
    };
    for (;;) {
      if (!aborted(signal)) this.#walk(hold.waited, startAttempt, hold.holding ? undefined : startHold);
      if (tasks === 0) return;
      await new Promise<void>((resolve) => {
        if (ended.length > 0) resolve();
        else wake = resolve;
      });
      wake = undefined;
      tasks--;
      ended.shift()?.();
    }
  }

  /**
   * Starts, in queue order, every attempt the rules allow now: a due retry; and
   * a first attempt when fewer than maxInFlight requests are in progress and no
   * earlier request still in the queue (unresolved: waiting, in progress or
   * pending) shares one of its keys, or at maxInFlight 1 when none is earlier.
   * While a `Retry-After` deadline later than `waited` holds, nothing starts;
   * if something could start but for it, `hold` is asked to wait until it
   * passes (at most the cap).
   */
  #walk(waited: number, start: (rec: PendingRequest) => void, hold: ((until: number, ms: number) => void) | undefined): void {
    const k = this.#o.maxInFlight;
    const now = this.#o.clock();
    let until = Number.NEGATIVE_INFINITY;
    let inProgress = 0;
    let due = 0;
    for (const rec of this.#queue) {
      if (rec.retryAfterUntil !== undefined && rec.retryAfterUntil > until) until = rec.retryAfterUntil;
      if (IN_PROGRESS.has(rec.state)) inProgress++;
      if (rec.state === 'retry') due++;
    }
    const held = until > now && until > waited;
    let wantsHold = false;
    const locked = new Set<string>();
    let earlier = false;
    for (const rec of [...this.#queue]) {
      if (rec.state === 'retry') {
        due--;
        if (held) wantsHold = true;
        else start(rec);
      } else if (rec.state === 'waiting' && inProgress < k && !(k === 1 && earlier) && !rec.req.keys.some((key) => locked.has(key))) {
        if (held) wantsHold = true;
        else {
          start(rec);
          inProgress++;
        }
      }
      earlier = true;
      for (const key of rec.req.keys) locked.add(key);
      // Nothing later can start: no place is free and no retry can be due behind this point.
      if (inProgress >= k && due === 0) break;
    }
    if (wantsHold && hold !== undefined) hold(until, Math.min(this.#o.retryMaxDelay, until - now));
  }

  #finish(result: MutableResult): FlushResult {
    result.pending = this.#queue.length;
    result.buffered = this.#buffer.length;
    return result;
  }

  /**
   * Takes every call buffered now and builds it into requests at the end of the
   * queue, reading `c_t` once (wire.md §9, Building). A build that throws loses
   * its calls loudly: counted rejected with a failure line, never silently.
   * Every count is updated before a line is logged, so a logger that reads
   * `stats()` finds each call counted once.
   */
  #take(result: MutableResult): void {
    const calls = this.#buffer;
    this.#buffer = [];
    if (calls.length === 0) return;
    let built: BuildResult;
    try {
      built = this.#o.build(calls, this.#o.clock());
    } catch {
      result.rejected++;
      this.#rejectedCalls += calls.length;
      result.failures.push({ mode: 'unknown', class: 'rejected', attempts: 0, calls: calls.length, snippet: 'internal error' });
      this.#o.log.error('flush: building the requests failed; the calls were not sent', { code: 'request_build_failed' });
      return;
    }
    for (const req of built.requests) {
      this.#queue.push({ req, lifetimeAttempts: 0, state: 'waiting', flushAttempts: 0 });
      this.#pendingCalls += req.callCount;
    }
    for (const d of built.dropped) {
      result.dropped++;
      this.countDrop(d.code);
    }
    for (const d of built.dropped) {
      this.#o.log.warn('flush: a call cannot fit maxRequestBytes and was dropped', { code: d.code, verb: verbOf(d.call) });
    }
  }

  /** Removes a request that has reached an outcome from the queue; the others keep their order. */
  #remove(rec: PendingRequest): void {
    const i = this.#queue.indexOf(rec);
    if (i >= 0) this.#queue.splice(i, 1);
    this.#pendingCalls -= rec.req.callCount;
  }

  /**
   * Applies one attempt's outcome: sent, rejected or abandoned (out of the
   * queue), pending for this flush, or a retry (`retry` state at once, or after
   * `backoff(ms)`). Order of checks after a retryable failure: the lifetime
   * budget first, then this flush's attempts. A `Retry-After` replaces the
   * backoff: the hold waits for it.
   */
  #settle(
    rec: PendingRequest,
    outcome: AttemptOutcome,
    result: MutableResult,
    signal: AbortSignal | undefined,
    backoff: (ms: number) => void,
  ): void {
    rec.flushAttempts++;
    // Cut short by the host's own deadline: not a delivery failure, so it counts nowhere (wire.md §9).
    if (outcome.kind === 'retryable' && aborted(signal)) {
      rec.state = 'pending';
      return;
    }
    if (rec.lifetimeAttempts > 0) this.#retries++;
    rec.lifetimeAttempts++;
    if (outcome.kind === 'success') {
      this.#remove(rec);
      result.sent++;
      this.#sentCalls += rec.req.callCount;
      return;
    }
    if (outcome.kind === 'rejected') {
      this.#fail(rec, outcome, 'rejected', result);
      return;
    }
    if (outcome.retryAfterMs !== undefined) {
      rec.retryAfterUntil = this.#o.clock() + Math.min(outcome.retryAfterMs, this.#o.retryMaxDelay);
    }
    if (rec.lifetimeAttempts >= LIFETIME_ATTEMPTS) {
      this.#fail(rec, outcome, 'abandoned', result);
      return;
    }
    if (rec.flushAttempts >= this.#o.retryMaxAttempts) {
      rec.state = 'pending';
      this.#o.log.warn('flush: a request still fails; it stays pending for the next flush, and so does every later request ordered behind it', {
        code: 'request_pending',
        statusClass: statusClass(outcome),
        mode: rec.req.mode,
        attempts: rec.lifetimeAttempts,
        pending: this.#queue.length,
      });
      return;
    }
    const wait = rec.retryAfterUntil === undefined ? this.#backoff(rec.flushAttempts + 1) : 0;
    if (wait > 0) backoff(wait);
    else rec.state = 'retry';
  }

  /**
   * The backoff before attempt `n` (≥ 2) of this flush: full jitter ×
   * min(retryMaxDelay, retryBaseDelay × 2^(n−2)). The first attempt in a flush
   * never waits for backoff (no backoff state across flushes).
   */
  #backoff(n: number): number {
    // The exponent stops at 31: retryBaseDelay × 2^31 already exceeds any legal cap, and 0 × Infinity is NaN.
    const ceiling = Math.min(this.#o.retryMaxDelay, this.#o.retryBaseDelay * 2 ** Math.min(n - 2, 31));
    const j = this.#o.jitter();
    return Math.floor((j >= 0 && j <= 1 ? j : 0) * ceiling);
  }

  /**
   * One attempt. A transport that throws, rejects or answers nonsense breaks its
   * contract: that is logged and counted rejected, never surfaced and never
   * retried. The transport's `requestTimeout` also covers time queued in the
   * agent; the default agent has maxInFlight sockets, so that queue is empty and
   * the deadline is the attempt's own. With a
   * host deadline the attempt also ends when it aborts, answered or not.
   */
  async #attempt(req: WireRequest, signal: AbortSignal | undefined): Promise<AttemptOutcome> {
    try {
      const sent: unknown = this.#o.transport(req, signal ?? new AbortController().signal);
      const outcome: unknown = await (signal === undefined ? sent : untilCut(sent, signal));
      if (isOutcome(outcome)) return outcome;
      this.#o.log.error('flush: the transport returned no usable outcome', { code: 'transport_contract_violation', mode: req.mode });
    } catch {
      this.#o.log.error('flush: the transport threw', { code: 'transport_contract_violation', mode: req.mode });
    }
    return CONTRACT_VIOLATION;
  }

  /**
   * Ends a request as rejected or abandoned: out of the queue, counted,
   * reported in `failures`, and only then logged once (no snippet in the log).
   */
  #fail(rec: PendingRequest, outcome: Failed, cls: 'rejected' | 'abandoned', result: MutableResult): void {
    const calls = rec.req.callCount;
    this.#remove(rec);
    if (cls === 'rejected') {
      result.rejected++;
      this.#rejectedCalls += calls;
    } else {
      result.abandoned++;
      this.#abandonedCalls += calls;
    }
    const status = outcome.status !== undefined && outcome.status > 0 ? outcome.status : undefined;
    const failure: RequestFailure = {
      mode: rec.req.mode,
      ...(status === undefined ? {} : { status }),
      class: cls,
      ...(outcome.kind === 'retryable' ? { cause: outcome.cause } : {}),
      attempts: rec.lifetimeAttempts,
      calls,
      snippet: outcome.snippet,
    };
    result.failures.push(failure);
    const msg =
      cls === 'rejected'
        ? 'flush: the collector rejected a request; its calls are lost'
        : 'flush: a request failed 10 attempts in total and was abandoned; its calls are lost';
    this.#o.log.warn(msg, {
      code: `request_${cls}`,
      statusClass: statusClass(outcome),
      mode: rec.req.mode,
      calls,
      attempts: rec.lifetimeAttempts,
      ...(status === undefined ? {} : { status }),
    });
  }
}
