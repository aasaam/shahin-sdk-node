import './support/trap';

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { after, afterEach, beforeEach, test } from 'node:test';

import type { WireRequest } from '../src/batch';
import { createClient } from '../src/client';
import { createHttpTransport, parseRetryAfter, SNIPPET_BYTES } from '../src/transport';
import type { AttemptOutcome } from '../src/types';
import { VERSION } from '../src/version';

const KEY = 'sk_live_0123456789abcdef';
// The deadline of every attempt that is not about the deadline: long enough that a
// starved event loop never turns an answer into a timeout. A test of the deadline
// passes its own, or holds the timer and fires it (holdDeadline).
const TIMEOUT = 10_000;
const never = new AbortController().signal;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

interface Rig {
  server: http.Server;
  url: string;
  sockets: Set<Socket>;
  connections: () => number;
  setHandler: (h: Handler) => void;
}

const rigs: Rig[] = [];
const agents: http.Agent[] = [];

after(() => {
  for (const a of agents) a.destroy();
  for (const r of rigs) {
    r.server.closeAllConnections();
    r.server.close();
  }
});

async function startServer(handler: Handler): Promise<Rig> {
  let current = handler;
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    current(req, res);
  });
  server.on('connection', (s) => {
    connections++;
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const rig: Rig = {
    server,
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    sockets,
    connections: () => connections,
    setHandler: (h) => {
      current = h;
    },
  };
  rigs.push(rig);
  return rig;
}

function reply(status: number, body = '', headers: Record<string, string> = {}): Handler {
  return (req, res) => {
    req.resume();
    res.writeHead(status, headers);
    res.end(body);
  };
}

function wire(url: string, body = '{"a":1}'): WireRequest {
  return { mode: 'e_named', url, body: Buffer.from(body, 'utf8'), callCount: 1, keys: [] };
}

/** A transport on a private agent (destroyed in `after`), so no socket outlives the file. */
function transportFor(timeout = TIMEOUT, redact = KEY) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  return createHttpTransport({ maxSockets: 1, agent, requestTimeout: timeout, redact });
}

async function send(rig: Rig, handler: Handler, timeout = TIMEOUT): Promise<AttemptOutcome> {
  rig.setHandler(handler);
  return transportFor(timeout)(wire(`${rig.url}/?i=000000000000&m=e_named&wv=1`), never);
}

let rig: Rig;

// A server per test. An attempt that a test abandons (deadline, abort) can reach
// the server after that test ended; on a shared server it was answered by the
// next test's handler and counted as that test's request.
beforeEach(async () => {
  rig = await startServer(reply(200));
});

afterEach(() => {
  rig.server.closeAllConnections();
  rig.server.close();
});

/** Resolves after `n` turns of the event loop, each with an I/O poll: bytes already written on loopback have been read. */
async function turns(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((ok) => setImmediate(ok));
}

/** Marks the deadline that `holdDeadline` captures; never used as a real delay. */
const HELD = 987_654;

/**
 * Starts an attempt with its deadline held: the transport's `setTimeout(…, HELD)`
 * is captured instead of armed, and `fire()` runs it. The test, not the
 * scheduler, decides that the deadline falls after the headers.
 */
function holdDeadline(start: (timeout: number) => Promise<AttemptOutcome>): { out: Promise<AttemptOutcome>; fire: () => void } {
  const real = globalThis.setTimeout;
  let held: (() => void) | undefined;
  const capture = (cb: () => void, ms?: number, ...rest: unknown[]): NodeJS.Timeout => {
    if (ms !== HELD) return (real as (...args: unknown[]) => NodeJS.Timeout)(cb, ms, ...rest);
    held = cb;
    // clearTimeout ignores an object that is not a timer.
    return { unref: () => undefined } as unknown as NodeJS.Timeout;
  };
  globalThis.setTimeout = capture as typeof setTimeout;
  let out: Promise<AttemptOutcome>;
  try {
    out = start(HELD);
  } finally {
    globalThis.setTimeout = real;
  }
  assert.ok(held, 'the attempt armed its deadline');
  const fire = held;
  return { out, fire };
}

/** Whether `p` has settled by now (after one macrotask turn). */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  await turns(1);
  return done;
}

// ---- status classes (wire.md 9) ---------------------------------------------------------

