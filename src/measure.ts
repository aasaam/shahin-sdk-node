// The collector measure of wire.md §7: the length of Go json.Marshal over the
// value the collector decodes from the bytes we send. encodeWire's output
// already matches Go's JSON except that <, > and & cost 6 bytes in Go (\u003c)
// against 1 raw: +5 each. U+2028 / U+2029 are escaped by encodeWire, so they
// already count 6; control characters are escaped as Go does. -0 is sent as 0,
// so the collector decodes +0 and counts 1 byte: no extra term.
/** @internal */
export function collectorBytes(json: string): number {
  let extra = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    if (c === 0x3c || c === 0x3e || c === 0x26) extra += 5;
  }
  return Buffer.byteLength(json, 'utf8') + extra;
}
