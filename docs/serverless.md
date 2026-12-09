# Serverless

AWS Lambda, Google Cloud Functions and similar platforms freeze the process once your handler
returns. A frozen process runs no timers, so the automatic flush cannot send between invocations,
and the platform may discard the process at any time. The automatic flush helps long-lived
processes only.

**Before the handler returns, `await shahin.flush({ timeoutMs })`** (or `await shahin.close(...)`
if the process ends with this invocation):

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

- **Create the client once per container**, outside the handler or on first use, and reuse it. Its
  connection is kept alive between invocations.
- **Bound every flush with `timeoutMs`**, below your function's timeout. At the deadline the flush
  resolves: what it did not finish stays pending or buffered, an attempt it cut short counts toward
  nothing, and the client stays open for the next invocation.
- **Without a deadline, a flush can take far longer than a function timeout.** A request that keeps
  failing takes up to `retryMaxAttempts` × (`requestTimeout` + `retryMaxDelay`) of a flush, plus
  the time of the requests sent before it. The flush that abandons a request (its 10th attempt in
  all) then goes on to the next request, which gets its own `retryMaxAttempts`. With the defaults,
  that flush makes 6 attempts (the 2 left of the old request, then 4), up to 6 × (10 s + 5 s) =
  90 s, against a Lambda default timeout of 3 s. Measured against a collector that never answers,
  the first two flushes took 40.3 and 40.5 s (4 attempts of 10 s each) and the third 60.7 s (6
  attempts); a `Retry-After` wait before an attempt adds up to `retryMaxDelay` to each. Smaller
  retry options make each flush shorter, and the deadline bounds the rest:

<!-- example: lambda#options -->
```ts
/**
 * Sized for a function timeout of a few seconds: a request that keeps failing
 * takes at most retryMaxAttempts × (requestTimeout + retryMaxDelay)
 * = 2 × (1000 + 200) ms = 2.4 s of a flush, then stays pending for the next
 * invocation. The flush that abandons it (its 10th attempt in all) goes on to
 * the next request, so that one flush can take twice as long.
 */
export const LAMBDA_OPTIONS = { requestTimeout: 1000, retryMaxAttempts: 2, retryBaseDelay: 100, retryMaxDelay: 200 };

/** The most a handler waits for its flush, whatever the network does: keep it below the function timeout. */
export const FLUSH_TIMEOUT_MS = 2500;
```

Measured against a collector that never answers, one call per invocation, with `LAMBDA_OPTIONS`
and no deadline: each flush took 2.0 to 2.1 s, and every fifth took 4.1 s, the one in which the
oldest request reached 10 attempts and the next request got its own two. With
`flush({ timeoutMs: 2500 })` that fifth flush resolved at 2.5 s, the others were unchanged.

- **What stays pending** is kept in memory, in order, and the next `flush()` in the same container
  sends it first. If the platform discards the container, it is lost; `FlushResult.pending` (requests)
  and `buffered` (calls) tell you it was not sent yet.
- **Do not `close()` a client you will reuse**: after `close()`, every call returns `closed`.
