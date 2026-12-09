# Getting started

## Install

```sh
npm i @aasaam/shahin-sdk-node
```

Node.js 18 or later. The package has no runtime dependencies and works from CommonJS and ES modules.

## Your keys

From your Shahin project you need:

- the **collector URL**, for example `https://collector.example.com/`;
- the **API key**: public, exactly 12 letters and digits;
- the **private key**: a secret. Load it from the environment, keep it on the server, never log it.

## Create one client

```js
const { Shahin } = require('@aasaam/shahin-sdk-node');

const shahin = new Shahin({
  collectorUrl: process.env.SHAHIN_COLLECTOR_URL,
  apiKey: process.env.SHAHIN_API_KEY,
  privateKey: process.env.SHAHIN_PRIVATE_KEY,
});
```

From an ES module: `import { Shahin } from '@aasaam/shahin-sdk-node';`.

The constructor is the only place the SDK throws: a `ShahinConfigError` whose `field` names the
unusable option. Its message never contains an option's value. Create the client once at startup and
share it.

## Send something

In a request handler (`req` is the incoming `http.IncomingMessage`):

```js
const result = shahin.track('signup_completed', { plan: 'pro' }, {
  userId: 'u-42', // your id for the signed-in user
  clientIp: req.socket.remoteAddress,
  clientUserAgent: req.headers['user-agent'],
});
if (!result.accepted) {
  // Dropped: result.error is a ShahinDropError with a `code` (see troubleshooting).
}
```

The third argument says who the call is about. Every field is optional, and the SDK never fills one
in for you: `clientIp` and `clientUserAgent` are the end user's, from the request, never your
server's. Behind a load balancer, use the address your trusted proxy reports, not a header any
client can set. [Identity](identity.md) covers `deviceId` and anonymous visitors.

A call checks its arguments, buffers them and returns at once; it never throws and never waits for
the network. Requests go out on a flush:

- **automatically**, every `flushInterval` (10 s) while calls are waiting, and as soon as `flushAt`
  (100) calls are buffered;
- when you call `await shahin.flush()`;
- when you call `await shahin.close({ timeoutMs })` at shutdown.

`flush()` and `close()` never reject. They resolve with a [`FlushResult`](delivery.md#outcomes)
saying what was sent and what was not.

## Shut down

In a script or a job, close the SDK before you exit. `close()` sends what is still buffered:

```js
const end = await shahin.close({ timeoutMs: 5000 });
```

In a server, stop taking work first, then close the SDK, then exit (`server` is your `http.Server`):

```js
process.once('SIGTERM', () => {
  setTimeout(() => process.exit(1), 10000).unref(); // last resort, if anything below hangs
  server.close(async () => { // stop taking work; requests in flight finish first
    const end = await shahin.close({ timeoutMs: 5000 });
    // end.pending (requests) and end.buffered (calls) were not delivered.
    process.exit(0); // a SIGTERM handler replaces Node's default exit
  });
});
```

Closing the SDK before your server has finished its requests in flight turns their calls into
`closed` drops. Without the `process.exit`, the handler keeps the process running until it is killed.
[Production](production.md#shutting-down-a-server) has a tested version.

After `close()`, every call returns `{ accepted: false }` with code `closed`. Pass `timeoutMs` (or a
`signal`): without one, `close()` waits until its flush has finished retrying.

## Next

- [Tracking events](tracking.md), [user profiles](profiles.md) and [groups](groups.md)
- [Delivery](delivery.md): retries, ordering, what is lost and how you hear about it
- [Configuration](configuration.md), [production](production.md), [serverless](serverless.md),
  [proxy](proxy.md), [testing](testing.md), [troubleshooting](troubleshooting.md)