for (const status of [200, 202, 204]) {
  test(`${String(status)} is success`, async () => {
    assert.deepEqual(await send(rig, reply(status, status === 204 ? '' : '1')), { kind: 'success', status });
  });
}

for (const [label, body] of [
  ['{}', '{}'],
  ['an empty body', ''],
  ['an HTML page', '<html><body>ok</body></html>'],
] as const) {
  test(`a 200 with ${label} is success, sent exactly once`, async () => {
    let hits = 0;
    const out = await send(rig, (req, res) => {
      hits++;
      reply(200, body)(req, res);
    });
    assert.deepEqual(out, { kind: 'success', status: 200 });
    assert.equal(hits, 1);
  });
}

test('a 500 whose body is 1 is retryable: the body never decides the class', async () => {
  assert.deepEqual(await send(rig, reply(500, '1')), {
    kind: 'retryable',
    status: 500,
    cause: 'status',
    snippet: '1',
  });
});

for (const status of [408, 429, 500, 502, 503, 504, 599]) {
  test(`${String(status)} is retryable with cause status`, async () => {
    const out = await send(rig, reply(status));
    assert.equal(out.kind, 'retryable');
    assert.equal(out.cause, 'status');
    assert.equal(out.status, status);
  });
}

for (const status of [400, 401, 403, 404, 413, 418, 422, 424, 301, 302]) {
  test(`${String(status)} is rejected`, async () => {
    assert.deepEqual(await send(rig, reply(status, 'no')), { kind: 'rejected', status, snippet: 'no' });
  });
}

test('a 2xx body that says the opposite changes nothing', async () => {
  assert.deepEqual(await send(rig, reply(200, '{"error":"rejected"}')), { kind: 'success', status: 200 });
});

// ---- Retry-After ------------------------------------------------------------------------

test('Retry-After on 429 and 503 is parsed into retryAfterMs', async () => {
  for (const status of [429, 503]) {
    const out = await send(rig, reply(status, '', { 'retry-after': '2' }));
    assert.equal(out.kind === 'retryable' && out.retryAfterMs, 2000);
  }
  // An HTTP-date a minute ahead: whole seconds, so the wait is a little under 60 s,
  // and the attempt may take up to 10 s on a starved runner without leaving the range.
  const date = new Date(Date.now() + 60_000).toUTCString();
  const out = await send(rig, reply(429, '', { 'retry-after': date }));
  assert.ok(out.kind === 'retryable' && out.retryAfterMs !== undefined);
  assert.ok(out.retryAfterMs > 50_000 && out.retryAfterMs <= 60_000, `got ${String(out.retryAfterMs)}`);
});

test('Retry-After is ignored on other statuses and when it is garbage', async () => {
  const other = await send(rig, reply(500, '', { 'retry-after': '2' }));
  assert.ok(other.kind === 'retryable' && !('retryAfterMs' in other));
  const rejected = await send(rig, reply(418, '', { 'retry-after': '2' }));
  assert.deepEqual(rejected, { kind: 'rejected', status: 418, snippet: '' });
  const garbage = await send(rig, reply(429, '', { 'retry-after': 'soon' }));
  assert.ok(garbage.kind === 'retryable' && !('retryAfterMs' in garbage));
});

test('parseRetryAfter', () => {
  const now = Date.UTC(2026, 10, 7, 12, 0, 0);
  assert.equal(parseRetryAfter('2', now), 2000);
  assert.equal(parseRetryAfter('0', now), 0);
  assert.equal(parseRetryAfter(' 5 ', now), 5000);
  assert.equal(parseRetryAfter('86400', now), 86_400_000);
  assert.equal(parseRetryAfter(new Date(now + 3000).toUTCString(), now), 3000);
  assert.equal(parseRetryAfter('Fri, 06 Nov 2026 12:00:00 GMT', now), 0, 'a past date waits 0');
  assert.equal(parseRetryAfter('Sunday, 08-Nov-26 12:00:03 GMT', now), 86_400_000 * 1 + 3000);
  assert.equal(parseRetryAfter('Sat Nov  7 12:00:04 2026', now), 4000);
  for (const bad of [undefined, '', ' ', '-1', '1.5', '1e3', '0x10', 'soon', '2020-01-01', '12 13', '+5', 'Mon, 99 Foo 2026 00:00:00 GMT']) {
    assert.equal(parseRetryAfter(bad, now), undefined, `${String(bad)} must be undefined`);
  }
  assert.equal(parseRetryAfter('9'.repeat(400), now), undefined, 'an infinite delay is garbage');
  assert.equal(parseRetryAfter('9'.repeat(30), now), Number.MAX_SAFE_INTEGER);
});

