/**
 * retry-attempt-graph: keep a retry, a fallback and a deliberate parallel
 * sample distinguishable from each other.
 *
 * A retry and a second sample look the same in a trace. Both are a sibling
 * span with the same operation name under the same parent, so the obvious
 * model (new span id, same parent id) has nothing to separate them and every
 * metric built on it has to pick a side. Both sides are wrong, in opposite
 * directions and by large amounts:
 *
 *   COUNT BOTH and a request that failed once and succeeded on the retry
 *   reports 50 percent success, while its spend looks exactly like a genuine
 *   two way parallel sample.
 *
 *   COLLAPSE DUPLICATES BY NAME and a self consistency fanout of five
 *   silently becomes one, cutting the reported cost of that call by 80
 *   percent. The bill does not move.
 *
 * What the trace is missing is a group id, an ordinal within the group, and
 * an intent, written at the call site. `AttemptRecorder` writes them, and
 * refuses the intents its own state contradicts: a retry cannot be opened
 * while the attempt it replaces is still in flight (that is a hedge), a
 * hedge cannot be opened when nothing is in flight (that is a retry), and a
 * fallback that did not change model is just a retry.
 *
 * `reconstruct` handles the logs that predate the tag. It works from the two
 * things a span tree does record, overlap and outcome, and it names the three
 * holes those leave instead of filling them: whether two attempts were
 * concurrent at all when the timestamps sit inside the clock skew window,
 * whether a call after a successful one is a new request or another sample,
 * and how many results the caller kept out of a concurrent set. The last one
 * is not recoverable in principle: a five way hedge and a five way fanout
 * write identical spans.
 *
 * The one case signature matching cannot reach is a fallback, since a
 * fallback to a different model shares no request signature with the attempt
 * it replaces. Timing does not care what was sent, so a fallback groups by
 * the same rule as any other retry, and where the operation name also changes
 * the family can be learned from whatever part of the log is already tagged.
 */

export {
  AttemptGraphError,
  type AttemptErrorCode,
} from './errors.js';

export type {
  Attempt,
  AttemptGraph,
  AttemptGroup,
  AttemptIntent,
  Confidence,
  Demand,
  GroupBasis,
  Outcome,
  RawSpan,
} from './types.js';

export {
  AttemptRecorder,
  GroupRecorder,
  type BeginSpec,
  type OpenGroupSpec,
  type SettleSpec,
} from './recorder.js';

export {
  reconstruct,
  type DemandQuery,
  type ReconstructOptions,
  type ReconstructResult,
  type Unresolved,
} from './reconstruct.js';

export {
  compareNaiveModels,
  rollup,
  type NaiveComparison,
  type Rollup,
  type RollupOptions,
} from './rollup.js';

export { fromOtlp, type FromOtlpOptions } from './otlp.js';
