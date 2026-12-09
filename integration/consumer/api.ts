// The whole public API as a strict customer writes it. install.sh copies this
// file to src/use.cts (resolved through the "require" condition) and to
// src/use.mts (the "import" condition), so both type entry points must accept
// the same program. It is only compiled, never run.
import { DEFAULTS, Shahin, ShahinConfigError, ShahinDropError } from '@aasaam/shahin-sdk-node';
import type {
  CallResult,
  CloseOptions,
  DropCode,
  Envelope,
  FlushOptions,
  FlushResult,
  Logger,
  ProfileOptions,
  RequestFailure,
  ShahinOptions,
  Stats,
  TraitOps,
  TrackOptions,
} from '@aasaam/shahin-sdk-node';

const logger: Logger = {
  warn: (msg: string, fields?: Record<string, unknown>): void => void [msg, fields],
  error: (msg: string): void => void msg,
};

const options: ShahinOptions = {
  collectorUrl: 'https://collector.example.com/',
  apiKey: 'AbCdEf123456',
  privateKey: 'from-the-environment',
  logger,
  agent: null,
  onFlush: (result: FlushResult): void => void result.sent,
  disabled: undefined,
  flushInterval: DEFAULTS.flushInterval,
  flushAt: null,
};

export async function useEverything(): Promise<number> {
  let shahin: Shahin;
  try {
    shahin = new Shahin(options);
  } catch (error) {
    if (error instanceof ShahinConfigError) return error.field.length;
    throw error;
  }
  const envelope: Envelope = { deviceId: 'd-1', userId: 'u-42', clientIp: '203.0.113.7', clientUserAgent: 'curl/8' };
  const trackOptions: TrackOptions = { ...envelope, groups: { company: 'acme' }, eventId: null, time: new Date() };
  const tracked: CallResult = shahin.track('order_paid', { value: 1200000, currency: 'IRR' }, trackOptions);
  if (!tracked.accepted) {
    const error: ShahinDropError = tracked.error;
    const code: DropCode = error.code;
    void code;
  }
  // Every operator may be null: a null operator is absent.
  const ops: TraitOps = { setOnce: null, add: { orders: 1 }, append: null, union: undefined, remove: null, unset: null };
  const profile: ProfileOptions = { ...envelope, ops };
  shahin.identify('u-42', { plan: 'pro' }, profile);
  // The README's form: an envelope spread into identify's options (its userId is ignored).
  shahin.identify('u-42', { plan: 'pro' }, { ...envelope, ops: { add: { orders: 1 }, setOnce: { first_seen: '2026-11-07' } } });
  shahin.identify('u-42', undefined, { ops: { unset: ['legacy'] } });
  // Interface-typed rows: no index signature, still accepted as props, traits and operator maps.
  interface OrderRow {
    value: number;
    currency: string;
    plan: string;
  }
  interface AccountRow {
    plan: string;
    seats: number;
  }
  const order: OrderRow = { value: 990, currency: 'IRR', plan: 'pro' };
  const account: AccountRow = { plan: 'pro', seats: 3 };
  shahin.track('order_paid', order);
  shahin.identify('u-42', account, { ops: { setOnce: account } });
  shahin.groupIdentify('company', 'acme', account);
  shahin.groupIdentify('company', 'acme', { name: 'Acme' }, { ops: null });
  shahin.groupLink('u-42', 'company', 'acme', envelope);
  shahin.groupUnlink('u-42', 'company', 'acme');
  shahin.deleteUserProfile('u-42');
  shahin.deleteGroupProfile('company', 'acme', {});
  const stats: Stats = shahin.stats();
  // @ts-expect-error Stats is readonly
  stats.retries = 0;
  const flushAt: number = DEFAULTS.flushAt;
  void flushAt;
  const flushed: FlushResult = await shahin.flush();
  const bounded: FlushOptions = { timeoutMs: 2000, signal: null };
  const partial: FlushResult = await shahin.flush(bounded);
  void partial.pending;
  // @ts-expect-error FlushResult is readonly
  flushed.sent = 0;
  // @ts-expect-error failures is a readonly array
  flushed.failures.push(flushed.failures[0]);
  const failure: RequestFailure | undefined = flushed.failures[0];
  // @ts-expect-error DEFAULTS is frozen
  DEFAULTS.flushAt = 1;
  const close: CloseOptions = { timeoutMs: 5000, signal: AbortSignal.timeout(6000) };
  const end: FlushResult = await shahin.close(close);
  return stats.bufferedCalls + end.pending + (failure?.attempts ?? 0);
}