// ---- the wire ---------------------------------------------------------------------

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

test('the request on the wire: method, headers, full URL and byte-identical body', async () => {
  const seen: Seen[] = [];
  rig.setHandler((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts) });
      res.writeHead(200);
      res.end('1');
    });
  });
  const body = '{"ar":{"i_p":"k"},"t":"é  \\u00e9 日本"}';
  const out = await transportFor()(wire(`${rig.url}/shahin/?i=000000000000&m=e_named&wv=1`, body), never);
  assert.deepEqual(out, { kind: 'success', status: 200 });
  assert.equal(seen.length, 1);
  const s = seen[0];
  assert.ok(s);
  assert.equal(s.method, 'POST');
  assert.equal(s.url, '/shahin/?i=000000000000&m=e_named&wv=1');
  assert.equal(s.headers['content-type'], 'application/json');
  assert.equal(s.headers['content-length'], String(Buffer.byteLength(body)));
  assert.equal(s.headers['user-agent'], `shahin-sdk-node/${VERSION}`);
  assert.deepEqual(s.body, Buffer.from(body, 'utf8'));
});

test('a client with no transport sends real requests; the query keys are unique', async () => {
  const seen: Seen[] = [];
  rig.setHandler((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts) });
      res.writeHead(200);
      res.end('1');
    });
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  const client = createClient(
    {
      collectorUrl: `${rig.url}/shahin/`,
      apiKey: '000000000000',
      privateKey: KEY,
      agent,
      logger: { warn: () => undefined, error: () => undefined },
    },
    { autoFlush: false },
  );
  assert.ok(client.track('order_paid', { total: 5 }).accepted);
  assert.ok(client.identify('u1', { plan: 'pro' }).accepted);
  const res = await client.flush();
  assert.equal(res.sent, 2);
  assert.equal(res.rejected, 0);
  assert.equal(seen.length, 2);
  for (const s of seen) {
    assert.equal(s.method, 'POST');
    assert.ok(s.url?.startsWith('/shahin/?i=000000000000&m='), s.url);
    const keys = [...new URL(s.url ?? '', 'http://x').searchParams.keys()];
    assert.equal(new Set(keys).size, keys.length, `duplicate query key in ${keys.join(',')}`);
    assert.equal(s.headers['content-type'], 'application/json');
    assert.equal(s.headers['content-length'], String(s.body.length));
  }
});

// ---- no answer --------------------------------------------------------------------------

test('a server that never answers is a timeout within requestTimeout plus slack', async () => {
  const t0 = Date.now();
  const out = await send(rig, () => undefined, 200);
  const took = Date.now() - t0;
  assert.deepEqual(out, { kind: 'retryable', cause: 'timeout', snippet: '' });
  // Bounded, not prompt: the deadline ends it; the slack absorbs a starved runner.
  assert.ok(took < 5000, `took ${String(took)} ms`);
});

test('a destroyed socket is a network failure', async () => {
  const out = await send(rig, (req) => {
    req.socket.destroy();
  });
  assert.deepEqual(out, { kind: 'retryable', cause: 'network', snippet: '' });
});

// Port 1 on loopback: nothing listens there, and listen(0) never hands it out
// (ephemeral ports start far above it). A port freed by closing a server could
// be bound again at once by another test file running in parallel, which then
// answered the request.
test('a refused port is a network failure', async () => {
  const out = await transportFor()(wire('http://127.0.0.1:1/?i=x'), never);
  assert.deepEqual(out, { kind: 'retryable', cause: 'network', snippet: '' });
});

// The resolver answers ENOTFOUND at once, as a real one does for a name that
// does not exist; going to the machine's DNS made the outcome depend on how fast
// that resolver answers (a slow one turned it into a timeout).
test('an unknown host is a network failure', async () => {
  const lookup = (host: string, _options: unknown, callback: (err: NodeJS.ErrnoException) => void): void => {
    callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host }));
  };
  const agent = new http.Agent({ lookup } as http.AgentOptions);
  agents.push(agent);
  const transport = createHttpTransport({ maxSockets: 1, agent, requestTimeout: TIMEOUT, redact: KEY });
  const out = await transport(wire('http://shahin-sdk-test.invalid/?i=x'), never);
  assert.equal(out.kind, 'retryable');
  assert.equal(out.cause, 'network');
});

