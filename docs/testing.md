# Testing

You can test code that uses the SDK in two ways. You can switch the client off with `disabled` and
keep the same code path. Or you can point it at a local HTTP server and assert on what arrives.

## `disabled`: the same code path, nothing sent

```js
const shahin = new Shahin({
  collectorUrl: 'https://collector.example.com/',
  apiKey: 'AbCdEfGhIjKl',
  privateKey: 'test-key',
  disabled: process.env.SHAHIN_DISABLED === '1',
});
```

A disabled client checks every call and returns the usual result: an invalid event name still
returns `{ accepted: false }` with `invalid_name`. It buffers nothing, sends nothing and creates no
timer. `flush()` and `close()` resolve with nothing to report. Use it in unit tests, CI and staging.
The other options must still be valid.

## Assert on what is sent

Run an HTTP server on the loopback interface and use it as the collector. A plain `http://` URL to
`127.0.0.1` or `localhost` is accepted without a warning.

```js
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert');
const { Shahin } = require('@aasaam/shahin-sdk-node');

test('checkout tracks the purchase', async () => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.end('{}');
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const shahin = new Shahin({
    collectorUrl: `http://127.0.0.1:${server.address().port}/`,
    apiKey: 'AbCdEfGhIjKl',
    privateKey: 'test-key',
    flushInterval: 0, // send only on flush() and close(): no timing in the test
    flushAt: 0,
  });

  checkout(shahin); // your code

  const result = await shahin.close();
  server.close();
  assert.equal(result.sent, 1);
  assert.equal(bodies[0].en[0].n, 'purchase');
});
```

A `track` request's body holds its events in `en`, each with its name in `n` and its props in `pr`.
Assert on the facts you own, such as the event name and your props, rather than on whole bodies: a
request also carries generated ids and times.

To test how your code handles failures, answer other statuses. A 422 shows up as a rejected request
in `FlushResult.failures`, and a 503 keeps the request in `FlushResult.pending`. Set
`retryBaseDelay: 0` and `retryMaxDelay: 0` (both, since the cap may not be below the base) so
retries do not slow the test.

See also: [configuration](configuration.md), [delivery](delivery.md).
