/**
 * One error type, a machine readable code, and the span ids the complaint is
 * about. The message always says three things: what happened, what it costs
 * downstream if it goes through, and what to do instead. A message that only
 * says what happened leaves the caller guessing which of the two wrong
 * answers they just got.
 */
export type AttemptErrorCode =
  /** A span is malformed: bad timestamps, bad cost, missing fields. */
  | 'badInput'
  /** A call time tag is present but internally inconsistent. */
  | 'badTag'
  /** An attempt was recorded with an intent its position cannot support. */
  | 'badSequence'
  /** A group was closed or read while attempts were still in flight. */
  | 'unsettled'
  /** The same span id was recorded twice. */
  | 'duplicateSpan'
  /** An operation was attempted on a group that is already closed. */
  | 'closed'
  /** A metric was requested over groups whose shape is only assumed. */
  | 'untrusted';

export class AttemptGraphError extends Error {
  constructor(
    message: string,
    readonly code: AttemptErrorCode,
    /** Span ids or group ids the message names, for programmatic handling. */
    readonly subjects: string[] = [],
  ) {
    super(message);
    this.name = 'AttemptGraphError';
  }
}

/** Renders a list of ids the way the error messages quote them. */
export function quoteList(ids: readonly string[]): string {
  return ids.map((id) => `"${id}"`).join(', ');
}

/**
 * Guards a timestamp.
 *
 * NaN is the dangerous case rather than a large number. Every comparison
 * against NaN is false, so a NaN start time makes an attempt look neither
 * concurrent with nor sequential to anything, and it would quietly land in
 * whichever branch the code happens to fall through to. Refusing at the
 * boundary keeps a broken clock a clock problem instead of a spend report
 * that is wrong by an amount nobody can bound.
 */
export function assertFiniteTime(value: number, field: string, spanId: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AttemptGraphError(
      `Span "${spanId}" has a ${field} of ${String(value)}, which is not a finite number. ` +
        `Attempt grouping is decided entirely by whether spans overlap in time, and every ` +
        `comparison against a non finite timestamp is false, so this span would be judged ` +
        `neither concurrent with nor sequential to any sibling and would land in whichever ` +
        `branch happened to come last. Drop the span or repair its clock before ingesting it.`,
      'badInput',
      [spanId],
    );
  }
}

/** Guards a cost figure, which feeds totals that nothing downstream re-checks. */
export function assertCost(value: number, spanId: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new AttemptGraphError(
      `Span "${spanId}" has a costUnits of ${String(value)}, which is not a finite number ` +
        `at or above zero. A single bad cost poisons every total it is summed into, and a ` +
        `NaN total looks like a formatting bug rather than a missing figure, so the report ` +
        `gets shipped. An omitted costUnits is treated as zero, so leave the field off only ` +
        `when zero is what you mean.`,
      'badInput',
      [spanId],
    );
  }
}
