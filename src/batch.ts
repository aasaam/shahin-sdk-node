// Request building (wire.md 1-4, 8, verbs.md flush). Turns buffered, already
// validated calls into frozen wire requests in call order. Bodies are spliced
// from JSON text fragments produced earlier (prJson, trJson, opJson) and from
// encodeWire output for scalars: no fragment is ever decoded or re-encoded, and
// the sent bytes are measured exactly (the pieces of one body are summed, then
// the body is assembled once).

import { encodeWire } from './encode';

/** @internal */
/**
 * The request-level envelope after validation. Empty strings are already
 * normalised to absent by the caller. `userId` and `groups` are used by `track`
 * only: a state verb carries its own `u` and `g` on the call, so its builder
 * never reads them from here.
 */
export interface CallEnvelope {
  /** Sent as `cid_std`. */
  readonly deviceId?: string;
  /** Sent as `u` by `track` only. */
  readonly userId?: string;
  /** Normalised group map, sent as `g` by `track` only. */
  readonly groups?: GroupMap;
  /** `ar.c_ip`, omitted when absent. */
  readonly clientIp?: string;
  /** `ar.c_ua`, omitted when absent. */
  readonly clientUserAgent?: string;
}

type GroupMap = Readonly<Record<string, string>>;

/** Fields every state verb carries. `u` and `g` below are exactly what the wire carries. */
interface StateBase {
  readonly id: string;
  readonly ts: number;
  readonly env: CallEnvelope;
}

/** @internal */
export interface TrackCall {
  readonly kind: 'track';
  readonly n: string;
  readonly prJson: string;
  readonly v?: number;
  readonly cur?: string;
  readonly id: string;
  readonly sq: number;
  readonly ts: number;
  readonly env: CallEnvelope;
}

/** @internal */
/** An `identify` call: `u` required, `tr`/`op` only when given. The client never sets `g`: identify sends no groups. */
export interface IdentifyCall extends StateBase {
  readonly kind: 'identify';
  readonly u: string;
  readonly g?: GroupMap;
  readonly trJson?: string;
  readonly opJson?: string;
}

/** @internal */
/** A `groupIdentify` call: `g` is the single target; `u` only when the envelope has a user. */
export interface GroupIdentifyCall extends StateBase {
  readonly kind: 'group_identify';
  readonly g: GroupMap;
  readonly u?: string;
  readonly trJson?: string;
  readonly opJson?: string;
}

/** @internal */
/** A `groupLink` or `groupUnlink` call: `u` and the single-entry `g` are both required; no `tr`/`op`. */
export interface GroupMembershipCall extends StateBase {
  readonly kind: 'group_link' | 'group_unlink';
  readonly u: string;
  readonly g: GroupMap;
}

/** @internal */
/** A `deleteUserProfile` call: `u` only, no `g`, `tr` or `op`. */
export interface UserDeleteCall extends StateBase {
  readonly kind: 'user_delete';
  readonly u: string;
}

/** @internal */
/** A `deleteGroupProfile` call: `g` only, no `u`, `tr` or `op`. */
export interface GroupDeleteCall extends StateBase {
  readonly kind: 'group_delete';
  readonly g: GroupMap;
}

/** @internal */
export type StateBufferedCall = IdentifyCall | GroupIdentifyCall | GroupMembershipCall | UserDeleteCall | GroupDeleteCall;

/** @internal */
/** One buffered verb call. Only frozen text and scalars: no caller object is held. */
export type BufferedCall = TrackCall | StateBufferedCall;

/** @internal */
/** The public verb name of each call kind: the one mapping, used by every log line that names a verb. */
export const VERB_OF_KIND: Readonly<Record<BufferedCall['kind'], string>> = {
  track: 'track',
  identify: 'identify',
  group_identify: 'groupIdentify',
  group_link: 'groupLink',
  group_unlink: 'groupUnlink',
  user_delete: 'deleteUserProfile',
  group_delete: 'deleteGroupProfile',
};

/** @internal */
/** The public verb name of a buffered call (`VERB_OF_KIND`). */
export function verbOf(call: BufferedCall): string {
  return VERB_OF_KIND[call.kind];
}

/** @internal */
export interface BuildContext {
  collectorUrl: URL;
  apiKey: string;
  signingKey: string;
  nowMs: number;
  maxRequestBytes: number;
}

/** @internal */
export interface WireRequest {
  readonly mode: string;
  readonly url: string;
  /** The exact bytes sent, and re-sent on a retry. Never mutate. */
  readonly body: Buffer;
  readonly callCount: number;
  /**
   * The ordering keys, from the bytes sent: a later
   * request sharing one of them is never attempted while this one is unresolved.
   * Each is the JSON text of `["u", user]`, `["d", device]`, `["g", type, id]`
   * or `["a"]` (anonymous), so keys of different kinds never collide.
   */
  readonly keys: readonly string[];
}

