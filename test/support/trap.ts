// Import this first in every test file. A promise rejection or exception that
// nothing handled would otherwise surface as a warning or be attributed to an
// unrelated test; here it fails the file that caused it.
import assert from 'node:assert/strict';
import { after } from 'node:test';

const unhandled: string[] = [];

function describeReason(reason: unknown): string {
  return reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
}

process.on('unhandledRejection', (reason) => {
  unhandled.push(`unhandledRejection: ${describeReason(reason)}`);
});
process.on('uncaughtException', (error) => {
  unhandled.push(`uncaughtException: ${describeReason(error)}`);
});

// node --test waits for every file's process to exit, so a handle a test left
// open (a ref'd interval, a socket) would hang the whole run with every test
// passed. Once the file's tests are done, it gets a grace period to exit on its
// own; the timer is unref'd, so it fires only if something else holds the
// process, and then names what does and fails the file.
const EXIT_GRACE_MS = 10_000;

after(() => {
  setTimeout(() => {
    const held = (process as unknown as { getActiveResourcesInfo: () => string[] }).getActiveResourcesInfo();
    process.stderr.write(`still alive ${String(EXIT_GRACE_MS)} ms after the last test, held by: ${held.join(', ')}\n`);
    process.exit(1);
  }, EXIT_GRACE_MS).unref();
  assert.deepEqual(unhandled, [], 'unhandled rejections or exceptions were recorded');
});