// The plain server answers the ClientHello with a 400 and the handshake fails at
// once; the deadline (TIMEOUT) is far enough that it never wins that race.
test('a TLS handshake against a plain-HTTP server is a network failure', async (t) => {
  const transport = createHttpTransport({ maxSockets: 1, agent: undefined, requestTimeout: TIMEOUT, redact: KEY });
  t.after(() => {
    transport.destroy();
  });
  const out = await transport(wire(`${rig.url.replace('http:', 'https:')}/?i=x`), never);
  assert.equal(out.kind === 'retryable' && out.cause, 'network');
});

test('a throw from request() is a network failure, not an exception', async () => {
  const t = transportFor();
  // An unparseable URL throws in new URL(); an https URL on a plain http.Agent throws inside request().
  assert.deepEqual(await t(wire('http://[bad'), never), { kind: 'retryable', cause: 'network', snippet: '' });
  assert.deepEqual(await t(wire('not a url'), never), { kind: 'retryable', cause: 'network', snippet: '' });
  const agentOnHttps = await t(wire(`${rig.url.replace('http:', 'https:')}/?i=x`), never);
  assert.equal(agentOnHttps.kind === 'retryable' && agentOnHttps.cause, 'network');
});

test('a response that dies mid-body keeps the class its status gave', async () => {
  const out = await send(rig, (req, res) => {
    req.resume();
    res.writeHead(503, { 'content-length': '100' });
    res.write('partial');
    setTimeout(() => res.destroy(), 20);
  });
  assert.deepEqual(out, { kind: 'retryable', status: 503, cause: 'status', snippet: 'partial' });
});

// ---- abort ------------------------------------------------------------------------------

test('an aborted signal ends the attempt promptly as a network failure', async () => {
  const ac = new AbortController();
  // Aborted once the request is at the server, which never answers: the attempt is in flight.
  rig.setHandler((req) => {
    req.resume();
    ac.abort();
  });
  const out = await transportFor()(wire(`${rig.url}/?i=x`), ac.signal);
  // The deadline would say timeout: network means the abort ended it.
  assert.deepEqual(out, { kind: 'retryable', cause: 'network', snippet: '' });
});

test('a signal that is already aborted sends nothing', async () => {
  let hits = 0;
  rig.setHandler((req, res) => {
    hits++;
    reply(200)(req, res);
  });
  const out = await transportFor()(wire(`${rig.url}/?i=x`), AbortSignal.abort());
  assert.deepEqual(out, { kind: 'retryable', cause: 'network', snippet: '' });
  assert.equal(hits, 0);
});

// ---- the deadline covers the body --------------------------------------------------------

// The body never ends: one byte per tick, far below the read limit, so only the
// deadline can end the attempt. The deadline is held and fired once the headers
// and several bytes are on the wire, so a slow runner cannot make it fall first.
test('a slow-drip body does not hold the attempt past the deadline', async (t) => {
  const drips = new Set<NodeJS.Timeout>();
  t.after(() => {
    for (const d of drips) clearInterval(d);
  });
  let written = 0;
  rig.setHandler((req, res) => {
    req.resume();
    res.writeHead(500);
    // One interval per request, cleared with its own response, and unref'd: a
    // drip must never keep the process alive.
    const drip = setInterval(() => {
      written++;
      res.write('x');
    }, 5);
    drip.unref();
    drips.add(drip);
    res.on('close', () => {
      clearInterval(drip);
      drips.delete(drip);
    });
  });
  const { out, fire } = holdDeadline((timeout) => transportFor(timeout)(wire(`${rig.url}/?i=x`), never));
  while (written < 10) await turns(1);
  await turns();
  assert.equal(await settled(out), false, 'the dripping body holds the attempt');
  fire();
  const outcome = await out;
  assert.ok(outcome.kind === 'retryable' && outcome.cause === 'status' && outcome.status === 500, JSON.stringify(outcome));
  assert.ok(outcome.snippet.startsWith('x'), JSON.stringify(outcome));
  assert.ok(outcome.snippet.length < SNIPPET_BYTES, 'cut by the deadline, not by the read limit');
});

