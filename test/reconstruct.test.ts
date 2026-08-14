import { describe, expect, it } from 'vitest';
import { AttemptGraphError, reconstruct } from '../src/index.js';
import type { AttemptGroup } from '../src/index.js';
import { fanout, retryChain, span } from './helpers.js';

function only(groups: AttemptGroup[]): AttemptGroup {
  expect(groups).toHaveLength(1);
  return groups[0]!;
}

describe('reconstruct: the shape the trace settles on its own', () => {
  it('reads a failure followed by a success as one one-of group', () => {
    const { graph, unresolved } = reconstruct(retryChain());
    expect(unresolved).toEqual([]);
    const group = only(graph.groups);
    expect(group.demand).toBe('one-of');
    expect(group.basis).toBe('failure-chain');
    expect(group.confidence).toBe('inferred');
    expect(group.waves).toBe(2);
    expect(group.attempts.map((a) => a.intent)).toEqual(['primary', 'retry']);
  });

  it('keeps a chain that never succeeded as one request, not three', () => {
    const { graph } = reconstruct([
      span({ spanId: 'a1', startedAt: 0, endedAt: 50, outcome: 'error' }),
      span({ spanId: 'a2', startedAt: 100, endedAt: 150, outcome: 'error' }),
      span({ spanId: 'a3', startedAt: 200, endedAt: 250, outcome: 'error' }),
    ]);
    const group = only(graph.groups);
    expect(group.demand).toBe('one-of');
    expect(group.attempts).toHaveLength(3);
    expect(group.waves).toBe(3);
  });

  it('leaves a lone span as a singleton group', () => {
    const { graph, unresolved } = reconstruct([span({ spanId: 'a1', startedAt: 0, endedAt: 10 })]);
    expect(unresolved).toEqual([]);
    expect(only(graph.groups).basis).toBe('singleton');
  });

  it('never groups spans that have no parent', () => {
    const { graph } = reconstruct([
      span({ spanId: 'r1', parentSpanId: null, startedAt: 0, endedAt: 50, outcome: 'error' }),
      span({ spanId: 'r2', parentSpanId: null, startedAt: 100, endedAt: 150 }),
    ]);
    expect(graph.groups).toHaveLength(2);
    expect(graph.groups.every((g) => g.basis === 'singleton')).toBe(true);
  });

  it('produces deterministic group ids', () => {
    const first = reconstruct(retryChain()).graph.groups.map((g) => g.groupId);
    const second = reconstruct([...retryChain()].reverse()).graph.groups.map((g) => g.groupId);
    expect(first).toEqual(second);
  });
});

