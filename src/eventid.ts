// UUIDv7 event ids, byte-exact per spec/event-id.md.

const TWO48 = 2 ** 48;

/** The two lower-case hex digits of every byte value. */
const HEX_BYTE: readonly string[] = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, '0'));

function hex(b: number | undefined): string {
  return HEX_BYTE[b ?? 0] ?? '00';
}

/** @internal */
/**
 * Builds the id from the injected clock and ten random bytes. `random(10)` is
 * called exactly once; the clock and `crypto` are never read here.
 *
 * `nowMs` must fit in 48 bits (the spec's input rule). The spec defines no
 * handling for a value outside that range, so none is invented: it is not
 * clamped and nothing throws; the 48-bit field takes `nowMs` modulo 2^48 and a
 * fraction is floored. Callers validate time before an id is drawn.
 */
export function newEventId(nowMs: number, random: (n: number) => Uint8Array): string {
  const r = random(10);
  const b = new Array<number>(16).fill(0);
  // Arithmetic, not bit operations: 32-bit shifts would truncate a 48-bit value.
  let t = Math.floor(nowMs) % TWO48;
  if (t < 0) t += TWO48;
  for (let i = 5; i >= 0; i--) {
    b[i] = t % 256;
    t = Math.floor(t / 256);
  }
  const r0 = r[0] ?? 0;
  const r2 = r[2] ?? 0;
  b[6] = 0x70 | (r0 & 0x0f);
  b[7] = r[1] ?? 0;
  b[8] = 0x80 | (r2 & 0x3f);
  for (let i = 3; i < 10; i++) b[i + 6] = r[i] ?? 0;
  // One join, so the id is one flat string. Built with `+=`, it would be a chain
  // of concatenation nodes that a buffered call holds on to: about 750 bytes, not 64.
  const parts: string[] = [];
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) parts.push('-');
    parts.push(hex(b[i]));
  }
  return parts.join('');
}

const CALLER_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

/** @internal */
/**
 * The rule for a caller-supplied event id: a UUIDv7 in 8-4-4-4-12 form,
 * either case, sent lower-cased. Never throws, draws nothing.
 */
export function checkCallerEventId(id: unknown): { ok: true; id: string } | { ok: false } {
  if (typeof id !== 'string' || id.length !== 36 || !CALLER_ID.test(id)) return { ok: false };
  return { ok: true, id: id.toLowerCase() };
}
