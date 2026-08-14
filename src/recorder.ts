import { AttemptGraphError, assertCost, assertFiniteTime, quoteList } from './errors.js';
import type { Attempt, AttemptGraph, AttemptGroup, AttemptIntent, Demand, Outcome } from './types.js';

/**
 * The call time side. Everything here exists so that the tag a span carries
 * is worth trusting later.
 *
 * A tag that anybody can write anything into is not evidence, it is a second
 * opinion. So the recorder refuses every intent whose meaning its own state
 * contradicts. The two that carry the weight:
 *
 *   A `retry` may not be opened while an earlier attempt is still in flight.
 *   A retry exists because an earlier attempt already failed, and that
 *   outcome is not known until the attempt ends. Something dispatched
 *   alongside an unfinished attempt is a hedge, and the difference is not
 *   cosmetic: a hedge is spend the caller chose, a retry is spend a failure
 *   forced.
 *
 *   A `hedge` may only be opened while an earlier attempt IS in flight, for
 *   the mirror image reason.
 *
 * Together those two make the concurrency axis impossible to mislabel, which
 * is the axis a span tree can check you on. The demand axis is declared once
 * when the group opens, because no amount of later evidence can establish it.
 */

interface Pending {
  spanId: string;
  operation: string;
  model: string | null;
  ordinal: number;
  wave: number;
  intent: AttemptIntent;
  startedAt: number;
  settled: boolean;
  endedAt: number;
  outcome: Outcome;
  errorKind: string | null;
  costUnits: number;
}

export interface OpenGroupSpec {
  /** Operation name of the first attempt. A fallback may change it later. */
  operation: string;
  parentSpanId?: string | null;
  /** Defaults to a deterministic id derived from the parent and open order. */
  groupId?: string;
  /**
   * Declared when the group opens, because it can never be recovered later.
   * How many results the caller keeps is a fact about the caller's code, and
   * it leaves no trace in the span tree at all.
   */
  demand: Demand;
  /**
   * For `all-of` groups, how many samples the caller intends to collect.
   * Checked at close, so a fanout that lost attempts to a crash fails loudly
   * instead of quietly reporting a narrower fanout and a smaller bill.
   */
  expectedWidth?: number;
}

export interface BeginSpec {
  spanId: string;
  intent: AttemptIntent;
  startedAt: number;
  /** Defaults to the group's operation. A fallback usually changes it. */
  operation?: string;
  model?: string | null;
}

export interface SettleSpec {
  outcome: Outcome;
  endedAt: number;
  costUnits?: number;
  errorKind?: string | null;
}

/** A group being filled in. Obtained from `AttemptRecorder.openGroup`. */
export class GroupRecorder {
  private readonly attempts: Pending[] = [];
  /** Failures already replaced, so a second retry cannot claim the same one. */
  private readonly retried = new Set<string>();
  private currentWave = 0;
  private closedGroup: AttemptGroup | null = null;

  constructor(
    readonly groupId: string,
    readonly parentSpanId: string | null,
    readonly operation: string,
    readonly demand: Demand,
    private readonly expectedWidth: number | undefined,
    private readonly claimSpanId: (spanId: string) => void,
  ) {}

  get closed(): boolean {
    return this.closedGroup !== null;
  }

  /** Attempts recorded so far, in dispatch order. */
  get width(): number {
    return this.attempts.length;
  }

