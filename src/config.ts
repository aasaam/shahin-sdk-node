import type { Agent } from 'node:http';
import { inspect } from 'node:util';

import { ShahinConfigError } from './errors';
import type { Logger } from './log';
import type { FlushResult } from './types';

/**
 * Options for `new Shahin(...)`. All durations are milliseconds. An optional
 * option given as `null` or `undefined` takes its default.
 *
 * @example
 * ```ts
 * const options: ShahinOptions = {
 *   collectorUrl: 'https://collector.example.com/',
 *   apiKey: 'AbCdEfGhIjKl',
 *   privateKey: process.env.SHAHIN_PRIVATE_KEY ?? '',
 *   flushInterval: 5000,
 * };
 * ```
 */
export interface ShahinOptions {
  /**
   * Your collector's absolute `http(s)` URL, without query, fragment or
   * credentials. Requests go to this URL as given, plus the query string.
   */
  collectorUrl: string;
  /** The project's public API key: exactly 12 letters and digits. */
  apiKey: string;
  /** The project's private key, sent in every request to prove it comes from your server. Keep it on the server. */
  privateKey: string;
  /**
   * Sends the requests (a proxy agent, for example). An agent you pass should
   * allow at least `maxInFlight` sockets per host.
   *
   * @default a keep-alive pool of `maxInFlight` sockets, released by `close()`
   */
  agent?: Agent | null | undefined;
  /**
   * Receives drops and failed requests, as `(message, fields)`.
   *
   * @default `console.warn` and `console.error`, rate-limited
   */
  logger?: Logger | null | undefined;
  /**
   * Called after every flush (yours, automatic, or by `close`) with its result.
   *
   * @default no callback
   */
  onFlush?: ((result: FlushResult) => void) | null | undefined;
  /**
   * Validate calls and return the usual results, but never buffer or send.
   *
   * @default false
   */
  disabled?: boolean | null | undefined;
  /**
   * Automatic flush period; 0 turns the timer off.
   *
   * @default 10000
   */
  flushInterval?: number | null | undefined;
  /**
   * Automatic flush at this many buffered calls (1-100); 0 turns it off.
   *
   * @default 100
   */
  flushAt?: number | null | undefined;
  /**
   * Calls held in memory, buffered plus pending; beyond it a call is dropped
   * as `buffer_full`.
   *
   * @default 10000
   */
  maxBufferedCalls?: number | null | undefined;
  /**
   * Cap on one request body (1 to 2097152 bytes).
   *
   * @default 2097152
   */
  maxRequestBytes?: number | null | undefined;
  /**
   * Attempts per request within one flush (at least 1).
   *
   * @default 4
   */
  retryMaxAttempts?: number | null | undefined;
  /**
   * Base of the exponential backoff.
   *
   * @default 200
   */
  retryBaseDelay?: number | null | undefined;
  /**
   * Cap of the backoff and of an honoured `Retry-After`; at least `retryBaseDelay`.
   *
   * @default 5000
   */
  retryMaxDelay?: number | null | undefined;
  /**
   * Absolute deadline of one attempt: connect, send and read.
   *
   * @default 10000
   */
  requestTimeout?: number | null | undefined;
  /**
   * Requests in progress at once (1 to 16). Requests about the same user,
   * device or group are still sent in call order; 1 sends one request at a
   * time, strictly in call order.
   *
   * @default 4
   */
  maxInFlight?: number | null | undefined;
}

/**
 * The default of every numeric option. Durations are milliseconds. Typed as
 * plain numbers, so a later release may change a value without breaking your types.
 */
export const DEFAULTS: Readonly<{
  /** 10 s. */
  flushInterval: number;
  /** Calls. */
  flushAt: number;
  /** Calls. */
  maxBufferedCalls: number;
  /** 2 MiB, the collector's body limit. */
  maxRequestBytes: number;
  /** Attempts per request, per flush. */
  retryMaxAttempts: number;
  /** 200 ms. */
  retryBaseDelay: number;
  /** 5 s. */
  retryMaxDelay: number;
  /** 10 s. */
  requestTimeout: number;
  /** Requests in progress at once. */
  maxInFlight: number;
}> = Object.freeze({
  flushInterval: 10000,
  flushAt: 100,
  maxBufferedCalls: 10000,
  maxRequestBytes: 2097152,
  retryMaxAttempts: 4,
  retryBaseDelay: 200,
  retryMaxDelay: 5000,
  requestTimeout: 10000,
  maxInFlight: 4,
});

type IntField = keyof typeof DEFAULTS;

