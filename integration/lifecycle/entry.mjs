// usage: node entry.mjs <scenario> <json config> — the SDK loaded with import.
// An ESM host awaits at top level: a promise left hanging without a handle
// ends the process with exit code 13, which the driver would see.
import { createRequire } from 'node:module';

const { run, settledResources } = createRequire(import.meta.url)('./scenarios.cjs');

const before = await settledResources();
const sdk = await import('@aasaam/shahin-sdk-node');
await run(process.argv[2], sdk, before, JSON.parse(process.argv[3] ?? '{}'));