  /**
   * Records the dispatch of one attempt.
   *
   * Returns the assigned ordinal and wave so the caller can stamp them onto
   * the span it is about to emit. That stamping is the whole point: a span
   * carrying a group id, an ordinal and an intent needs no reconstruction.
   */
  begin(spec: BeginSpec): { groupId: string; ordinal: number; wave: number } {
    if (this.closedGroup !== null) {
      throw new AttemptGraphError(
        `Attempt "${spec.spanId}" was recorded against group "${this.groupId}", which is ` +
          `already closed. A closed group has published its width and its cost, and adding ` +
          `to it afterwards means some consumer already read a total that is now wrong ` +
          `without any signal that it changed. Open a new group for work that starts after ` +
          `the old one is done.`,
        'closed',
        [spec.spanId, this.groupId],
      );
    }
    assertFiniteTime(spec.startedAt, 'startedAt', spec.spanId);

    const model = spec.model ?? null;
    const unsettled = this.attempts.filter((a) => !a.settled);
    // Validate before claiming the span id, so an attempt the recorder
    // rejects can be re-recorded under the same id once the caller fixes the
    // intent. Burning the id on a refusal would turn one clear error into a
    // second, misleading one about a duplicate.
    const replaces = this.checkIntent(spec, model, unsettled);
    this.claimSpanId(spec.spanId);
    if (replaces !== undefined) this.retried.add(replaces);

    // A new attempt joins the wave in flight, or opens the next one. This is
    // observed rather than inferred: the recorder knows what has settled, so
    // it never has to guess at concurrency from clock readings.
    if (this.attempts.length > 0 && unsettled.length === 0) this.currentWave += 1;

    const ordinal = this.attempts.length;
    this.attempts.push({
      spanId: spec.spanId,
      operation: spec.operation ?? this.operation,
      model,
      ordinal,
      wave: this.currentWave,
      intent: spec.intent,
      startedAt: spec.startedAt,
      settled: false,
      endedAt: spec.startedAt,
      outcome: 'error',
      errorKind: null,
      costUnits: 0,
    });
    return { groupId: this.groupId, ordinal, wave: this.currentWave };
  }

  /** Records the outcome and cost of an attempt already begun. */
  settle(spanId: string, spec: SettleSpec): void {
    const attempt = this.attempts.find((a) => a.spanId === spanId);
    if (attempt === undefined) {
      throw new AttemptGraphError(
        `Span "${spanId}" was settled against group "${this.groupId}", which never recorded ` +
          `an attempt with that id. Settling a span the group does not know about means the ` +
          `outcome and the cost land nowhere, so a real failure would never reach the success ` +
          `rate. Check that the settle call names the same span id the begin call did.`,
        'badInput',
        [spanId, this.groupId],
      );
    }
    if (attempt.settled) {
      throw new AttemptGraphError(
        `Span "${spanId}" was settled twice in group "${this.groupId}". The second settle ` +
          `would overwrite the first outcome and the first cost, turning a recorded failure ` +
          `into a success or doubling a charge, and nothing downstream can tell that happened. ` +
          `Settle each attempt exactly once.`,
        'badSequence',
        [spanId, this.groupId],
      );
    }
    assertFiniteTime(spec.endedAt, 'endedAt', spanId);
    if (spec.endedAt < attempt.startedAt) {
      throw new AttemptGraphError(
        `Span "${spanId}" ended at ${spec.endedAt}, before it started at ${attempt.startedAt}. ` +
          `Whether one attempt overlaps another is the only trace level signal that separates ` +
          `a hedge from a retry, and a span that ends before it starts overlaps everything ` +
          `and nothing at once. Fix the clock source before recording the attempt.`,
        'badInput',
        [spanId],
      );
    }
    const cost = spec.costUnits ?? 0;
    assertCost(cost, spanId);

    attempt.settled = true;
    attempt.endedAt = spec.endedAt;
    attempt.outcome = spec.outcome;
    attempt.errorKind = spec.errorKind ?? null;
    attempt.costUnits = cost;
  }

