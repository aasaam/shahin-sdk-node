# Data and privacy

This page lists everything the SDK sends to your Shahin collector, where each value comes from, and
what the SDK never collects. Use it when you write your own privacy notice. The SDK sends only what
your code passes to it, plus the few values listed under
[what the SDK generates](#what-the-sdk-generates).

## Where data goes

Every request is an HTTP `POST` of a JSON body to the `collectorUrl` you configure, and nowhere
else. Nothing is sent until a flush (automatic or yours), and nothing at all with `disabled: true`.
Waiting calls are held in memory only, bounded by `maxBufferedCalls`; the SDK writes nothing to disk.

## The request

**URL query**

| Parameter | Value | From |
|---|---|---|
| `i` | your public API key | the `apiKey` option |
| `m` | which verb the request carries (`e_named` for `track`, `identify_api`, `group_link`, ...) | the SDK |
| `wv` | `1`, on `track` requests only | the SDK |

**Headers**

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `Content-Length` | the body size |
| `User-Agent` | `shahin-sdk-node/<version>`: the SDK's own name and version, never the end user's |

Node.js adds its standard connection headers (`Host`, `Connection`). The collector also sees your
server's IP address, as any HTTP server sees its client's.

## The body

Each field is left out when its source is absent: never sent as an empty string, `null` or `{}`.

**Who the call is about** (the [envelope](identity.md))

| Field | Value | From |
|---|---|---|
| `cid_std` | the device id | `deviceId`, exactly as you pass it |
| `u` | the user id | `userId` on `track` and `groupIdentify`; the `userId` argument of `identify`, `groupLink`, `groupUnlink` and `deleteUserProfile` |
| `g` | group type to group id | the `groups` option of `track`; the type and id arguments of the group verbs. Types are trimmed and lower-cased, ids trimmed |
| `ar.c_ip` | the end user's IP address | `clientIp`, exactly as you pass it |
| `ar.c_ua` | the end user's User-Agent | `clientUserAgent`, exactly as you pass it |
| `ar.i_p` | your private key | the `privateKey` option; see [the private key](#the-private-key) |
| `ar.c_t` | when the request was built, in epoch seconds | the SDK's clock |

**What the call says**

| Field | Value | From |
|---|---|---|
| `en` | the events of a `track` request: up to 100, each with the fields below | `track` calls with an equal envelope |
| `en[].n` | the event name | `track`'s first argument |
| `en[].pr` | the event's props | `track`'s second argument, read the way `JSON.stringify` reads it, without `value`, `currency` and keys starting with `shahin_` |
| `en[].v`, `en[].cur` | revenue amount and currency | the `value` (a finite number) and `currency` props |
| `en[].ts` | when the event happened, epoch milliseconds | the `time` option, else the SDK's clock at the `track` call |
| `en[].id` | the event id | the `eventId` option, else generated (below) |
| `en[].sq` | a sequence number | generated (below) |
| `tr` | traits | the `traits` argument of `identify` and `groupIdentify` |
| `op` | trait operators | the `ops` option of `identify` and `groupIdentify` |
| `id`, `ts` | the id and time of a profile or membership change | generated (below), at the call |

Props and traits are sent as you give them, within the limits in [tracking](tracking.md#props) and
[profiles](profiles.md#traits). The SDK does not inspect them for personal
data: a prop named `email` or `ip` is an ordinary prop. Send only what your privacy notice covers.

## What the SDK generates

None of these identifies a person or a device:

- **Event ids**: a UUIDv7 per call, made from the clock and random bytes from `node:crypto`, unless
  you pass your own `eventId` to `track`. A retry resends the same id, so Shahin can drop a repeat.
- **Sequence numbers**: a counter per client, starting at 1 and counting `track` calls. It is not
  stored anywhere and starts again in a new process.
- **Timestamps**: the time of each call and of each request build, from the system clock.

The SDK never generates a device id or a user id, and never fills `clientIp` or `clientUserAgent`
from your server. See [identity](identity.md#why-the-sdk-never-makes-up-ids).

## What the SDK never collects

- Nothing from the host machine: no hostname, operating system, process or environment details.
  The SDK reads no environment variable (your code reads `SHAHIN_PRIVATE_KEY` and passes it in).
- Nothing from the incoming request on its own: no cookie, header, IP address or URL unless your
  code puts it in the envelope, the props or the traits.
- No file: the SDK reads and writes none.

Your server reaching the collector at all is visible to the collector (its IP address and the
SDK's `User-Agent` header, above). Shahin does not use them as the end user's IP or User-Agent.

## The private key

The key proves to Shahin that a request comes from your server, so its data is trusted. It travels
in every request body (`ar.i_p`), which is why the collector URL must be `https://`: over plain
`http://` the key travels in clear, and the client logs `insecure_collector_url` once at
construction (a loopback address such as `127.0.0.1` or `localhost` is exempt, for tests).

Inside your process the key is held in a private field. `util.inspect`, `console.log`,
`JSON.stringify` and `String` on the client print no key; neither do log lines, errors or the
response snippets in a `FlushResult`, where a response that echoes the key is redacted. More:
[production](production.md#the-private-key).

## What the SDK logs

Log lines go to your `logger` (by default the console) and carry a `code`, the verb, counts, limits,
request kinds and status codes, and names: prop keys, group types and the collector's host name. The
SDK puts no prop value, trait value, user or device id, IP address, User-Agent or private key in
them. One exception is yours: when your `onFlush` hook throws, the line `a callback threw` carries
your error's message as thrown. A rejected or abandoned request's `FlushResult` holds at
most 512 bytes of the collector's response, with the key redacted. Every code is listed in
[troubleshooting](troubleshooting.md).

## Deleting a profile

`deleteUserProfile(userId)` and `deleteGroupProfile(type, id)` hide the profile from now on. Past
events stay. See [profiles](profiles.md#deleting-a-profile) and
[groups](groups.md#deleting-a-group-deletegroupprofile).

## Retention

How long Shahin keeps the data, and how it handles erasure requests, is set by the Shahin service and
your agreement with it, not by this SDK. The SDK keeps nothing once a request is sent, rejected or
abandoned.

See also: [identity](identity.md), [tracking events](tracking.md), [production](production.md).
