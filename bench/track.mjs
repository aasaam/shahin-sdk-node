// track() throughput, latency and memory: 100,000 calls on one client with a
// no-op transport that answers 200 at once. The timed loop is the cost of
// track() itself (validate, encode, buffer); building and sending happen in
// the untimed close(), whose result is checked. Not a CI gate:
// shared runners make timing gates flaky. The numbers are recorded in
// docs/production.md with the date, machine and Node version.
//
// usage (package root, after `npm run build`): node --expose-gc bench/track.mjs
import { createRequire } from 'node:module';
import { hrtime } from 'node:process';
import os from 'node:os';

const require = createRequire(import.meta.url);
// The test seam (not part of the public API) is the only way to swap the transport.
const { createClient } = require('../dist/cjs/client.js');

const CALLS = 100_000;
const WARMUP = 20_000;
const noop = () => Promise.resolve({ kind: 'success', status: 200 });

const gc = globalThis.gc;
if (typeof gc !== 'function') throw new Error('run with node --expose-gc');

function client() {
  return createClient(
    {
      collectorUrl: 'https://collector.example.com/',
      apiKey: 'AbCdEfGhIjKl',
      privateKey: 'bench-private-key',
      // Room for every call: the loop never yields, so no flush can run during it.
      maxBufferedCalls: CALLS,
      flushInterval: 0,
    },
    { transport: noop },
  );
}

const props = { value: 1200000, currency: 'IRR', plan: 'pro', order_id: 'o-12345', items: 3 };
const envelope = { userId: 'u-42', clientIp: '203.0.113.7', clientUserAgent: 'Mozilla/5.0 (X11; Linux x86_64)' };

async function run(n) {
  const shahin = client();
  const lat = new Float64Array(n);
  gc();
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = hrtime.bigint();
  for (let i = 0; i < n; i++) {
    const s = hrtime.bigint();
    const r = shahin.track('order_paid', props, envelope);
    lat[i] = Number(hrtime.bigint() - s);
    if (!r.accepted) throw new Error(`call ${i} dropped: ${r.error.code}`);
  }
  const elapsed = Number(hrtime.bigint() - t0);
  gc();
  const heapBuffered = process.memoryUsage().heapUsed - heap0;
  const end = await shahin.close();
  const sent = shahin.stats().sentCalls;
  if (sent !== n) throw new Error(`sent ${sent} of ${n} calls (${JSON.stringify(end)})`);
  gc();
  const heapAfter = process.memoryUsage().heapUsed - heap0;
  lat.sort();
  const pct = (p) => lat[Math.min(n - 1, Math.floor(p * n))] / 1000;
  return { n, elapsed, heapBuffered, heapAfter, p50: pct(0.5), p99: pct(0.99), max: lat[n - 1] / 1000 };
}

await run(WARMUP);
const r = await run(CALLS);
const mib = (b) => (b / 1024 / 1024).toFixed(1);
console.log(`node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${os.cpus().length} CPUs, ${os.platform()} ${os.arch()}`);
console.log(`track(): ${r.n} calls in ${(r.elapsed / 1e6).toFixed(0)} ms = ${Math.round(r.n / (r.elapsed / 1e9))} calls/s`);
console.log(`latency per call: p50 ${r.p50.toFixed(2)} µs, p99 ${r.p99.toFixed(2)} µs, max ${r.max.toFixed(0)} µs`);
console.log(`heap: +${mib(r.heapBuffered)} MiB with ${r.n} calls buffered, +${mib(r.heapAfter)} MiB after close() sent them`);
