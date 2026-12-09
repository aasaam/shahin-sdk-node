/**
 * Why a call was dropped. Every code but `too_large` is decided when the call
 * is made, before it reaches the buffer; `too_large` is decided when the
 * request is built, at flush time. A drop comes back as `error.code` of the
 * `CallResult`, is counted in `stats().droppedCalls` and is logged.
 */
export type DropCode =
  /** The event name is empty, too long, not lower snake case, or starts with `shahin_`. */
  | 'invalid_name'
  /** A user id is blank, longer than 256 UTF-8 bytes, or holds a lone surrogate. */
  | 'invalid_user_id'
  /** A group type or id is invalid, or a call names more than 5 groups. */
  | 'invalid_groups'
  /** Two prop keys are equal after trimming and lower-casing. */
  | 'invalid_props'
  /** The props hold more than 100 keys, a value over 1 KiB, or over 16 KiB in total. */
  | 'props_too_large'
  /** `traits` is not a plain object, or breaks a trait rule. */
  | 'invalid_traits'
  /** `ops` breaks a trait-operator rule, or conflicts with `traits`. */
  | 'invalid_ops'
  /** `eventId` is not a UUIDv7 in 8-4-4-4-12 form. */
  | 'invalid_event_id'
  /** An envelope field is not a string or holds a lone surrogate, or the options are not a plain object. */
  | 'invalid_envelope'
  /** `time` is not an integer of epoch milliseconds or a valid `Date`. */
  | 'invalid_time'
  /** A value cannot be encoded as JSON: a `BigInt`, a cycle, `NaN`, `Infinity`, a lone surrogate, or a getter that throws. */
  | 'unencodable'
  /** At flush time, one call did not fit `maxRequestBytes` even alone. Counted in `FlushResult.dropped`. */
  | 'too_large'
  /** `maxBufferedCalls` calls are already buffered or pending, usually during a collector outage. */
  | 'buffer_full'
  /** The call came after `close()`. */
  | 'closed';

/**
 * Thrown by the constructor when an option is unusable. `field` names the bad
 * option. The message never carries an option value, so a key passed in the
 * wrong place cannot leak through it.
 */
export class ShahinConfigError extends Error {
  /** The option that is unusable, or `options` for the object itself. */
  readonly field: string;

  /**
   * Creates the error the `Shahin` constructor throws for an unusable option.
   *
   * @param field - The option that is unusable, or `options` for the object itself.
   * @param reason - What is wrong with it. Must not contain an option value.
   */
  constructor(field: string, reason: string) {
    super(`${field}: ${reason}`);
    this.name = 'ShahinConfigError';
    this.field = field;
  }
}

/** Why one call was dropped; carried by a rejected `CallResult`, never thrown. */
export class ShahinDropError extends Error {
  /** Why the call was dropped. */
  readonly code: DropCode;
  /** The method that was called (`track`, `identify`, `groupLink`, ...). */
  readonly verb: string;

  /**
   * Creates the error carried by a dropped call's `CallResult`.
   *
   * @param code - Why the call was dropped.
   * @param verb - The method that was called.
   * @param reason - The rule that was broken, never the caller's values.
   */
  constructor(code: DropCode, verb: string, reason: string) {
    super(`${verb}: ${reason}`);
    this.name = 'ShahinDropError';
    this.code = code;
    this.verb = verb;
  }
}
