// The ESM entry re-exports the one CommonJS build, so `import` and `require`
// share the same module instance: one `Shahin` class, no dual-package hazard.
// test/esm.test.ts pins these names to the CJS exports (a drift guard).
import cjs from '../dist/cjs/index.js';

export const { Shahin, DEFAULTS, ShahinConfigError, ShahinDropError } = cjs;
export default cjs;