  /** Freezes the group. Every attempt must have settled. */
  close(): AttemptGroup {
    if (this.closedGroup !== null) return this.closedGroup;

    const inFlight = this.attempts.filter((a) => !a.settled).map((a) => a.spanId);
    if (inFlight.length > 0) {
      throw new AttemptGraphError(
        `Group "${this.groupId}" was closed with ${inFlight.length} attempt(s) still in ` +
          `flight (${quoteList(inFlight)}). An attempt with no recorded outcome contributes ` +
          `no success, no failure and no cost, so instead of showing up as a problem it ` +
          `vanishes from both the success rate and the spend total. Settle every attempt ` +
          `before closing, and settle abandoned ones with outcome "error" and an errorKind ` +
          `such as "abandoned" so the spend they incurred is still counted.`,
        'unsettled',
        [this.groupId, ...inFlight],
      );
    }
    if (this.attempts.length === 0) {
      throw new AttemptGraphError(
        `Group "${this.groupId}" was closed without recording a single attempt. An empty ` +
          `group is not a request that succeeded and not one that failed, and carrying it ` +
          `forward adds a row to the graph that every rate calculation has to special case. ` +
          `Open the group at the point the first call is actually dispatched.`,
        'badSequence',
        [this.groupId],
      );
    }
    if (this.demand === 'all-of' && this.expectedWidth !== undefined) {
      const samples = this.attempts.filter((a) => a.intent === 'sample').length;
      if (samples !== this.expectedWidth) {
        throw new AttemptGraphError(
          `Group "${this.groupId}" declared an all-of width of ${this.expectedWidth} but ` +
            `recorded ${samples} sample attempt(s). An all-of group contributes its full ` +
            `width to the request denominator and every attempt's cost to the spend total, ` +
            `so closing it short reports a ${this.expectedWidth} way fanout as a ` +
            `${samples} way one and undercounts what it cost. Record the missing samples, ` +
            `or open the group with expectedWidth ${samples} if the fanout really was ` +
            `narrowed.`,
          'badSequence',
          [this.groupId],
        );
      }
    }

    const attempts: Attempt[] = this.attempts.map((a) => ({
      spanId: a.spanId,
      parentSpanId: this.parentSpanId,
      operation: a.operation,
      model: a.model,
      groupId: this.groupId,
      ordinal: a.ordinal,
      wave: a.wave,
      intent: a.intent,
      startedAt: a.startedAt,
      endedAt: a.endedAt,
      outcome: a.outcome,
      errorKind: a.errorKind,
      costUnits: a.costUnits,
    }));

    this.closedGroup = {
      groupId: this.groupId,
      parentSpanId: this.parentSpanId,
      operation: this.operation,
      attempts,
      waves: this.currentWave + 1,
      demand: this.demand,
      basis: 'tagged',
      confidence: 'recorded',
      evidence: ['tagged:call-time'],
    };
    return this.closedGroup;
  }

