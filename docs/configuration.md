# Configuration

`new Shahin(options)` checks every option once, at construction, and throws a `ShahinConfigError`
for an unusable one. Its `field` names the option, and its message never repeats the value.
Durations are milliseconds. An optional option given as `null` or `undefined` takes its default.
Numbers must be integers in the range shown: a value outside it, a fraction, `NaN` or a string such
as `'5'` is refused, never quietly replaced by a default.

| Option | Default | Accepted values |
|---|---|---|
| `collectorUrl` | required | Absolute `http://` or `https://` URL with a host; no query, fragment, credentials or whitespace. |
| `apiKey` | required | Exactly 12 characters from `A-Z`, `a-z`, `0-9`. |
| `privateKey` | required | A non-empty string. |
| `agent` | none | An `http.Agent`, used for every request. |
| `logger` | console | An object with `warn` and `error` methods (`debug` optional). |
| `onFlush` | none | A function. |
| `disabled` | `false` | A boolean. |
| `flushInterval` | `10000` | 0 (off) to 2147483647. |
| `flushAt` | `100` | 0 (off) to 100. |
| `maxBufferedCalls` | `10000` | 1 to 2^53 − 1. |
| `maxRequestBytes` | `2097152` | 1 to 2097152 (2 MiB, the collector's limit). |
| `retryMaxAttempts` | `4` | 1 to 2^53 − 1. |
| `retryBaseDelay` | `200` | 0 to 2147483647. |
| `retryMaxDelay` | `5000` | `retryBaseDelay` to 2147483647. |
| `requestTimeout` | `10000` | 1 to 2147483647. |
| `maxInFlight` | `4` | 1 to 16. |

`DEFAULTS` exports the numbers above, frozen.

## `collectorUrl`

The URL is used as given, and the query string is appended to it:
`https://collector.example.com/` posts to `/?i=…&m=…`, and `https://example.com/shahin` posts to
`/shahin?i=…`. Give the exact path your collector serves, including any trailing slash. A plain
`http://` URL to anything but `localhost`, `127.0.0.1` or `[::1]` is accepted with one warning
(`insecure_collector_url`): the private key would travel in clear.

## Retries

- `retryMaxAttempts` bounds the attempts per request within one flush. Across flushes a request
  gets 10 attempts in total, a fixed rule.
- **Outage tolerance follows from both.** A request is abandoned on the ⌈10 / `retryMaxAttempts`⌉-th
  flush that tries it. With the defaults the first calls are lost 20 to 30 s into an outage, and one
  request every 20 s after that. Raising `retryMaxAttempts` shortens this, it never lengthens it;
  `retryMaxAttempts: 1` gives about 10 × `flushInterval`. See [outages](delivery.md#outages).
- `retryMaxDelay` caps every wait, the first backoff included, so it must be at least
  `retryBaseDelay`. To turn waiting off, for example in tests, set both to `0`: `retryMaxDelay: 0`
  alone is refused, because the base of 200 would exceed it.
- `requestTimeout` is an absolute deadline per attempt, covering connect, send, headers and body. An
  attempt that reaches it before the status line arrives counts as "no response" and is retried; once
  the status has arrived, the status decides.

## `maxInFlight`

How many requests are in progress at once, 1 to 16 (default 4). Requests about the same user,
device or group are still sent one at a time, in call order; see [order](delivery.md#order). It
raises the delivery ceiling to about `maxInFlight` / RTT calls per second (see
[delivery capacity](production.md#delivery-capacity)). `maxInFlight: 1` sends one request at a time,
strictly in call order, with one pending request holding every later one.

## Automatic flush

`flushInterval` and `flushAt` are on by default. Set `flushInterval: 0` and `flushAt: 0` to send only
when you call `flush()` or `close()`. With `flushInterval: 0`, a request left pending by a failed
flush is retried only by your next `flush()` or `close()`; nothing retries it in the background. A
client that is never flushed again keeps it until exit. Nor does any timer cover a forgotten
`close()`: calls below `flushAt` stay buffered, and are lost when the process exits.

## `agent`

Any `http.Agent`: a proxy agent (see [proxy](proxy.md)), or your own pool; allow it at least
`maxInFlight` sockets per host, or requests queue in it and that wait counts toward each attempt's
`requestTimeout`. Without one, the client makes a keep-alive agent with `maxInFlight` sockets per
scheme, and `close()` destroys it. An agent you pass is
never closed. An agent built for the other scheme (`new http.Agent()` with an `https://` collector)
is refused at construction, because Node would fail every request. So is an object that is not an
agent at all (it has no `addRequest` method).

## `logger`

Called as `warn(msg, fields)` and `error(msg, fields)`, the order `console` uses. Fields carry a
`code` and names of keys, never your private key or a prop or trait value. Each kind of line is
printed at most once per 10 seconds; the next one after the window carries `suppressed`, the number
held back. A logger that throws is ignored. pino takes `(fields, msg)`, so wrap it:

```js
const log = pino();
const logger = { warn: (m, f) => log.warn(f, m), error: (m, f) => log.error(f, m) };
```

## `onFlush` and `disabled`

`onFlush(result)` runs after every flush with its frozen `FlushResult`; keep it quick. What it
throws, or a promise it returns that rejects, is logged and ignored. It may call `flush()`, which
queues behind the current one.

`disabled: true` keeps the whole call path: every call is checked and returns the usual result, but
nothing is buffered or sent, and no timer is created. The other options must still be valid. See
[testing](testing.md).
