# Proxy

The SDK never reads `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` or any other environment variable.
Without an `agent` it connects straight to the collector, whatever the environment says. To go
through an HTTP CONNECT proxy, your app passes an agent.

## The recipe

[https-proxy-agent](https://www.npmjs.com/package/https-proxy-agent) is the tested agent:

<!-- example: proxy#proxy -->
```ts
export function createProxiedClient(proxyUrl: string, env: NodeJS.ProcessEnv): Shahin {
  return new Shahin({
    collectorUrl: env['SHAHIN_COLLECTOR_URL'] ?? '',
    apiKey: env['SHAHIN_API_KEY'] ?? '',
    privateKey: env['SHAHIN_PRIVATE_KEY'] ?? '',
    agent: new HttpsProxyAgent(proxyUrl),
  });
}
```

- `proxyUrl` is the proxy itself, for example `http://proxy.example.com:3128`, often read by your
  app from `HTTPS_PROXY`.
- https-proxy-agent 9 is an ES module and needs Node 20 or later. From CommonJS, or on Node 18, use
  https-proxy-agent 7: `const { HttpsProxyAgent } = require('https-proxy-agent')`, used the same way.
- This exact recipe is tested against the packed package through a real CONNECT proxy: with
  https-proxy-agent 7 on Node 18 and 26, and with 9 on Node 26.

## A collector with a private CA

If your collector's certificate comes from a private CA, give Node the CA through the environment:

```sh
NODE_EXTRA_CA_CERTS=/etc/ssl/private-ca.pem node server.js
```

Do not pass the CA to the proxy agent as an option: with https-proxy-agent 7 and 9, a `ca` given to
the agent does not reach the TLS connection to the collector inside the tunnel, and every request
fails certificate verification.

## A mismatched agent

An agent whose scheme contradicts `collectorUrl`, such as `new http.Agent()` with an `https://`
collector, is refused at construction with a `ShahinConfigError` (field `agent`): Node would fail
every request with it. Proxy agents are not affected by this check.

## Connection reuse

Without an agent, the client keeps up to `maxInFlight` (4) keep-alive connections to the collector,
one per request in progress. With your own agent, its settings apply: allow it at least
`maxInFlight` sockets per host, or requests queue in it. `close()` never destroys an agent you
passed.