  /** Returns the span id of the failure this attempt replaces, if any. */
  private checkIntent(spec: BeginSpec, model: string | null, unsettled: Pending[]): string | undefined {
    const { spanId, intent } = spec;
    const inFlight = unsettled.map((a) => a.spanId);

    if (intent === 'primary') {
      if (this.demand === 'all-of') {
        throw new AttemptGraphError(
          `Attempt "${spanId}" was recorded with intent "primary" in group "${this.groupId}", ` +
            `which was opened with demand "all-of". An all-of group has no privileged first ` +
            `attempt: every attempt in it is a result the caller keeps, and naming one primary ` +
            `implies the rest exist only to rescue it, which is how a deliberate fanout gets ` +
            `reported as retry waste. Record every attempt in this group with intent "sample".`,
          'badSequence',
          [spanId, this.groupId],
        );
      }
      if (this.attempts.length > 0) {
        throw new AttemptGraphError(
          `Attempt "${spanId}" was recorded with intent "primary" in group "${this.groupId}", ` +
            `which already holds ${this.attempts.length} attempt(s). A group has at most one ` +
            `primary and it is the first, because primary means the call the caller made ` +
            `before anything went wrong. Two primaries in one group means two logical ` +
            `requests are being counted as one. Record this with intent "retry", "fallback" ` +
            `or "hedge", or open a new group.`,
          'badSequence',
          [spanId, this.groupId],
        );
      }
      return undefined;
    }

    if (intent === 'sample') {
      if (this.demand !== 'all-of') {
        throw new AttemptGraphError(
          `Attempt "${spanId}" was recorded with intent "sample" in group "${this.groupId}", ` +
            `which was opened with demand "one-of". A sample is a result the caller actually ` +
            `consumes, so a group of samples contributes its full width to the request ` +
            `denominator while a one-of group contributes exactly one. Open the group with ` +
            `demand "all-of" if you are collecting several results, or record this attempt ` +
            `as a "retry" or a "hedge".`,
          'badSequence',
          [spanId, this.groupId],
        );
      }
      return undefined;
    }

    if (intent === 'hedge') {
      if (this.demand !== 'one-of') {
        throw new AttemptGraphError(
          `Attempt "${spanId}" was recorded with intent "hedge" in group "${this.groupId}", ` +
            `which was opened with demand "all-of". A hedge is a duplicate whose result is ` +
            `thrown away when the original wins, so it is pure redundancy, while every ` +
            `attempt in an all-of group is spend the caller wanted. Record it as a "sample" ` +
            `if you keep its result, or open a one-of group.`,
          'badSequence',
          [spanId, this.groupId],
        );
      }
      if (unsettled.length === 0) {
        throw new AttemptGraphError(
          `Attempt "${spanId}" was recorded as a hedge in group "${this.groupId}", but no ` +
            `earlier attempt there is still in flight. A hedge is a duplicate issued while ` +
            `the original is still running, so with nothing running there is nothing to ` +
            `hedge, and this attempt is either a retry of a failure or the start of a ` +
            `separate request. Record it as a "retry" if the earlier attempt failed, or ` +
            `open a new group.`,
          'badSequence',
          [spanId, this.groupId],
        );
      }
      return undefined;
    }

    // retry and fallback share every rule except the model comparison.
    if (this.attempts.length === 0) {
      throw new AttemptGraphError(
        `Attempt "${spanId}" was recorded with intent "${intent}" as the first attempt in ` +
          `group "${this.groupId}". A ${intent} replaces an attempt that already failed, so ` +
          `there has to be one, and a group that opens with a replacement has lost the ` +
          `attempt it is replacing along with that attempt's cost. Record the first attempt ` +
          `with intent "primary".`,
        'badSequence',
        [spanId, this.groupId],
      );
    }
    if (unsettled.length > 0) {
      throw new AttemptGraphError(
        `Attempt "${spanId}" was recorded as a ${intent} in group "${this.groupId}" while ` +
          `${inFlight.length} earlier attempt(s) (${quoteList(inFlight)}) are still in ` +
          `flight. A ${intent} is dispatched because an earlier attempt already failed, and ` +
          `that outcome is not known until the attempt ends, so a ${intent} cannot overlap ` +
          `what it replaces. Something dispatched alongside an unfinished attempt is a ` +
          `hedge, and calling it a ${intent} moves spend the caller chose into the column ` +
          `for spend a failure forced. Settle ${quoteList(inFlight)} first if they really ` +
          `did finish, or record this attempt with intent "hedge".`,
        'badSequence',
        [spanId, this.groupId, ...inFlight],
      );
    }

    const target = this.mostRecentUnreplacedFailure();
    if (target === undefined) {
      throw new AttemptGraphError(
        `Attempt "${spanId}" was recorded as a ${intent} in group "${this.groupId}", but ` +
          `that group holds no settled failure that has not already been replaced. Nothing ` +
          `retries a success: a call issued after a successful one is either a separate ` +
          `logical request or an additional sample, and folding it into this group hides a ` +
          `whole request from the denominator. Open a new group for an independent request, ` +
          `or use an all-of group and intent "sample" if you are collecting more results.`,
        'badSequence',
        [spanId, this.groupId],
      );
    }
    if (intent === 'fallback' && target.model !== null && model !== null && target.model === model) {
      throw new AttemptGraphError(
        `Attempt "${spanId}" was recorded as a fallback in group "${this.groupId}", but it ` +
          `replaces span "${target.spanId}" and both ran on model "${model}". A fallback is ` +
          `a retry that moves the work somewhere else, so a fallback to the same model is ` +
          `just a retry, and tagging it otherwise makes per model spend attribution wrong ` +
          `in both directions. Record it with intent "retry", or set the model this attempt ` +
          `actually used.`,
        'badSequence',
        [spanId, this.groupId, target.spanId],
      );
    }
    if (intent === 'retry' && target.model !== null && model !== null && target.model !== model) {
      throw new AttemptGraphError(
        `Attempt "${spanId}" was recorded as a retry in group "${this.groupId}", but it ` +
          `replaces span "${target.spanId}" on model "${target.model}" while running on ` +
          `model "${model}". A replacement that changes model is a fallback, and it is the ` +
          `case reconstruction from logs cannot find on its own because nothing about the ` +
          `request is the same, so it is the one worth tagging accurately. Record it with ` +
          `intent "fallback".`,
        'badSequence',
        [spanId, this.groupId, target.spanId],
      );
    }
    return target.spanId;
  }

  /**
   * The failure a new replacement attaches to.
   *
   * Scanning backwards for a failure nobody has replaced yet handles both
   * shapes with one rule: a serial retry chain always finds the attempt just
   * behind it, and an all-of fanout that lost one sample finds that sample
   * rather than whichever attempt happens to sit last in ordinal order.
   */
  private mostRecentUnreplacedFailure(): Pending | undefined {
    for (let i = this.attempts.length - 1; i >= 0; i -= 1) {
      const candidate = this.attempts[i];
      if (candidate === undefined) continue;
      if (!candidate.settled) continue;
      if (candidate.outcome !== 'error') continue;
      if (this.retried.has(candidate.spanId)) continue;
      return candidate;
    }
    return undefined;
  }
}