/** @internal */
/** A timer longer than this overflows setTimeout's 32-bit delay and fires at once, with a warning. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

const INT_RANGES: Readonly<Record<IntField, { min: number; max: number }>> = {
  flushInterval: { min: 0, max: MAX_TIMER_MS },
  flushAt: { min: 0, max: 100 },
  maxBufferedCalls: { min: 1, max: Number.MAX_SAFE_INTEGER },
  maxRequestBytes: { min: 1, max: DEFAULTS.maxRequestBytes },
  retryMaxAttempts: { min: 1, max: Number.MAX_SAFE_INTEGER },
  retryBaseDelay: { min: 0, max: MAX_TIMER_MS },
  retryMaxDelay: { min: 0, max: MAX_TIMER_MS },
  requestTimeout: { min: 1, max: MAX_TIMER_MS },
  maxInFlight: { min: 1, max: 16 },
};

const INT_FIELDS = Object.keys(INT_RANGES) as IntField[];

type IntValues = Readonly<Record<IntField, number>>;

interface ResolvedFields extends IntValues {
  collectorUrl: URL;
  apiKey: string;
  agent: Agent | undefined;
  logger: Logger | undefined;
  onFlush: ((result: FlushResult) => void) | undefined;
  disabled: boolean;
}

const REDACTED = '[redacted]';

/** @internal */
/**
 * Validated options. The private key lives in a `#` field behind an accessor
 * and never appears in `inspect`, `JSON.stringify` or `String` output.
 */
export class ResolvedConfig implements ResolvedFields {
  readonly collectorUrl: URL;
  readonly apiKey: string;
  readonly agent: Agent | undefined;
  readonly logger: Logger | undefined;
  readonly onFlush: ((result: FlushResult) => void) | undefined;
  readonly disabled: boolean;
  readonly flushInterval: number;
  readonly flushAt: number;
  readonly maxBufferedCalls: number;
  readonly maxRequestBytes: number;
  readonly retryMaxAttempts: number;
  readonly retryBaseDelay: number;
  readonly retryMaxDelay: number;
  readonly requestTimeout: number;
  readonly maxInFlight: number;
  readonly #privateKey: string;

  constructor(fields: ResolvedFields, privateKey: string) {
    this.collectorUrl = fields.collectorUrl;
    this.apiKey = fields.apiKey;
    this.agent = fields.agent;
    this.logger = fields.logger;
    this.onFlush = fields.onFlush;
    this.disabled = fields.disabled;
    this.flushInterval = fields.flushInterval;
    this.flushAt = fields.flushAt;
    this.maxBufferedCalls = fields.maxBufferedCalls;
    this.maxRequestBytes = fields.maxRequestBytes;
    this.retryMaxAttempts = fields.retryMaxAttempts;
    this.retryBaseDelay = fields.retryBaseDelay;
    this.retryMaxDelay = fields.retryMaxDelay;
    this.requestTimeout = fields.requestTimeout;
    this.maxInFlight = fields.maxInFlight;
    this.#privateKey = privateKey;
    Object.freeze(this);
  }

  privateKey(): string {
    return this.#privateKey;
  }

  toJSON(): Record<string, unknown> {
    const ints = Object.fromEntries(INT_FIELDS.map((f) => [f, this[f]]));
    return {
      collectorUrl: this.collectorUrl.href,
      apiKey: this.apiKey,
      privateKey: REDACTED,
      disabled: this.disabled,
      ...ints,
    };
  }

  toString(): string {
    return JSON.stringify(this);
  }

  [inspect.custom](): Record<string, unknown> {
    return this.toJSON();
  }
}

function fail(field: string, reason: string): never {
  throw new ShahinConfigError(field, reason);
}

function resolveInt(raw: Readonly<Record<string, unknown>>, field: IntField): number {
  const value = raw[field];
  if (value === undefined || value === null) return DEFAULTS[field];
  const { min, max } = INT_RANGES[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(field, `must be an integer from ${String(min)} to ${String(max)}`);
  }
  return value;
}

function resolveApiKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9]{12}$/.test(value)) {
    fail('apiKey', 'must be 12 characters from [A-Za-z0-9]');
  }
  return value;
}

function resolvePrivateKey(value: unknown): string {
  if (typeof value !== 'string' || value === '') fail('privateKey', 'must be a non-empty string');
  return value;
}

