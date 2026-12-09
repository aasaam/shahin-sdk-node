// Types for esm/index.mjs: the CommonJS declarations, plus the default export
// (the CJS module object, as Node gives for `import x from` a CJS package).
import * as cjs from '../dist/cjs/index.js';

export * from '../dist/cjs/index.js';
export default cjs;
