# Production

## Checklist

- **One client per process**, created at startup and shared. It sends up to `maxInFlight` (4)
  requests at once over as many keep-alive connections, keeping the calls about one user, device or
  group in call order; see [delivery capacity](#delivery-capacity) for what that allows. Order holds
  only within one client: two clients, or two processes, are not ordered against each other.
- **Long-lived services**: the automatic flush is on by default (every 10 s, and at 100 buffered
  calls). On `SIGTERM`, stop taking work, then `close({ timeoutMs })` with a deadline shorter than
  your platform's grace period (Kubernetes gives 30 s by default), then exit; see
  [shutting down a server](#shutting-down-a-server).
- **Scripts and jobs**: `await shahin.close({ timeoutMs })` before exiting. If you forget, the
  automatic timer keeps the process alive until what is buffered has been sent or has used up its
  retries, then lets it exit. That holds only while the timer is on: with `flushInterval: 0`, nothing
  is sent without `flush()` or `close()`, and calls below `flushAt` are lost at exit.
- **Serverless**: `await shahin.flush({ timeoutMs })` before the handler returns, with a deadline below
  the function timeout; see [serverless](serverless.md).
- **Watch for lost data**: `rejected` and `abandoned` (requests) and `dropped` (calls) in each
  `FlushResult`, and the matching `stats()` counters, will never arrive.

## Shutting down a server

Stop taking work first, then close the SDK, then exit. Requests still in flight finish, and may
still track, before the SDK closes; closing the SDK first turns their calls into `closed` drops. A
`SIGTERM` handler replaces Node's default exit, so it must exit itself.

Give the whole shutdown one budget, below your platform's grace period. (`closeIdleConnections` and
`closeAllConnections` need Node.js 18.2 or later.) `server.close()` waits for
every connection to close, and a keep-alive connection whose request ends after that stays open,
idle, until its client or the server's `keepAliveTimeout` (5 s) ends it. So close the idle ones at once, and every connection at a
drain deadline. Then give `close()` what is left of the budget, so the last-resort exit can never
cut it before its own deadline.

<!-- example: express#shutdown -->
```ts
/** What close() leaves for the exit itself, out of the budget. */
const EXIT_MARGIN_MS = 500;

/**
 * Stop taking work, then close the SDK, then exit, all within one budget.
 * Idle keep-alive connections close at once; requests in flight have until
 * `drainMs` to finish (and may still track), then their connections are
 * closed too. close() gets the time left of the budget, so the last-resort
 * exit can never cut it before its own deadline. A SIGTERM handler replaces
 * Node's default exit, so it must exit itself.
 */
export function gracefulShutdown(
  server: Server,
  shahin: Shahin,
  exit: (code: number) => void = (code) => process.exit(code),
  { budgetMs = 10_000, drainMs = 3_000 } = {},
): void {
  const endsAt = Date.now() + budgetMs;
  // Fires only if something below hangs: close() resolves by endsAt - EXIT_MARGIN_MS.
  const lastResort = setTimeout(() => {
    exit(1);
  }, budgetMs);
  lastResort.unref();
  const drain = setTimeout(() => {
    server.closeAllConnections();
  }, drainMs);
  drain.unref();
  // 1. Stop accepting connections; the callback runs once every connection has closed.
  server.close(() => {
    clearTimeout(drain);
    // 2. Send what is left, by the time left of the budget. close() never rejects.
    const timeoutMs = Math.max(0, endsAt - Date.now() - EXIT_MARGIN_MS);
    shahin.close({ timeoutMs }).then(
      (r) => {
        if (r.pending + r.buffered > 0) console.warn('shahin: undelivered at exit', r);
        clearTimeout(lastResort);
        exit(0); // 3. Exit.
      },
      () => {
        clearTimeout(lastResort);
        exit(1);
      },
    );
  });
  server.closeIdleConnections();
}
```

Call it from `process.once('SIGTERM', () => { gracefulShutdown(server, shahin); })`. A queue worker
does the same: stop consuming, then close, then exit.

<!-- example: worker#shutdown -->
```ts
export async function shutdown(shahin: Shahin): Promise<FlushResult> {
  // Kubernetes gives 30 s by default; leave room for the rest of the shutdown.
  const result = await shahin.close({ timeoutMs: 10_000 });
  if (result.pending + result.buffered > 0) console.warn('shahin: undelivered at exit', result);
  return result;
}
```

## Metrics

Export from `onFlush`, which runs after every flush, or poll `stats()`:

<!-- example: worker#options -->
```ts
export function workerOptions(env: NodeJS.ProcessEnv, lost: (n: number) => void): ShahinOptions {
  return {
    collectorUrl: env['SHAHIN_COLLECTOR_URL'] ?? '',
    apiKey: env['SHAHIN_API_KEY'] ?? '',
    privateKey: env['SHAHIN_PRIVATE_KEY'] ?? '',
    // Called after every flush: automatic, yours, or close's. Keep it quick.
    onFlush: (r: FlushResult) => {
      for (const f of r.failures) lost(f.calls);
      if (r.dropped > 0) lost(r.dropped);
    },
  };
}
```

`stats()` counts calls: `sentCalls`, `rejectedCalls`, `abandonedCalls`, `droppedCalls` (by code,
call-time drops included), `bufferedCalls` and `pendingCalls`, plus `pendingRequests` and `retries`.
A rising `pendingRequests` means the collector is unreachable or failing.

## The private key

The key is held in a private field. `util.inspect`, `console.log`, `JSON.stringify` and `String` on
the client print no key; neither do log lines, errors or `FlushResult` snippets (a response that
echoes the key is redacted). Keep the key out of your own logs and out of anything sent to a
browser. Use `https://` collector URLs: over plain `http://` the key travels in clear, and the
client warns once at construction.

## Memory

`maxBufferedCalls` (10000) bounds what a collector outage can cost. A buffered `track` call with a
few props takes about 360 bytes of heap (measured below), so the default bound is roughly 3.5 MiB at
worst. Lower it on small containers; a call beyond it is dropped as `buffer_full`.

## Delivery capacity

A call costs microseconds (see the [benchmark](#benchmark)); delivering it is a separate limit. The
client has up to `maxInFlight` (4) requests in progress at once, and a `track` request carries only
consecutive calls with an equal envelope (up to 100). On a web server every call usually has its own
envelope (the visitor's `userId`, `clientIp` and `clientUserAgent`), so every call is a request of
its own, and the client delivers at most about **`maxInFlight` / RTT calls per second**, where RTT
is one request's round trip to the collector.

| Collector round trip | `maxInFlight: 1` | `maxInFlight: 4` (default) | `maxInFlight: 16` |
|---|---|---|---|
| under 1 ms (same host) | 801 | 2,559 | 5,990 |
| 5 ms | 189 | 721 | 2,552 |
| 20 ms | 49 | 194 | 736 |

Calls delivered per second, one envelope per call. Measured 2026-12-07 with `bench/delivery.mjs` in
the source repository on the benchmark machine (below): 1,000 `track` calls, each with its own
`userId` and `clientIp`, then `close()`, against a local HTTP server that answered 200 after the
given delay; the median of three runs. With no delay the SDK's own work per request is the limit,
so that row grows less than in proportion.

When calls arrive faster than that for longer, the buffer absorbs the difference until buffered
plus pending calls reach `maxBufferedCalls`; from then on each new call is dropped as `buffer_full`,
counted in `stats().droppedCalls` and logged. A `bufferedCalls` + `pendingCalls` that keeps growing
between flushes is the early sign.

To deliver more:

- **Raise `maxInFlight`** (up to 16) when the collector can take it. It helps only calls about
  different users, devices or groups: calls about one of them still go one at a time, and calls
  with neither a user nor a device share one order. An `agent` you pass must allow as many sockets
  per host.
- **Share an envelope where it is true.** Events that are not about one visitor (a job, a webhook,
  a nightly sync) need no per-visitor fields: with an equal envelope, consecutive calls go 100 to a
  request. Never borrow another visitor's envelope to batch: the envelope is who the event is about.
- **Keep the round trip short**: run your servers close to the collector.

## Bundling

The package is CommonJS with an ES module entry. When you bundle a server into one ES module with
esbuild, keep packages external and install them next to the bundle:

```sh
esbuild server.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/server.mjs
```

Bundled into ESM output itself, the SDK fails as it loads, with `Dynamic require of "node:…" is not
supported` (esbuild 0.25.12): its `require` calls for Node's built-in modules have no `require` to
call in an ES module. Bundling into CommonJS output works.

## Benchmark

`bench/track.mjs` in the source repository: 100,000 `track()` calls on one client, with props
`{ value, currency, plan, order_id, items }` and an envelope of `userId`, `clientIp` and
`clientUserAgent`, after a 20,000-call warm-up. The transport is replaced by one that answers 200 at
once, so the numbers are the SDK's own cost. Each figure is the middle of three runs.

| | Result |
|---|---|
| Call-path cost: `track()` calls per second (buffering only, no network) | 119,200 (118,700 to 119,300) |
| Latency per call | p50 7.3 µs, p99 14.5 µs (14.3 to 15.1) |
| Heap with 100,000 calls buffered | +34.5 MiB, about 360 bytes per call |
| Heap after `close()` sent them | +0.1 MiB |

Measured 2026-11-07 on Node 24.22.2 (`node:24.22.2-bookworm-slim` in Docker), Linux x64, Intel Core
i5-11400H (12 threads). These are numbers for this machine, not a promise for yours; run the script
to measure your own.
