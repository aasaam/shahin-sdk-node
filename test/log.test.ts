import './support/trap';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createDefaultLogger, guardLogger, LOG_WINDOW_MS, safeCall, throttleLogger } from '../src/log';
import type { Logger } from '../src/log';
import { fakeClock } from './support/fakes';

interface Written {
  level: 'warn' | 'error';
  args: unknown[];
}

/** Replaces console.warn/error for the duration of `fn`; nothing reaches the real console. */
function captureConsole(fn: (written: Written[]) => void): void {
  const written: Written[] = [];
  const warn = console.warn;
  const error = console.error;
  console.warn = (...args: unknown[]) => {
    written.push({ level: 'warn', args });
  };
  console.error = (...args: unknown[]) => {
    written.push({ level: 'error', args });
  };
  try {
    fn(written);
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

test('the default logger writes warn and error through the console, unthrottled', () => {
  captureConsole((written) => {
    const log = createDefaultLogger();
    log.warn('careful', { code: 'a' });
    log.warn('careful', { code: 'a' });
    log.error('broken');
    assert.deepEqual(written, [
      { level: 'warn', args: ['shahin: careful', { code: 'a' }] },
      { level: 'warn', args: ['shahin: careful', { code: 'a' }] },
      { level: 'error', args: ['shahin: broken'] },
    ]);
  });
});

test('the default logger writes the fields of an error line too', () => {
  captureConsole((written) => {
    createDefaultLogger().error('broken', { code: 'b' });
    assert.deepEqual(written, [{ level: 'error', args: ['shahin: broken', { code: 'b' }] }]);
  });
});

test('the default logger has no debug method', () => {
  assert.equal('debug' in createDefaultLogger(), false);
});

interface Seen {
  level: string;
  msg: string;
  fields: Record<string, unknown> | undefined;
}

function spy(): { seen: Seen[]; logger: Logger } {
  const seen: Seen[] = [];
  return {
    seen,
    logger: {
      warn: (msg, fields) => seen.push({ level: 'warn', msg, fields }),
      error: (msg, fields) => seen.push({ level: 'error', msg, fields }),
    },
  };
}

test('a host logger gets 1 line for 100 identical drops inside the window', () => {
  const s = spy();
  const log = throttleLogger(s.logger, fakeClock(0).now);
  for (let i = 0; i < 100; i++) log.warn('dropped', { code: 'invalid_name' });
  assert.equal(s.seen.length, 1);
});

test('after the window the next line carries the suppressed count, which then resets', () => {
  const s = spy();
  const clock = fakeClock(1000);
  const log = throttleLogger(s.logger, clock.now);
  log.warn('dropped', { code: 'c' });
  clock.advance(1);
  log.warn('dropped', { code: 'c' });
  clock.advance(LOG_WINDOW_MS - 3);
  log.warn('dropped', { code: 'c' });
  assert.equal(s.seen.length, 1);
  clock.advance(2);
  log.warn('dropped', { code: 'c' });
  assert.deepEqual(s.seen[1]?.fields, { code: 'c', suppressed: 2 });
  clock.advance(LOG_WINDOW_MS);
  log.warn('dropped', { code: 'c' });
  assert.deepEqual(s.seen[2]?.fields, { code: 'c' });
});

test('a clock that steps back reopens the window instead of silencing the key', () => {
  const s = spy();
  const clock = fakeClock(100_000);
  const log = throttleLogger(s.logger, clock.now);
  log.warn('dropped', { code: 'c' });
  log.warn('dropped', { code: 'c' });
  clock.advance(-60_000); // an NTP step back: now < window start
  log.warn('dropped', { code: 'c' });
  assert.equal(s.seen.length, 2, 'the line after the step back prints');
  assert.deepEqual(s.seen[1]?.fields, { code: 'c', suppressed: 1 });
  log.warn('dropped', { code: 'c' });
  assert.equal(s.seen.length, 2, 'and the new window throttles again');
});

test('codes are throttled independently; warn and error share a window per code', () => {
  const s = spy();
  const log = throttleLogger(s.logger, fakeClock(0).now);
  log.warn('x', { code: 'one' });
  log.warn('x', { code: 'two' });
  log.error('x', { code: 'one' });
  assert.equal(s.seen.length, 2);
});

test('delivery failures are throttled per code, status class and mode', () => {
  const s = spy();
  const log = throttleLogger(s.logger, fakeClock(0).now);
  log.warn('x', { code: 'request_rejected', statusClass: '4xx', mode: 'e_named', status: 401 });
  log.warn('x', { code: 'request_rejected', statusClass: '4xx', mode: 'e_named', status: 403 }); // same key: suppressed
  log.warn('x', { code: 'request_rejected', statusClass: '5xx', mode: 'e_named', status: 500 }); // a 500 after a 401 still prints
  log.warn('x', { code: 'request_rejected', statusClass: '4xx', mode: 'identify_api', status: 401 }); // another mode prints
  log.warn('x', { code: 'request_abandoned', statusClass: '4xx', mode: 'e_named' }); // another code prints
  log.warn('x', { code: 'request_rejected', mode: 'e_named' }); // no class is its own key
  assert.deepEqual(
    s.seen.map((l) => l.fields?.['status'] ?? l.fields?.['code']),
    [401, 500, 401, 'request_abandoned', 'request_rejected'],
  );
});

test('only string statusClass and mode extend the key; a drop line keys on its code alone', () => {
  const s = spy();
  const log = throttleLogger(s.logger, fakeClock(0).now);
  log.warn('x', { code: 'invalid_name', verb: 'track' });
  log.warn('x', { code: 'invalid_name', verb: 'identify' });
  log.warn('x', { code: 'c', mode: 7 });
  log.warn('x', { code: 'c', mode: 8 });
  assert.equal(s.seen.length, 2);
});

test('a line without a code is limited by its message', () => {
  const s = spy();
  const log = throttleLogger(s.logger, fakeClock(0).now);
  log.warn('same');
  log.warn('same');
  log.warn('other');
  assert.equal(s.seen.length, 2);
});

test('debug is passed through unthrottled, and absent when the host has none', () => {
  const calls: string[] = [];
  const log = throttleLogger({ warn: () => undefined, error: () => undefined, debug: (m) => calls.push(m) }, fakeClock(0).now);
  log.debug?.('a');
  log.debug?.('a');
  assert.deepEqual(calls, ['a', 'a']);
  assert.equal('debug' in throttleLogger(spy().logger, fakeClock(0).now), false);
});

test('guardLogger swallows a logger that throws', () => {
  const boom = (): never => {
    throw new Error('logger down');
  };
  const guarded = guardLogger({ warn: boom, error: boom, debug: boom });
  assert.doesNotThrow(() => {
    guarded.warn('a');
    guarded.error('b');
    guarded.debug?.('c');
  });
});

test('guardLogger keeps debug absent when the host has none, and passes calls through', () => {
  const seen: unknown[][] = [];
  const inner: Logger = {
    warn: (m, f) => seen.push(['warn', m, f]),
    error: (m, f) => seen.push(['error', m, f]),
  };
  const guarded = guardLogger(inner);
  assert.equal('debug' in guarded, false);
  guarded.warn('w', { a: 1 });
  guarded.error('e');
  assert.deepEqual(seen, [
    ['warn', 'w', { a: 1 }],
    ['error', 'e', undefined],
  ]);
});

test('safeCall runs the callback and reports nothing when it succeeds', () => {
  const lines: string[] = [];
  let ran = false;
  safeCall(
    () => {
      ran = true;
    },
    { warn: (m) => lines.push(m), error: (m) => lines.push(m) },
  );
  assert.equal(ran, true);
  assert.deepEqual(lines, []);
});

test('safeCall swallows what the callback throws and logs one error line', () => {
  const lines: { msg: string; fields: Record<string, unknown> | undefined }[] = [];
  safeCall(
    () => {
      throw new Error('hook failed');
    },
    { warn: () => undefined, error: (msg, fields) => lines.push({ msg, fields }) },
  );
  assert.deepEqual(lines, [{ msg: 'a callback threw', fields: { error: 'hook failed' } }]);
});

test('safeCall copes with a non-Error throw and with a logger that throws too', () => {
  const lines: Record<string, unknown>[] = [];
  safeCall(
    () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- a host callback can throw anything
      throw 'text';
    },
    {
      warn: () => undefined,
      error: (_m, f) => {
        if (f) lines.push(f);
      },
    },
  );
  assert.deepEqual(lines, [{ error: 'non-Error thrown' }]);
  assert.doesNotThrow(() => {
    safeCall(
      () => {
        throw new Error('x');
      },
      {
        warn: () => undefined,
        error: () => {
          throw new Error('logger down');
        },
      },
    );
  });
});

test('safeCall logs a promise the callback returns that rejects, and never leaves it unhandled', async () => {
  const lines: { msg: string; fields: Record<string, unknown> | undefined }[] = [];
  const log: Logger = { warn: () => undefined, error: (msg, fields) => lines.push({ msg, fields }) };
  safeCall(() => Promise.reject(new Error('async hook failed')), log);
  safeCall(() => Promise.resolve('fine'), log);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(lines, [{ msg: 'a callback threw', fields: { error: 'async hook failed' } }]);
});