test('headers then a stalled body: the status decides, within the deadline', async () => {
  for (const status of [200, 502]) {
    let flushed: () => void = () => undefined;
    const headersSent = new Promise<void>((ok) => {
      flushed = ok;
    });
    rig.setHandler((req, res) => {
      req.resume();
      res.writeHead(status);
      res.flushHeaders();
      flushed();
    });
    // The deadline falls after the headers were read, and the body never comes.
    const { out, fire } = holdDeadline((timeout) => transportFor(timeout)(wire(`${rig.url}/?i=x`), never));
    await headersSent;
    await turns();
    assert.equal(await settled(out), false, `${String(status)}: the stalled body holds the attempt`);
    fire();
    const outcome = await out;
    if (status === 200) assert.deepEqual(outcome, { kind: 'success', status: 200 });
    else assert.ok(outcome.kind === 'retryable' && outcome.cause === 'status' && outcome.status === 502, JSON.stringify(outcome));
  }
});

test('headers that never come are a timeout even if the connection is up', async () => {
  const out = await send(rig, (req) => {
    req.resume();
  }, 150);
  assert.equal(out.kind === 'retryable' && out.cause, 'timeout');
});

// ---- snippet and redaction ---------------------------------------------------------------

test('a response that echoes the key is redacted', async () => {
  const out = await send(rig, reply(400, `bad key ${KEY} here, and again ${KEY}`));
  assert.deepEqual(out, { kind: 'rejected', status: 400, snippet: 'bad key [redacted] here, and again [redacted]' });
});

test('the snippet is at most 512 bytes and the rest of the body is not read', async () => {
  const out = await send(rig, reply(500, 'a'.repeat(5000)));
  assert.ok(out.kind === 'retryable');
  assert.equal(out.snippet, 'a'.repeat(SNIPPET_BYTES));
});

test('a key that straddles the 512-byte boundary is not leaked', async () => {
  for (const offset of [498, 505, 510, 511, 512]) {
    const body = 'x'.repeat(offset) + KEY + 'tail'.repeat(2000);
    const out = await send(rig, reply(500, body));
    assert.ok(out.kind === 'retryable');
    for (let n = 4; n <= KEY.length; n++) {
      assert.ok(!out.snippet.includes(KEY.slice(0, n)), `offset ${String(offset)}: leaked ${KEY.slice(0, n)}`);
      assert.ok(!out.snippet.includes(KEY.slice(-n)), `offset ${String(offset)}: leaked ${KEY.slice(-n)}`);
    }
    assert.ok(Buffer.byteLength(out.snippet) <= SNIPPET_BYTES);
    assert.ok(out.snippet.startsWith('x'.repeat(Math.min(offset, SNIPPET_BYTES))));
  }
});

test('an empty redact string redacts nothing and breaks nothing', async () => {
  rig.setHandler(reply(400, 'plain'));
  const out = await transportFor(TIMEOUT, '')(wire(`${rig.url}/?i=x`), never);
  assert.deepEqual(out, { kind: 'rejected', status: 400, snippet: 'plain' });
});

test('the snippet never carries request headers or the request body', async () => {
  const out = await send(rig, (req, res) => {
    req.resume();
    res.writeHead(400);
    res.end('nope');
  });
  assert.ok(out.kind === 'rejected');
  assert.ok(!out.snippet.includes('shahin-sdk-node') && !out.snippet.includes('"a":1'));
});

// ---- the default agent ---------------------------------------------------------------------

test('the default agent: one connection at a time, reused (50 back to back)', async () => {
  let active = 0;
  let maxActive = 0;
  const counting = await startServer((req, res) => {
    active++;
    maxActive = Math.max(maxActive, active);
    req.resume();
    res.on('close', () => active--);
    setTimeout(() => {
      res.writeHead(200);
      res.end('1');
    }, 1);
  });
  const t = createHttpTransport({ maxSockets: 1, agent: undefined, requestTimeout: 5000, redact: KEY });
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(await t(wire(`${counting.url}/?i=x`), never), { kind: 'success', status: 200 });
  }
  assert.equal(counting.connections(), 1, 'the connection is reused');
  // Fifty at once still go through one socket, one request at a time.
  const all = await Promise.all(Array.from({ length: 50 }, () => t(wire(`${counting.url}/?i=x`), new AbortController().signal)));
  assert.ok(all.every((o) => o.kind === 'success'));
  assert.equal(maxActive, 1, 'never more than one request in flight');
  assert.equal(counting.connections(), 1);
  t.destroy();
  counting.server.closeAllConnections();
});

