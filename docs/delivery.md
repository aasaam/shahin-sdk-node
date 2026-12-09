# Delivery

Calls never touch the network. They are checked and buffered; a flush builds them into requests in
call order and sends up to `maxInFlight` (4) of them at once, keeping the requests about one user,
device or group in call order (see [order](#order)). This page covers when a flush runs, how a
request is retried, what stays queued, what is lost, and how you hear about each.

## When requests are sent

- **Automatically**: every `flushInterval` (10 s) while calls are buffered or pending, and as soon
  as `flushAt` (100) calls are buffered. While a request is pending (the collector is failing),
  reaching `flushAt` starts no flush: the interval retries, so a stream of calls cannot hammer a
  collector that is down. The timer holds the process open only while something waits to be sent.
- `await shahin.flush()`: sends now. With `flush({ timeoutMs, signal })` it also resolves by that
  deadline, its wait behind a running flush included; what it did not finish stays queued for the
  next flush, and the client stays open.
- `await shahin.close(options)`: stops new calls, then flushes (see [shutdown](#shutdown)).

Flushes never overlap. A `flush()` called while another runs waits for it, then sends everything
buffered before it was called. With `flushInterval: 0`, nothing retries a pending request in the
background: only your next `flush()` or `close()` does.

Each flush reports only its own work. A `flush()` that waited behind an automatic flush which had
already sent everything resolves with `sent: 0`: that is not a failure. To know whether anything is
undelivered, read `pending`, `buffered` and `failures`, or count every flush in `onFlush`.

## How calls become requests

Consecutive `track` calls with an equal envelope share one request, up to 100 events and
`maxRequestBytes` (2 MiB). Every other call is a request of its own, in its place in the order. A
call that cannot fit `maxRequestBytes` even alone is dropped at flush time (`too_large`), counted in
`FlushResult.dropped`, and the rest of the flush goes on.

A request's bytes are fixed when it is built. Every retry sends exactly the same body, and
`maxInFlight` never changes what a request contains, only when it is sent.

## Order

A flush keeps up to `maxInFlight` requests in progress at once. A request is in progress from its
first attempt until it is sent, rejected, abandoned or left pending; its retries, and the waits
before them, keep its place. A request starts only when no earlier request it is ordered behind is
still unsent and unfinished. Each request is ordered behind the earlier ones that share a key with it:

| Request | Ordered with earlier requests about |
|---|---|
| `track` | its `userId`; without one, its `deviceId`; without either, every other call that has neither |
| `identify` | the user, and its `deviceId` when given |
| `groupIdentify`, `deleteGroupProfile` | the group (type and id) |
| `groupLink`, `groupUnlink` | the user and the group |
| `deleteUserProfile` | the user |

- **Keys compare exactly.** `Acme` and `acme`, or a user id with a trailing space, are different keys.
- **Blocking passes along.** A request that waits blocks its own keys too, so an anonymous `track`
  of a device waits for an earlier `identify` on that device, which waits for that user's earlier
  requests.
- **`maxInFlight: 1` is strictly serial**: one request at a time, in call order, and a pending
  request holds every later one, whatever its keys.
- **Order holds within one client.** Two clients, or two processes, are not ordered against each
  other.
- **Calls with neither a user nor a device** share one order, so they go one at a time whatever
  `maxInFlight` is.
- **An `agent` you pass** should allow at least `maxInFlight` sockets per host; otherwise requests
  queue in the agent, and that wait counts toward each attempt's `requestTimeout`.

## What happens to each request

The outcome is decided by the HTTP status alone; the response body never decides it.

| Collector answer | Outcome |
|---|---|
| 2xx | **Sent.** |
| No response (connection refused or reset, DNS or TLS failure, `requestTimeout`), 408, 429, 5xx | **Retried** within this flush, up to `retryMaxAttempts` (4) attempts. |
| Still failing after those attempts | **Pending.** This request, and every later one ordered behind it (see [order](#order)), stay queued, in order, for the next flush; the others go on. With `maxInFlight: 1` the flush stops there. |
| 10 failed attempts in total, across flushes | **Abandoned**: dropped and reported, so it cannot block the queue. The flush goes on. |
| Any other status (3xx, 400, 401, 403, 413, 422, ...) | **Rejected**: dropped and reported, never retried. The flush goes on. |

**Backoff.** The first attempt of a request in a flush starts at once. Before retry *n* the SDK waits
a random time between 0 and `retryBaseDelay` × 2^(*n*−1), capped at `retryMaxDelay`.

**`Retry-After`.** On 429 or 503, a `Retry-After` header (seconds or an HTTP date) replaces the
backoff before the next attempt, in this flush or a later one. It speaks for the server, not for one
user, so until it passes no attempt of any request starts; attempts already in flight finish. With
several, the latest one counts. The wait is capped at `retryMaxDelay` (5 s), so a proxy or CDN asking
for hours cannot stall every request. Raise `retryMaxDelay` if your collector legitimately asks for
longer.

**The lifetime budget** of 10 attempts is fixed; no option changes it. An attempt cut short by your
own deadline (the `timeoutMs` or `signal` of `flush` or `close`) never counts toward it.

## Outcomes

`flush()` and `close()` resolve with a frozen `FlushResult` and never reject. Note the units:

| Field | Counts | Meaning |
|---|---|---|
| `sent` | requests | Accepted by the collector (2xx). |
| `rejected` | requests | Refused for good; their calls are lost. |
| `abandoned` | requests | Out of attempts; their calls are lost. |
| `pending` | requests | Still queued when the flush resolved, older ones included. |
| `dropped` | calls | Too large for `maxRequestBytes`; lost. |
| `buffered` | calls | Still buffered when the flush resolved, not yet built into requests: calls made after it started, or all of them if it was cut before it started. |
| `failures` | entries | One per rejected or abandoned request: `mode`, `status`, `class`, `cause`, `attempts`, `calls` and the first 512 bytes of the response, with your private key redacted. |

`stats()` keeps cumulative counts, all in calls (`sentCalls`, `rejectedCalls`, `abandonedCalls`,
`droppedCalls` by code, `bufferedCalls`, `pendingCalls`), plus `pendingRequests` and `retries`.
Every accepted call ends up in exactly one of them.

`onFlush` receives the same result as the caller after every flush: yours, automatic, or
`close`'s. A hook that throws, or returns a promise that rejects, is logged and ignored.

## The buffer

`maxBufferedCalls` (10000) bounds the calls held in memory: buffered calls plus the calls inside
pending requests. Beyond it a call returns `{ accepted: false }` with code `buffer_full`, so an
outage costs bounded memory. The buffer fills only when calls arrive faster than requests are
abandoned (below) or delivered (see [delivery capacity](production.md#delivery-capacity)); then
the newest calls are the ones dropped.

## Outages

During an outage the oldest requests are lost first, by the lifetime budget, usually long before
the buffer fills. Every flush gives the oldest pending request of each order (see [order](#order))
up to `retryMaxAttempts` attempts, and a request is abandoned at its 10th attempt in all. With the
automatic flush, for each order (for the whole client with `maxInFlight: 1`):

- The oldest request is abandoned on the *k*-th flush that tries it, *k* = ⌈10 / `retryMaxAttempts`⌉,
  which is (*k* − 1) × `flushInterval` after its first attempt. Its calls waited up to one more
  `flushInterval` for that first attempt. With the defaults, *k* = 3: the first calls are lost
  **20 to 30 s** into an outage.
- From then on one request is abandoned every (*k* − 1) × `flushInterval`, 20 s with the defaults:
  the flush that abandons a request goes on to the next one, whose own attempts start there.
- Raising `retryMaxAttempts` **shortens** this, because the budget of 10 is spent faster: at 10 or
  more, a request that keeps failing is abandoned in the first flush that tries it.
  `retryMaxAttempts: 1` gives *k* = 10, about 90 to 100 s with the default interval. A longer
  `flushInterval` stretches it in proportion. The budget of 10 is fixed.

Measured with `maxInFlight: 1` and otherwise the defaults, one call per second, and a collector
that answered 503 for the first 80 s: requests were abandoned at 30.2 s (9 calls), 50.2 s and 70.0 s (10 calls each), and the other
62 calls were delivered once it recovered. Each abandoned request is in `failures` and
`stats().abandonedCalls` and logged as `request_abandoned`. A host that must ride out longer
outages keeps its own durable copy of what matters.

## Duplicates

Delivery is **at least once**. Every call carries a unique id, and a retry resends the same bytes,
id included.

- **`track` events.** The collector drops an event id it has already seen for your project within
  24 hours. Each collector instance keeps its own record, so this is best effort: a retry that
  reaches a different instance than the first attempt is counted again. With `maxInFlight` above
  1 the client holds several connections, so a retry is likelier to reach another instance.
- **Profile and group calls.** The request may be stored more than once, but Shahin applies each
  change of one call once, however many times its request arrives: a retried `add` or `append` is
  not counted twice.
- **A new call is a new event.** To let Shahin drop a repeat of one business operation, pass your own
  `eventId` (see [tracking](tracking.md#sending-an-operation-once)). Where an exact count matters,
  keep your own sent-flag too.

## Shutdown

`close({ timeoutMs, signal })`:

1. New calls return `{ accepted: false }` with code `closed` from now on.
2. The automatic timer stops. An automatic flush that has not started yet never runs; one that is
   running finishes, unless close's deadline passes first, which cuts it too.
3. One flush sends what is left, after any running flush: pending requests first, then the buffer.
4. It resolves when that flush ends, or at `timeoutMs` or `signal`, whichever comes first.
   `pending` (requests) plus `buffered` (calls) is then everything undelivered. Calling `close()`
   again retries what is pending.
5. Once no flush is running, it releases the sockets of the connection pool it created; an `agent`
   you passed is never closed.

Details worth knowing:

- **The deadline holds the process.** While you await `close()`, its timer keeps Node running up to
  `timeoutMs`, so the promise always resolves. Without `timeoutMs` or `signal`, `close()` waits for its
  flush to finish retrying.
- **Your own flush is not cut.** A `flush()` you started that is still running when close's deadline
  passes runs to its end, or to its own deadline if you gave it one; `close()` resolves without
  waiting for it. Its socket stays open until that flush ends.
- **A cut attempt may have landed.** Only a deadline cuts an attempt in flight. An attempt cut short by
  close's deadline, a running automatic flush's included, may already have reached the collector; it
  stays pending and is sent again if you call `close()` again. If it had landed, the collector
  receives it twice; see [duplicates](#duplicates). Without a deadline, `close()` cuts nothing.
- **`onFlush` can see a cut flush.** An automatic flush that `close()` cut before it started is still
  reported to `onFlush`, with `sent: 0` and its calls counted in `buffered`. `close()`'s own flush
  sends those calls and reports them again. Do not add up `buffered` across results.

See also: [configuration](configuration.md), [production](production.md),
[troubleshooting](troubleshooting.md).
