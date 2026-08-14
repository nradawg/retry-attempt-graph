/**
 * The vocabulary. Two axes, not one.
 *
 * A span tree records that N sibling spans with the same operation name ran
 * under one parent. Every naive model collapses that into a single bit
 * ("duplicates: yes or no") and then has to pick a side. The two facts that
 * actually matter are independent of each other:
 *
 *   DISPATCH: were the attempts issued one after another, each in response
 *   to the previous outcome, or were they issued together? This is visible
 *   in the timestamps, because a call made in response to an outcome cannot
 *   overlap the call that produced it.
 *
 *   DEMAND: how many of the results does the caller keep? This is not
 *   visible anywhere in a span tree. Five concurrent calls where one result
 *   is used and five where all five are used produce byte identical spans.
 *
 * Crossing them gives the four shapes people actually run: a retry is
 * sequential and one-of, a fallback is a retry that moved model, a hedge is
 * concurrent and one-of, a self consistency fanout is concurrent and all-of.
 * A model with one bit cannot hold that, which is why every downstream
 * metric built on one bit is wrong for half its inputs.
 */

/** Whether an attempt finished successfully. */
export type Outcome = 'ok' | 'error';

/**
 * Why this particular attempt was dispatched.
 *
 * `primary` is the call the caller made before anything went wrong.
 * `retry` replaces a settled failure on the same model.
 * `fallback` replaces a settled failure on a different model, which is why
 *   request signature matching cannot find it: nothing about the request is
 *   the same.
 * `hedge` duplicates an attempt that is still in flight, to cut tail latency.
 * `sample` is a result the caller intends to keep alongside the others.
 */
export type AttemptIntent = 'primary' | 'retry' | 'fallback' | 'hedge' | 'sample';

/**
 * How many successful attempts the caller needed out of the group.
 *
 * `one-of` groups contribute exactly one logical request no matter how many
 * attempts they hold. `all-of` groups contribute their full width. Getting
 * this wrong is the entire bug: a two attempt retry counted as `all-of`
 * reports a recovered request as 50 percent success, and a five attempt
 * fanout counted as `one-of` reports four fifths of its spend as waste.
 */
export type Demand = 'one-of' | 'all-of';

/** What established the group's shape and demand. */
export type GroupBasis =
  /** An attempt group id, ordinal and intent were written at call time. */
  | 'tagged'
  /** One attempt with no siblings it could belong with. */
  | 'singleton'
  /** A chain of single attempts where every attempt but the last failed. */
  | 'failure-chain'
  /** A caller supplied policy decided something the spans do not record. */
  | 'policy';

/**
 * How much the group's shape can be trusted.
 *
 * `recorded` came from instrumentation. `inferred` came from timestamps and
 * outcomes, which are facts about the trace. `assumed` came from a policy the
 * operator supplied, which is a fact about the operator's beliefs.
 * `rollup` refuses `assumed` groups by default for exactly that reason.
 */
export type Confidence = 'recorded' | 'inferred' | 'assumed';

/** One dispatched call, resolved into its place in an attempt group. */
export interface Attempt {
  spanId: string;
  parentSpanId: string | null;
  operation: string;
  /** Null when the log did not record it, which blocks fallback detection. */
  model: string | null;
  groupId: string;
  /** Position within the group, in dispatch order, starting at zero. */
  ordinal: number;
  /**
   * Concurrency generation. Attempts sharing a wave were in flight at the
   * same time; a higher wave was dispatched only after every attempt in the
   * previous one had settled. Waves are what let a group hold a fanout and a
   * later replacement without needing a nested group to describe it.
   */
  wave: number;
  intent: AttemptIntent;
  startedAt: number;
  endedAt: number;
  outcome: Outcome;
  errorKind: string | null;
  costUnits: number;
}

/** A set of attempts that together serve one caller side decision. */
export interface AttemptGroup {
  groupId: string;
  parentSpanId: string | null;
  /** The operation of the first attempt. Later attempts may differ (fallback). */
  operation: string;
  /** Sorted by ordinal. */
  attempts: Attempt[];
  /** Number of concurrency generations, always at least one. */
  waves: number;
  demand: Demand;
  basis: GroupBasis;
  confidence: Confidence;
  /**
   * Short auditable tokens for how this group was decided, for example
   * `split:interleaved` or `demand:failure-chain`. Reconstruction is a
   * judgement call and a judgement call that cannot be inspected is not one
   * anybody should build a spend report on.
   */
  evidence: string[];
}

/** The resolved graph. Groups only: an attempt outside a group cannot exist. */
export interface AttemptGraph {
  groups: AttemptGroup[];
}

/**
 * A span as it comes out of a tracing backend.
 *
 * `attemptGroupId`, `ordinal` and `intent` are the call time tag. When they
 * are present they are authoritative. When they are absent the reconstructor
 * has to work from timestamps and outcomes, and will refuse rather than pick
 * a side wherever those do not settle the question.
 */
export interface RawSpan {
  spanId: string;
  parentSpanId?: string | null;
  operation: string;
  model?: string | null;
  startedAt: number;
  endedAt: number;
  outcome: Outcome;
  errorKind?: string | null;
  costUnits?: number;
  attemptGroupId?: string | null;
  ordinal?: number | null;
  intent?: AttemptIntent | null;
}
