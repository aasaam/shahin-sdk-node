// The client: validates a call, draws its id and buffers it (verbs.md); delivery
// (flush, retries, pending requests) is `Delivery`'s job. Nothing here is ever
// allowed to throw after construction.

import { randomFillSync } from 'node:crypto';

import { buildRequests, VERB_OF_KIND } from './batch';
import type { BufferedCall, CallEnvelope, TrackCall } from './batch';
import { resolveConfig } from './config';
import type { ResolvedConfig, ShahinOptions } from './config';
import { hasLoneSurrogate, isPlainObject } from './encode';
import { defaultSleep, Delivery } from './delivery';
import type { Sleep } from './delivery';
import { defaultSetTimer, defaultTicker, Lifecycle } from './lifecycle';
import type { SetTimer, StartTicker } from './lifecycle';
import { ShahinDropError } from './errors';
import type { DropCode } from './errors';
import { checkCallerEventId, newEventId } from './eventid';
import { createDefaultLogger, guardLogger, throttleLogger } from './log';
import type { Logger } from './log';
import { buildTraits } from './traitops';
import { createHttpTransport } from './transport';
import type { CallResult, CloseOptions, Envelope, FlushOptions, FlushResult, ProfileOptions, Stats, TrackOptions, Transport } from './types';
import { checkEventName, checkGroups, checkProps, checkTime, checkUserId } from './validate';
import type { Check, CheckedProps } from './validate';

/** @internal */
/**
 * Test seams: never part of the public API and not re-exported from `index`.
 * They reach the client only through `createClient`.
 */
export interface Internals {
  clock?: () => number;
  random?: (n: number) => Uint8Array;
  transport?: Transport;
  /** Full-jitter fraction in [0, 1]; `() => 0` turns the backoff off (fixture mode). Default `Math.random`. */
  jitter?: () => number;
  /** Every wait goes through it (fixture mode: advance the fake clock, return at once). */
  sleep?: Sleep;
  /** Signs requests (`ar.i_p`) in place of the private key (a conformance-test seam). */
  ingestKey?: string;
  /** `false` is fixture mode: no automatic flush, neither on the interval nor at `flushAt`. */
  autoFlush?: boolean;
  /** The automatic-flush interval (fake timers). */
  ticker?: StartTicker;
  /** The one-shot timer of close's deadline (fake timers). */
  setTimer?: SetTimer;
}

const ACCEPTED: CallResult = Object.freeze({ accepted: true as const });

const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * How `createClient` reaches the constructor without widening its public
 * signature: it sets this, calls `new Shahin(options)` and the constructor takes
 * and clears it, all in one synchronous step. A caller of the public
 * constructor can never reach it, and the public type has no second parameter.
 */
let handoff: Internals | undefined;

function defaultRandom(n: number): Uint8Array {
  return randomFillSync(new Uint8Array(n));
}

/** The envelope scalars of one call, normalised: an absent or empty field is simply not there. */
interface EnvFields {
  deviceId?: string;
  userId?: string;
  clientIp?: string;
  clientUserAgent?: string;
}

/** What a call's options object holds, read once inside a try so a hostile object cannot throw. */
interface RawOptions {
  env: EnvFields;
  groups: unknown;
  eventId: unknown;
  time: unknown;
  ops: unknown;
}

const ENVELOPE_KEYS = ['deviceId', 'userId', 'clientIp', 'clientUserAgent'] as const;

/**
 * `deviceId`, `clientIp`, `clientUserAgent` and (where `useUserId`) `userId`
 * must each be absent, empty (absent) or a string without a lone surrogate. A
 * non-empty `userId` also goes through `checkUserId`, the one authority:
 * blank or over 256 bytes drops with `invalid_user_id`. Values are forwarded
 * verbatim: never trimmed, never generated. Options must be a plain object.
 */
