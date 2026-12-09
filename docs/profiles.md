# User profiles

```ts
shahin.identify(userId: string, traits?: object | null, options?: Omit<ProfileOptions, 'userId'>): CallResult
shahin.deleteUserProfile(userId: string, options?: Omit<Envelope, 'userId'>): CallResult
```

## When to use

Use `identify` for **what is true about a user now**: their plan, their country, whether their email
is verified, how many orders they have placed. A profile is the user's current state; each
`identify` call changes part of it. Call it when that state changes in your system: at sign-up, on a
plan change, after an order, when a setting changes.

Use [`track`](tracking.md) for **what happened** (an order was paid), and [groups](groups.md) for
what is true about a company, workspace or team. Often one change is both: an upgrade is a
`plan_changed` event and a new `plan` trait.

## Concepts

### The profile, and what `identify` sends

A user profile belongs to one user id: your own stable id for the user, a non-blank string of at
most 256 UTF-8 bytes [`invalid_user_id`]. Use your database key, not an email address (see
[identity](identity.md#user-id)).

One `identify` call is one request (`m=identify_api`), carrying `u` (the user id), `tr` (the traits)
and `op` (the trait operators), plus `cid_std` when you pass a `deviceId` in the options. Each call
also carries its own id and the moment of the call, and is sent in call order with the other calls
about the same user (see [order](delivery.md#order)). Shahin applies the profile changes in the order
of those moments, not in the order the requests arrive, as long as the moment falls between 24 hours
before and 60 seconds after Shahin receives the request; outside that window Shahin uses the receive
time. So a server clock off by more than that orders its changes by arrival.

`identify` does not change the user of any other call. Every `track` call names its own `userId`
(see [tracking](tracking.md#who-the-event-is-about-deviceid-and-userid)).

### Traits versus props

Traits describe the user and stay on the profile until you change them; props describe one event and
belong to that event alone. A plan is a trait (`plan: 'pro'`); the plan bought in one order is a
prop of that `order_paid` event.

The two are read differently. Props are read the way `JSON.stringify` reads them, so a class
instance passed as props sends its fields ([tracking](tracking.md#props)). Traits are stricter: they
must be a plain object, below.

### Traits

`traits` means **set**: each trait given replaces the value at its path. Nested objects are dotted
paths: `{ address: { city: 'Tehran' } }` sets `address.city`, and leaves `address.country` as it was.
Keys are sent as given, and checked the way Shahin will check them, so a call Shahin would refuse is
dropped here instead [`invalid_traits`, `invalid_ops`]:

- **`traits` must be a plain object**: an object literal, a parsed JSON object, an interface-typed
  database row, or an object with a `null` prototype. A class instance is refused with
  [`invalid_traits`], and so is an array, a `Map`, a `Set`, a `Date` or a string or number: the
  whole call is dropped, counted and logged. To send a class instance's fields, spread it:
  `identify(id, { ...account })`. `undefined`, `null` and `{}` mean no traits.
- A path is compared after trimming and lower-casing each segment, so `Address . City` and
  `address.city` are the same path. It must not be empty, have an empty segment, start with `$`, or
  exceed 256 bytes.
- No path may be written twice, and none may be a prefix of another: `address` together with
  `address.city` is refused; `addr` with `address` is fine. This holds across `traits` and `ops`.
- At most 100 written paths, 1 KiB per value and 16 KiB in total, across `traits` and `ops`
  together, and at most 1000 leaves. An array is one value.
- A `null` or `{}` leaf is not stored and not counted. It does **not** remove the trait: removal is
  only `unset`.
- A value JSON cannot carry (`NaN`, `Infinity`, a `BigInt`, a cycle) drops the call
  [`invalid_traits`].

### Trait operators

Pass them as `options.ops`, next to the envelope. Each changes a trait relative to what the profile
already holds, so you never read the profile first:

```js
shahin.identify('u-42', { plan: 'pro' }, {
  ops: {
    setOnce: { first_seen: '2026-11-07' }, // set only if it has no value yet
    add: { orders: 1, ltv: 1200000 },      // add a number
    append: { tags: 'vip' },               // append to a list
    union: { cats: ['books', 'toys'] },    // add what the list does not hold yet
    remove: { flags: 'trial' },            // remove from a list
    unset: ['trial_ends_at'],              // remove the trait
  },
});
```

How Shahin applies each one, by what the profile holds at that path before the call:

| Operator | Nothing yet | A number | A string or boolean | A list |
|---|---|---|---|---|
| `traits` (set) `v` | `v` | `v` | `v` | `v` |
| `setOnce` `v` | `v` | unchanged | unchanged | unchanged |
| `add` `n` | `n` | the sum | unchanged | unchanged |
| `append` `xs` | `xs` | `[old, ...xs]` | `[old, ...xs]` | `[...old, ...xs]`, duplicates kept |
| `union` `xs` | `xs` without repeats | as `append`, skipping values already there | (same) | (same) |
| `remove` `xs` | nothing | removed if it is one of `xs` | removed if it is one of `xs` | every element equal to one of `xs` taken out; `[]` stays `[]` |
| `unset` | nothing | removed | removed | removed |

More precisely:

- `unset: ['address']` also removes every trait under it (`address.city`, `address.zip`), by whole
  segments: it leaves `addr.city` alone. A later write to `address.city` brings back only that path.
- `setOnce` after `unset` sets again, because the trait is empty again.
- Values are compared as JSON: `1` and `'1'` are different list elements.
- A list keeps its newest 1000 elements.
- `add` works on floating-point numbers: whole-number sums are exact up to 2^53.

The operands, checked in the call:

- `setOnce` takes values like `traits` (nested objects are dotted paths).
- `add` takes a number.
- `append`, `union` and `remove` take a string, number or boolean, or a non-empty array of them; a
  single value is sent as a one-element array. No `null`, no object, no nested array.
- `unset` takes a non-empty array of paths.
- `ops` itself must be a plain object [`invalid_ops`]; each operator map in it is read as JSON reads
  it. An operator given as `null` or `undefined` means "not given", the same as leaving it out: nothing
  is sent for it. An unknown operator name drops the call [`invalid_ops`].
- One path takes one operator per call: `{ plan: 'pro' }` with `setOnce: { plan: 'free' }` in the same
  call drops it [`invalid_ops`]. Use two calls.

### Retries

A profile request is retried with the same bytes, id included, like any other (see
[delivery](delivery.md)). Shahin applies each change of one call once, however many times its
request arrives, so a retried `add` or `append` is not counted twice. Calling `add` again is a new
call with a new id, and counts again, even when it repeats the same business operation (a webhook
delivered twice, a re-run job): keep your own record of the operations you have applied.

### Deleting a profile

`deleteUserProfile(userId)` hides the user's profile from now on. It is a hide, not an erasure:
nothing is erased, and the user's past events stay and still count. A later `identify` for the same
user id starts a new profile from nothing.

To honour an erasure request under a privacy law, `deleteUserProfile` is not enough on its own: how
Shahin erases stored data is set by the Shahin service and your agreement with it (see
[data and privacy](data-and-privacy.md#retention)). Stop sending the user's id as well.

## Use cases

Each snippet is a function from the [profiles example](../examples/profiles.ts), which this
repository's tests run.

### Sign-in: set the current state, record the first values once

<!-- example: profiles#signin -->
```ts
/** On sign-in or sign-up: set what is true now, and record the first values once. */
export function onSignIn(shahin: Shahin, user: UserRow, deviceId: string | undefined, source: string): CallResult {
  return shahin.identify(
    user.id,
    {
      name: user.name,
      plan: user.plan,
      email_verified: user.emailVerified,
      address: { country: user.country, city: user.city }, // stored as address.country and address.city
    },
    {
      deviceId, // the browser this happened in, when you have it
      ops: { setOnce: { signup_source: source, first_plan: user.plan } },
    },
  );
}
```

Calling it on every sign-in is safe: `traits` set the same values again, and `setOnce` keeps the
first `signup_source` ever recorded.

| | `plan` | `first_plan` | `signup_source` |
|---|---|---|---|
| Before (a new user) | — | — | — |
| After signing up on Free from an ad | `free` | `free` | `ads` |
| After upgrading, then signing in from a newsletter link | `pro` | `free` | `ads` |

### Counters with `add`

<!-- example: profiles#add -->
```ts
/** After each paid order: count orders and sum the amount spent, without reading the profile first. */
export function recordPurchase(shahin: Shahin, userId: string, amount: number, paidAt: Date): CallResult {
  return shahin.identify(userId, { last_order_at: paidAt.toISOString() }, {
    ops: { add: { orders: 1, lifetime_value: amount } },
  });
}

/** A refund takes the amount back: add a negative number. */
export function recordRefund(shahin: Shahin, userId: string, amount: number): CallResult {
  return shahin.identify(userId, null, { ops: { add: { lifetime_value: -amount, refunds: 1 } } });
}
```

| | `orders` | `lifetime_value` | `refunds` |
|---|---|---|---|
| Before | — | — | — |
| `recordPurchase(…, 1200000, …)` | `1` | `1200000` | — |
| `recordPurchase(…, 800000, …)` | `2` | `2000000` | — |
| `recordRefund(…, 800000)` | `2` | `1200000` | `1` |

Send the order's own event too: `add` keeps a running total on the profile, `order_paid` is what
revenue reports count (see [tracking](tracking.md#order-paid-with-revenue)).

### Lists with `union`, `remove` and `append`

<!-- example: profiles#lists -->
```ts
/** Feature flags as a list: union adds a value once, remove takes it out. */
export function enableBeta(shahin: Shahin, userId: string, feature: string): CallResult {
  return shahin.identify(userId, null, { ops: { union: { beta_features: feature } } });
}

export function disableBeta(shahin: Shahin, userId: string, feature: string): CallResult {
  return shahin.identify(userId, null, { ops: { remove: { beta_features: feature } } });
}

/** A history where repeats matter: append keeps every value, duplicates included. */
export function recordSearch(shahin: Shahin, userId: string, category: string): CallResult {
  return shahin.identify(userId, null, { ops: { append: { searched_categories: category } } });
}
```

| Call | `beta_features` after it | `searched_categories` after it |
|---|---|---|
| Before | — | — |
| `enableBeta('ai_reports')`, twice | `['ai_reports']` | — |
| `enableBeta('dark_mode')` | `['ai_reports', 'dark_mode']` | — |
| `disableBeta('ai_reports')` | `['dark_mode']` | — |
| `recordSearch('books')`, twice | `['dark_mode']` | `['books', 'books']` |

Use `union` for a set (each value once), `append` for a history (every occurrence), `remove` to take
values out.

### Removing traits with `unset`

<!-- example: profiles#unset -->
```ts
/** The trial ended: the trial traits stop existing (setting them to null would not remove them). */
export function trialEnded(shahin: Shahin, userId: string): CallResult {
  return shahin.identify(userId, { plan: 'free' }, { ops: { unset: ['trial_ends_at', 'trial_days_left'] } });
}
```

| | `plan` | `trial_ends_at` | `trial_days_left` |
|---|---|---|---|
| Before | `trial` | `2026-12-31` | `3` |
| After | `free` | — | — |

### Closing an account

<!-- example: profiles#erase -->
```ts
/** The user closed the account: hide the profile from now on. Past events stay. */
export function accountClosed(shahin: Shahin, userId: string): CallResult {
  shahin.track('account_closed', null, { userId });
  return shahin.deleteUserProfile(userId);
}
```

The event is sent first, so the closing is on record; then the profile is hidden. The two calls are
about the same user, so they are sent in that order.

## Reference

| Call or option | Rule | Dropped with |
|---|---|---|
| `identify(userId, …)` | `userId` non-blank, at most 256 UTF-8 bytes | `invalid_user_id` |
| `traits` | a plain object, or `null`/`undefined`; the path rules and limits above | `invalid_traits` |
| `options.deviceId`, `clientIp`, `clientUserAgent` | strings, sent with the request; a `userId` written here is ignored (the types refuse it) | `invalid_envelope` |
| `options.ops` | a plain object of `setOnce`, `add`, `append`, `union`, `remove`, `unset` | `invalid_ops` |
| `ops.setOnce` | path to any JSON value | `invalid_ops` |
| `ops.add` | path to a number | `invalid_ops` |
| `ops.append`, `ops.union`, `ops.remove` | path to a scalar or a non-empty array of scalars | `invalid_ops` |
| `ops.unset` | a non-empty array of paths | `invalid_ops` |
| `deleteUserProfile(userId)` | `userId` as above; no traits, no ops | `invalid_user_id` |
| Limits, `traits` and `ops` together | 100 paths, 1 KiB per value, 16 KiB in total, 1000 leaves, 256-byte paths | `invalid_traits`, `invalid_ops` |

## Common mistakes

- **`null` to remove a trait.** `{ trial_ends_at: null }` changes nothing. Use `unset`.
- **A class instance as traits.** `identify(id, account)` with an `Account` instance drops the call.
  Spread it: `{ ...account }`.
- **`$`-prefixed keys** such as `$email`: a path must not start with `$`, and the call is dropped.
- **The same path twice in one call**, in `traits` and in an operator, or a path with one of its
  parents (`address` and `address.city`): the call is dropped. Split it into two calls.
- **Reading the profile to increment it.** Use `add`; it is applied in order on Shahin's side.
- **Repeating `add` for a re-delivered webhook.** Each call counts. Keep your own record.
- **Changing user ids.** The profile belongs to the id you pass, and the id is sent exactly as given
  (spaces included): pass the same form every time.
- **Treating `deleteUserProfile` as erasure.** It hides the profile; past events stay. See
  [deleting a profile](#deleting-a-profile).
