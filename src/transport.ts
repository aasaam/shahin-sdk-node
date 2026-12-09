// The real HTTP transport: one POST per attempt, an absolute deadline, and a
// class that comes from the HTTP status alone (wire.md 9). It never rejects and
// never throws: every failure is an `AttemptOutcome`. The response body is read
// only for a short, redacted snippet and never decides the class.

import http from 'node:http';
import https from 'node:https';

import type { WireRequest } from './batch';
import type { AttemptOutcome, Transport } from './types';
import { VERSION } from './version';

/** @internal */
/** How much of a response body the snippet keeps. */
export const SNIPPET_BYTES = 512;
const REDACTED = '[redacted]';

/** @internal */
export interface HttpTransportOptions {
  /** Used as given for both schemes; absent, one keep-alive agent per scheme with `maxSockets` sockets. */
  agent: http.Agent | undefined;
  /** Sockets of each default agent: the client's `maxInFlight`, so no attempt queues behind another. */
  maxSockets: number;
  /** Absolute deadline of one attempt, ms: connect, send, headers and body read. */
  requestTimeout: number;
  /** The signing key: every occurrence is removed from a snippet. */
  redact: string;
}

/** @internal */
/**
 * Milliseconds to wait from a `Retry-After` value: delay-seconds (a non-negative
 * integer) or an HTTP-date (a past date is 0). Anything else is `undefined`.
 * The caller caps it.
 */
export function parseRetryAfter(h: string | undefined, nowMs: number): number | undefined {
  if (h === undefined) return undefined;
  const v = h.trim();
  if (/^\d+$/.test(v)) {
    const ms = Number(v) * 1000;
    return Number.isFinite(ms) ? Math.min(ms, Number.MAX_SAFE_INTEGER) : undefined;
  }
  // The three HTTP-date forms (RFC 9110 5.6.7); Date.parse alone also accepts "2020" or "1".
  const imf = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
  const rfc850 = /^[A-Za-z]{6,9}, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
  const asctime = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
  if (!imf.test(v) && !rfc850.test(v) && !asctime.test(v)) return undefined;
  const at = Date.parse(asctime.test(v) ? `${v} GMT` : v);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - nowMs);
}

/** `buf` cut to at most `max` bytes, backed up to a UTF-8 character boundary. */
function cutUtf8(buf: Buffer, max: number): Buffer {
  if (buf.length <= max) return buf;
  let end = max;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}

/** Drops a trailing proper prefix of the key: a read that stopped inside the key must not leave its start behind. */
function dropKeyPrefix(text: string, key: string): string {
  const chars = Array.from(key);
  for (let n = chars.length - 1; n >= 1; n--) {
    const prefix = chars.slice(0, n).join('');
    if (text.endsWith(prefix)) return text.slice(0, text.length - prefix.length);
  }
  return text;
}

/** `buf` without an incomplete UTF-8 sequence at its end (a read that stopped inside a character). */
function trimPartialChar(buf: Buffer): Buffer {
  let i = buf.length - 1;
  for (let back = 0; i >= 0 && back < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80; back++) i--;
  if (i < 0) return buf;
  const lead = buf[i] ?? 0;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return buf.length - i < need ? buf.subarray(0, i) : buf;
}

/**
 * At most `SNIPPET_BYTES` of the body with the key removed. `body` is what was
 * read, up to `readLimit` bytes; `complete` says the response ended. Order
 * matters: trim a split character, split on the key, and only when the read was
 * cut short drop a partial key from the end of the LAST segment (a whole key
 * there is already a split point, so it is never trimmed), join with the
 * placeholder, and only then truncate at a character boundary.
 */
function snippetOf(body: Buffer, key: string, readLimit: number, complete: boolean): string {
  let text = trimPartialChar(cutUtf8(body, readLimit)).toString('utf8');
  if (key !== '') {
    const parts = text.split(key);
    if (!complete) parts[parts.length - 1] = dropKeyPrefix(parts[parts.length - 1] ?? '', key);
    text = parts.join(REDACTED);
  }
  return cutUtf8(Buffer.from(text, 'utf8'), SNIPPET_BYTES).toString('utf8');
}

