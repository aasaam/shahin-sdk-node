// Events: the use cases of the tracking guide, one function each. Every
// function takes the shared client, so one client serves every visitor; none
// of them awaits anything, because a call only validates and buffers.
import type { IncomingMessage } from 'node:http';

import type { CallResult, Shahin } from '@aasaam/shahin-sdk-node';

/** What your server knows about the browser that made a request. */
export interface Visitor {
  /** The device id the Shahin browser script gave this browser, when your page passed it to you. */
  deviceId?: string;
  ip?: string;
  userAgent?: string;
}

// #region signup
/** Step 1: an anonymous visitor opens the signup form. There is no user id yet. */
export function signupStarted(shahin: Shahin, visitor: Visitor, source: string): CallResult {
  return shahin.track('signup_started', { source }, {
    deviceId: visitor.deviceId,
    clientIp: visitor.ip,
    clientUserAgent: visitor.userAgent,
  });
}

/** Step 2: the account exists. From here on, pass the new user id, and the device id while you have it. */
export function accountCreated(shahin: Shahin, visitor: Visitor, userId: string, plan: string): CallResult {
  const envelope = { deviceId: visitor.deviceId, userId, clientIp: visitor.ip, clientUserAgent: visitor.userAgent };
  shahin.identify(userId, { plan }, { deviceId: visitor.deviceId, ops: { setOnce: { signup_plan: plan } } });
  return shahin.track('account_created', { plan, method: 'email' }, envelope);
}
// #endregion

export interface Order {
  id: string;
  userId: string;
  companyId: string;
  /** The amount in the currency's smallest unit you report in. */
  total: number;
  currency: string;
  items: number;
  coupon?: string;
  /** A UUIDv7 created with the order and stored with it (see "Sending an operation once"). */
  shahinEventId: string;
}

// #region order
export function orderPaid(shahin: Shahin, order: Order): CallResult {
  return shahin.track(
    'order_paid',
    {
      value: order.total, // becomes the event's revenue amount
      currency: order.currency, // and its currency
      order_id: order.id,
      items: order.items,
      coupon: order.coupon, // undefined is left out, as JSON.stringify leaves it out
    },
    {
      userId: order.userId,
      groups: { company: order.companyId },
      eventId: order.shahinEventId, // a webhook delivered twice is counted once
    },
  );
}
// #endregion

export interface ExportJob {
  id: string;
  userId: string;
  workspaceId: string;
  format: 'csv' | 'xlsx';
  rows: number;
  startedAt: number;
  finishedAt: number;
  ok: boolean;
  /** A UUIDv7 stored with the job, so a re-run of the job does not count twice. */
  shahinEventId: string;
}

// #region job
/** A background job finished. There is no incoming request: no IP, no User-Agent. */
export function exportFinished(shahin: Shahin, job: ExportJob): CallResult {
  return shahin.track(
    job.ok ? 'export_completed' : 'export_failed',
    { format: job.format, rows: job.rows, duration_ms: job.finishedAt - job.startedAt },
    {
      userId: job.userId,
      groups: { workspace: job.workspaceId },
      eventId: job.shahinEventId,
      time: job.finishedAt, // when it happened; reports still count it when Shahin receives it
    },
  );
}
// #endregion

// #region api
/** One event per public API call, with the caller's identity from the request. */
export function apiCalled(shahin: Shahin, req: IncomingMessage, userId: string, route: string, status: number): CallResult {
  return shahin.track(
    'api_called',
    { route, method: req.method, status },
    { userId, clientIp: req.socket.remoteAddress, clientUserAgent: req.headers['user-agent'] },
  );
}

/** A page your server renders, for visitors without the browser script (a server-rendered export, for example). */
export function pageRendered(shahin: Shahin, req: IncomingMessage, visitor: Visitor, path: string): CallResult {
  return shahin.track(
    'page_rendered',
    { path, referrer: req.headers.referer },
    { deviceId: visitor.deviceId, clientIp: visitor.ip, clientUserAgent: visitor.userAgent },
  );
}
// #endregion

/** One event your own queue held while it could not send, with what you stored when it happened. */
export interface QueuedEvent {
  name: string;
  props: Record<string, string | number | boolean>;
  userId: string;
  /** Epoch milliseconds, when it happened. */
  at: number;
  /** The UUIDv7 stored when it was queued. */
  eventId: string;
}

// #region late
/** Replays your own queue after an outage. Each event keeps its time and its id. */
export function replay(shahin: Shahin, queued: readonly QueuedEvent[]): { sent: number; dropped: string[] } {
  const dropped: string[] = [];
  for (const e of queued) {
    const result = shahin.track(e.name, e.props, { userId: e.userId, time: e.at, eventId: e.eventId });
    if (!result.accepted) dropped.push(`${e.eventId}: ${result.error.code}`);
  }
  return { sent: queued.length - dropped.length, dropped };
}
// #endregion

// #region result
/** A drop is a bug in the call, never a network problem: log it with your context, and go on. */
export function trackOrLog(shahin: Shahin, name: string, props: object, userId: string): boolean {
  const result = shahin.track(name, props, { userId });
  if (!result.accepted) {
    // error.code says which rule; error.message names the rule broken, never your values.
    console.warn(`analytics: ${name} not tracked (${result.error.code}): ${result.error.message}`);
  }
  return result.accepted;
}
// #endregion
