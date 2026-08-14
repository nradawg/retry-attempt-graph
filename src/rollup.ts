import { AttemptGraphError, quoteList } from './errors.js';
import type { Attempt, AttemptGraph, AttemptGroup, AttemptIntent } from './types.js';

/**
 * The metrics, and why they are shaped like this.
 *
 * Two denominators exist and they are not interchangeable. An ATTEMPT is one
 * dispatched call. A REQUEST is one result the caller needed. A one-of group
 * of three attempts is three attempts and one request; an all-of group of
 * five is five attempts and five requests. Every reported failure of this
 * kind comes from using one number where the other belongs:
 *
 *   A request that failed once and succeeded on the retry has an attempt
 *   success rate of 50 percent and a request success rate of 100 percent.
 *   Publishing the first as "success rate" makes recovery look like failure,
 *   and the same spend then looks like deliberate parallel sampling.
 *
 *   A five way self consistency fanout collapsed to one request reports one
 *   fifth of what it cost. The bill does not move; the report does.
 *
 * So both denominators are always returned, never one, and cost is split by
 * what the caller actually consumed rather than by what happened to succeed.
 */

export interface RollupOptions {
  /**
   * Include groups whose shape came from a policy rather than from the trace.
   * Off by default: an assumed group is the operator's belief about their own
   * instrumentation, and a spend report should say which parts of it rest on
   * a belief.
   */
  includeAssumed?: boolean;
}

export interface Rollup {
  groups: number;
  attempts: number;
  /** One per one-of group, plus the full width of every all-of group. */
  logicalRequests: number;
  requestsSucceeded: number;
  requestsFailed: number;
  attemptsSucceeded: number;
  attemptsFailed: number;
  /** Null rather than NaN when the denominator is zero. */
  requestSuccessRate: number | null;
  attemptSuccessRate: number | null;
  /** Every attempt's cost, always. Nothing is ever dropped from this. */
  totalCostUnits: number;
  /** Cost of the attempts whose results the caller kept. */
  intendedCostUnits: number;
  /** Everything else: failures, superseded attempts, losing hedges. */
  redundantCostUnits: number;
  costByIntent: Record<AttemptIntent, number>;
  /** One-of groups that failed at least once and still delivered a result. */
  recoveredRequests: number;
  /** One-of groups where no attempt succeeded. */
  unrecoveredRequests: number;
}

const EMPTY_COST_BY_INTENT = (): Record<AttemptIntent, number> => ({
  primary: 0,
  retry: 0,
  fallback: 0,
  hedge: 0,
  sample: 0,
});

export function rollup(graph: AttemptGraph, options: RollupOptions = {}): Rollup {
  if (options.includeAssumed !== true) {
    const assumed = graph.groups.filter((g) => g.confidence === 'assumed');
    if (assumed.length > 0) {
      throw new AttemptGraphError(
        `${assumed.length} group(s) in this graph have confidence "assumed" ` +
          `(${quoteList(assumed.slice(0, 5).map((g) => g.groupId))}${assumed.length > 5 ? ', and more' : ''}). ` +
          `An assumed group got its shape from a policy you supplied rather than from ` +
          `anything the trace records, and the two readings of that shape differ by the full ` +
          `width of the group in the request count and by everything above one attempt in ` +
          `the bill. Pass includeAssumed to fold them in knowingly, or tag those call sites ` +
          `so the shape stops being a belief.`,
        'untrusted',
        assumed.map((g) => g.groupId),
      );
    }
  }

  const out: Rollup = {
    groups: graph.groups.length,
    attempts: 0,
    logicalRequests: 0,
    requestsSucceeded: 0,
    requestsFailed: 0,
    attemptsSucceeded: 0,
    attemptsFailed: 0,
    requestSuccessRate: null,
    attemptSuccessRate: null,
    totalCostUnits: 0,
    intendedCostUnits: 0,
    redundantCostUnits: 0,
    costByIntent: EMPTY_COST_BY_INTENT(),
    recoveredRequests: 0,
    unrecoveredRequests: 0,
  };

  for (const group of graph.groups) {
    assertOrdered(group);
    const attempts = group.attempts;
    out.attempts += attempts.length;

    for (const attempt of attempts) {
      out.totalCostUnits += attempt.costUnits;
      out.costByIntent[attempt.intent] += attempt.costUnits;
      if (attempt.outcome === 'ok') out.attemptsSucceeded += 1;
      else out.attemptsFailed += 1;
    }

    if (group.demand === 'all-of') {
      // Every attempt is a result the caller wanted, so the group is worth its
      // width in the denominator and every successful attempt in the numerator.
      // This is the half that a collapse-by-name model throws away.
      out.logicalRequests += attempts.length;
      for (const attempt of attempts) {
        if (attempt.outcome === 'ok') {
          out.requestsSucceeded += 1;
          out.intendedCostUnits += attempt.costUnits;
        } else {
          out.requestsFailed += 1;
          out.redundantCostUnits += attempt.costUnits;
        }
      }
      continue;
    }

    // One-of: the caller needed one result, so the group is one request no
    // matter how many attempts it took. This is the half that a count-every-
    // attempt model throws away.
    out.logicalRequests += 1;
    // The result the caller kept is the first one that ARRIVED, not the first
    // one dispatched. For a serial chain those are the same attempt, but a
    // hedge exists precisely because the later attempt can finish first, and
    // charging its cost to redundancy would report the winning call as waste.
    const winner = firstSettledSuccess(attempts);
    if (winner === undefined) {
      out.requestsFailed += 1;
      out.unrecoveredRequests += 1;
      for (const attempt of attempts) out.redundantCostUnits += attempt.costUnits;
      continue;
    }
    out.requestsSucceeded += 1;
    if (attempts.some((a) => a.outcome === 'error')) out.recoveredRequests += 1;
    out.intendedCostUnits += winner.costUnits;
    for (const attempt of attempts) {
      if (attempt.spanId !== winner.spanId) out.redundantCostUnits += attempt.costUnits;
    }
  }

  out.requestSuccessRate =
    out.logicalRequests === 0 ? null : out.requestsSucceeded / out.logicalRequests;
  out.attemptSuccessRate = out.attempts === 0 ? null : out.attemptsSucceeded / out.attempts;
  return out;
}