describe('reconstruct: refusing rather than picking a side', () => {
  it('refuses a concurrent fanout because demand is not in the trace', () => {
    const { graph, unresolved } = reconstruct(fanout(5));
    expect(graph.groups).toEqual([]);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]!.reason).toBe('demand');
    expect(unresolved[0]!.spanIds).toHaveLength(5);
    expect(unresolved[0]!.message).toContain('hedge');
  });

  it('refuses two sequential successes, which are two requests or two samples', () => {
    const { graph, unresolved } = reconstruct([
      span({ spanId: 'a1', startedAt: 0, endedAt: 50 }),
      span({ spanId: 'a2', startedAt: 100, endedAt: 150 }),
    ]);
    expect(graph.groups).toEqual([]);
    expect(unresolved[0]!.reason).toBe('grouping');
    expect(unresolved[0]!.message).toContain('onSuccessfulPredecessor');
  });

  it('refuses a boundary that falls inside the clock tolerance', () => {
    const { unresolved } = reconstruct(
      [
        span({ spanId: 'a1', startedAt: 0, endedAt: 100, outcome: 'error' }),
        span({ spanId: 'a2', startedAt: 102, endedAt: 200 }),
      ],
      { clockToleranceMs: 5 },
    );
    expect(unresolved[0]!.reason).toBe('dispatch');
    expect(unresolved[0]!.message).toContain('5 ms clock tolerance');
  });

  it('resolves the same pair once the tolerance is smaller than the gap', () => {
    const { graph, unresolved } = reconstruct(
      [
        span({ spanId: 'a1', startedAt: 0, endedAt: 100, outcome: 'error' }),
        span({ spanId: 'a2', startedAt: 102, endedAt: 200 }),
      ],
      { clockToleranceMs: 1 },
    );
    expect(unresolved).toEqual([]);
    expect(only(graph.groups).attempts).toHaveLength(2);
  });

  it('refuses a fanout that failed and was topped up, since it is not a strict chain', () => {
    const { graph, unresolved } = reconstruct([
      span({ spanId: 's1', startedAt: 0, endedAt: 100, outcome: 'error' }),
      span({ spanId: 's2', startedAt: 1, endedAt: 101, outcome: 'error' }),
      span({ spanId: 's3', startedAt: 2, endedAt: 102, outcome: 'error' }),
      span({ spanId: 's4', startedAt: 200, endedAt: 300 }),
    ]);
    expect(graph.groups).toEqual([]);
    expect(unresolved[0]!.reason).toBe('demand');
  });

  it('refuses untagged spans sitting beside a tagged group in the same family', () => {
    const { unresolved } = reconstruct([
      span({
        spanId: 't1',
        startedAt: 0,
        endedAt: 100,
        outcome: 'error',
        attemptGroupId: 'g1',
        ordinal: 0,
        intent: 'primary',
      }),
      span({
        spanId: 't2',
        startedAt: 150,
        endedAt: 250,
        attemptGroupId: 'g1',
        ordinal: 1,
        intent: 'retry',
      }),
      span({ spanId: 'u1', startedAt: 400, endedAt: 500 }),
    ]);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]!.reason).toBe('grouping');
    expect(unresolved[0]!.spanIds).toEqual(['u1']);
  });
});

