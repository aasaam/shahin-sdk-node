# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html): before 1.0.0, a minor release may change
the API, and such changes are listed under **Changed** or **Removed**.

## [0.1.0] - unreleased

The first release.

### Added

- `Shahin`: `track`, `identify`, `groupIdentify`, `groupLink`, `groupUnlink`, `deleteUserProfile`
  and `deleteGroupProfile`. Calls are synchronous, never throw, and return a `CallResult`; a dropped
  call carries a `ShahinDropError` with a `DropCode`.
- The per-call envelope (`deviceId`, `userId`, `clientIp`, `clientUserAgent`), forwarded verbatim;
  `track` options `groups`, `eventId` (your own UUIDv7) and `time`.
- Trait operators for `identify` and `groupIdentify`: `setOnce`, `add`, `append`, `union`, `remove`
  and `unset`, checked before buffering by the same rules Shahin applies.
- Delivery: up to `maxInFlight` (default 4, 1 to 16) requests at once, those about one user,
  device or group in call order (`maxInFlight: 1` sends one at a time, strictly in call order);
  retries with the same bytes and full-jitter backoff; `Retry-After` on 429 and 503, capped at
  `retryMaxDelay`, holding every request until it passes; pending requests kept in order; a request
  abandoned after 10 attempts in total; outcomes decided by the HTTP status alone. The default
  connection pool has `maxInFlight` sockets.
- `close()` without a deadline lets a running automatic flush finish instead of cutting its request
  in flight and sending it again; its deadline, when given, cuts it.
- `flush({ timeoutMs, signal })` and `close({ timeoutMs, signal })`, which never reject and resolve
  with a `FlushResult`, by their deadline when one is given.
- `props` read the way `JSON.stringify` reads them: a class instance is sent as its fields.
  `traits` must be a plain object. Both accept interface-typed rows in TypeScript.
- An automatic flush, on by default: every `flushInterval` (10 s) while calls wait, and at `flushAt`
  (100) buffered calls. Its timer holds the process open only while something waits to be sent.
- `onFlush`, `stats()`, a rate-limited `logger`, and `disabled` for tests.
- `agent`, for a proxy or your own connection pool; a value that is not an HTTP agent, or whose
  own `protocol` differs from the `collectorUrl` scheme, is refused at construction. No environment variable is read.
- The private key is never shown by `util.inspect`, `JSON.stringify`, `String`, log lines, errors
  or response snippets.
- CommonJS and ES module entry points sharing one module instance, with TypeScript types. Node.js 18
  or later, with no runtime dependencies.