/**
 * The two wrong answers, side by side with the right one.
 *
 * This exists because the failure is not visible in the abstract. The whole
 * argument for carrying a group id is the size of the gap between these
 * numbers on a real trace, and the gap is easier to argue with than the
 * reasoning that predicts it.
 */
export interface NaiveComparison {
  correct: { requests: number; successRate: number | null; costUnits: number };
  /** Every span is its own request. Recovery reads as failure. */
  countEveryAttempt: { requests: number; successRate: number | null; costUnits: number };
  /** One span kept per parent and operation. A fanout reads as one call. */
  collapseByOperation: { requests: number; successRate: number | null; costUnits: number };
}

export function compareNaiveModels(graph: AttemptGraph): NaiveComparison {
  const totals = rollup(graph, { includeAssumed: true });

  let keptSucceeded = 0;
  let keptCost = 0;
  const kept = new Map<string, { startedAt: number; ok: boolean; cost: number }>();
  for (const group of graph.groups) {
    for (const attempt of group.attempts) {
      // The collapse key is what a span tree offers with no attempt model at
      // all: same parent, same operation name. A fallback lands under a
      // different name and survives the collapse, which is why collapsing
      // does not even undercount consistently.
      const key = `${attempt.parentSpanId ?? ''} ${attempt.operation}`;
      const seen = kept.get(key);
      if (seen === undefined || attempt.startedAt > seen.startedAt) {
        kept.set(key, {
          startedAt: attempt.startedAt,
          ok: attempt.outcome === 'ok',
          cost: attempt.costUnits,
        });
      }
    }
  }
  for (const entry of kept.values()) {
    if (entry.ok) keptSucceeded += 1;
    keptCost += entry.cost;
  }

  return {
    correct: {
      requests: totals.logicalRequests,
      successRate: totals.requestSuccessRate,
      costUnits: totals.totalCostUnits,
    },
    countEveryAttempt: {
      requests: totals.attempts,
      successRate: totals.attemptSuccessRate,
      costUnits: totals.totalCostUnits,
    },
    collapseByOperation: {
      requests: kept.size,
      successRate: kept.size === 0 ? null : keptSucceeded / kept.size,
      costUnits: keptCost,
    },
  };
}

/** Earliest finishing success, with dispatch order breaking exact ties. */
function firstSettledSuccess(attempts: readonly Attempt[]): Attempt | undefined {
  let best: Attempt | undefined;
  for (const attempt of attempts) {
    if (attempt.outcome !== 'ok') continue;
    if (best === undefined) {
      best = attempt;
      continue;
    }
    if (attempt.endedAt < best.endedAt) best = attempt;
    else if (attempt.endedAt === best.endedAt && attempt.ordinal < best.ordinal) best = attempt;
  }
  return best;
}

/**
 * Guards the one invariant every consumer of a group depends on.
 *
 * Ordinal is dispatch order and position in the list is what every reader
 * actually iterates, so the two disagreeing means the group was assembled
 * wrong. A group built by hand with a duplicated or shuffled ordinal reports
 * a hedge as the primary attempt and a primary as a replacement, which moves
 * spend between the intended and redundant columns with nothing to flag it.
 */
function assertOrdered(group: AttemptGroup): void {
  for (let i = 0; i < group.attempts.length; i += 1) {
    const attempt = group.attempts[i];
    if (attempt === undefined) continue;
    if (attempt.ordinal !== i) {
      throw new AttemptGraphError(
        `Group "${group.groupId}" lists attempt "${attempt.spanId}" at position ${i} with ` +
          `ordinal ${attempt.ordinal}. The rollup reads dispatch order straight off this ` +
          `list to decide which attempt is the one the caller kept, so a list out of order ` +
          `attributes the intended cost to an arbitrary attempt and reports a request that ` +
          `recovered as one that never failed. Sort each group's attempts by ordinal before ` +
          `rolling up.`,
        'badInput',
        [group.groupId, attempt.spanId],
      );
    }
  }
}
