import './support/trap';

import assert from 'node:assert/strict';
import { Agent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

import { DEFAULTS, resolveConfig } from '../src/config';
import type { ShahinOptions } from '../src/config';
import { ShahinConfigError } from '../src/errors';

const KEY = 'sekret-private-key-0123456789';

const base: ShahinOptions = { collectorUrl: 'https://collector.test/', apiKey: '000000000000', privateKey: KEY };

function resolveWith(extra: Record<string, unknown>): ReturnType<typeof resolveConfig> {
  return resolveConfig({ ...base, ...extra });
}

function assertRejects(extra: Record<string, unknown>, field: string): void {
  assert.throws(
    () => resolveWith(extra),
    (e: unknown) => e instanceof ShahinConfigError && e.field === field,
    `${field}=${inspect(extra[field])} should be rejected`,
  );
}

const WRONG_TYPES = ['', '10', {}, [], true, () => 1, NaN, Infinity, -Infinity, 1.5, -1];

describe('integer options', () => {
  const ranges = {
    flushInterval: { min: 0, max: 2 ** 31 - 1 },
    flushAt: { min: 0, max: 100 },
    maxBufferedCalls: { min: 1, max: Number.MAX_SAFE_INTEGER },
    maxRequestBytes: { min: 1, max: 2097152 },
    retryMaxAttempts: { min: 1, max: Number.MAX_SAFE_INTEGER },
    retryBaseDelay: { min: 0, max: 2 ** 31 - 1 },
    retryMaxDelay: { min: 0, max: 2 ** 31 - 1 },
    requestTimeout: { min: 1, max: 2 ** 31 - 1 },
    maxInFlight: { min: 1, max: 16 },
  } as const;

  for (const [field, { min, max }] of Object.entries(ranges)) {
    test(`${field}: rejects wrong types, non-integers and out-of-range values`, () => {
      const bad = [...WRONG_TYPES, min - 1, max + 1, 2 ** 53];
      for (const value of bad) assertRejects({ [field]: value }, field);
    });

    test(`${field}: accepts ${String(min)} and ${String(max)}`, () => {
      // The two delays are tied (the cap may not sit below the base): keep the other one out of the way (base at 0, cap at its maximum).
      const other = field === 'retryBaseDelay' ? { retryMaxDelay: 2 ** 31 - 1 } : field === 'retryMaxDelay' ? { retryBaseDelay: 0 } : {};
      assert.equal(resolveWith({ ...other, [field]: min })[field as keyof typeof ranges], min);
      assert.equal(resolveWith({ ...other, [field]: max })[field as keyof typeof ranges], max);
    });
  }

  test('the lifetime budget is not an option: a type error, ignored at runtime like any unknown key', () => {
    assert.equal('abandonAfterAttempts' in DEFAULTS, false);
    // @ts-expect-error abandonAfterAttempts is not a ShahinOptions field (wire.md §9: the 10 is normative)
    const opts: ShahinOptions = { ...base, abandonAfterAttempts: 1 };
    const cfg = resolveConfig(opts);
    assert.equal('abandonAfterAttempts' in cfg, false);
    assert.equal('abandonAfterAttempts' in cfg.toJSON(), false);
    // Any other unknown key is ignored the same way.
    assert.doesNotThrow(() => resolveWith({ abandonAfterAttempts: 'garbage', notAnOption: 1 }));
  });

  test('retryMaxDelay below retryBaseDelay is rejected as retryMaxDelay; equal is fine', () => {
    assertRejects({ retryBaseDelay: 1000, retryMaxDelay: 999 }, 'retryMaxDelay');
    assertRejects({ retryMaxDelay: DEFAULTS.retryBaseDelay - 1 }, 'retryMaxDelay');
    assertRejects({ retryBaseDelay: DEFAULTS.retryMaxDelay + 1 }, 'retryMaxDelay');
    assertRejects({ retryMaxDelay: 0 }, 'retryMaxDelay');
    const equal = resolveWith({ retryBaseDelay: 700, retryMaxDelay: 700 });
    assert.deepEqual([equal.retryBaseDelay, equal.retryMaxDelay], [700, 700]);
    const off = resolveWith({ retryBaseDelay: 0, retryMaxDelay: 0 });
    assert.deepEqual([off.retryBaseDelay, off.retryMaxDelay], [0, 0]);
  });

  test('0 means "off" only for flushInterval and flushAt', () => {
    const zeroOk = Object.entries(ranges).filter(([, r]) => r.min === 0).map(([f]) => f).sort();
    assert.deepEqual(zeroOk, ['flushAt', 'flushInterval', 'retryBaseDelay', 'retryMaxDelay']);
    for (const field of ['maxBufferedCalls', 'maxRequestBytes', 'retryMaxAttempts', 'requestTimeout', 'maxInFlight']) {
      assertRejects({ [field]: 0 }, field);
    }
  });

  test('maxRequestBytes accepts the 792 bytes the spec fixture uses', () => {
    assert.equal(resolveWith({ maxRequestBytes: 792 }).maxRequestBytes, 792);
  });
});

describe('apiKey', () => {
  for (const apiKey of ['', 'short', '0000000000000', '00000000000_', '0000 0000000', 'ééééééééééé', 12, null, undefined]) {
    test(`rejects ${inspect(apiKey)}`, () => {
      assertRejects({ apiKey }, 'apiKey');
    });
  }
  test('accepts 12 alphanumerics', () => {
    assert.equal(resolveWith({ apiKey: 'aZ09aZ09aZ09' }).apiKey, 'aZ09aZ09aZ09');
  });
});

describe('privateKey', () => {
  for (const privateKey of ['', 0, null, undefined, {}]) {
    test(`rejects ${inspect(privateKey)}`, () => {
      assertRejects({ privateKey }, 'privateKey');
    });
  }
});

describe('collectorUrl', () => {
  const rejected = [
    '',
    'collector.test',
    '/relative',
    '//collector.test/',
    'ftp://collector.test/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://',
    'http:///path',
    'https://collector.test/?x=1',
    'https://collector.test/?',
    'https://collector.test/#frag',
    'https://collector.test/#',
    'https://user@collector.test/',
    'https://user:pass@collector.test/',
    'https://@collector.test/',
    'https://collector.test/a b',
    ' https://collector.test/',
    'https://collector.test:99999/',
    'https:\\\\collector.test\\',
    42,
    null,
    undefined,
  ];
  for (const collectorUrl of rejected) {
    test(`rejects ${inspect(collectorUrl)}`, () => {
      assertRejects({ collectorUrl }, 'collectorUrl');
    });
  }

  for (const collectorUrl of [
    'https://collector.test/',
    'http://collector.test',
    'HTTPS://Collector.Test/',
    'https://collector.test:8443/',
    'http://127.0.0.1:8080/',
    'http://[::1]:8080/',
    'https://collector.test/shahin/',
  ]) {
    test(`accepts ${collectorUrl}`, () => {
      assert.equal(resolveWith({ collectorUrl }).collectorUrl.hostname.length > 0, true);
    });
  }

  test('keeps the path prefix', () => {
    assert.equal(resolveWith({ collectorUrl: 'https://x.example/shahin/' }).collectorUrl.pathname, '/shahin/');
  });

  test('the error message does not echo the URL', () => {
    assert.throws(() => resolveWith({ collectorUrl: 'https://user:hunter2@collector.test/' }), (e: unknown) => {
      return e instanceof Error && !e.message.includes('hunter2');
    });
  });
});

describe('null and undefined mean "use the default" for every optional option', () => {
  const optional = ['agent', 'logger', 'onFlush', 'disabled', ...Object.keys(DEFAULTS)];
  for (const field of optional) {
    test(`${field}: null and undefined resolve like an absent option`, () => {
      const absent = resolveWith({});
      for (const value of [null, undefined]) {
        const cfg = resolveWith({ [field]: value }) as unknown as Record<string, unknown>;
        assert.equal(cfg[field], (absent as unknown as Record<string, unknown>)[field], field);
      }
    });
  }
  test('the required options stay required', () => {
    for (const field of ['collectorUrl', 'apiKey', 'privateKey']) assertRejects({ [field]: null }, field);
  });
});

describe('the constructor throws only ShahinConfigError', () => {
  function assertOptionsError(opts: unknown): void {
    assert.throws(
      () => resolveConfig(opts as ShahinOptions),
      (e: unknown) => e instanceof ShahinConfigError && e.field === 'options' && e.message === 'options: could not be read',
    );
  }
  test('a Proxy whose reads throw', () => {
    assertOptionsError(
      new Proxy({}, {
        get: () => {
          throw new Error(`boom ${KEY}`);
        },
      }),
    );
  });
  test('a logger whose warn getter throws', () => {
    const logger = {
      error: () => undefined,
      get warn(): never {
        throw new Error(`boom ${KEY}`);
      },
    };
    assertOptionsError({ ...base, logger });
  });
  test('an onFlush getter that throws', () => {
    const opts = { ...base };
    Object.defineProperty(opts, 'onFlush', {
      enumerable: true,
      get: () => {
        throw new Error(`boom ${KEY}`);
      },
    });
    assertOptionsError(opts);
  });
  test('the message never carries the thrown value', () => {
    try {
      resolveConfig(new Proxy({}, { get: () => { throw new Error(KEY); } }) as unknown as ShahinOptions);
      assert.fail('should throw');
    } catch (e) {
      assert.ok(e instanceof ShahinConfigError);
      assert.ok(!e.message.includes(KEY));
    }
  });
  test('a ShahinConfigError from a resolver is rethrown unchanged', () => {
    assertRejects({ flushAt: 101 }, 'flushAt');
  });
});

describe('other options', () => {
  test('agent: rejects non-objects, accepts an agent of the collector scheme', () => {
    for (const agent of ['x', 1, true]) assertRejects({ agent }, 'agent');
    // An object Node cannot use as an agent throws on every request, which the
    // transport could only report as network failures until the calls are abandoned.
    for (const agent of [{}, { keepAlive: true }, { addRequest: 'no' }]) assertRejects({ agent }, 'agent');
    const tls = new HttpsAgent();
    const plain = new Agent();
    assert.equal(resolveWith({ agent: tls }).agent, tls);
    assert.equal(resolveWith({ collectorUrl: 'http://127.0.0.1:8080/', agent: plain }).agent, plain);
    tls.destroy();
    plain.destroy();
  });

  // Node throws ERR_INVALID_PROTOCOL on every request for these, which the
  // transport could only report as endless network retries.
  test('agent: a Node agent (or plain subclass) of the other scheme is refused, naming both schemes', () => {
    class KeepAliveHttps extends HttpsAgent {}
    const cases: [string, Agent, string][] = [
      ['https://collector.test/', new Agent(), 'agent: serves http: but collectorUrl is https:'],
      ['http://127.0.0.1:8080/', new HttpsAgent(), 'agent: serves https: but collectorUrl is http:'],
      ['http://127.0.0.1:8080/', new KeepAliveHttps(), 'agent: serves https: but collectorUrl is http:'],
    ];
    for (const [collectorUrl, agent, message] of cases) {
      assert.throws(() => resolveWith({ collectorUrl, agent }), (e: unknown) => e instanceof ShahinConfigError && e.message === message);
      agent.destroy();
    }
  });

  // https-proxy-agent (agent-base 7 and 9) defines `protocol` as a prototype
  // getter that reports "http:" unless called from inside node:https, so the
  // documented proxy recipe must never be judged by it (measured against the real proxy agents).
  test('agent: a getter-based protocol (the proxy-agent shape) is never judged', () => {
    class ProxyLike extends Agent {}
    Object.defineProperty(ProxyLike.prototype, 'protocol', { get: () => 'http:', set: () => undefined, configurable: true });
    const agent = new ProxyLike();
    assert.equal(Object.getOwnPropertyDescriptor(agent, 'protocol'), undefined);
    assert.equal(resolveWith({ agent }).agent, agent);
    agent.destroy();
    const ownGetter = new Agent();
    Object.defineProperty(ownGetter, 'protocol', { get: () => 'http:', configurable: true });
    assert.equal(resolveWith({ agent: ownGetter }).agent, ownGetter);
    ownGetter.destroy();
  });

  test('logger: needs warn and error; debug is optional', () => {
    for (const logger of ['x', {}, { warn: () => undefined }, { warn: 1, error: 1 }, { warn: () => undefined, error: () => undefined, debug: 1 }]) {
      assertRejects({ logger }, 'logger');
    }
    const seen: string[] = [];
    const ok = {
      tag: 'self',
      warn(this: { tag: string }, m: string) {
        seen.push(`${this.tag}:warn:${m}`);
      },
      error: () => undefined,
    };
    const snap = resolveWith({ logger: ok }).logger;
    snap?.warn('w');
    assert.deepEqual(seen, ['self:warn:w'], 'a method keeps its receiver');
    assert.ok(snap !== undefined && !('debug' in snap));
    assert.ok('debug' in (resolveWith({ logger: { ...ok, debug: () => undefined } }).logger ?? {}));
  });

  test('logger: warn, error and debug are read once; a getter that throws later cannot reach the constructor or a verb', () => {
    const reads: Record<string, number> = { warn: 0, error: 0, debug: 0 };
    const hostile = {} as Record<string, unknown>;
    for (const name of ['warn', 'error', 'debug']) {
      Object.defineProperty(hostile, name, {
        enumerable: true,
        get: () => {
          reads[name] = (reads[name] ?? 0) + 1;
          if ((reads[name] ?? 0) > 1) throw new Error(`second read of ${name}`);
          return () => undefined;
        },
      });
    }
    const cfg = resolveWith({ logger: hostile });
    assert.deepEqual(reads, { warn: 1, error: 1, debug: 1 });
    cfg.logger?.warn('x');
    cfg.logger?.error('x');
    cfg.logger?.debug?.('x');
    assert.deepEqual(reads, { warn: 1, error: 1, debug: 1 });
  });

  test('onFlush: must be a function', () => {
    for (const onFlush of ['x', 1, {}]) assertRejects({ onFlush }, 'onFlush');
    const fn = (): void => undefined;
    assert.equal(resolveWith({ onFlush: fn }).onFlush, fn);
  });

  test('disabled: must be a boolean', () => {
    for (const disabled of ['true', 1, 0]) assertRejects({ disabled }, 'disabled');
    assert.equal(resolveWith({ disabled: true }).disabled, true);
  });

  test('the options object itself must be an object', () => {
    for (const o of [null, undefined, 'x', 1]) {
      assert.throws(
        () => resolveConfig(o as unknown as ShahinOptions),
        (e: unknown) => e instanceof ShahinConfigError && e.field === 'options',
      );
    }
  });
});

describe('defaults', () => {
  test('DEFAULTS is frozen and has the documented values', () => {
    assert.ok(Object.isFrozen(DEFAULTS));
    assert.deepEqual({ ...DEFAULTS }, {
      flushInterval: 10000,
      flushAt: 100,
      maxBufferedCalls: 10000,
      maxRequestBytes: 2097152,
      retryMaxAttempts: 4,
      retryBaseDelay: 200,
      retryMaxDelay: 5000,
      requestTimeout: 10000,
      maxInFlight: 4,
    });
  });

  test('a minimal config resolves to DEFAULTS', () => {
    const cfg = resolveConfig(base);
    for (const [field, value] of Object.entries(DEFAULTS)) {
      assert.equal(cfg[field as keyof typeof DEFAULTS], value, field);
    }
    assert.equal(cfg.disabled, false);
    assert.equal(cfg.agent, undefined);
    assert.equal(cfg.logger, undefined);
    assert.equal(cfg.onFlush, undefined);
    assert.equal(cfg.apiKey, '000000000000');
    assert.equal(cfg.collectorUrl.href, 'https://collector.test/');
  });

  test('explicit undefined falls back to the default', () => {
    assert.equal(resolveWith({ flushAt: undefined, agent: undefined }).flushAt, DEFAULTS.flushAt);
  });

  test('a resolved config is frozen', () => {
    assert.ok(Object.isFrozen(resolveConfig(base)));
  });
});

describe('the private key never leaks', () => {
  const cfg = resolveConfig(base);

  test('privateKey() returns it', () => {
    assert.equal(cfg.privateKey(), KEY);
  });

  test('util.inspect, JSON.stringify and String never contain it', () => {
    for (const out of [inspect(cfg), inspect(cfg, { depth: 10, showHidden: true }), JSON.stringify(cfg), String(cfg)]) {
      assert.ok(!out.includes(KEY), out);
    }
  });

  test('inspect and JSON.stringify show the redaction', () => {
    assert.match(inspect(cfg), /privateKey: '\[redacted\]'/);
    assert.equal((JSON.parse(JSON.stringify(cfg)) as Record<string, unknown>)['privateKey'], '[redacted]');
  });

  test('config errors never contain it', () => {
    assert.throws(() => resolveWith({ apiKey: KEY }), (e: unknown) => e instanceof Error && !e.message.includes(KEY) && !(e.stack ?? '').includes(KEY));
  });
});
