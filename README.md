<p align="center">
  <a href="https://shahin.live/en">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-en-dark.svg">
      <img alt="Shahin" src=".github/assets/logo-en-light.svg" width="278" height="56">
    </picture>
  </a>
</p>

# Shahin SDK for Node.js

Official site: [shahin.live](https://shahin.live/en)

Send server-side events, user and group profiles, and group membership from Node.js to
[Shahin](https://shahin.live/en) product analytics. Every request carries your project's private key, so the
data is trusted (revenue, for example, is only accepted from a server).

- **No runtime dependencies.** Node.js 18 or later, CommonJS and ES modules, TypeScript types included.
- **No I/O on your request path.** A call validates and buffers; requests go out on a flush.
- **Calls never throw.** Each returns `{ accepted }`. A dropped call is also counted and logged.
- **Bounded waits.** `flush({ timeoutMs })` and `close({ timeoutMs })` resolve by your deadline, even when the
  network hangs.

This README is complete on its own; [`docs/`](docs/README.md) goes deeper on each topic, and
[`examples/`](examples/README.md) holds programs you can run.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Identity](#identity)
- [Events, profiles and groups](#events-profiles-and-groups)
- [Delivery guarantees](#delivery-guarantees)
- [Configuration](#configuration)
- [Serverless](#serverless)
- [Proxy](#proxy)
- [TypeScript and ES modules](#typescript-and-es-modules)
- [Troubleshooting](#troubleshooting)
- [Documentation](#documentation)
- [Versioning and Node.js support](#versioning-and-nodejs-support)
- [Contributing, security and support](#contributing-security-and-support)
- [License](#license)

## Install

```sh
npm i @aasaam/shahin-sdk-node
```

Requires Node.js 18 or later; every release is tested on Node.js 18, 20, 22, 24 and 26 (see
[versioning and Node.js support](#versioning-and-nodejs-support)).

## Quick start

You need three values from your Shahin project: the **collector URL**, the public **API key** (12
letters and digits) and the **private key**. The private key is a secret: load it from the
environment and never send it to a browser.

```js
const http = require('node:http');
const { Shahin } = require('@aasaam/shahin-sdk-node'); // or: import { Shahin } from '@aasaam/shahin-sdk-node';

const shahin = new Shahin({
  collectorUrl: 'https://collector.example.com/',
  apiKey: 'AbCdEfGhIjKl',
  privateKey: process.env.SHAHIN_PRIVATE_KEY ?? '', // '' is refused: set the variable
}); // throws ShahinConfigError for an unusable option, and never throws after this

const server = http.createServer((req, res) => {
  const result = shahin.track('order_paid', { value: 1200000, currency: 'IRR', plan: 'pro' }, { userId: 'u-42' });
  if (!result.accepted) console.warn(result.error.code); // the call was dropped; nothing will be sent
  res.end();
}).listen(3000);

// On shutdown: stop taking work, then close the SDK, then exit, all within 10 s.
process.once('SIGTERM', () => {
  setTimeout(() => process.exit(1), 10000).unref(); // last resort, if anything below hangs
  setTimeout(() => server.closeAllConnections(), 3000).unref(); // requests in flight get 3 s
  server.close(async () => { // runs once every connection has closed
    const end = await shahin.close({ timeoutMs: 6000 }); // 3 s + 6 s: never cut by the last resort
    if (end.pending + end.buffered > 0) console.warn('shahin: undelivered', end);
    process.exit(0); // a SIGTERM handler replaces Node's default exit, so exit yourself
  });
  server.closeIdleConnections(); // idle keep-alive connections would hold server.close() (Node 18.2+)
});
```

On shutdown, **stop taking work first, then close the SDK, then exit**. Closing the SDK first turns
the calls of requests still in flight into `closed` drops. See
[production](docs/production.md#shutting-down-a-server) for a tested version.

Create **one client per process** and share it. By default it flushes automatically every 10
seconds while calls are waiting, and as soon as 100 calls are buffered. The timer holds the process
open only while something is waiting to be sent. More: [getting started](docs/getting-started.md).

## Identity

The SDK never invents identity. Every call takes an envelope saying who it is about, so one client
serves every visitor. All fields are optional and forwarded verbatim; empty, `null` and `undefined`
mean absent.

| Field | What to pass |
|---|---|
| `deviceId` | The visitor's device id from the Shahin browser script, if your server has it. |
| `userId` | Your id for the signed-in user: non-blank, at most 256 UTF-8 bytes. |
| `clientIp`, `clientUserAgent` | The end user's IP and User-Agent from the incoming request. Left out, they stay empty; they are never filled from your server. |

<!-- example: express#envelope -->
```ts
/**
 * Who the call is about, from the incoming request. Behind a load balancer,
 * use the address your trusted proxy reports, never a header any client can set.
 */
export function envelopeFor(req: IncomingMessage, userId?: string): Envelope {
  return {
    userId,
    clientIp: req.socket.remoteAddress,
    clientUserAgent: req.headers['user-agent'],
  };
}
```

## Events, profiles and groups

```js
// An event. "value" (a finite number) and "currency" become its revenue fields.
shahin.track('order_paid', { value: 1200000, currency: 'IRR', plan: 'pro' }, { ...envelope, groups: { company: 'acme' } });

// An event sent late (a queued job): its own time is stored with it, but reports count it today.
shahin.track('order_shipped', { order_id: 'o-1' }, { ...envelope, time: shippedAt, eventId: order.shahinEventId });

// User profile traits, and trait operators.
shahin.identify('u-42', { plan: 'pro' }, { ...envelope, ops: { add: { orders: 1 }, setOnce: { first_seen: '2026-11-07' } } });

// Group profile traits, and membership.
shahin.groupIdentify('company', 'acme', { industry: 'retail' });
shahin.groupLink('u-42', 'company', 'acme');
shahin.groupUnlink('u-42', 'company', 'acme');

// Hide a profile from now on (past events stay).
shahin.deleteUserProfile('u-42');
shahin.deleteGroupProfile('company', 'acme');
```

Event names are 1 to 40 characters of lower-case letters, digits and underscores, start with a
letter, and must not start with `shahin_`. Props are read the way `JSON.stringify` reads them, and
are limited to 100 keys, 1 KiB per value and 16 KiB in total, measured as JSON. A call that breaks a
rule is dropped alone; it never fails the other calls in its request. `time` does not backdate
reports: Shahin counts every event when it receives it (see
[tracking](docs/tracking.md#time) before importing history). More: [tracking](docs/tracking.md), [user profiles](docs/profiles.md), [groups](docs/groups.md).

## Delivery guarantees

- **Call order per user, device and group.** Up to `maxInFlight` (4) requests are sent at once, but
  calls about the same user, device or group always leave in call order, one at a time; calls with
  neither a user nor a device share one order. With `maxInFlight: 1` every request leaves strictly in
  call order, one at a time. Consecutive `track` calls with an equal envelope share a request, up to
  100 events and `maxRequestBytes`. With a different envelope on every call (one per visitor), a
  client delivers about `maxInFlight` / RTT calls per second: see
  [delivery capacity](docs/production.md#delivery-capacity).
- **Retries with the same bytes.** No response, 408, 429 and 5xx are retried with full-jitter
  exponential backoff, up to 4 attempts per flush by default. `Retry-After` on 429 or 503 is honoured, capped at
  `retryMaxDelay`. Any other status rejects the request: dropped and reported, never retried.
- **Nothing is lost silently.** A request that still fails stays pending for the next flush, with
  every later request about the same user, device or group (with `maxInFlight: 1`, every later one). After 10 attempts in total it is abandoned and reported, so it cannot block the queue.
  With the defaults that is 20 to 30 s into an outage; see [outages](docs/delivery.md#outages).
- **Every lost call or request is visible** in the call's result, `FlushResult` (with `failures`),
  `stats()`, your `onFlush` hook and the log. What a call sends without being dropped (keys JSON
  leaves out, a `value` that is not a number, props that are not an object) is listed in
  [tracking](docs/tracking.md#props).
- **At least once.** A retry resends the event's id. Shahin drops a repeated `track` event id per
  collector instance, which is best effort, not exactly-once. Use `eventId` for business operations
  that must not count twice, and keep your own sent-flag where an exact count matters.

More: [delivery](docs/delivery.md).

## Configuration

Only `collectorUrl`, `apiKey` and `privateKey` are required. Durations are milliseconds. An option
given as `null` or `undefined` takes its default.

| Option | Default | What it does |
|---|---|---|
| `collectorUrl` | required | Absolute `http(s)` URL of your collector, used as given; no query, fragment or credentials. |
| `apiKey` | required | The project's public API key: exactly 12 letters and digits. |
| `privateKey` | required | Sent in every request, which proves it came from your server. Never print or ship it. |
| `agent` | none | An `http.Agent` for the requests, for example a proxy agent; allow at least `maxInFlight` sockets. |
| `logger` | console | Receives drops and failures: `{ warn, error }`, each `(msg, fields)`. |
| `onFlush` | none | Called after every flush with its `FlushResult`. |
| `disabled` | `false` | Validate calls and return the usual results, but never buffer or send. |
| `flushInterval` | `10000` | Automatic flush period; `0` turns it off. |
| `flushAt` | `100` | Automatic flush at this many buffered calls (1 to 100); `0` turns it off. |
| `maxBufferedCalls` | `10000` | Calls held in memory, buffered plus pending; beyond it a call is dropped. |
| `maxRequestBytes` | `2097152` | Cap on one request body (2 MiB); a call that cannot fit alone is dropped. |
| `retryMaxAttempts` | `4` | Attempts per request within one flush. |
| `retryBaseDelay` | `200` | Base of the exponential backoff. |
| `retryMaxDelay` | `5000` | Cap of the backoff and of `Retry-After`; at least `retryBaseDelay`. |
| `requestTimeout` | `10000` | Absolute deadline of one attempt. |
| `maxInFlight` | `4` | Requests sent at once (1 to 16); calls about one user, device or group stay in call order. |

The exported `DEFAULTS` object holds these numbers. More: [configuration](docs/configuration.md).

## Serverless

A frozen runtime runs no timers, so the automatic flush cannot help between invocations. Await a
flush before the handler returns, bounded by a deadline below your function's timeout:

<!-- example: lambda#handler -->
```ts
export function makeHandler(getClient: () => Shahin, timeoutMs = FLUSH_TIMEOUT_MS) {
  return async (event: OrderEvent): Promise<{ statusCode: number }> => {
    const shahin = getClient();
    shahin.track('order_paid', { value: event.amount, currency: 'IRR', order_id: event.orderId }, { userId: event.userId });
    // Send before returning, by a deadline: once the handler returns, the process may be frozen.
    const result = await shahin.flush({ timeoutMs });
    if (result.pending + result.buffered > 0) console.warn('shahin: not sent yet; the next invocation sends it first');
    return { statusCode: 200 };
  };
}
```

At the deadline the flush resolves and what it did not send stays queued for the next invocation.
More: [serverless](docs/serverless.md).

## Proxy

The SDK never reads `HTTPS_PROXY` or any other environment variable. Your app reads it and passes an
agent; a collector certificate from a private CA goes in `NODE_EXTRA_CA_CERTS`.

<!-- example: proxy#proxy -->
```ts
export function createProxiedClient(proxyUrl: string, env: NodeJS.ProcessEnv): Shahin {
  return new Shahin({
    collectorUrl: env['SHAHIN_COLLECTOR_URL'] ?? '',
    apiKey: env['SHAHIN_API_KEY'] ?? '',
    privateKey: env['SHAHIN_PRIVATE_KEY'] ?? '',
    agent: new HttpsProxyAgent(proxyUrl),
  });
}
```

More: [proxy](docs/proxy.md).

## TypeScript and ES modules

- `require` and `import` load **the same** module instance: one `Shahin` class and no dual-package
  state. Both have types, and they compile under `strict` and `exactOptionalPropertyTypes`.
- Every result type is exported: `CallResult`, `FlushResult`, `RequestFailure`, `Stats`,
  `DropCode`, `ShahinOptions`, `Envelope`, `TrackOptions`, `ProfileOptions`, `TraitOps`,
  `FlushOptions`, `CloseOptions` and `Logger`.
- Bundling a server for ESM with esbuild: pass `--packages=external` and install the SDK next to
  the bundle; see [production](docs/production.md#bundling).

## Troubleshooting

Every log line carries a `code`. [Troubleshooting](docs/troubleshooting.md) lists each one with what
to do. To test your integration without sending anything, see [testing](docs/testing.md).

## Documentation

| Page | Read it when |
|---|---|
| [Getting started](docs/getting-started.md) | You are sending your first event. |
| [Identity](docs/identity.md) | You fill the envelope: device id, user id, client IP and User-Agent. |
| [Tracking](docs/tracking.md) | You choose event names and props, record revenue, or send an event late. |
| [User profiles](docs/profiles.md), [groups](docs/groups.md) | You set user or account traits with the trait operators, or record group membership. |
| [Delivery](docs/delivery.md), [configuration](docs/configuration.md) | You want the exact guarantees, or are tuning an option. |
| [Production](docs/production.md), [serverless](docs/serverless.md), [proxy](docs/proxy.md) | You are deploying. |
| [Data and privacy](docs/data-and-privacy.md) | You need every field the SDK sends, for your privacy notice. |
| [Testing](docs/testing.md), [troubleshooting](docs/troubleshooting.md) | You test your integration, or a log line needs explaining. |

The full list is the [documentation index](docs/README.md).

### API reference

Every exported name carries documentation that your editor shows on hover. An HTML reference
generated from the type declarations with TypeDoc is attached to each GitHub release of this
package. To build it yourself from a clone of the repository:

```sh
npm ci
npm run build
npx typedoc --emit docs --out api   # then open api/index.html
```

## Versioning and Node.js support

| Node.js | Status |
|---|---|
| 26, 24, 22 | Supported and tested. |
| 20, 18 | Supported and tested, but past their end of life upstream: the Node.js project no longer fixes them, security problems included. Plan an upgrade. |

- [Semantic Versioning](https://semver.org). Before 1.0.0, a minor release may change the API;
  every change is listed in the [changelog](CHANGELOG.md).
- Every release is tested on each Node.js version in the table, through both `require` and `import`.
- A Node.js version is dropped only in a minor release, announced in the changelog, never in a patch
  release.
- Fixes, security fixes included, are released for the latest minor version only.

## Contributing, security and support

- [CONTRIBUTING.md](CONTRIBUTING.md): issues are welcome; how changes are made and tested.
- [SECURITY.md](SECURITY.md): report a vulnerability privately, never in a public issue.
- [SUPPORT.md](SUPPORT.md): where to ask. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) applies to
  every space of this project.

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE). Changes: [CHANGELOG](CHANGELOG.md).
