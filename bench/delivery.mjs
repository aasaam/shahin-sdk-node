// Delivered calls per second against a local collector stub that answers 200
// after a fixed delay (the round trip), for maxInFlight 1, 4 and 16. Every call
// has its own userId and clientIp, so every call is a request of its own: the
// worst case for batching, and the usual one on a web server. The client is the
// public one with its real HTTP transport and default agent. Not a CI gate:
// shared runners make timing gates flaky. The numbers are recorded in
// docs/production.md with the date, machine and Node version.
//
// usage (package root, after `npm run build`): node bench/delivery.mjs
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import { hrtime } from 'node:process';

const require = createRequire(import.meta.url);
const { Shahin } = require('../dist/cjs/index.js');

const CALLS = 1000;
const RUNS = 3;
const DELAYS_MS = [0, 5, 20];
const KS = [1, 4, 16];

/** A collector stub: reads the body, then answers 200 after `delayMs`. */
function stub(delayMs) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(200);
        res.end('1');
      }, delayMs);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function measure(port, maxInFlight) {
  const shahin = new Shahin({
    collectorUrl: `http://127.0.0.1:${port}/`,
    apiKey: 'AbCdEfGhIjKl',
    privateKey: 'bench-private-key',
    maxInFlight,
    flushInterval: 0,
    flushAt: 0,
  });
  for (let i = 0; i < CALLS; i++) {
    const r = shahin.track('order_paid', { value: 1 }, { userId: `u-${i}`, clientIp: `203.0.113.${i % 250}` });
    if (!r.accepted) throw new Error(`call ${i} dropped: ${r.error.code}`);
  }
  const t0 = hrtime.bigint();
  const result = await shahin.close();
  const seconds = Number(hrtime.bigint() - t0) / 1e9;
  if (result.sent !== CALLS) throw new Error(`sent ${result.sent} of ${CALLS} requests (${JSON.stringify(result)})`);
  return CALLS / seconds;
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

console.log(`node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${os.cpus().length} CPUs, ${os.platform()} ${os.arch()}`);
console.log(`${CALLS} calls, one request each, median of ${RUNS} runs (min to max)`);
for (const delay of DELAYS_MS) {
  const server = await stub(delay);
  const { port } = server.address();
  const cells = [];
  for (const k of KS) {
    const rates = [];
    for (let i = 0; i < RUNS; i++) rates.push(await measure(port, k));
    cells.push(`K=${k}: ${Math.round(median(rates))} (${Math.round(Math.min(...rates))} to ${Math.round(Math.max(...rates))})`);
  }
  console.log(`round trip ${delay} ms: ${cells.join(', ')} calls/s`);
  server.closeAllConnections();
  server.close();
}