function readOptions(options: unknown, useUserId: boolean): Check<RawOptions> {
  const bad = (detail: string): Check<RawOptions> => ({ ok: false, code: 'invalid_envelope', detail });
  const raw: RawOptions = { env: {}, groups: undefined, eventId: undefined, time: undefined, ops: undefined };
  if (options === undefined || options === null) return { ok: true, value: raw };
  try {
    if (!isPlainObject(options)) return bad('options must be an object');
    const o = options as Readonly<Record<string, unknown>>;
    for (const key of ENVELOPE_KEYS) {
      if (key === 'userId' && !useUserId) continue;
      const value = o[key];
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string') return bad(`${key} must be a string`);
      if (key === 'userId') {
        const u = checkUserId(value);
        if (!u.ok) return u;
      } else if (hasLoneSurrogate(value)) {
        return bad(`${key} must be a string without a lone surrogate`);
      }
      raw.env[key] = value;
    }
    // null means "not given" for every optional field.
    raw.groups = o['groups'] ?? undefined;
    raw.eventId = o['eventId'] ?? undefined;
    raw.time = o['time'] ?? undefined;
    raw.ops = o['ops'] ?? undefined;
    return { ok: true, value: raw };
  } catch {
    return bad('options could not be read');
  }
}

/** The one-entry group map `{ type: id }` of a state verb, through the group-map rule. */
function groupTarget(type: unknown, id: unknown): Check<Record<string, string>> {
  if (typeof type !== 'string') return { ok: false, code: 'invalid_groups', detail: 'group type must be a string' };
  return checkGroups({ [type]: id }, { exactlyOne: true });
}

/**
 * The Shahin client. Create one per process and share it. Calls validate and
 * buffer, and never throw or touch the network; a flush sends them, keeping the
 * calls about one user, device or group in call order.
 * Only the constructor throws, a `ShahinConfigError` for an unusable option.
 */
export class Shahin {
  readonly #cfg: ResolvedConfig;
  readonly #log: Logger;
  readonly #clock: () => number;
  readonly #random: (n: number) => Uint8Array;
  readonly #delivery: Delivery;
  readonly #life: Lifecycle;

  #sq = 0;

