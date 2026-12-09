# Identity

The SDK never creates visitor identity. Every call takes an envelope that you fill from the
incoming request: the visitor's device id, your user id, and the end user's IP address and
User-Agent. Filled correctly, a server-side event joins the same visitor's browser events and gets
the right location and device.

## The envelope

| Field | What to pass |
|---|---|
| `deviceId` | The visitor's device id from the Shahin browser script, if your server has it. |
| `userId` | Your id for the signed-in user, if there is one. |
| `clientIp` | The end user's IP address. |
| `clientUserAgent` | The end user's User-Agent header. |

Every field is optional. An empty string, `null` or `undefined` means absent, and an absent field is
left out of the request. Each value must be a string without a lone UTF-16 surrogate; anything else
drops the call with `invalid_envelope` (`invalid_user_id` for a bad `userId`) (see [troubleshooting](troubleshooting.md)). Values are sent exactly as given:
never trimmed, never rewritten, never generated.

One envelope belongs to one call. Nothing carries over from an earlier call, so one client serves
every visitor of your server at once. A small helper that builds the envelope from a request keeps
this in one place:

<!-- example: express#envelope -->
```ts
/**
 * Who the call is about, from the incoming request. Behind a load balancer,
 * use the address your trusted proxy reports, never a header any client can set.
 */
export function envelopeFor(req: IncomingMessage, userId?: string): Envelope {
  return {
    userId,
    clientIp: req.socket.remoteAddress,
    clientUserAgent: req.headers['user-agent'],
  };
}
```

`track` also takes `groups`, `eventId` and `time` next to the envelope fields; see
[tracking events](tracking.md). The profile and membership verbs take the user as their first
argument, so their options carry no `userId` (`groupIdentify` is the exception: a `userId` in its
options is sent with the request).

## Device id

The Shahin browser script gives each browser a device id and keeps it in the browser. When your
server knows that id for the visitor, pass it as `deviceId`: the server-side event then joins the
visitor's browser events.

The SDK reads no cookie, header or environment variable to find it. It does not check or decode
the value either: whatever you pass is sent as given, and Shahin decides whether it is usable.

Without a `deviceId`, the event is still recorded. Shahin attributes it by the IP address and
User-Agent, or by the user id when neither is given, but it cannot join the visitor's browser
history.

## User id

Pass your own stable id for the signed-in user: a non-blank string of at most 256 UTF-8 bytes. A
blank or longer one drops the call with `invalid_user_id`. It is sent exactly as given (spaces
included), so pass the same form every time.

`identify` sets the user's traits, and sends the envelope's `deviceId` with them when you give one;
see [user profiles](profiles.md). Avoid ids that are personal data in themselves, such
as an email address: use your database key.

## Client IP and User-Agent

Shahin derives an event's location from `clientIp` and its browser, operating system and device
from `clientUserAgent`. Pass the **end user's** values, from the incoming request. Left out, those
fields stay empty: Shahin never fills them from your server's own address or from the SDK's
User-Agent.

Behind a reverse proxy or load balancer, `req.socket.remoteAddress` is the proxy's address. Take the
client address from the header your **trusted** proxy sets (for example the last entry it appends to
`X-Forwarded-For`, or your framework's trusted-proxy setting), and never from a header the client
could have set itself.

## Why the SDK never makes up ids

An id invented on the server would never match the visitor's browser history, and a random one per
call would count every event as a new visitor. The browser script owns device ids; your application
owns user ids. The SDK forwards both unchanged.

What the SDK does generate is listed in [data and privacy](data-and-privacy.md#what-the-sdk-generates):
an event id, a sequence number and timestamps, never an identity.

See also: [tracking events](tracking.md), [user profiles](profiles.md), [groups](groups.md),
[production](production.md#the-private-key) for key handling.
