import type { WireRequest } from './batch';
import type { DropCode, ShahinDropError } from './errors';

/** @internal */
/**
 * What one delivery attempt came to, by status alone. A transport never
 * throws for a delivery outcome: it classifies it.
 */
export type AttemptOutcome =
  | { kind: 'success'; status: number }
  | {
      kind: 'retryable';
      status?: number;
      retryAfterMs?: number;
      cause: 'network' | 'timeout' | 'status';
      snippet: string;
    }
  | { kind: 'rejected'; status: number; snippet: string };

/** @internal */
/** Sends one built request once; the signal aborts the attempt. */
export type Transport = (req: WireRequest, signal: AbortSignal) => Promise<AttemptOutcome>;

/**
 * What a verb returns. A verb never throws: a dropped call comes back as
 * `{ accepted: false, error }` and is also counted in `stats()` and logged.
 */
export type CallResult =
  | {
      /** The call passed every check and is buffered for the next flush. */
      readonly accepted: true;
    }
  | {
      /** The call was dropped; nothing of it will be sent. */
      readonly accepted: false;
      /** Why: `error.code` is a {@link DropCode}. */
      readonly error: ShahinDropError;
    };

/**
 * Who a call is about. Every field is optional and forwarded verbatim: never
 * trimmed, never generated. An empty string, `null` or `undefined` means absent.
 */
export interface Envelope {
  /** The visitor's device id from the browser script, if you have it. */
  deviceId?: string | null | undefined;
  /** Your id for the signed-in user: non-blank, at most 256 UTF-8 bytes. */
  userId?: string | null | undefined;
  /** The end user's IP address, from your incoming request. */
  clientIp?: string | null | undefined;
  /** The end user's User-Agent, from your incoming request. */
  clientUserAgent?: string | null | undefined;
}

/** The third argument of `track`: the envelope plus event-only options. */
export type TrackOptions = Envelope & {
  /** Up to 5 groups, group type to group id, for example `{ company: 'acme' }`. */
  groups?: Record<string, string> | null | undefined;
  /** Your own UUIDv7 for this event, so a repeat of one operation can be dropped. */
  eventId?: string | null | undefined;
  /** When the event happened: integer epoch milliseconds or a valid `Date`. */
  time?: number | Date | null | undefined;
};

/**
 * Trait operators for `identify` and `groupIdentify`. A `null` operator is
 * absent. Each operator map is an object of path to operand, read as JSON reads
 * it, so an interface-typed row fits.
 */
export interface TraitOps {
  /** Set each trait only if it has no value yet. */
  setOnce?: object | null | undefined;
  /** Add a number to each trait. */
  add?: object | null | undefined;
  /** Append a scalar or an array of scalars to each list trait. */
  append?: object | null | undefined;
  /** Add the scalars a list trait does not hold yet. */
  union?: object | null | undefined;
  /** Remove the scalars from each list trait. */
  remove?: object | null | undefined;
  /** Remove these traits (paths). */
  unset?: string[] | null | undefined;
}

/**
 * The last argument of `groupIdentify`: the envelope plus trait operators.
 * `identify` takes it without `userId`, which its first argument already is.
 */
export type ProfileOptions = Envelope & {
  /** Trait operators applied with this call. */
  ops?: TraitOps | null | undefined;
};

/**
 * A deadline for `flush()`: `timeoutMs` from the call, or `signal` aborting,
 * whichever comes first. Neither given: the flush runs until it ends. At the
 * deadline the flush stops and resolves; what it did not finish stays pending
 * or buffered for the next flush, and an attempt it cut short counts nowhere.
 */
export interface FlushOptions {
  /** Milliseconds from the call, at least 0. `0` sends nothing. */
  timeoutMs?: number | null | undefined;
  /** Ends the flush when it aborts. */
  signal?: AbortSignal | null | undefined;
}

/**
 * `close()`'s deadline, the same as {@link FlushOptions}: `timeoutMs` from the
 * call, or `signal` aborting, whichever comes first. Neither given: close waits
 * until its flush ends.
 */
export type CloseOptions = FlushOptions;

/** One request that did not reach the collector. */
export interface RequestFailure {
  /** The request kind (`e_named` for `track`, `identify_api`, `group_link`, ...). */
  readonly mode: string;
  /** The last HTTP status, when there was one. */
  readonly status?: number;
  /** `rejected`: a status that is never retried. `abandoned`: 10 attempts failed. */
  readonly class: 'rejected' | 'abandoned';
  /** For an abandoned request, what the last attempt met. */
  readonly cause?: 'network' | 'timeout' | 'status';
  /** Attempts made over the request's lifetime. */
  readonly attempts: number;
  /** Calls in the request, all lost. */
  readonly calls: number;
  /** At most 512 bytes of the response body, with the private key redacted. */
  readonly snippet: string;
}

/**
 * What one flush came to. `sent`, `rejected`, `abandoned` and `pending` count
 * **requests**; `dropped` and `buffered` count **calls**.
 */
export interface FlushResult {
  /** Requests the collector accepted (2xx). */
  readonly sent: number;
  /** Requests answered with a status that is never retried; their calls are lost. */
  readonly rejected: number;
  /** Requests that failed 10 attempts in total; their calls are lost. */
  readonly abandoned: number;
  /** Calls that could not fit `maxRequestBytes` even alone; lost. */
  readonly dropped: number;
  /** Every request still pending when the flush resolved, older ones included. */
  readonly pending: number;
  /** Calls buffered when the flush resolved, not yet built into requests. */
  readonly buffered: number;
  /** One entry per rejected or abandoned request. */
  readonly failures: readonly RequestFailure[];
}

/**
 * Cumulative counters since construction. Every `*Calls` field counts calls;
 * `pendingRequests` and `retries` count requests and attempts.
 */
export interface Stats {
  /** Calls in requests the collector accepted. */
  readonly sentCalls: number;
  /** Calls in rejected requests. */
  readonly rejectedCalls: number;
  /** Calls in abandoned requests. */
  readonly abandonedCalls: number;
  /** Dropped calls by code, at call time and at flush time (`too_large`). */
  readonly droppedCalls: Readonly<Partial<Record<DropCode, number>>>;
  /** Calls buffered now. */
  readonly bufferedCalls: number;
  /** Calls inside pending requests now. */
  readonly pendingCalls: number;
  /** Requests pending now. */
  readonly pendingRequests: number;
  /**
   * Attempts beyond a request's first that ended with an outcome. An attempt
   * cut short by your own deadline counts nowhere.
   */
  readonly retries: number;
}