/** @internal */
/**
 * The class of one answered attempt, from the status alone. `Retry-After`
 * is read on a 429 or 503 only; `nowMs` resolves an HTTP-date. Exported so a test
 * double classifies exactly as the real transport does.
 */
export function classify(status: number, retryAfter: string | undefined, snippet: string, nowMs: number): AttemptOutcome {
  if (status >= 200 && status < 300) return { kind: 'success', status };
  if (status === 408 || status === 429 || status >= 500) {
    const ms = status === 429 || status === 503 ? parseRetryAfter(retryAfter, nowMs) : undefined;
    return { kind: 'retryable', status, ...(ms === undefined ? {} : { retryAfterMs: ms }), cause: 'status', snippet };
  }
  return { kind: 'rejected', status, snippet };
}

/** @internal */
/** Builds the transport. The default agents are made here, once per client, never at module load. */
export function createHttpTransport(options: HttpTransportOptions): Transport & { destroy(): void } {
  const owned: http.Agent[] = [];
  const httpsAgent = options.agent ?? new https.Agent({ keepAlive: true, maxSockets: options.maxSockets });
  const httpAgent = options.agent ?? new http.Agent({ keepAlive: true, maxSockets: options.maxSockets });
  if (options.agent === undefined) owned.push(httpsAgent, httpAgent);
  const keyBytes = Buffer.byteLength(options.redact);
  // Keep key-length - 1 bytes past the snippet so a key that straddles its end is redacted whole.
  const readLimit = SNIPPET_BYTES + Math.max(0, keyBytes - 1);

  const send = (req: WireRequest, signal: AbortSignal): Promise<AttemptOutcome> =>
    new Promise<AttemptOutcome>((resolve) => {
      let done = false;
      let complete = false;
      let status: number | undefined;
      let retryAfter: string | undefined;
      const chunks: Buffer[] = [];
      let got = 0;
      const answer = (): void => {
        if (status === undefined) return;
        finish(classify(status, retryAfter, snippetOf(Buffer.concat(chunks), options.redact, readLimit, complete), Date.now()));
      };
      let timer: NodeJS.Timeout | undefined;
      let request: http.ClientRequest | undefined;
      const onAbort = (): void => {
        // Once the collector has answered, the status decides: resending accepted bytes helps no one.
        if (status !== undefined) answer();
        else finish({ kind: 'retryable', cause: 'network', snippet: '' });
      };
      function finish(outcome: AttemptOutcome): void {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(outcome);
        // A fully read response leaves its socket to the agent for reuse; anything else is cut.
        if (!complete) request?.destroy();
      }

      try {
        if (signal.aborted) {
          finish({ kind: 'retryable', cause: 'network', snippet: '' });
          return;
        }
        const url = new URL(req.url);
        const plain = url.protocol === 'http:';
        const requestFn = plain ? http.request : https.request;
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          // After the headers the status is known: it still decides the class.
          if (status !== undefined) answer();
          else finish({ kind: 'retryable', cause: 'timeout', snippet: '' });
        }, options.requestTimeout);
        timer.unref();

        request = requestFn({
          method: 'POST',
          protocol: url.protocol,
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          ...(url.port === '' ? {} : { port: url.port }),
          path: `${url.pathname}${url.search}`,
          agent: plain ? httpAgent : httpsAgent,
          headers: {
            'content-type': 'application/json',
            'content-length': req.body.length,
            'user-agent': `shahin-sdk-node/${VERSION}`,
          },
        });
        request.on('error', () => {
          // Before the response: no answer at all. After it, the status already decided.
          if (status === undefined) finish({ kind: 'retryable', cause: 'network', snippet: '' });
          else answer();
        });
        request.on('response', (res) => {
          status = res.statusCode ?? 0;
          const ra = res.headers['retry-after'];
          retryAfter = typeof ra === 'string' ? ra : undefined;
          res.on('error', answer);
          res.on('close', answer);
          res.on('end', () => {
            complete = true;
            answer();
          });
          res.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            got += chunk.length;
            if (got >= readLimit) answer();
          });
        });
        request.end(req.body);
      } catch {
        finish({ kind: 'retryable', cause: 'network', snippet: '' });
      }
    });

  return Object.assign(send, {
    /** Destroys the agents this transport made. A supplied agent is never touched. */
    destroy: (): void => {
      for (const a of owned) a.destroy();
    },
  });
}