  /**
   * Creates a client. Nothing is sent until a flush, and the timer that
   * flushes automatically is created here and holds the process only while
   * calls are waiting.
   *
   * @param options - The collector URL, the project keys and the tuning; see {@link ShahinOptions}.
   * @throws {@link ShahinConfigError} when an option is unusable. `field` names it; the message never holds a value.
   * @example
   * ```ts
   * const shahin = new Shahin({
   *   collectorUrl: 'https://collector.example.com/',
   *   apiKey: 'AbCdEfGhIjKl',
   *   privateKey: process.env.SHAHIN_PRIVATE_KEY ?? '',
   * });
   * ```
   */
  constructor(options: ShahinOptions) {
    const internals = handoff;
    handoff = undefined;
    this.#cfg = resolveConfig(options);
    this.#clock = internals?.clock ?? Date.now;
    this.#random = internals?.random ?? defaultRandom;
    const cfg = this.#cfg;
    const signingKey = internals?.ingestKey ?? cfg.privateKey();
    this.#log = guardLogger(throttleLogger(cfg.logger ?? createDefaultLogger(), this.#clock));
    // Only the transport built here is released by close: a host transport or agent is the host's.
    let transport = internals?.transport;
    let destroy: (() => void) | undefined;
    if (transport === undefined) {
      const http = createHttpTransport({ agent: cfg.agent, maxSockets: cfg.maxInFlight, requestTimeout: cfg.requestTimeout, redact: signingKey });
      transport = http;
      destroy = () => {
        http.destroy();
      };
    }
    this.#delivery = new Delivery({
      maxInFlight: cfg.maxInFlight,
      retryMaxAttempts: cfg.retryMaxAttempts,
      retryBaseDelay: cfg.retryBaseDelay,
      retryMaxDelay: cfg.retryMaxDelay,
      transport,
      clock: this.#clock,
      jitter: internals?.jitter ?? Math.random,
      sleep: internals?.sleep ?? defaultSleep,
      log: this.#log,
      build: (calls, nowMs) =>
        buildRequests(calls, {
          collectorUrl: cfg.collectorUrl,
          apiKey: cfg.apiKey,
          signingKey,
          nowMs,
          maxRequestBytes: cfg.maxRequestBytes,
        }),
      onFlush: cfg.onFlush,
      // Called only after a flush run, by which time #life is set.
      afterRun: (idle) => {
        this.#life.afterRun(idle);
      },
    });
    this.#life = new Lifecycle({
      delivery: this.#delivery,
      flushInterval: cfg.flushInterval,
      flushAt: cfg.flushAt,
      automatic: internals?.autoFlush !== false && !cfg.disabled,
      startTicker: internals?.ticker ?? defaultTicker,
      setTimer: internals?.setTimer ?? defaultSetTimer,
      destroy,
      log: this.#log,
    });
    const url = this.#cfg.collectorUrl;
    if (url.protocol === 'http:' && !LOOPBACK_HOSTS.includes(url.hostname)) {
      this.#log.warn('collectorUrl is plain http to a non-loopback host: the private key travels in clear', {
        code: 'insecure_collector_url',
        host: url.hostname,
      });
    }
  }

  /**
   * Records an event. `props` is read the way `JSON.stringify` reads it: any
   * object, a class instance or an interface-typed row included. Its `value` (a
   * finite number) and `currency` (a non-blank string) become the event's
   * revenue fields; every other key is sent as JSON. An array, a Map or a Set is
   * sent as `{}`, with a `props_coerced` warning.
   *
   * @param name - The event name: 1 to 40 characters matching `^[a-z][a-z0-9_]*$`, not starting with `shahin_`.
   * @param props - The event's properties; `value` and `currency` become its revenue fields. Omit, or pass `null`, for none.
   * @param options - Who the event is about (`userId`, `deviceId`, `clientIp`, `clientUserAgent`), up to 5 `groups`, your own `eventId` and the event `time`.
   * @returns `{ accepted: true }` when the call is buffered for the next flush, or `{ accepted: false, error }` when it was dropped. Never throws.
   * @example
   * ```ts
   * const result = shahin.track('order_paid', { value: 1200000, currency: 'IRR' }, { userId: 'u-42' });
   * if (!result.accepted) console.warn(result.error.code);
   * ```
   */
  track(name: string, props?: object | null, options?: TrackOptions): CallResult {
    const verb = VERB_OF_KIND.track;
    if (this.#life.closed) return this.#closedResult(verb);
    const n = checkEventName(name);
    if (!n.ok) return this.#drop(verb, n);
    const raw = readOptions(options, true);
    if (!raw.ok) return this.#drop(verb, raw);
    const pr = checkProps(props);
    if (!pr.ok) return this.#drop(verb, pr);
    let groups: Record<string, string> | undefined;
    if (raw.value.groups !== undefined) {
      const g = checkGroups(raw.value.groups, { exactlyOne: false });
      if (!g.ok) return this.#drop(verb, g);
      groups = Object.freeze(g.value);
    }
    let callerId: string | undefined;
    if (raw.value.eventId !== undefined) {
      const c = checkCallerEventId(raw.value.eventId);
      if (!c.ok) return this.#drop(verb, { code: 'invalid_event_id', detail: 'eventId must be a UUIDv7' });
      callerId = c.id;
    }
    const time = checkTime(raw.value.time);
    if (!time.ok) return this.#drop(verb, time);

    const env: CallEnvelope = { ...raw.value.env, ...(groups === undefined ? {} : { groups }) };
    const result = this.#commit(verb, () => {
      // Draw order (event-id.md, verbs.md step 6): id, then sq, then ts.
      const now = this.#clock();
      const id = callerId ?? newEventId(now, this.#random);
      const sq = ++this.#sq;
      const call: TrackCall = {
        kind: 'track',
        n: n.value,
        prJson: pr.value.prJson,
        ...(pr.value.v === undefined ? {} : { v: pr.value.v }),
        ...(pr.value.cur === undefined ? {} : { cur: pr.value.cur }),
        id,
        sq,
        ts: time.value ?? now,
        env,
      };
      return call;
    });
    // After the commit: a call dropped there (buffer_full) has its own line, and stats() already counts this one.
    if (result.accepted) this.#warnProps(verb, pr.value);
    return result;
  }

  /** The warnings of an accepted `track` whose props lost something on the way to JSON. */
  #warnProps(verb: string, pr: CheckedProps): void {
    const then = this.#cfg.disabled ? 'the client is disabled, so nothing is sent' : 'the call went on';
    if (pr.reservedDropped.length > 0) {
      this.#log.warn(`track: reserved shahin_ props were dropped; ${then}`, {
        code: 'reserved_props_dropped',
        verb,
        keys: pr.reservedDropped,
      });
    }
    if (pr.coercedProps !== undefined) {
      this.#log.warn(`track: props is an array, a Map, a Set or a toJSON result that is not an object; it was read as {}; ${then}`, {
        code: 'props_coerced',
        verb,
        props: pr.coercedProps,
      });
    }
    if (pr.coercedKeys.length > 0) {
      this.#log.warn(`track: props held a Map, a Set or a class instance that was read as {}; ${then}`, {
        code: 'props_coerced',
        verb,
        keys: pr.coercedKeys,
      });
    }
  }

  /**
   * Sets the user's profile traits, and applies `options.ops` trait operators.
   * `traits` must be a plain object (an interface-typed row is one); anything
   * else, a class instance included, drops the call as `invalid_traits`. The
   * user is `userId`: the options carry no `userId` of their own.
   *
   * @param userId - Your id for the user: non-blank, at most 256 UTF-8 bytes.
   * @param traits - The traits to set, as a plain object. Omit, or pass `null`, to set none.
   * @param options - The envelope fields (without `userId`) and trait operators (`ops`).
   * @returns `{ accepted: true }` when the call is buffered, or `{ accepted: false, error }` when it was dropped. Never throws.
   * @example
   * ```ts
   * shahin.identify('u-42', { plan: 'pro' }, { ops: { add: { logins: 1 } } });
   * ```
   */
  identify(userId: string, traits?: object | null, options?: Omit<ProfileOptions, 'userId'>): CallResult {
    const verb = VERB_OF_KIND.identify;
    if (this.#life.closed) return this.#closedResult(verb);
    const u = checkUserId(userId);
    if (!u.ok) return this.#drop(verb, u);
    const raw = readOptions(options, false);
    if (!raw.ok) return this.#drop(verb, raw);
    const tr = buildTraits(traits, raw.value.ops);
    if (!tr.ok) return this.#drop(verb, tr);
    return this.#commit(verb, () => ({
      kind: 'identify',
      u: u.value,
      ...(tr.trJson === undefined ? {} : { trJson: tr.trJson }),
      ...(tr.opJson === undefined ? {} : { opJson: tr.opJson }),
      ...this.#stateBase(raw.value.env),
    }));
  }

  /**
   * Sets a group's profile traits, and applies `options.ops` trait operators.
   * `traits` must be a plain object, as in `identify`.
   *
   * @param type - The group type, for example `company`.
   * @param id - The group's id within its type.
   * @param traits - The traits to set, as a plain object. Omit, or pass `null`, to set none.
   * @param options - The envelope fields (`userId` names who acted) and trait operators (`ops`).
   * @returns `{ accepted: true }` when the call is buffered, or `{ accepted: false, error }` when it was dropped. Never throws.
   * @example
   * ```ts
   * shahin.groupIdentify('company', 'acme', { tier: 'gold' });
   * ```
   */
  groupIdentify(type: string, id: string, traits?: object | null, options?: ProfileOptions): CallResult {
    const verb = VERB_OF_KIND.group_identify;
    if (this.#life.closed) return this.#closedResult(verb);
    const g = groupTarget(type, id);
    if (!g.ok) return this.#drop(verb, g);
    const raw = readOptions(options, true);
    if (!raw.ok) return this.#drop(verb, raw);
    const tr = buildTraits(traits, raw.value.ops);
    if (!tr.ok) return this.#drop(verb, tr);
    return this.#commit(verb, () => ({
      kind: 'group_identify',
      g: Object.freeze(g.value),
      ...(raw.value.env.userId === undefined ? {} : { u: raw.value.env.userId }),
      ...(tr.trJson === undefined ? {} : { trJson: tr.trJson }),
      ...(tr.opJson === undefined ? {} : { opJson: tr.opJson }),
      ...this.#stateBase(raw.value.env),
    }));
  }

  /**
   * Makes the user a member of the group. The options carry no `userId`: the user is `userId`.
   *
   * @param userId - The member's user id.
   * @param type - The group type, for example `company`.
   * @param id - The group's id within its type.
   * @param options - The envelope fields other than `userId`.
   * @returns `{ accepted: true }` when the call is buffered, or `{ accepted: false, error }` when it was dropped. Never throws.
   * @example
   * ```ts
   * shahin.groupLink('u-42', 'company', 'acme');
   * ```
   */
  groupLink(userId: string, type: string, id: string, options?: Omit<Envelope, 'userId'>): CallResult {
    return this.#membership('group_link', userId, type, id, options);
  }

  /**
   * Ends the user's membership of the group. The options carry no `userId`: the user is `userId`.
   *
   * @param userId - The member's user id.
   * @param type - The group type, for example `company`.
   * @param id - The group's id within its type.
   * @param options - The envelope fields other than `userId`.
   * @returns `{ accepted: true }` when the call is buffered, or `{ accepted: false, error }` when it was dropped. Never throws.
   * @example
   * ```ts
   * shahin.groupUnlink('u-42', 'company', 'acme');
   * ```
   */
  groupUnlink(userId: string, type: string, id: string, options?: Omit<Envelope, 'userId'>): CallResult {
    return this.#membership('group_unlink', userId, type, id, options);
  }

  /**
   * Hides the user's profile from now on. Past events stay. The options carry no `userId`: the user is `userId`.
   *
   * @param userId - The user whose profile is hidden.
   * @param options - The envelope fields other than `userId`.
   * @returns `{ accepted: true }` when the call is buffered, or `{ accepted: false, error }` when it was dropped. Never throws.
   * @example
   * ```ts
   * shahin.deleteUserProfile('u-42');
   * ```
   */
  deleteUserProfile(userId: string, options?: Omit<Envelope, 'userId'>): CallResult {
    const verb = VERB_OF_KIND.user_delete;
    if (this.#life.closed) return this.#closedResult(verb);
    const u = checkUserId(userId);
    if (!u.ok) return this.#drop(verb, u);
    const raw = readOptions(options, false);
    if (!raw.ok) return this.#drop(verb, raw);
    return this.#commit(verb, () => ({ kind: 'user_delete', u: u.value, ...this.#stateBase(raw.value.env) }));
  }

  /**
   * Hides the group's profile from now on. Past events stay. The request names no user, so the options carry no `userId`.
   *
   * @param type - The group type, for example `company`.
   * @param id - The group's id within its type.
   * @param options - The envelope fields other than `userId`.
   * @returns `{ accepted: true }` when the call is buffered, or `{ accepted: false, error }` when it was dropped. Never throws.
   * @example
   * ```ts
   * shahin.deleteGroupProfile('company', 'acme');
   * ```
   */
  deleteGroupProfile(type: string, id: string, options?: Omit<Envelope, 'userId'>): CallResult {
    const verb = VERB_OF_KIND.group_delete;
    if (this.#life.closed) return this.#closedResult(verb);
    const g = groupTarget(type, id);
    if (!g.ok) return this.#drop(verb, g);
    const raw = readOptions(options, false);
    if (!raw.ok) return this.#drop(verb, raw);
    return this.#commit(verb, () => ({
      kind: 'group_delete',
      g: Object.freeze(g.value),
      ...this.#stateBase(raw.value.env),
    }));
  }

  /**
   * Waits for any running flush, then attempts the pending requests oldest first
   * and sends everything buffered, up to `maxInFlight` requests at once, those
   * about one user, device or group in call order. Resolves with the outcome;
   * never rejects. With `timeoutMs` or `signal` it also resolves by that
   * deadline, waiting in the queue included: what it did not finish stays
   * pending or buffered for the next flush, and the client stays open.
   *
   * @param options - A deadline: `timeoutMs`, `signal`, or both. Omit to wait until the flush ends.
   * @returns What the flush came to. Never rejects: a failed request is counted in the result, not thrown.
   * @example
   * ```ts
   * const result = await shahin.flush({ timeoutMs: 2000 });
   * if (result.pending + result.buffered > 0) console.warn('not all delivered', result);
   * ```
   */
  flush(options?: FlushOptions): Promise<FlushResult> {
    return this.#life.flush(options);
  }

  /**
   * Stops new calls (they return `closed`), cancels a running automatic flush and
   * flushes what is left. Resolves when that flush ends, or by the deadline
   * (`timeoutMs`, `signal`) with `pending` (requests) + `buffered` (calls) =
   * everything undelivered. Calling it again retries what is pending. Then
   * releases the sockets of the transport it built. Never rejects.
   *
   * @param options - A deadline: `timeoutMs`, `signal`, or both. Omit to wait until the flush ends.
   * @returns What the closing flush came to; `pending` and `buffered` count what stayed undelivered.
   * @example
   * ```ts
   * const end = await shahin.close({ timeoutMs: 6000 });
   * if (end.pending + end.buffered > 0) console.warn('undelivered', end);
   * ```
   */
  close(options?: CloseOptions): Promise<FlushResult> {
    return this.#life.close(options);
  }

  /**
   * Cumulative counters since construction, as a fresh object.
   *
   * @returns A snapshot of the counters; changing it changes nothing in the client.
   * @example
   * ```ts
   * const { sentCalls, droppedCalls } = shahin.stats();
   * ```
   */
  stats(): Stats {
    return this.#delivery.stats();
  }

  #membership(
    kind: 'group_link' | 'group_unlink',
    userId: string,
    type: string,
    id: string,
    options: Omit<Envelope, 'userId'> | undefined,
  ): CallResult {
    const verb = VERB_OF_KIND[kind];
    if (this.#life.closed) return this.#closedResult(verb);
    const u = checkUserId(userId);
    if (!u.ok) return this.#drop(verb, u);
    const g = groupTarget(type, id);
    if (!g.ok) return this.#drop(verb, g);
    const raw = readOptions(options, false);
    if (!raw.ok) return this.#drop(verb, raw);
    return this.#commit(verb, () => ({ kind, u: u.value, g: Object.freeze(g.value), ...this.#stateBase(raw.value.env) }));
  }

  /** `id` and `ts` of a state verb: drawn after validation, at the call, with no `sq`. */
  #stateBase(env: EnvFields): { id: string; ts: number; env: CallEnvelope } {
    const now = this.#clock();
    return { id: newEventId(now, this.#random), ts: now, env };
  }

  /**
   * The gate every validated call passes: disabled mode, the bound (buffered calls
   * plus the calls in pending requests, so the newest are dropped), then the draw,
   * the buffer and the automatic-flush triggers.
   */
  #commit(verb: string, build: () => BufferedCall): CallResult {
    if (this.#cfg.disabled) return ACCEPTED;
    if (this.#delivery.bufferedCount() + this.#delivery.pendingCalls() >= this.#cfg.maxBufferedCalls) {
      return this.#drop(verb, { code: 'buffer_full', detail: 'maxBufferedCalls calls are buffered or pending' });
    }
    this.#delivery.push(build());
    this.#life.afterCommit();
    return ACCEPTED;
  }

  /** A call after `close`: checked before validation, so nothing is drawn; counted and logged like any drop. */
  #closedResult(verb: string): CallResult {
    return this.#drop(verb, { code: 'closed', detail: 'the client is closed' });
  }

  /** Counts, logs and reports one dropped call. The detail names keys and limits, never a value. */
  #drop(verb: string, why: { code: DropCode; detail: string }): CallResult {
    this.#delivery.countDrop(why.code);
    this.#log.warn(`${verb}: call dropped`, { code: why.code, verb, detail: why.detail });
    return { accepted: false, error: new ShahinDropError(why.code, verb, why.detail) };
  }
}

/** @internal */
/** Builds a client with the test seams applied. */
export function createClient(options: ShahinOptions, internals?: Internals): Shahin {
  handoff = internals;
  try {
    return new Shahin(options);
  } finally {
    handoff = undefined;
  }
}
