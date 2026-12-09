# Troubleshooting

Every line the SDK logs carries a `code` in its fields, except the one noted at the end of this page.
Lines are rate-limited: each kind prints at most once per 10 seconds, and the next one after that
carries `suppressed`, the number held back. A failed request's kind is its code, status class and
mode, so a 401 and a 500 in the same window both print. The default logger writes through
`console.warn` and `console.error` with a `shahin:` prefix; see
[configuration](configuration.md#logger) to use your own.

## Dropped calls

The call returned `{ accepted: false, error }` with `error.code` set to the same code, and logged a
`warn` line with `code`, `verb` and `detail` (the rule broken; never your values). Nothing of the
call is sent. Each is counted in `stats().droppedCalls`.

| Code | Meaning | What to do |
|---|---|---|
| `invalid_name` | The event name is empty, longer than 40 characters, not `^[a-z][a-z0-9_]*$`, or starts with `shahin_`. | Rename the event. |
| `invalid_user_id` | A user id is blank, longer than 256 UTF-8 bytes, or holds a lone surrogate. | Pass your stable user id as a string. |
| `invalid_groups` | A group type or id breaks the group rules, or there are more than 5 groups. | See [tracking](tracking.md#groups) and [groups](groups.md#group-types-and-ids). |
| `invalid_props` | Two prop keys are equal after trimming and lower-casing. | Remove the duplicate key. |
| `props_too_large` | More than 100 props, a value over 1 KiB, or over 16 KiB in total. | Send less, or split the event. |
| `unencodable` | A prop holds a `BigInt`, a cycle, `NaN`, `Infinity`, a lone surrogate, or a getter that throws. | Convert the value to plain JSON first. |
| `invalid_traits` | `traits` breaks a trait rule (`detail` names it). | See [profiles](profiles.md#traits). |
| `invalid_ops` | `ops` breaks a trait-operator rule, or conflicts with `traits`. | See [trait operators](profiles.md#trait-operators). |
| `invalid_event_id` | `eventId` is not a UUIDv7 in 8-4-4-4-12 form. | See [sending an operation once](tracking.md#sending-an-operation-once). |
| `invalid_envelope` | An envelope field is not a string, holds a lone surrogate, or the options are not a plain object. | Pass strings, or leave the field out. |
| `invalid_time` | `time` is not an integer of epoch milliseconds or a valid `Date`. | Pass `Date.now()`-style integers or a `Date`. |
| `buffer_full` | `maxBufferedCalls` calls are buffered or pending, usually during a collector outage. | Find why requests are pending (`request_pending`); raise the bound if memory allows. |
| `closed` | The call came after `close()`. | Stop calling after shutdown, or create a new client. |
| `too_large` | At flush time: one call could not fit `maxRequestBytes` even alone. Counted in `FlushResult.dropped`. | Send smaller props, or raise `maxRequestBytes` (at most 2 MiB). |

## Calls that went on

| Code | Meaning | What to do |
|---|---|---|
| `reserved_props_dropped` | Props whose keys start with `shahin_` were removed; the event was sent without them. | Rename those props. |
| `props_coerced` | `props` itself was an array, a `Map`, a `Set` or a `toJSON` result that is not an object, and the event was sent with no props (`props` in the line says which); or a prop's value held a `Map`, a `Set` or a class instance with no own fields, sent as `{}` (`keys` names them). | Pass an object, and convert those values to plain objects or arrays first. |

## Requests

Request lines carry `statusClass` (the status as `3xx`, `4xx`, `5xx`, or `network`, `timeout`,
`transport`), `mode` and `attempts`. `request_rejected` and `request_abandoned` also carry `calls`
(the calls lost) and, when there was one, `status`; `request_pending` carries `pending` (the requests
in the queue) instead.

| Code | Meaning | What to do |
|---|---|---|
| `request_pending` | A request still failed after `retryMaxAttempts` in this flush. It and every later request ordered behind it (about the same user, device or group; with `maxInFlight: 1`, every later request) wait for the next flush. | Check the collector is reachable from this host: DNS, firewall, [proxy](proxy.md). |
| `request_rejected` | The collector answered a status that is never retried; the request's calls are lost. 401 or 403: check the API key and private key. 413: lower `maxRequestBytes`. 3xx: the `collectorUrl` is wrong. | See `FlushResult.failures[].snippet` for the collector's answer. |
| `request_abandoned` | A request failed 10 attempts in total and was dropped; its calls are lost. | As for `request_pending`; the outage outlasted the retries. |

## Configuration and shutdown

| Code | Meaning | What to do |
|---|---|---|
| `insecure_collector_url` | At construction: `collectorUrl` is plain `http://` to a host other than loopback. The private key travels in clear. | Use `https://`. |
| `invalid_close_options` | `close()` got an unusable `timeoutMs` or `signal` (logged as `field`) and ignored it. It still flushed. | Pass a number of milliseconds ≥ 0, or an `AbortSignal`. |
| `invalid_flush_options` | `flush()` got an unusable `timeoutMs` or `signal` (logged as `field`) and ignored it. It still flushed. | Pass a number of milliseconds ≥ 0, or an `AbortSignal`. |

## Internal errors

Logged at `error`. They mean a fault in the SDK or in something it called; the flush still resolves.

| Code | Meaning | What to do |
|---|---|---|
| `transport_contract_violation` | Sending a request ended in neither a status nor a network failure. The request is counted rejected, never retried. | Report it, with the SDK version. |
| `request_build_failed` | Building the buffered calls into requests failed. They are counted rejected. | Report it, with the SDK version. |
| `flush_internal_error` | A flush failed unexpectedly. | Report it, with the SDK version. |

The one line without a code is `a callback threw` (`error` level, with the thrown message in
`error`): your `onFlush` threw, or returned a promise that rejected. The SDK ignores it and goes on.

## Not a log line

- **`ShahinConfigError` at startup**: `error.field` names the option. See
  [configuration](configuration.md).
- **Nothing arrives, nothing is logged**: check `disabled` is not set, and that the process does
  not exit before a flush. Scripts must `await shahin.close(...)`, serverless handlers
  `await shahin.flush({ timeoutMs })`.
- **`close()` takes long**: without `timeoutMs` it waits for its flush to finish retrying. Pass
  `timeoutMs`.
