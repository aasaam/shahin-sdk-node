# Examples

Small, complete programs for the common hosts. Each is TypeScript, imports the SDK by its package
name, and is run by this repository's test suite against a recording transport, so the code shown in
the docs is the code that runs.

| File | Shows | Read with |
|---|---|---|
| [`express.ts`](express.ts) | A web route that tracks a purchase with the caller's identity, and a graceful shutdown: stop taking requests, close the SDK, exit. Uses `node:http`; the route plugs into Express unchanged. | [identity](../docs/identity.md), [production](../docs/production.md#shutting-down-a-server) |
| [`lambda.ts`](lambda.ts) | A serverless handler that awaits a bounded `flush()` before it returns. | [serverless](../docs/serverless.md) |
| [`worker.ts`](worker.ts) | A long-lived queue worker: `identify`, `groupLink` and `track` per job, `onFlush` counting lost calls, `close()` on `SIGTERM`. | [profiles](../docs/profiles.md), [groups](../docs/groups.md), [delivery](../docs/delivery.md) |
| [`events.ts`](events.ts) | Events: a signup funnel, an order paid with revenue and its own `eventId`, a background job, API and server-rendered page usage, replaying a queue after an outage, and handling a dropped call. | [tracking events](../docs/tracking.md) |
| [`profiles.ts`](profiles.ts) | User profiles: traits at sign-in, `setOnce`, counters with `add`, lists with `union`, `remove` and `append`, `unset`, and hiding a closed account's profile. | [user profiles](../docs/profiles.md) |
| [`groups.ts`](groups.ts) | A B2B SaaS end to end: a workspace profile, members joining and leaving, a plan change with seats, events per workspace and company, and deleting a workspace. | [groups](../docs/groups.md) |
| [`proxy.mts`](proxy.mts) | Sending through an HTTP CONNECT proxy from an ES module, with `https-proxy-agent`. Needs Node.js 20 or later. | [proxy](../docs/proxy.md) |

## Running them

From a clone of this repository:

```sh
npm ci          # dev tools only; the SDK has no runtime dependencies
npm run build   # compiles the SDK to dist/ and the examples to build/examples/
```

Each example reads the collector URL and keys from the environment:

```sh
export SHAHIN_COLLECTOR_URL=https://collector.example.com/
export SHAHIN_API_KEY=AbCdEfGhIjKl
export SHAHIN_PRIVATE_KEY=...        # your project's private key

node build/examples/express.js       # listens on port 3000; POST to it, then send SIGTERM
node build/examples/worker.js        # one job per second; send SIGTERM to stop
```

`lambda.ts` exports `handler` for your function runtime, and `proxy.mts` exports
`createProxiedClient(proxyUrl, env)` and `main(env)`, which reads `HTTPS_PROXY`. Import them from
your own code.

Inside this repository the package name resolves to the local build. In your own project, install
the SDK (`npm i @aasaam/shahin-sdk-node`) and copy the file.
