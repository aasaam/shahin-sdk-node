# Tracking events

```ts
shahin.track(name: string, props?: object | null, options?: TrackOptions): CallResult
```

## When to use

Use `track` for **something that happened**: an order was paid, an account was created, an export
finished, an API was called. Track from your server when the server is where the fact is known for
sure: a payment confirmed by your payment provider, a job that ran in the background, a call to your
API that never touches a browser. Revenue is accepted only from a server, because only a server can
prove the request with your private key.

Use [profiles](profiles.md) for what is **true about a user now** (their plan, their country), and
[groups](groups.md) for what is true about a company, workspace or team. An event is a moment; a
profile is a state.

## Concepts

### What an event is

An event is a name, a time and a set of props, about a visitor, a user or both, and optionally
about up to 5 groups. One `track` call is one event:

```js
shahin.track('order_paid', { value: 1200000, currency: 'IRR', order_id: 'o-981', items: 3 }, { userId: 'u-42' });
```

The call checks everything inside the call, then buffers the event and returns at once; a flush
sends it later (see [delivery](delivery.md)). Over the wire the event is `en[].n` (the name),
`en[].pr` (the props), `en[].v` and `en[].cur` (the revenue), `en[].ts` (the time) and `en[].id`
(the event id), and the request carries `u` (the user id), `cid_std` (the device id) and `g` (the
groups). [Data and privacy](data-and-privacy.md#the-body) lists every field.

Every check below runs inside the call. A call that fails one is dropped alone and returns
`{ accepted: false, error }`, where `error.code` is in brackets below. Nothing of a dropped call is
sent, and it never fails the other calls in its request.

### Event names

A name is 1 to 40 characters, matching `^[a-z][a-z0-9_]*$` (lower-case letters, digits and
underscores, starting with a letter), and not starting with `shahin_`, which is reserved
[`invalid_name`]. The name is never rewritten: `Order_Paid` is dropped, not lower-cased.

Name an event after what happened, as **object, then action, in the past tense**. Keep the set
small and stable: a report groups events by name, so the variable part of an event belongs in its
props.

| Name | Why |
|---|---|
| `order_paid`, `signup_started`, `export_completed` | Good: object and action, past tense, lower snake case. |
| `Order Paid`, `orderPaid` | Dropped: upper-case letters and a space. |
| `checkout-completed` | Dropped: a hyphen. Use `checkout_completed`. |
| `2fa_enabled` | Dropped: starts with a digit. Use `two_factor_enabled`. |
| `shahin_order_paid` | Dropped: the `shahin_` prefix is reserved. |
| `order_paid_o981`, `clicked_pricing_pro` | Accepted, but wrong: one name per order or per button. Use `order_paid` with `{ order_id }`, `pricing_clicked` with `{ plan: 'pro' }`. |
| `user_clicked_the_upgrade_button_on_the_pricing_page` | Dropped: over 40 characters. |

### Props

`props` describes the event: what was bought, which plan, how long it took. Values are JSON: strings,
numbers, booleans, `null`, arrays and nested objects (`{ cart: { items: 3, coupon: 'NOWRUZ' } }`).

`props` is read the way `JSON.stringify` reads a value:

- **Not an object** (`undefined`, `null`, a string, a number): the event has no props, with no
  warning. Leaving `props` out is the common case.
- **Any object**, whatever its class (a plain object, a class instance, an object with a `null`
  prototype): if it has a `toJSON` method, its result is read in its place; then its own enumerable
  string keys are the props. A getter declared on a class is not one of them; an own enumerable getter
  is read once. So `track('order_paid', order)` sends the order's fields, `value` and `currency`
  included, and a row typed with a TypeScript `interface` fits the parameter as it is.
- **An array, a `Map` or a `Set`**, or a `toJSON` result that is not an object: the call is accepted
  and sent with no props (`{}`), with a warning [`props_coerced`].

A boxed primitive is an object too, so it is read as one: `new String('ab')` sends the props
`{ "0": "a", "1": "b" }` and `new Number(5)` sends none, with no warning. Pass plain values instead.

Each key then follows these rules:

- **Revenue.** `value`, when it is a finite number, becomes the event's value, and `currency`, when
  it is a non-blank string, becomes its currency. Both keys are always removed from the props: a
  `value` that is not a finite number, or a blank `currency`, is simply not sent, with no warning.
  Neither counts toward the limits below. See [revenue](#revenue).
- **No other name is special.** Props named `ip`, `$ip`, `time`, `token` or anything else arrive as
  given; the SDK never reads them.
- **Reserved keys.** A key starting with `shahin_` (after trimming and lower-casing) is removed, the
  call goes on, and one warning names the keys [`reserved_props_dropped`].
- **As JSON would.** A key whose value is `undefined`, a function or a symbol is left out, with no
  warning. A `Date` becomes its ISO string. A value that is a `Map`, a `Set` or a class instance with
  no own fields is sent as `{}`, with a warning [`props_coerced`].
- **Limits**, measured on the JSON as the collector counts it: at most 100 keys, 1 KiB per value and
  16 KiB for all values together [`props_too_large`]. A nested object or an array is one value: its
  whole JSON counts toward the 1 KiB of its key. Two keys equal after trimming and lower-casing
  (`Plan` and `plan`) drop the call [`invalid_props`].
- **Unencodable values** drop the call: a `BigInt`, a cycle, `NaN` or `Infinity` anywhere in a value
  (the `value` key aside, see above), a lone UTF-16 surrogate, or a getter or `toJSON` that throws [`unencodable`].

Props are encoded once, during the call. Your object is never modified, and changing it afterwards
changes nothing that was sent.

A warning goes to your `logger` (by default the console) and the call is still accepted. With the
default logger, a `Map` in a prop prints:

```text
shahin: track: props held a Map, a Set or a class instance that was read as {}; the call went on { code: 'props_coerced', verb: 'track', keys: [ 'cart' ] }
```

The line names the keys, never their values. Every code is in [troubleshooting](troubleshooting.md).

### Revenue

Put the amount in `value` and the currency in `currency`. Both are lifted out of the props into the
event's revenue fields (`en[].v` and `en[].cur`):

- `value` must be a finite number. Negative numbers are sent as given, so a refund can be its own
  event with a negative `value`, or an event of its own name, such as `order_refunded`.
- `currency` is sent exactly as given: not trimmed, not upper-cased, not checked against a list.
  Use one form everywhere, such as ISO 4217 codes (`IRR`, `USD`, `EUR`).
- Pick one unit per currency and keep it: whole rials, or cents for `USD`. The SDK does not convert.
- A string such as `'1200000'` is not a number: the event is sent with no value, and no warning.
  Convert first, or use `Number(row.total)`.

See the [order paid](#order-paid-with-revenue) use case.

### Who the event is about: `deviceId` and `userId`

The third argument is the [envelope](identity.md) plus three event options. Each call carries its own
envelope: nothing is remembered between calls, so one client serves every visitor.

| You know | Pass | Example |
|---|---|---|
| Only the browser (a visitor who has not signed in) | `deviceId` from the Shahin browser script | a signup form opened |
| Only the user (a background job, a webhook, an API key) | `userId` | an export finished overnight |
| Both (a signed-in visitor on your site) | `deviceId` and `userId` | an order paid at checkout |
| Neither | nothing; the event is still recorded, attributed by `clientIp` and `clientUserAgent` | a server-rendered page for a visitor with no script |

When an anonymous visitor signs up, send the events before the account exists with the `deviceId`
only, and every event after it with both ids while the device id is known. A call that carries both
records that this device and this user were seen together. Never invent a `deviceId` on the server
(see [identity](identity.md#why-the-sdk-never-makes-up-ids)).

`deviceId`, `userId`, `clientIp` and `clientUserAgent` must each be a string, or empty, `null` or
`undefined` for absent [`invalid_envelope`]. `userId` must be non-blank and at most 256 UTF-8 bytes
[`invalid_user_id`]. Values are sent exactly as given: never trimmed, never generated. Consecutive
`track` calls with an equal envelope share one request.

### Groups

`groups` attaches the event to up to 5 groups, group type to group id:
`{ company: 'acme', workspace: 'ws-7' }`. That is how an event is counted per account as well as
per user. A type is trimmed and lower-cased and must then match `^[a-z0-9_]{1,31}$`; two types equal
after that are refused. An id is a non-blank string, trimmed, at most 256 UTF-8 bytes. One bad entry
drops the call [`invalid_groups`].

`groups` belongs to this one event. Making a user a member of a group with `groupLink` does **not**
add the group to their later events: pass `groups` on every event that happens inside the group.
[Groups](groups.md) explains group profiles and membership.

### Time

`time` is when the event happened: integer epoch **milliseconds** or a valid `Date`. Without it, the
event's time is the moment of the call. Anything else, such as a fraction, an invalid `Date` or a
number beyond the safe-integer range, drops the call [`invalid_time`]. `time` never changes the
event's id.

**Reports count every event when Shahin receives it, not at `time`.** Shahin also stores the given
time with the event when it is more than a minute and at most 30 days before Shahin receives the
event; outside that window the time is ignored and the event still counts. Reports do not read the
stored time today. So `time` cannot backdate a report: importing a year of history counts every
event on the day of the import, and that cannot be undone.

The unit matters. `Date.now()` and `date.getTime()` give milliseconds. A time in seconds by mistake,
such as `Math.floor(Date.now() / 1000)`, falls in 1970: Shahin ignores it, and the event still
counts, without its time.

An event keeps the time of its `track` call when it is retried or flushed late, with or without
`time`. So a time is stored whenever the event reaches Shahin more than a minute after it. With a
server clock that runs slow, every event looks late.

### Sending an operation once

Every event carries an id, and a retry resends it. Shahin drops an event id it has already seen for
your project within 24 hours, on the collector instance that receives it (see
[duplicates](delivery.md#duplicates)). That covers the SDK's own retries. To cover your own retries
of a business operation, such as a webhook delivered twice or a re-run job, give the event your own
id:

```js
shahin.track('order_paid', { value: 1200000, currency: 'IRR' }, { userId, eventId: order.shahinEventId });
```

`eventId` must be a UUIDv7 in the 8-4-4-4-12 form, in either case; it is sent lower-cased. The nil
UUID, other versions, braces and `urn:uuid:` prefixes drop the call [`invalid_event_id`]. Generate it
once, when the operation is created (with any UUIDv7 library), store it with the operation, and pass
the stored id on every send. Where an exact count matters, such as revenue, keep your own sent-flag
as well.

`crypto.randomUUID()` makes a version 4 UUID, which is refused. The SDK exports no generator: use a
UUIDv7 library, or your database's UUIDv7 function, when you create the row.

### What a call returns

```ts
type CallResult = { accepted: true } | { accepted: false; error: ShahinDropError };
```

`accepted: true` means the event passed every check and is buffered; it does not mean it was
delivered (a flush reports that, see [delivery](delivery.md)). `accepted: false` means it was dropped
now, for a reason in your call: `error.code` is the rule (a `DropCode`), `error.verb` the method, and
`error.message` names the rule, never your values. The drop is also counted in
`stats().droppedCalls` and logged. A call never throws, so it is safe on your request path without a
`try`.

A drop is a bug in the call, not a network problem: retrying the same call drops it again. Log it
with your own context and go on (see [handling a dropped call](#handling-a-dropped-call)). Calls after
`close()` return `closed`, and calls beyond `maxBufferedCalls` during an outage return `buffer_full`.

## Use cases

Each snippet is a function from the [events example](../examples/events.ts), which this
repository's tests run.

### Signup funnel

A visitor opens the signup form before they have an account, so the first event carries only the
device id. Once the account exists, every call carries the new user id too, and `identify` sets the
first traits of the profile:

<!-- example: events#signup -->
```ts
/** Step 1: an anonymous visitor opens the signup form. There is no user id yet. */
export function signupStarted(shahin: Shahin, visitor: Visitor, source: string): CallResult {
  return shahin.track('signup_started', { source }, {
    deviceId: visitor.deviceId,
    clientIp: visitor.ip,
    clientUserAgent: visitor.userAgent,
  });
}

/** Step 2: the account exists. From here on, pass the new user id, and the device id while you have it. */
export function accountCreated(shahin: Shahin, visitor: Visitor, userId: string, plan: string): CallResult {
  const envelope = { deviceId: visitor.deviceId, userId, clientIp: visitor.ip, clientUserAgent: visitor.userAgent };
  shahin.identify(userId, { plan }, { deviceId: visitor.deviceId, ops: { setOnce: { signup_plan: plan } } });
  return shahin.track('account_created', { plan, method: 'email' }, envelope);
}
```

`signup_started` and `account_created` are the two steps of a funnel. Keep the names fixed and put
the variations (`source`, `plan`, `method`) in props.

### Order paid with revenue

Track the payment where it is confirmed: in your payment provider's webhook, not in the browser.
The order's `shahinEventId` is a UUIDv7 stored with the order, so a webhook delivered twice counts
once:

<!-- example: events#order -->
```ts
export function orderPaid(shahin: Shahin, order: Order): CallResult {
  return shahin.track(
    'order_paid',
    {
      value: order.total, // becomes the event's revenue amount
      currency: order.currency, // and its currency
      order_id: order.id,
      items: order.items,
      coupon: order.coupon, // undefined is left out, as JSON.stringify leaves it out
    },
    {
      userId: order.userId,
      groups: { company: order.companyId },
      eventId: order.shahinEventId, // a webhook delivered twice is counted once
    },
  );
}
```

The request carries `en[].v` = the total and `en[].cur` = the currency; `order_id`, `items` and
`coupon` (when set) are the props.

### Background job completion

A job has no incoming request, so there is no IP address or User-Agent to pass. Name the user the
job ran for, and the workspace it ran in:

<!-- example: events#job -->
```ts
/** A background job finished. There is no incoming request: no IP, no User-Agent. */
export function exportFinished(shahin: Shahin, job: ExportJob): CallResult {
  return shahin.track(
    job.ok ? 'export_completed' : 'export_failed',
    { format: job.format, rows: job.rows, duration_ms: job.finishedAt - job.startedAt },
    {
      userId: job.userId,
      groups: { workspace: job.workspaceId },
      eventId: job.shahinEventId,
      time: job.finishedAt, // when it happened; reports still count it when Shahin receives it
    },
  );
}
```

A long-lived worker relies on the automatic flush and closes the client on shutdown; see the
[worker example](../examples/worker.ts) and [production](production.md).

### Server-side page and API usage

Track usage your server sees and the browser script cannot: calls to your public API, or pages
rendered for clients that run no script. Take the end user's IP and User-Agent from the request
(behind a proxy, from your trusted proxy's header: see [identity](identity.md#client-ip-and-user-agent)):

<!-- example: events#api -->
```ts
/** One event per public API call, with the caller's identity from the request. */
export function apiCalled(shahin: Shahin, req: IncomingMessage, userId: string, route: string, status: number): CallResult {
  return shahin.track(
    'api_called',
    { route, method: req.method, status },
    { userId, clientIp: req.socket.remoteAddress, clientUserAgent: req.headers['user-agent'] },
  );
}

/** A page your server renders, for visitors without the browser script (a server-rendered export, for example). */
export function pageRendered(shahin: Shahin, req: IncomingMessage, visitor: Visitor, path: string): CallResult {
  return shahin.track(
    'page_rendered',
    { path, referrer: req.headers.referer },
    { deviceId: visitor.deviceId, clientIp: visitor.ip, clientUserAgent: visitor.userAgent },
  );
}
```

These are named events like any other: `page_rendered` is not a page view of the browser script.
Use the route template (`/v1/orders/:id`), not the raw path, so a report has one row per route
rather than one per order.

### Replaying events after an outage

When your own queue held events while it could not send (your process was down, or your queue was
paused), replay them with the time each happened and the id stored when it was queued:

<!-- example: events#late -->
```ts
/** Replays your own queue after an outage. Each event keeps its time and its id. */
export function replay(shahin: Shahin, queued: readonly QueuedEvent[]): { sent: number; dropped: string[] } {
  const dropped: string[] = [];
  for (const e of queued) {
    const result = shahin.track(e.name, e.props, { userId: e.userId, time: e.at, eventId: e.eventId });
    if (!result.accepted) dropped.push(`${e.eventId}: ${result.error.code}`);
  }
  return { sent: queued.length - dropped.length, dropped };
}
```

Read [time](#time) before you import anything older. Reports count each event on the day Shahin
receives it, and the time is stored only within 30 days, so importing last year's history from
another system puts a year of events on today, for good. The id drops a repeat only within 24
hours: a replay run twice a day apart counts twice. Keep a sent-flag per row. Beyond
`maxBufferedCalls` (10,000 by default) a call returns `buffer_full`: for a large replay, `await
shahin.flush()` every few thousand calls.

### Handling a dropped call

<!-- example: events#result -->
```ts
/** A drop is a bug in the call, never a network problem: log it with your context, and go on. */
export function trackOrLog(shahin: Shahin, name: string, props: object, userId: string): boolean {
  const result = shahin.track(name, props, { userId });
  if (!result.accepted) {
    // error.code says which rule; error.message names the rule broken, never your values.
    console.warn(`analytics: ${name} not tracked (${result.error.code}): ${result.error.message}`);
  }
  return result.accepted;
}
```

The SDK has already logged the drop through your `logger`; this adds your own context. Never let a
dropped analytics call fail the request that made it.

## Reference

| Argument or option | Type | Rule | Dropped with |
|---|---|---|---|
| `name` | string | 1 to 40 characters, `^[a-z][a-z0-9_]*$`, not `shahin_…` | `invalid_name` |
| `props` | object, or `null`/`undefined` | read as `JSON.stringify` reads it; at most 100 keys, 1 KiB per value, 16 KiB in total | `invalid_props`, `props_too_large`, `unencodable` |
| `props.value` | finite number | the revenue amount; anything else is not sent | never |
| `props.currency` | non-blank string | the revenue currency, sent as given | never (a lone surrogate: `unencodable`) |
| `userId` | string | non-blank, at most 256 UTF-8 bytes | `invalid_user_id` |
| `deviceId`, `clientIp`, `clientUserAgent` | string | any string without a lone surrogate; empty is absent | `invalid_envelope` |
| `groups` | object of type to id | at most 5; type `^[a-z0-9_]{1,31}$` after trim and lower-case; id non-blank, at most 256 UTF-8 bytes | `invalid_groups` |
| `eventId` | string | a UUIDv7, 8-4-4-4-12 | `invalid_event_id` |
| `time` | integer epoch ms, or `Date` | a safe integer or a valid `Date` | `invalid_time` |

Every optional argument and option accepts `null` and `undefined` for "not given". The options
object itself must be a plain object [`invalid_envelope`].

## Common mistakes

- **Revenue as a string.** `{ value: '1200000' }` sends no value and logs nothing. Pass a number.
- **Seconds instead of milliseconds** in `time`: the event lands in 1970, the time is ignored and the
  event counts at receive time.
- **An id in the event name** (`order_paid_o981`): every order becomes its own event. Put it in props.
- **`crypto.randomUUID()` as `eventId`**: it is a version 4 UUID and drops the call. Use a UUIDv7.
- **A new `eventId` per attempt**: generate it once with the operation and store it, or a repeat is
  not recognised.
- **Expecting `groupLink` to tag later events**: pass `groups` on each event.
- **Expecting `time` to backdate reports**: it does not; see [time](#time).
- **Sending personal data in props** (an email address, a phone number): props are stored as sent.
  See [data and privacy](data-and-privacy.md).
- **Tracking before you know it happened**: track `order_paid` when the payment is confirmed, not
  when the user clicks "Pay".
