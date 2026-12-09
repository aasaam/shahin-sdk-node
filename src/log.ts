// The logger contract, the throttle, the console default and the guards that keep a
// host's logger or callback from ever breaking a verb. A line carries codes,
// verb names and key names only: never the private key, a prop value or a trait
// value.

/**
 * Where the SDK reports drops and failed requests: any object with these
 * methods, called as `(msg, fields)`. `console` fits as is; a logger that takes
 * `(fields, msg)`, such as pino, needs a one-line adapter.
 */
export interface Logger {
  /** A dropped call, a failed request, a pending request. `fields.code` names it. */
  warn(msg: string, fields?: Record<string, unknown>): void;
  /** Something that should not happen: a transport, callback or build failure. */
  error(msg: string, fields?: Record<string, unknown>): void;
  /** Optional; the SDK writes nothing at this level today. */
  debug?(msg: string, fields?: Record<string, unknown>): void;
}

/** @internal */
/** At most one line per code per this window, whoever the logger is. */
export const LOG_WINDOW_MS = 10_000;

/** @internal */
/** The default logger: a plain console adapter, no `debug`. Throttling is `throttleLogger`'s job. */
export function createDefaultLogger(): Logger {
  return {
    warn: (msg, fields) => {
      if (fields === undefined) console.warn(`shahin: ${msg}`);
      else console.warn(`shahin: ${msg}`, fields);
    },
    error: (msg, fields) => {
      if (fields === undefined) console.error(`shahin: ${msg}`);
      else console.error(`shahin: ${msg}`, fields);
    },
  };
}

interface Window {
  at: number;
  suppressed: number;
}

/**
 * The throttle key of a line: its `code` (the message when it has none), then its
 * `statusClass` and `mode` when it carries them, so a delivery failure is limited
 * per kind of failure (`request_rejected:4xx:e_named`), not per code: a 401 and then
 * a 500 in one window both print.
 */
function throttleKey(msg: string, fields: Record<string, unknown> | undefined): string {
  const code = fields?.['code'];
  const parts = [typeof code === 'string' ? code : msg];
  for (const name of ['statusClass', 'mode']) {
    const v = fields?.[name];
    if (typeof v === 'string') parts.push(v);
  }
  return parts.join(':');
}

/** @internal */
/**
 * Wraps ANY logger (default or host-supplied) so that a key prints at most once
 * per `LOG_WINDOW_MS`. Lines inside the window are only counted; the next line
 * after it carries `suppressed`, the count. The key is `throttleKey`; warn and
 * error share one window per key. `debug` is passed through unthrottled. `clock`
 * is the client's injected clock.
 */
export function throttleLogger(inner: Logger, clock: () => number): Logger {
  const windows = new Map<string, Window>();
  const through =
    (name: 'warn' | 'error') =>
    (msg: string, fields?: Record<string, unknown>): void => {
      const key = throttleKey(msg, fields);
      const now = clock();
      const w = windows.get(key);
      // now < w.at: the clock stepped back (NTP); reopen the window rather than silence the key until it catches up.
      if (w !== undefined && now >= w.at && now - w.at < LOG_WINDOW_MS) {
        w.suppressed++;
        return;
      }
      windows.set(key, { at: now, suppressed: 0 });
      const out = w !== undefined && w.suppressed > 0 ? { ...fields, suppressed: w.suppressed } : fields;
      inner[name](msg, out);
    };
  const out: Logger = { warn: through('warn'), error: through('error') };
  if (typeof inner.debug === 'function') {
    out.debug = (msg, fields) => {
      inner.debug?.(msg, fields);
    };
  }
  return out;
}

/** @internal */
/** Wraps a host logger so that a method that throws is swallowed: a logger must never break a verb. */
export function guardLogger(inner: Logger): Logger {
  const guard =
    (name: 'warn' | 'error' | 'debug') =>
    (msg: string, fields?: Record<string, unknown>): void => {
      try {
        inner[name]?.(msg, fields);
      } catch {
        // Nothing left to tell: the logger is the reporting channel.
      }
    };
  const guarded: Logger = { warn: guard('warn'), error: guard('error') };
  if (typeof inner.debug === 'function') guarded.debug = guard('debug');
  return guarded;
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function';
}

/** @internal */
/**
 * Runs a host callback (a logger-adjacent hook such as `onFlush`) and swallows
 * what it throws, logging one error line. A callback typed `void` may still be an
 * `async` function: a promise it returns that rejects is logged the same way,
 * never left as an unhandled rejection. `log` should already be guarded.
 */
export function safeCall(fn: () => unknown, log: Logger): void {
  const report = (error: unknown): void => {
    guardLogger(log).error('a callback threw', { error: error instanceof Error ? error.message : 'non-Error thrown' });
  };
  try {
    const out = fn();
    if (isThenable(out)) out.then(undefined, report);
  } catch (error) {
    report(error);
  }
}