/** @internal */
export interface BuildResult {
  requests: WireRequest[];
  dropped: { call: BufferedCall; code: 'too_large' }[];
}

/** @internal */
/** The collector's cap on events per request. */
export const MAX_EVENTS_PER_REQUEST = 100;

const MODES: Record<BufferedCall['kind'], string> = {
  track: 'e_named',
  identify: 'identify_api',
  group_identify: 'group_identify_api',
  group_link: 'group_link',
  group_unlink: 'group_unlink',
  user_delete: 'user_delete',
  group_delete: 'group_delete',
};

function requestUrl(ctx: BuildContext, mode: string): string {
  const url = new URL(ctx.collectorUrl.href);
  url.hash = '';
  url.search = '';
  url.searchParams.set('i', ctx.apiKey);
  url.searchParams.set('m', mode);
  if (mode === 'e_named') url.searchParams.set('wv', '1');
  return url.href;
}

/** encodeWire for a value that cannot fail by construction; undefined means "treat the call as unbuildable". */
function enc(value: unknown): string | undefined {
  const r = encodeWire(value);
  return r.ok ? r.json : undefined;
}

function field(key: string, value: unknown): string | undefined {
  const json = enc(value);
  return json === undefined ? undefined : `"${key}":${json}`;
}

function hasGroups(g: GroupMap | undefined): g is GroupMap {
  return g !== undefined && Object.keys(g).length > 0;
}

/** `g` as an object with sorted keys (Go json.Marshal order), or undefined when empty (never `{}`). */
function groupsField(g: GroupMap | undefined): string | undefined {
  if (!hasGroups(g)) return undefined;
  const keys = Object.keys(g).sort();
  const parts = keys.map((k) => {
    const key = enc(k);
    const val = enc(g[k]);
    return key === undefined || val === undefined ? undefined : `${key}:${val}`;
  });
  const joined = joinDefined(parts);
  return joined === undefined ? undefined : `"g":{${joined}}`;
}

function arBlock(env: CallEnvelope, ctx: BuildContext, cT: number): string | undefined {
  const parts = [field('i_p', ctx.signingKey)];
  if (env.clientIp !== undefined && env.clientIp !== '') parts.push(field('c_ip', env.clientIp));
  if (env.clientUserAgent !== undefined && env.clientUserAgent !== '') parts.push(field('c_ua', env.clientUserAgent));
  parts.push(field('c_t', cT));
  return parts.every((p) => p !== undefined) ? `"ar":{${parts.join(',')}}` : undefined;
}

function joinDefined(parts: (string | undefined)[]): string | undefined {
  return parts.every((p) => p !== undefined) ? parts.join(',') : undefined;
}

/** Envelope fields of a body up to and including `ar`, as JSON text; equal text means an equal envelope. */
function envelopeText(
  env: CallEnvelope,
  u: string | undefined,
  g: GroupMap | undefined,
  ctx: BuildContext,
  cT: number,
): string | undefined {
  const parts: (string | undefined)[] = [];
  if (env.deviceId !== undefined && env.deviceId !== '') parts.push(field('cid_std', env.deviceId));
  if (u !== undefined && u !== '') parts.push(field('u', u));
  if (hasGroups(g)) parts.push(groupsField(g));
  parts.push(arBlock(env, ctx, cT));
  return joinDefined(parts);
}

function trackEventText(c: TrackCall): string | undefined {
  const parts = [field('n', c.n), `"pr":${c.prJson}`, field('id', c.id), field('sq', c.sq), field('ts', c.ts)];
  if (c.v !== undefined) parts.push(field('v', c.v));
  if (c.cur !== undefined) parts.push(field('cur', c.cur));
  const joined = joinDefined(parts);
  return joined === undefined ? undefined : `{${joined}}`;
}

function stateBodyText(call: StateBufferedCall, ctx: BuildContext, cT: number): string | undefined {
  // Envelope identity is per call and state verbs take u and g from the call itself.
  const head: (string | undefined)[] = [];
  const c: { u?: string; g?: GroupMap; trJson?: string; opJson?: string; id: string; ts: number; env: CallEnvelope } = call;
  if (c.env.deviceId !== undefined && c.env.deviceId !== '') head.push(field('cid_std', c.env.deviceId));
  if (c.u !== undefined && c.u !== '') head.push(field('u', c.u));
  if (hasGroups(c.g)) head.push(groupsField(c.g));
  if (c.trJson !== undefined) head.push(`"tr":${c.trJson}`);
  if (c.opJson !== undefined) head.push(`"op":${c.opJson}`);
  head.push(arBlock(c.env, ctx, cT), field('id', c.id), field('ts', c.ts));
  const joined = joinDefined(head);
  return joined === undefined ? undefined : `{${joined}}`;
}

