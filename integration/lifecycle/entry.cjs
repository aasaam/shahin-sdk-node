'use strict';
// usage: node entry.cjs <scenario> <json config> — the SDK loaded with require.
const { run, settledResources } = require('./scenarios.cjs');

void (async () => {
  const before = await settledResources();
  const sdk = require('@aasaam/shahin-sdk-node');
  await run(process.argv[2], sdk, before, JSON.parse(process.argv[3] ?? '{}'));
})();
