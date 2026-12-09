'use strict';
// The child side of the lifecycle runs. An entry point
// (entry.cjs: require, entry.mjs: import) loads the installed tarball and calls
// run(); every step is reported to the driver as one JSON line on stdout.
// Nothing here closes a client unless the scenario says so: what keeps the
// process alive, or lets it exit, is the SDK's own handles.

const KEYS = { apiKey: '000000000000', privateKey: 'integration-private-key' };

function emit(event, fields) {
  process.stdout.write(`${JSON.stringify({ event, at: Date.now(), ...fields })}\n`);
}

/** Test-sized delays: the lifetime budget (10 attempts) runs out in about a second. */
const FAST_RETRIES = { flushInterval: 100, retryMaxAttempts: 4, retryBaseDelay: 10, retryMaxDelay: 50, requestTimeout: 1000 };

/**
 * The handles keeping the loop alive, measured after one turn of the loop so
 * that Node's own module-loading requests (an fs CloseReq on Node 18 ESM) have
 * finished. A handle the SDK made at load time would still be there.
 */
async function settledResources() {
  await new Promise((resolve) => setImmediate(resolve));
  return process.getActiveResourcesInfo();
}

async function run(name, sdk, before, cfg) {
  switch (name) {
    case 'idle': {
      // Loading the package created no timer, socket or other handle.
      const after = await settledResources();
      emit('idle', { before, after });
      return;
    }
    case 'close': {
      const shahin = new sdk.Shahin({ collectorUrl: cfg.url, ...KEYS });
      shahin.track('lifecycle_close', {});
      emit('tracked');
      emit('closed', { result: await shahin.close() });
      return;
    }
    case 'no-close': {
      const shahin = new sdk.Shahin({ collectorUrl: cfg.url, ...KEYS, flushInterval: cfg.flushInterval });
      shahin.track('lifecycle_no_close', {});
      emit('tracked');
      return;
    }
    case 'dead': {
      const onFlush = (result) => emit('flush', { result });
      const shahin = new sdk.Shahin({ collectorUrl: cfg.url, ...KEYS, ...FAST_RETRIES, onFlush });
      shahin.track('lifecycle_dead', {});
      emit('tracked');
      return;
    }
    case 'dual': {
      // Review Focus 5 on the tarball: require and import in one process give
      // one module instance, and two clients keep their own buffers.
      const required = require('@aasaam/shahin-sdk-node');
      const imported = await import('@aasaam/shahin-sdk-node');
      const names = Object.keys(required).sort();
      const same = names.every((n) => required[n] === imported[n] && required[n] === sdk[n]);
      const a = new imported.Shahin({ collectorUrl: cfg.url, ...KEYS, flushInterval: 0, flushAt: 0 });
      const b = new required.Shahin({ collectorUrl: cfg.url, ...KEYS, flushInterval: 0, flushAt: 0 });
      a.track('dual_import', {});
      a.track('dual_import', {});
      b.track('dual_require', {});
      const buffered = [a.stats().bufferedCalls, b.stats().bufferedCalls];
      const crossInstance = a instanceof required.Shahin && b instanceof imported.Shahin;
      const closed = [await a.close(), await b.close()];
      emit('dual', { names, importNames: Object.keys(imported).sort(), same, crossInstance, buffered, closed });
      return;
    }
    default:
      throw new Error(`unknown scenario ${name}`);
  }
}

module.exports = { run, settledResources, FAST_RETRIES };