test('the default agent holds up to maxSockets requests at once, and never more', async () => {
  let active = 0;
  let maxActive = 0;
  const counting = await startServer((req, res) => {
    active++;
    maxActive = Math.max(maxActive, active);
    req.resume();
    res.on('close', () => active--);
    setTimeout(() => {
      res.writeHead(200);
      res.end('1');
    }, 5);
  });
  const t = createHttpTransport({ maxSockets: 4, agent: undefined, requestTimeout: 5000, redact: KEY });
  const all = await Promise.all(Array.from({ length: 40 }, () => t(wire(`${counting.url}/?i=x`), new AbortController().signal)));
  assert.ok(all.every((o) => o.kind === 'success'));
  assert.equal(maxActive, 4, 'four requests in flight together, never a fifth');
  assert.equal(counting.connections(), 4, 'four keep-alive connections, reused');
  t.destroy();
  counting.server.closeAllConnections();
});

test('a supplied agent is used as given', async () => {
  const counting = await startServer(reply(200));
  const agent = new http.Agent({ keepAlive: false });
  agents.push(agent);
  const t = createHttpTransport({ maxSockets: 1, agent, requestTimeout: TIMEOUT, redact: KEY });
  await t(wire(`${counting.url}/?i=x`), never);
  await t(wire(`${counting.url}/?i=x`), never);
  assert.equal(counting.connections(), 2, 'a keepAlive:false agent opens a connection per request');
});

// ---- key redaction at every read offset -----------------------------------------------

test('a repeated long key never leaks a prefix, whatever offset the read cuts at', async () => {
  const longKey = 'SK_LIVE_' + '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(2).slice(0, 54);
  assert.equal(longKey.length, 62);
  for (let pad = 0; pad <= longKey.length + 1; pad++) {
    rig.setHandler(reply(500, 'x'.repeat(pad) + longKey.repeat(20)));
    const out = await transportFor(TIMEOUT, longKey)(wire(`${rig.url}/?i=x`), never);
    assert.ok(out.kind === 'retryable');
    for (let i = 0; i + 4 <= longKey.length; i++) {
      assert.ok(!out.snippet.includes(longKey.slice(i, i + 4)), `pad ${String(pad)}: leaked ${longKey.slice(i, i + 4)}`);
    }
    assert.ok(Buffer.byteLength(out.snippet) <= SNIPPET_BYTES);
    assert.ok(out.snippet.includes('[redacted]'));
  }
});

test('the snippet is cut at a character boundary: at most 512 bytes, no replacement character', async () => {
  for (const ch of ['é', '日', '😀']) {
    for (const pad of [508, 509, 510, 511]) {
      const out = await send(rig, reply(500, 'x'.repeat(pad) + ch.repeat(10)));
      assert.ok(out.kind === 'retryable');
      assert.ok(Buffer.byteLength(out.snippet) <= SNIPPET_BYTES, `${ch} at ${String(pad)}`);
      assert.ok(!out.snippet.includes('\uFFFD'), `${ch} at ${String(pad)}: split character`);
    }
  }
});

test('an abort after the headers answers with the status class, not network', async () => {
  for (const status of [200, 503]) {
    const ac = new AbortController();
    // Aborted a few loop turns after the headers left the server, so the client has read them.
    rig.setHandler((req, res) => {
      req.resume();
      res.writeHead(status);
      res.flushHeaders();
      turns().then(
        () => {
          ac.abort();
        },
        () => undefined,
      );
    });
    const out = await transportFor()(wire(`${rig.url}/?i=x`), ac.signal);
    if (status === 200) assert.deepEqual(out, { kind: 'success', status: 200 });
    else assert.ok(out.kind === 'retryable' && out.cause === 'status' && out.status === 503, JSON.stringify(out));
  }
});

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((ok) => setTimeout(ok, 10));
}

