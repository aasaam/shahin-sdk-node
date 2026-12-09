// The integration run against the installed tarball: the lifecycle runs (a
// process awaiting flush or close lives and exits as documented) and the proxy
// run (a real CONNECT proxy). Started by run.sh inside a node container, with:
//   WORK            the clean customer project (tarball + pinned consumer deps,
//                   lifecycle children and proxy/send.mjs copied in);
//   INTEGRATION_DIR ca.pem, leaf.pem, leaf.key and squid's access.log;
//   PROXY_URL       the squid CONNECT proxy.
// The collector is an HTTPS server in this process with a throwaway CA. Each
// child runs with a minimal environment, so nothing leaks in from the shell.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

const { WORK, INTEGRATION_DIR, PROXY_URL } = process.env;
assert.ok(WORK && INTEGRATION_DIR && PROXY_URL, 'WORK, INTEGRATION_DIR and PROXY_URL are required');
const CA_FILE = join(INTEGRATION_DIR, 'ca.pem');
const PROXY_LOG = join(INTEGRATION_DIR, 'access.log');
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
const PRIVATE_KEY = 'integration-private-key';

// The (c) bound, from the dead scenario's own retry settings: a refused
// connection fails at once, so the time is the backoff waits (each at most
// retryMaxDelay, one before every attempt at worst) plus one flushInterval
// between the flushes the 10 attempts span, plus slack for a slow runner.
const { FAST_RETRIES } = createRequire(import.meta.url)('./lifecycle/scenarios.cjs');
const LIFETIME_ATTEMPTS = 10; // fixed by the protocol, not an option
const DEAD_BOUND_MS =
  Math.ceil(LIFETIME_ATTEMPTS / FAST_RETRIES.retryMaxAttempts) * FAST_RETRIES.flushInterval +
  LIFETIME_ATTEMPTS * FAST_RETRIES.retryMaxDelay +
  1500;
assert.ok(DEAD_BOUND_MS < 3000, `the dead-endpoint bound ${DEAD_BOUND_MS} ms must stay under 3 s`);

// ── the collector ──
const received = [];
const collector = createHttpsServer(
  { key: readFileSync(join(INTEGRATION_DIR, 'leaf.key')), cert: readFileSync(join(INTEGRATION_DIR, 'leaf.pem')) },
  (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ at: Date.now(), url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  },
);
let url;
let deadUrl;

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

before(async () => {
  url = `https://127.0.0.1:${await listen(collector)}/`;
  // A port that was free a moment ago: connections are refused.
  const probe = createServer();
  const dead = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  deadUrl = `https://127.0.0.1:${dead}/`;
  await waitForProxy();
});

after(() => collector.close());