const present = (v: string | undefined): v is string => v !== undefined && v !== '';
const userKey = (u: string): string => JSON.stringify(['u', u]);
const deviceKey = (d: string): string => JSON.stringify(['d', d]);
const groupKeys = (g: GroupMap | undefined): string[] =>
  g === undefined ? [] : Object.keys(g).sort().map((t) => JSON.stringify(['g', t, g[t]]));
const ANONYMOUS_KEY = JSON.stringify(['a']);

/** A track request's key: its user, else its device, else the one anonymous key. */
function trackKeys(env: CallEnvelope): string[] {
  if (present(env.userId)) return [userKey(env.userId)];
  if (present(env.deviceId)) return [deviceKey(env.deviceId)];
  return [ANONYMOUS_KEY];
}

/** A state verb's keys: identify its user and device, group verbs their group (and user), a user delete its user only. */
function stateKeys(call: StateBufferedCall): string[] {
  switch (call.kind) {
    case 'identify':
      return present(call.env.deviceId) ? [userKey(call.u), deviceKey(call.env.deviceId)] : [userKey(call.u)];
    case 'group_identify':
    case 'group_delete':
      return groupKeys(call.g);
    case 'group_link':
    case 'group_unlink':
      return [userKey(call.u), ...groupKeys(call.g)];
    case 'user_delete':
      return [userKey(call.u)];
  }
}

function freezeRequest(mode: string, url: string, text: string, callCount: number, keys: readonly string[]): WireRequest {
  return Object.freeze({ mode, url, body: Buffer.from(text, 'utf8'), callCount, keys: Object.freeze(keys) });
}

/** @internal */
/**
 * Builds the requests of one flush in call order. `c_t` is read once from
 * `ctx.nowMs` (epoch seconds). A call that cannot fit `maxRequestBytes` alone
 * goes to `dropped` (its id and sq stay consumed); a dropped track leaves the
 * open request open, a dropped state verb still ends the track run so request
 * order stays the call order. Two builds of the same calls and ctx are
 * byte-identical.
 */
export function buildRequests(calls: readonly BufferedCall[], ctx: BuildContext): BuildResult {
  const requests: WireRequest[] = [];
  const dropped: BuildResult['dropped'] = [];
  const cT = Math.floor(ctx.nowMs / 1000);
  const trackUrl = requestUrl(ctx, MODES.track);

  // The open track request: envelope text, event texts, running exact byte total.
  let open: { prefix: string; events: string[]; bytes: number; keys: string[] } | undefined;
  const close = (): void => {
    if (open === undefined) return;
    requests.push(freezeRequest(MODES.track, trackUrl, `${open.prefix}${open.events.join(',')}]}`, open.events.length, open.keys));
    open = undefined;
  };

  for (const call of calls) {
    if (call.kind === 'track') {
      const envText = envelopeText(call.env, call.env.userId, call.env.groups, ctx, cT);
      const eventText = trackEventText(call);
      if (envText === undefined || eventText === undefined) {
        dropped.push({ call, code: 'too_large' });
        continue;
      }
      const prefix = `{${envText},"en":[`;
      const prefixBytes = Buffer.byteLength(prefix, 'utf8');
      const eventBytes = Buffer.byteLength(eventText, 'utf8');
      // `]}` closes the body.
      if (prefixBytes + eventBytes + 2 > ctx.maxRequestBytes) {
        dropped.push({ call, code: 'too_large' });
        continue;
      }
      if (open !== undefined) {
        const fits =
          open.prefix === prefix &&
          open.events.length < MAX_EVENTS_PER_REQUEST &&
          open.bytes + 1 + eventBytes <= ctx.maxRequestBytes;
        if (fits) {
          open.events.push(eventText);
          open.bytes += 1 + eventBytes;
          continue;
        }
        close();
      }
      // An equal prefix means an equal envelope, so the first call's keys are every call's.
      open = { prefix, events: [eventText], bytes: prefixBytes + eventBytes + 2, keys: trackKeys(call.env) };
      continue;
    }

    close();
    const text = stateBodyText(call, ctx, cT);
    if (text === undefined || Buffer.byteLength(text, 'utf8') > ctx.maxRequestBytes) {
      dropped.push({ call, code: 'too_large' });
      continue;
    }
    const mode = MODES[call.kind];
    requests.push(freezeRequest(mode, requestUrl(ctx, mode), text, 1, stateKeys(call)));
  }
  close();
  return { requests, dropped };
}