test('destroy() closes the default agents it made, never a supplied one', async () => {
  const own = await startServer(reply(200));
  const t = createHttpTransport({ maxSockets: 1, agent: undefined, requestTimeout: 2000, redact: KEY });
  await t(wire(`${own.url}/?i=x`), new AbortController().signal);
  assert.equal(own.sockets.size, 1, 'the keep-alive connection is open');
  t.destroy();
  await until(() => own.sockets.size === 0);
  assert.equal(own.sockets.size, 0, 'destroy() closed the default agent sockets');

  const user = await startServer(reply(200));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  const t2 = createHttpTransport({ maxSockets: 1, agent, requestTimeout: 2000, redact: KEY });
  await t2(wire(`${user.url}/?i=x`), new AbortController().signal);
  await until(() => Object.values(agent.freeSockets).flat().length > 0);
  t2.destroy();
  await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(user.sockets.size, 1, 'the supplied agent keeps its socket');
  assert.equal(Object.values(agent.freeSockets).flat().length, 1);
});

// ---- key redaction: the permanent property regression ----------------------------

/** What a probe asks the server to say: the bytes to write, and whether to end the response. */
interface Script {
  text: string;
  cut: number | undefined;
  end: boolean;
}

function leaks(snippet: string, key: string): string[] {
  const chars = Array.from(key);
  const found: string[] = [];
  for (let i = 0; i + 4 <= chars.length; i++) {
    const g = chars.slice(i, i + 4).join('');
    if (snippet.includes(g)) found.push(g);
  }
  if (chars.length < 4 && snippet.includes(key)) found.push(key);
  return found;
}

const KEYS: Record<string, string> = {
  random62: 'Zk3Q9XvB7mT2LpW8nR5yHc4JdFg6SaE1UoI0KtMbNz2VxCqYe7PwAr9DhGj3Ls',
  border: 'a3f9c27e10b4d85a',
  periodic: 'abcd'.repeat(4),
  overlap: 'abab'.repeat(8) + 'Q',
  multibyte: 'k\u00e9\u65e5Z9\u00e9\u65e5k',
  short: 'q7Z',
};

test('no run leaks any part of the key: every key shape, complete and cut reads', async () => {
  const probe = await startServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const sc = JSON.parse(Buffer.concat(parts).toString('utf8')) as Script;
      const bytes = Buffer.from(sc.text, 'utf8');
      res.writeHead(500);
      if (sc.end) res.end(bytes);
      else res.write(sc.cut === undefined ? bytes : bytes.subarray(0, sc.cut));
    });
  });
  let runs = 0;
  for (const [name, key] of Object.entries(KEYS)) {
    const kb = Buffer.byteLength(key);
    const agent = new http.Agent({ keepAlive: false });
    agents.push(agent);
    const t = createHttpTransport({ maxSockets: 1, agent, requestTimeout: 120, redact: key });
    const cases: { label: string; script: Script }[] = [];
    const add = (label: string, text: string, end: boolean, cut?: number): void => {
      cases.push({ label, script: { text, cut, end } });
    };
    for (const pad of [0, 1, 7, 400, 512 - kb]) add(`complete, ends with key, pad ${String(pad)}`, 'x'.repeat(pad) + key, true);
    add('complete, echo', `{"error":"bad i_p ${key}`, true);
    for (let pad = 0; pad <= kb + 1; pad++) add(`repeat, pad ${String(pad)}`, 'x'.repeat(pad) + key.repeat(20), true);
    for (const d of [-1, 0, 1]) add(`cut at a key end ${String(d)}`, 'x'.repeat(512 - kb + d) + key + 'tail'.repeat(300), true);
    // A read ended by the timeout, at every byte offset inside the key (mid-character for multibyte keys).
    for (let j = 1; j <= kb; j++) add(`timeout after ${String(j)} key bytes`, 'x'.repeat(5) + key.repeat(2), false, 5 + j);
    add('timeout after a whole key', 'x'.repeat(9) + key, false);
    for (let i = 0; i < cases.length; i += 40) {
      await Promise.all(
        cases.slice(i, i + 40).map(async ({ label, script }) => {
          const out = await t(wire(`${probe.url}/?i=x`, JSON.stringify(script)), new AbortController().signal);
          assert.ok(out.kind === 'retryable', `${name}/${label}: ${out.kind}`);
          assert.deepEqual(leaks(out.snippet, key), [], `${name}/${label}: leaked from ${JSON.stringify(out.snippet)}`);
          assert.ok(Buffer.byteLength(out.snippet) <= SNIPPET_BYTES, `${name}/${label}: over 512 bytes`);
          assert.ok(!out.snippet.includes('\uFFFD'), `${name}/${label}: split character`);
          runs++;
        }),
      );
    }
  }
  assert.ok(runs > 300, `only ${String(runs)} runs`);
});
