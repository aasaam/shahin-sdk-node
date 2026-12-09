// ESM only: the default import is the CommonJS module object, as Node gives
// for any CommonJS package. Its type must agree with esm/index.mjs.
import shahin, { Shahin } from '@aasaam/shahin-sdk-node';

export const same: typeof Shahin = shahin.Shahin;
export const flushAt: number = shahin.DEFAULTS.flushAt;
