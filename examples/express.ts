// A web route that tracks a purchase. Express's `req` and `res` extend
// node:http's IncomingMessage and ServerResponse, so `checkout(shahin)` plugs
// into `app.post('/checkout', checkout(shahin))` unchanged; this file uses
// node:http alone so it runs with no framework installed.
//
// Run (after compiling to JavaScript):
//   SHAHIN_COLLECTOR_URL=... SHAHIN_API_KEY=... SHAHIN_PRIVATE_KEY=... node express.js
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { Shahin } from '@aasaam/shahin-sdk-node';
import type { Envelope } from '@aasaam/shahin-sdk-node';

// #region envelope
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
// #endregion

// #region route
export function checkout(shahin: Shahin) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    // Synchronous and never throws: no I/O on the request path.
    const result = shahin.track(
      'order_paid',
      { value: 1_200_000, currency: 'IRR', plan: 'pro' },
      envelopeFor(req, 'u-42'),
    );
    if (!result.accepted) console.warn(`not tracked: ${result.error.code}`);
    res.statusCode = 204;
    res.end();
  };
}
// #endregion

// #region shutdown
/** What close() leaves for the exit itself, out of the budget. */
const EXIT_MARGIN_MS = 500;

/**
 * Stop taking work, then close the SDK, then exit, all within one budget.
 * Idle keep-alive connections close at once; requests in flight have until
 * `drainMs` to finish (and may still track), then their connections are
 * closed too. close() gets the time left of the budget, so the last-resort
 * exit can never cut it before its own deadline. A SIGTERM handler replaces
 * Node's default exit, so it must exit itself.
 */
export function gracefulShutdown(
  server: Server,
  shahin: Shahin,
  exit: (code: number) => void = (code) => process.exit(code),
  { budgetMs = 10_000, drainMs = 3_000 } = {},
): void {
  const endsAt = Date.now() + budgetMs;
  // Fires only if something below hangs: close() resolves by endsAt - EXIT_MARGIN_MS.
  const lastResort = setTimeout(() => {
    exit(1);
  }, budgetMs);
  lastResort.unref();
  const drain = setTimeout(() => {
    server.closeAllConnections();
  }, drainMs);
  drain.unref();
  // 1. Stop accepting connections; the callback runs once every connection has closed.
  server.close(() => {
    clearTimeout(drain);
    // 2. Send what is left, by the time left of the budget. close() never rejects.
    const timeoutMs = Math.max(0, endsAt - Date.now() - EXIT_MARGIN_MS);
    shahin.close({ timeoutMs }).then(
      (r) => {
        if (r.pending + r.buffered > 0) console.warn('shahin: undelivered at exit', r);
        clearTimeout(lastResort);
        exit(0); // 3. Exit.
      },
      () => {
        clearTimeout(lastResort);
        exit(1);
      },
    );
  });
  server.closeIdleConnections();
}
// #endregion

function main(): void {
  const env = process.env;
  const shahin = new Shahin({
    collectorUrl: env['SHAHIN_COLLECTOR_URL'] ?? '',
    apiKey: env['SHAHIN_API_KEY'] ?? '',
    privateKey: env['SHAHIN_PRIVATE_KEY'] ?? '',
  });
  const server = createServer(checkout(shahin)).listen(3000);
  process.once('SIGTERM', () => {
    gracefulShutdown(server, shahin);
  });
}

if (require.main === module) main();
