// A serverless handler (AWS Lambda shape). The runtime freezes the process
// between invocations, so no timer can send while it is frozen: the handler
// awaits flush() before it returns, bounded by a deadline. The client is
// created once per container and reused by every invocation.
import { Shahin } from '@aasaam/shahin-sdk-node';

export interface OrderEvent {
  orderId: string;
  userId: string;
  amount: number;
}

let client: Shahin | undefined;

// #region options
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
// #endregion

/** One client per container, created on first use. */
function shahin(): Shahin {
  client ??= new Shahin({
    collectorUrl: process.env['SHAHIN_COLLECTOR_URL'] ?? '',
    apiKey: process.env['SHAHIN_API_KEY'] ?? '',
    privateKey: process.env['SHAHIN_PRIVATE_KEY'] ?? '',
    ...LAMBDA_OPTIONS,
  });
  return client;
}

// #region handler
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
// #endregion

export const handler = makeHandler(shahin);