describe('reconstruct: evidence that resolves what refusal would otherwise block', () => {
  it('splits on unrelated sibling work wedged into the gap', () => {
    const { graph, unresolved } = reconstruct([
      span({ spanId: 'a1', startedAt: 0, endedAt: 100 }),
      span({ spanId: 'tool', operation: 'tool.search', startedAt: 110, endedAt: 150 }),
      span({ spanId: 'a2', startedAt: 200, endedAt: 300 }),
    ]);
    expect(unresolved).toEqual([]);
    const generates = graph.groups.filter((g) => g.operation === 'llm.generate');
    expect(generates).toHaveLength(2);
    expect(generates.every((g) => g.confidence === 'inferred')).toBe(true);
    expect(generates.some((g) => g.evidence.includes('split:interleaved'))).toBe(true);
  });

  it('splits on policy only when asked, and marks the result assumed', () => {
    const { graph } = reconstruct(
      [
        span({ spanId: 'a1', startedAt: 0, endedAt: 50 }),
        span({ spanId: 'a2', startedAt: 100, endedAt: 150 }),
      ],
      { onSuccessfulPredecessor: 'split' },
    );
    expect(graph.groups).toHaveLength(2);
    expect(graph.groups.map((g) => g.confidence)).toContain('assumed');
  });

  it('splits a failure chain when maxGapMs says the wait was too long', () => {
    const spans = [
      span({ spanId: 'a1', startedAt: 0, endedAt: 100, outcome: 'error' }),
      span({ spanId: 'a2', startedAt: 900_000, endedAt: 900_100 }),
    ];
    expect(only(reconstruct(spans).graph.groups).attempts).toHaveLength(2);
    const split = reconstruct(spans, { maxGapMs: 60_000 }).graph;
    expect(split.groups).toHaveLength(2);
    expect(split.groups.some((g) => g.evidence.includes('split:max-gap'))).toBe(true);
  });

  it('takes demand from a policy and marks it assumed', () => {
    const { graph, unresolved } = reconstruct(fanout(5), {
      demandPolicy: (q) => (q.waves === 1 && q.width > 1 ? 'all-of' : undefined),
    });
    expect(unresolved).toEqual([]);
    const group = only(graph.groups);
    expect(group.demand).toBe('all-of');
    expect(group.basis).toBe('policy');
    expect(group.confidence).toBe('assumed');
    expect(group.attempts.every((a) => a.intent === 'sample')).toBe(true);
  });

  it('names a concurrent one-of set primary plus hedges', () => {
    const { graph } = reconstruct(fanout(3), { demandPolicy: () => 'one-of' });
    expect(only(graph.groups).attempts.map((a) => a.intent)).toEqual([
      'primary',
      'hedge',
      'hedge',
    ]);
  });

  it('hands the policy the facts it needs to decide', () => {
    const seen: unknown[] = [];
    reconstruct(fanout(4), {
      demandPolicy: (q) => {
        seen.push(q);
        return 'all-of';
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      parentSpanId: 'turn-1',
      width: 4,
      waves: 1,
      operations: ['llm.generate'],
    });
  });
});

describe('reconstruct: the fallback case that signature matching cannot reach', () => {
  it('groups a model change under one operation name', () => {
    const { graph } = reconstruct([
      span({ spanId: 'a1', model: 'gpt-4o', startedAt: 0, endedAt: 100, outcome: 'error' }),
      span({ spanId: 'a2', model: 'gpt-4o-mini', startedAt: 150, endedAt: 260 }),
    ]);
    const group = only(graph.groups);
    expect(group.attempts.map((a) => a.intent)).toEqual(['primary', 'fallback']);
  });

  it('misses a cross provider fallback when nothing declares the family', () => {
    const spans = [
      span({
        spanId: 'a1',
        operation: 'openai.chat',
        model: 'gpt-4o',
        startedAt: 0,
        endedAt: 100,
        outcome: 'error',
        costUnits: 30,
      }),
      span({
        spanId: 'a2',
        operation: 'anthropic.messages',
        model: 'claude-3-5-sonnet',
        startedAt: 150,
        endedAt: 260,
        costUnits: 35,
      }),
    ];
    // Two singleton groups: one logical request counted as two, which is the
    // failure mode any signature or operation-name matcher inherits.
    const loose = reconstruct(spans).graph;
    expect(loose.groups).toHaveLength(2);
    expect(loose.groups.every((g) => g.basis === 'singleton')).toBe(true);

    const declared = reconstruct(spans, {
      fallbackFamilies: [['openai.chat', 'anthropic.messages']],
    }).graph;
    const group = only(declared.groups);
    expect(group.attempts.map((a) => a.intent)).toEqual(['primary', 'fallback']);
    expect(group.demand).toBe('one-of');
  });

  it('learns the family from a tagged group and applies it to untagged spans', () => {
    const spans = [
      span({
        spanId: 't1',
        parentSpanId: 'turn-0',
        operation: 'openai.chat',
        model: 'gpt-4o',
        startedAt: 0,
        endedAt: 100,
        outcome: 'error',
        attemptGroupId: 'g1',
        ordinal: 0,
        intent: 'primary',
      }),
      span({
        spanId: 't2',
        parentSpanId: 'turn-0',
        operation: 'anthropic.messages',
        model: 'claude-3-5-sonnet',
        startedAt: 150,
        endedAt: 260,
        attemptGroupId: 'g1',
        ordinal: 1,
        intent: 'fallback',
      }),
      span({
        spanId: 'u1',
        operation: 'openai.chat',
        model: 'gpt-4o',
        startedAt: 0,
        endedAt: 100,
        outcome: 'error',
      }),
      span({
        spanId: 'u2',
        operation: 'anthropic.messages',
        model: 'claude-3-5-sonnet',
        startedAt: 150,
        endedAt: 260,
      }),
    ];

    const learned = reconstruct(spans);
    expect(learned.learnedFamilies).toEqual([['anthropic.messages', 'openai.chat']]);
    expect(learned.graph.groups).toHaveLength(2);
    const rebuilt = learned.graph.groups.find((g) => g.groupId.startsWith('recon:'))!;
    expect(rebuilt.attempts.map((a) => a.spanId)).toEqual(['u1', 'u2']);
    expect(rebuilt.attempts[1]!.intent).toBe('fallback');

    const unlearned = reconstruct(spans, { learnFamilies: false });
    expect(unlearned.graph.groups).toHaveLength(3);
  });

  it('calls a replacement a retry when the model did not change', () => {
    const { graph } = reconstruct([
      span({ spanId: 'a1', model: 'm', startedAt: 0, endedAt: 100, outcome: 'error' }),
      span({ spanId: 'a2', model: 'm', startedAt: 150, endedAt: 260 }),
    ]);
    expect(only(graph.groups).attempts[1]!.intent).toBe('retry');
  });

  it('will not call a replacement a fallback when the earlier model is unknown', () => {
    const { graph } = reconstruct([
      span({ spanId: 'a1', startedAt: 0, endedAt: 100, outcome: 'error' }),
      span({ spanId: 'a2', model: 'gpt-4o', startedAt: 150, endedAt: 260 }),
    ]);
    expect(only(graph.groups).attempts[1]!.intent).toBe('retry');
  });
});

describe('reconstruct: tagged spans are authoritative', () => {
  it('trusts the tag over anything the timestamps suggest', () => {
    const { graph, unresolved } = reconstruct([
      span({
        spanId: 's1',
        startedAt: 0,
        endedAt: 300,
        attemptGroupId: 'g1',
        ordinal: 0,
        intent: 'sample',
        costUnits: 40,
      }),
      span({
        spanId: 's2',
        startedAt: 5,
        endedAt: 305,
        attemptGroupId: 'g1',
        ordinal: 1,
        intent: 'sample',
        costUnits: 40,
      }),
    ]);
    expect(unresolved).toEqual([]);
    const group = only(graph.groups);
    expect(group.demand).toBe('all-of');
    expect(group.basis).toBe('tagged');
    expect(group.confidence).toBe('recorded');
    expect(group.waves).toBe(1);
  });

  it('assigns waves to a tagged retry chain', () => {
    const { graph } = reconstruct([
      span({
        spanId: 'a1',
        startedAt: 0,
        endedAt: 100,
        outcome: 'error',
        attemptGroupId: 'g1',
        ordinal: 0,
        intent: 'primary',
      }),
      span({
        spanId: 'a2',
        startedAt: 200,
        endedAt: 300,
        attemptGroupId: 'g1',
        ordinal: 1,
        intent: 'retry',
      }),
    ]);
    expect(only(graph.groups).attempts.map((a) => a.wave)).toEqual([0, 1]);
  });

  it('refuses a group id reused across two parents', () => {
    expect(() =>
      reconstruct([
        span({
          spanId: 'a1',
          parentSpanId: 'turn-1',
          startedAt: 0,
          endedAt: 10,
          attemptGroupId: 'g1',
          ordinal: 0,
          intent: 'primary',
        }),
        span({
          spanId: 'a2',
          parentSpanId: 'turn-2',
          startedAt: 20,
          endedAt: 30,
          attemptGroupId: 'g1',
          ordinal: 1,
          intent: 'retry',
        }),
      ]),
    ).toThrowError(/different parents/);
  });

  it('refuses a gap in the ordinals', () => {
    expect(() =>
      reconstruct([
        span({
          spanId: 'a1',
          startedAt: 0,
          endedAt: 10,
          outcome: 'error',
          attemptGroupId: 'g1',
          ordinal: 0,
          intent: 'primary',
        }),
        span({
          spanId: 'a3',
          startedAt: 20,
          endedAt: 30,
          attemptGroupId: 'g1',
          ordinal: 2,
          intent: 'retry',
        }),
      ]),
    ).toThrowError(/whole numbers from 0 to 1/);
  });

  it('refuses a tagged span with no intent', () => {
    expect(() =>
      reconstruct([
        span({ spanId: 'a1', startedAt: 0, endedAt: 10, attemptGroupId: 'g1', ordinal: 0 }),
      ]),
    ).toThrowError(/no intent/);
  });

  it('refuses a tagged span with no ordinal', () => {
    expect(() =>
      reconstruct([
        span({ spanId: 'a1', startedAt: 0, endedAt: 10, attemptGroupId: 'g1', intent: 'primary' }),
      ]),
    ).toThrowError(/whole number at or above zero/);
  });

  it('refuses a group that opens with a retry', () => {
    expect(() =>
      reconstruct([
        span({
          spanId: 'a1',
          startedAt: 0,
          endedAt: 10,
          attemptGroupId: 'g1',
          ordinal: 0,
          intent: 'retry',
        }),
      ]),
    ).toThrowError(/opens at ordinal 0 with intent "retry"/);
  });

  it('refuses a group that mixes primary with sample', () => {
    expect(() =>
      reconstruct([
        span({
          spanId: 'a1',
          startedAt: 0,
          endedAt: 10,
          attemptGroupId: 'g1',
          ordinal: 0,
          intent: 'primary',
        }),
        span({
          spanId: 'a2',
          startedAt: 0,
          endedAt: 10,
          attemptGroupId: 'g1',
          ordinal: 1,
          intent: 'sample',
        }),
      ]),
    ).toThrowError(/no privileged first attempt/);
  });

  it('refuses a group that mixes sample with hedge', () => {
    expect(() =>
      reconstruct([
        span({
          spanId: 'a1',
          startedAt: 0,
          endedAt: 10,
          attemptGroupId: 'g1',
          ordinal: 0,
          intent: 'sample',
        }),
        span({
          spanId: 'a2',
          startedAt: 0,
          endedAt: 10,
          attemptGroupId: 'g1',
          ordinal: 1,
          intent: 'hedge',
        }),
      ]),
    ).toThrowError(/cannot be both/);
  });
});

describe('reconstruct: input guards', () => {
  it('refuses a duplicate span id', () => {
    expect(() =>
      reconstruct([
        span({ spanId: 'a1', startedAt: 0, endedAt: 10 }),
        span({ spanId: 'a1', startedAt: 20, endedAt: 30 }),
      ]),
    ).toThrowError(/appears twice/);
  });

  it('refuses a blank span id', () => {
    expect(() => reconstruct([span({ spanId: '', startedAt: 0, endedAt: 10 })])).toThrowError(
      /non empty string/,
    );
  });

  it('refuses a span that ends before it starts', () => {
    expect(() => reconstruct([span({ spanId: 'a1', startedAt: 100, endedAt: 10 })])).toThrowError(
      /before it starts/,
    );
  });

  it('refuses a NaN timestamp instead of letting it fall through a comparison', () => {
    try {
      reconstruct([span({ spanId: 'a1', startedAt: Number.NaN, endedAt: 10 })]);
      throw new Error('reconstruct should have refused');
    } catch (error) {
      const err = error as AttemptGraphError;
      expect(err.code).toBe('badInput');
      expect(err.message).toContain('neither concurrent with nor sequential to');
    }
  });

  it('refuses an outcome that is neither ok nor error', () => {
    expect(() =>
      reconstruct([
        span({ spanId: 'a1', startedAt: 0, endedAt: 10, outcome: 'failed' as 'ok' }),
      ]),
    ).toThrowError(/neither\s+"ok" nor "error"|neither "ok" nor "error"/);
  });

  it('refuses a negative cost', () => {
    expect(() =>
      reconstruct([span({ spanId: 'a1', startedAt: 0, endedAt: 10, costUnits: -1 })]),
    ).toThrowError(/poisons every total/);
  });

  it('refuses a nonsensical clock tolerance', () => {
    expect(() => reconstruct([], { clockToleranceMs: -1 })).toThrowError(/at or above\s*zero/);
    expect(() => reconstruct([], { clockToleranceMs: Number.NaN })).toThrowError(
      /at or above\s*zero/,
    );
  });

  it('handles an empty input', () => {
    const result = reconstruct([]);
    expect(result.graph.groups).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });
});