async function waitForProxy() {
  const { hostname, port } = new URL(PROXY_URL);
  for (let i = 0; i < 100; i++) {
    const ok = await new Promise((resolve) => {
      const s = connect(Number(port), hostname, () => resolve(s.end() && true)).on('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`the proxy at ${PROXY_URL} never accepted a connection`);
}

/** A child still running after this is killed: a hang fails its test instead of the run. */
const CHILD_TIMEOUT_MS = 30000;

/** Runs one child to its exit; resolves its JSON lines, exit code and times. */
function runChild(args, env = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, args, {
      cwd: WORK,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: CHILD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code, signal) => {
      const exitedAt = Date.now();
      child.on('close', () => {
        const lines = out.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
        resolve({ code, signal, startedAt, exitedAt, stderr: err, lines, event: (name) => lines.find((l) => l.event === name) });
      });
    });
  });
}

const requestsSince = (n, path) => received.slice(n).filter((r) => r.url.startsWith(path ?? '/'));
const timing = (label, fields) => console.log(`# node${NODE_MAJOR} ${label}: ${JSON.stringify(fields)}`);

for (const entry of ['entry.cjs', 'entry.mjs']) {
  const how = entry.endsWith('.cjs') ? 'require' : 'import';

  describe(`lifecycle (${how})`, () => {
    test('(d) loading the package creates no handle and the process exits at once', async () => {
      const r = await runChild([entry, 'idle']);
      assert.equal(r.code, 0, r.stderr);
      const idle = r.event('idle');
      assert.deepEqual(idle.after, idle.before);
      timing(`(d) ${how}`, { resources: idle.after, exitAfterLoadMs: r.exitedAt - idle.at, wallMs: r.exitedAt - r.startedAt });
      assert.ok(r.exitedAt - idle.at < 500, `exited ${r.exitedAt - idle.at} ms after loading`);
    });

    test('(a) track + await close(): delivered, exits within 1 s of delivery', async () => {
      const n = received.length;
      const r = await runChild([entry, 'close', JSON.stringify({ url })], { NODE_EXTRA_CA_CERTS: CA_FILE });
      assert.equal(r.code, 0, r.stderr);
      const got = requestsSince(n);
      assert.equal(got.length, 1);
      assert.equal(r.event('closed').result.sent, 1);
      const sinceDelivery = r.exitedAt - got[0].at;
      timing(`(a) ${how}`, { exitAfterDeliveryMs: sinceDelivery, wallMs: r.exitedAt - r.startedAt });
      assert.ok(sinceDelivery < 1000, `exited ${sinceDelivery} ms after delivery`);
    });

    test('(b) track and no close, live collector: delivered, exits within flushInterval + 1 s', async () => {
      const flushInterval = 300;
      const n = received.length;
      const r = await runChild([entry, 'no-close', JSON.stringify({ url, flushInterval })], { NODE_EXTRA_CA_CERTS: CA_FILE });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(requestsSince(n).length, 1);
      const sinceTrack = r.exitedAt - r.event('tracked').at;
      timing(`(b) ${how}`, { flushInterval, exitAfterTrackMs: sinceTrack, exitAfterDeliveryMs: r.exitedAt - requestsSince(n)[0].at });
      assert.ok(sinceTrack < flushInterval + 1000, `exited ${sinceTrack} ms after track`);
    });

    test(`(c) dead endpoint: gives up within the retry budget and exits (within ${DEAD_BOUND_MS} ms)`, async () => {
      const r = await runChild([entry, 'dead', JSON.stringify({ url: deadUrl })]);
      assert.equal(r.code, 0, r.stderr);
      const flushes = r.lines.filter((l) => l.event === 'flush').map((l) => l.result);
      assert.equal(flushes.reduce((s, f) => s + f.abandoned, 0), 1, 'the request is abandoned once its lifetime budget is spent');
      assert.equal(flushes.at(-1).pending, 0);
      const sinceTrack = r.exitedAt - r.event('tracked').at;
      timing(`(c) ${how}`, { flushes: flushes.length, exitAfterTrackMs: sinceTrack });
      assert.ok(sinceTrack < DEAD_BOUND_MS, `exited ${sinceTrack} ms after track, bound ${DEAD_BOUND_MS} ms`);
    });

    test('import and require in one process: one Shahin class, independent buffers', async () => {
      const n = received.length;
      const r = await runChild([entry, 'dual', JSON.stringify({ url })], { NODE_EXTRA_CA_CERTS: CA_FILE });
      assert.equal(r.code, 0, r.stderr);
      const dual = r.event('dual');
      assert.deepEqual(dual.names, ['DEFAULTS', 'Shahin', 'ShahinConfigError', 'ShahinDropError']);
      assert.deepEqual(dual.importNames, ['DEFAULTS', 'Shahin', 'ShahinConfigError', 'ShahinDropError', 'default']);
      assert.equal(dual.same, true);
      assert.equal(dual.crossInstance, true);
      assert.deepEqual(dual.buffered, [2, 1]);
      assert.deepEqual(dual.closed.map((c) => c.sent), [1, 1]);
      const events = requestsSince(n).map((q) => JSON.parse(q.body).en.map((e) => e.n));
      assert.deepEqual(events, [['dual_import', 'dual_import'], ['dual_require']]);
    });
  });
}

// ── through a real CONNECT proxy ──
const TRACK_OPTIONS = {
  deviceId: 'device-1',
  userId: 'u-42',
  clientIp: '203.0.113.7',
  clientUserAgent: 'integration/1',
  groups: { company: 'acme' },
  eventId: '01A0C450-6C00-75D4-BB47-C8D2AACC580F',
  time: 1790000000000,
};

/** The exact body for TRACK_OPTIONS at send time `cT` (seconds), in wire order. */
function expectedBody(cT) {
  return JSON.stringify({
    cid_std: 'device-1',
    u: 'u-42',
    g: { company: 'acme' },
    ar: { i_p: PRIVATE_KEY, c_ip: '203.0.113.7', c_ua: 'integration/1', c_t: cT },
    en: [{ n: 'proxy_ok', pr: { plan: 'pro' }, id: '01a0c450-6c00-75d4-bb47-c8d2aacc580f', sq: 1, ts: 1790000000000 }],
  });
}

const proxyLines = () => readFileSync(PROXY_LOG, 'utf8').split('\n').filter((l) => l !== '');

async function proxyLinesAfter(n, want, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    const lines = proxyLines().slice(n);
    if (lines.length >= want || Date.now() >= until) return lines;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Every proxy variable a sniffing client could read, all pointing at squid.
const PROXY_ENV = { HTTPS_PROXY: PROXY_URL, https_proxy: PROXY_URL, HTTP_PROXY: PROXY_URL, http_proxy: PROXY_URL };

/** Sends one track via proxy/send.mjs; returns the request the collector got and the proxy log lines. */
async function send(mode, agentModule) {
  const n = received.length;
  const logged = proxyLines().length;
  const lowSec = Math.floor(Date.now() / 1000);
  const cfg = { url, proxyUrl: PROXY_URL, privateKey: PRIVATE_KEY, trackOptions: TRACK_OPTIONS };
  const r = await runChild(['send.mjs', mode, agentModule, JSON.stringify(cfg)], { ...PROXY_ENV, NODE_EXTRA_CA_CERTS: CA_FILE });
  const highSec = Math.ceil(Date.now() / 1000);
  assert.equal(r.code, 0, r.stderr);
  const closed = r.event('closed');
  assert.deepEqual(closed.tracked, { accepted: true });
  assert.equal(closed.result.sent, 1, JSON.stringify(closed.result));
  const got = requestsSince(n);
  assert.equal(got.length, 1);
  const body = got[0].body.toString('utf8');
  const cT = Number(/"c_t":(\d+)/.exec(body)?.[1]);
  assert.ok(cT >= lowSec && cT <= highSec, `c_t ${cT} within the run [${lowSec}, ${highSec}]`);
  assert.equal(body, expectedBody(cT), 'the collector received the exact bytes');
  assert.equal(got[0].headers['content-length'], String(got[0].body.length));
  const query = Object.fromEntries(new URL(got[0].url, url).searchParams);
  assert.deepEqual(query, { i: '000000000000', m: 'e_named', wv: '1' });
  return { request: got[0], lines: await proxyLinesAfter(logged, mode === 'agent' ? 1 : Infinity, mode === 'agent' ? 5000 : 1000) };
}

const AGENTS = [
  { module: 'https-proxy-agent-7', label: 'https-proxy-agent 7.0.6' },
  ...(NODE_MAJOR >= 20 ? [{ module: 'https-proxy-agent', label: 'https-proxy-agent 9.1.0 (Node >= 20)' }] : []),
];

describe('proxy: the packed tarball through squid (HTTPS_PROXY set and ignored)', () => {
  for (const agent of AGENTS) {
    test(`the recipe with ${agent.label}: one CONNECT tunnel, the collector gets the exact bytes`, async () => {
      const { port } = new URL(url);
      const { lines } = await send('agent', agent.module);
      assert.equal(lines.length, 1, lines.join('\n'));
      assert.match(lines[0], new RegExp(` TCP_TUNNEL/200 \\d+ CONNECT 127\\.0\\.0\\.1:${port} `));
      timing(`proxy ${agent.module}`, { squid: lines[0] });
    });
  }

  test('no agent: the client sends directly and the proxy sees nothing', async () => {
    const { lines } = await send('direct', AGENTS[0].module);
    assert.deepEqual(lines, []);
  });
});