/** Collects groups and hands back a finished graph. */
export class AttemptRecorder {
  private readonly groups: GroupRecorder[] = [];
  private readonly spanIds = new Set<string>();

  openGroup(spec: OpenGroupSpec): GroupRecorder {
    if (spec.demand !== 'one-of' && spec.demand !== 'all-of') {
      throw new AttemptGraphError(
        `Group for operation "${spec.operation}" was opened with demand ` +
          `${JSON.stringify(spec.demand)}, which is neither "one-of" nor "all-of". How many ` +
          `results the caller keeps is the one fact a span tree never records, so it has to ` +
          `be declared here or it is lost. Pass "one-of" for retries, fallbacks and hedges, ` +
          `and "all-of" for a sample fanout.`,
        'badInput',
        [],
      );
    }
    if (spec.expectedWidth !== undefined) {
      if (!Number.isInteger(spec.expectedWidth) || spec.expectedWidth < 1) {
        throw new AttemptGraphError(
          `Group for operation "${spec.operation}" was opened with expectedWidth ` +
            `${String(spec.expectedWidth)}, which is not a whole number of at least one. ` +
            `expectedWidth is the check that a fanout which lost attempts to a crash fails ` +
            `loudly instead of reporting a narrower fanout and a smaller bill, so a ` +
            `nonsensical value disables the only guard on that. Pass the number of samples ` +
            `you intend to collect, or leave it off.`,
          'badInput',
          [],
        );
      }
      if (spec.demand !== 'all-of') {
        throw new AttemptGraphError(
          `Group for operation "${spec.operation}" was opened with demand "one-of" and an ` +
            `expectedWidth of ${spec.expectedWidth}. A one-of group has no intended width: ` +
            `it runs as many attempts as recovery happens to need, and pinning that number ` +
            `in advance would turn a request that recovered on the first retry into a ` +
            `failure. Drop expectedWidth, or open the group with demand "all-of".`,
          'badInput',
          [],
        );
      }
    }

    const parentSpanId = spec.parentSpanId ?? null;
    const groupId = spec.groupId ?? `grp-${this.groups.length + 1}`;
    if (this.groups.some((g) => g.groupId === groupId)) {
      throw new AttemptGraphError(
        `Group id "${groupId}" was opened twice. Group ids are how attempts find each other ` +
          `after the trace is written, and two groups sharing one id merge into a single ` +
          `group whose width, cost and success are the sum of two unrelated requests. Give ` +
          `every group a unique id.`,
        'duplicateSpan',
        [groupId],
      );
    }
    const recorder = new GroupRecorder(
      groupId,
      parentSpanId,
      spec.operation,
      spec.demand,
      spec.expectedWidth,
      (spanId) => this.claimSpanId(spanId),
    );
    this.groups.push(recorder);
    return recorder;
  }

  /** Closes anything still open and returns the graph. */
  build(): AttemptGraph {
    return { groups: this.groups.map((g) => g.close()) };
  }

  private claimSpanId(spanId: string): void {
    if (typeof spanId !== 'string' || spanId.length === 0) {
      throw new AttemptGraphError(
        `An attempt was recorded with span id ${JSON.stringify(spanId)}, which is not a ` +
          `non empty string. Span ids are the only handle an attempt has, so a blank one ` +
          `collides with every other blank one and merges unrelated attempts into a single ` +
          `group. Pass the span id your tracer assigned.`,
        'badInput',
        [],
      );
    }
    if (this.spanIds.has(spanId)) {
      throw new AttemptGraphError(
        `Span id "${spanId}" was recorded twice. Span ids identify attempts across the whole ` +
          `graph, so a repeat means either two attempts share an id or one attempt was ` +
          `recorded twice, and both make the attempt count and the cost total wrong in a way ` +
          `nothing downstream can detect. Give every attempt a unique span id.`,
        'duplicateSpan',
        [spanId],
      );
    }
    this.spanIds.add(spanId);
  }
}