// The scheme and a host must follow immediately, so "http:///x" (whose host
// the URL parser would silently take from the path) is refused too.
const URL_SHAPE = /^https?:\/\/[^/?#\\\s]/i;
const URL_REASON = 'must be an absolute http(s) URL with a host and no query, fragment or credentials';

function resolveCollectorUrl(value: unknown): URL {
  if (typeof value !== 'string' || !URL_SHAPE.test(value) || /[?#\s]/.test(value)) {
    fail('collectorUrl', URL_REASON);
  }
  const authority = /^[^:]+:\/\/([^/]*)/.exec(value)?.[1] ?? '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail('collectorUrl', URL_REASON);
  }
  if (authority.includes('@') || url.username !== '' || url.password !== '' || url.hostname === '') {
    fail('collectorUrl', URL_REASON);
  }
  return url;
}

const LOGGER_REASON = 'must have warn and error methods (debug is optional)';

/**
 * Reads `warn`, `error` and `debug` exactly once, here inside the guarded scope,
 * and returns a logger over those bound functions: a getter that misbehaves on
 * a later read can never reach the constructor or a verb.
 */
function resolveLogger(value: unknown): Logger | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') return fail('logger', LOGGER_REASON);
  const l = value as Readonly<Record<string, unknown>>;
  const { warn, error, debug } = { warn: l['warn'], error: l['error'], debug: l['debug'] };
  if (typeof warn !== 'function' || typeof error !== 'function' || (debug !== undefined && typeof debug !== 'function')) {
    return fail('logger', LOGGER_REASON);
  }
  const call = (fn: unknown, msg: string, fields: Record<string, unknown> | undefined): void => {
    (fn as (this: unknown, m: string, f?: Record<string, unknown>) => void).call(value, msg, fields);
  };
  const out: Logger = { warn: (m, f) => { call(warn, m, f); }, error: (m, f) => { call(error, m, f); } };
  if (typeof debug === 'function') out.debug = (m, f) => { call(debug, m, f); };
  return out;
}

/**
 * An agent whose OWN `protocol` data property differs from the collector URL's
 * scheme is refused: Node reads that property and throws ERR_INVALID_PROTOCOL
 * on every request, which would surface only as endless network retries. Only
 * Node's own agents (and plain subclasses) carry it as own data; proxy agents
 * (agent-base) answer through a prototype getter that reports "http:" outside
 * an https request, so they are never judged here.
 */
function resolveAgent(value: unknown, url: URL): Agent | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') fail('agent', 'must be an http.Agent');
  // Node calls addRequest on every request; an object without it throws there,
  // which the transport could only report as network failures.
  if (typeof (value as { addRequest?: unknown }).addRequest !== 'function') fail('agent', 'must be an http.Agent');
  const own = Object.getOwnPropertyDescriptor(value, 'protocol');
  if (own !== undefined && typeof own.value === 'string' && own.value !== url.protocol) {
    fail('agent', `serves ${own.value} but collectorUrl is ${url.protocol}`);
  }
  return value as Agent;
}

function resolveOnFlush(value: unknown): ((result: FlushResult) => void) | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'function') fail('onFlush', 'must be a function');
  return value as (result: FlushResult) => void;
}

function resolveDisabled(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') fail('disabled', 'must be a boolean');
  return value;
}

/** @internal */
/**
 * Validates `o` and applies the defaults. Throws `ShahinConfigError` and nothing
 * else: an option that cannot even be read (a throwing getter, a hostile Proxy)
 * is reported as `options`, without the thrown value.
 */
export function resolveConfig(o: ShahinOptions): ResolvedConfig {
  try {
    return resolveConfigUnsafe(o);
  } catch (error) {
    if (error instanceof ShahinConfigError) throw error;
    throw new ShahinConfigError('options', 'could not be read');
  }
}

function resolveConfigUnsafe(o: ShahinOptions): ResolvedConfig {
  const input: unknown = o;
  if (typeof input !== 'object' || input === null) fail('options', 'must be an object');
  const raw = input as Readonly<Record<string, unknown>>;
  const ints = Object.fromEntries(INT_FIELDS.map((f) => [f, resolveInt(raw, f)])) as IntValues;
  // The cap bounds every wait, the first backoff included.
  if (ints.retryMaxDelay < ints.retryBaseDelay) {
    fail('retryMaxDelay', 'must be at least retryBaseDelay (lower both to wait less)');
  }
  const collectorUrl = resolveCollectorUrl(raw['collectorUrl']);
  return new ResolvedConfig(
    {
      ...ints,
      collectorUrl,
      apiKey: resolveApiKey(raw['apiKey']),
      agent: resolveAgent(raw['agent'], collectorUrl),
      logger: resolveLogger(raw['logger']),
      onFlush: resolveOnFlush(raw['onFlush']),
      disabled: resolveDisabled(raw['disabled']),
    },
    resolvePrivateKey(raw['privateKey']),
  );
}
