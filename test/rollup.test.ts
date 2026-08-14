import { describe, expect, it } from 'vitest';
import { AttemptRecorder, compareNaiveModels, reconstruct, rollup } from '../src/index.js';
import type { AttemptGraph } from '../src/index.js';
import { fanout, retryChain, span } from './helpers.js';

/** A recorded five way self consistency fanout, all five results kept. */
function recordedFanout(width = 5, costEach = 40): AttemptGraph {
  const rec = new AttemptRecorder();
  const g = rec.openGroup({
    operation: 'llm.generate',
    parentSpanId: 'turn-1',
    demand: 'all-of',
    expectedWidth: width,
  });
  for (let i = 0; i < width; i += 1) g.begin({ spanId: `s${i}`, intent: 'sample', startedAt: i });
  for (let i = 0; i < width; i += 1) {
    g.settle(`s${i}`, { outcome: 'ok', endedAt: 300 + i, costUnits: costEach });
  }
  return rec.build();
}

describe('rollup: the two denominators', () => {
  it('reports a recovered request as one request at 100 percent', () => {
    const { graph } = reconstruct(retryChain());
    const totals = rollup(graph);
    expect(totals.logicalRequests).toBe(1);
    expect(totals.requestsSucceeded).toBe(1);
    expect(totals.requestSuccessRate).toBe(1);
    expect(totals.recoveredRequests).toBe(1);
  });

  it('still reports the attempt level rate, which is the 50 percent figure', () => {
    const totals = rollup(reconstruct(retryChain()).graph);
    expect(totals.attempts).toBe(2);
    expect(totals.attemptSuccessRate).toBe(0.5);
    // Both are true at once. Publishing either one alone is where the bug is.
    expect(totals.requestSuccessRate).not.toBe(totals.attemptSuccessRate);
  });

  it('gives a five way fanout five requests, not one', () => {
    const totals = rollup(recordedFanout(5));
    expect(totals.groups).toBe(1);
    expect(totals.attempts).toBe(5);
    expect(totals.logicalRequests).toBe(5);
    expect(totals.requestsSucceeded).toBe(5);
    expect(totals.totalCostUnits).toBe(200);
  });

  it('counts each failed sample of an all-of group as its own failed request', () => {
    const rec = new AttemptRecorder();
    const g = rec.openGroup({ operation: 'op', demand: 'all-of', expectedWidth: 3 });
    for (const id of ['s1', 's2', 's3']) g.begin({ spanId: id, intent: 'sample', startedAt: 0 });
    g.settle('s1', { outcome: 'ok', endedAt: 10, costUnits: 10 });
    g.settle('s2', { outcome: 'error', endedAt: 11, costUnits: 2 });
    g.settle('s3', { outcome: 'ok', endedAt: 12, costUnits: 10 });

    const totals = rollup(rec.build());
    expect(totals.logicalRequests).toBe(3);
    expect(totals.requestsSucceeded).toBe(2);
    expect(totals.requestsFailed).toBe(1);
    expect(totals.requestSuccessRate).toBeCloseTo(2 / 3);
  });

  it('counts a chain that never succeeded once, as one unrecovered request', () => {
    const { graph } = reconstruct([
      span({ spanId: 'a1', startedAt: 0, endedAt: 50, outcome: 'error', costUnits: 12 }),
      span({ spanId: 'a2', startedAt: 100, endedAt: 150, outcome: 'error', costUnits: 12 }),
    ]);
    const totals = rollup(graph);
    expect(totals.logicalRequests).toBe(1);
    expect(totals.requestsFailed).toBe(1);
    expect(totals.unrecoveredRequests).toBe(1);
    expect(totals.recoveredRequests).toBe(0);
    expect(totals.requestSuccessRate).toBe(0);
  });
});

describe('rollup: cost attribution', () => {
  it('splits a retry chain into the winning call and the waste', () => {
    const totals = rollup(reconstruct(retryChain()).graph);
    expect(totals.totalCostUnits).toBe(85);
    expect(totals.intendedCostUnits).toBe(45);
    expect(totals.redundantCostUnits).toBe(40);
  });

  it('charges nothing to redundancy for a clean fanout', () => {
    const totals = rollup(recordedFanout(5));
    expect(totals.intendedCostUnits).toBe(200);
    expect(totals.redundantCostUnits).toBe(0);
  });

  it('always splits the total exactly, whatever the shape', () => {
    const graphs = [
      reconstruct(retryChain()).graph,
      recordedFanout(4, 25),
      reconstruct(fanout(3), { demandPolicy: () => 'one-of' }).graph,
    ];
    for (const graph of graphs) {
      const totals = rollup(graph, { includeAssumed: true });
      expect(totals.intendedCostUnits + totals.redundantCostUnits).toBe(totals.totalCostUnits);
    }
  });

  it('credits the hedge that actually returned first', () => {
    const rec = new AttemptRecorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.begin({ spanId: 'a2', intent: 'hedge', startedAt: 20 });
    g.settle('a2', { outcome: 'ok', endedAt: 60, costUnits: 9 });
    g.settle('a1', { outcome: 'ok', endedAt: 400, costUnits: 30 });

    const totals = rollup(rec.build());
    expect(totals.logicalRequests).toBe(1);
    expect(totals.intendedCostUnits).toBe(9);
    expect(totals.redundantCostUnits).toBe(30);
    // Nothing failed, so this is not recovery even though a later attempt won.
    expect(totals.recoveredRequests).toBe(0);
  });

  it('breaks an exact finish time tie on dispatch order', () => {
    const rec = new AttemptRecorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.begin({ spanId: 'a2', intent: 'hedge', startedAt: 0 });
    g.settle('a1', { outcome: 'ok', endedAt: 50, costUnits: 7 });
    g.settle('a2', { outcome: 'ok', endedAt: 50, costUnits: 3 });
    expect(rollup(rec.build()).intendedCostUnits).toBe(7);
  });

  it('breaks cost down by intent', () => {
    const rec = new AttemptRecorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0, model: 'gpt-4o' });
    g.settle('a1', { outcome: 'error', endedAt: 10, costUnits: 5 });
    g.begin({ spanId: 'a2', intent: 'fallback', startedAt: 20, model: 'claude-3-5-sonnet' });
    g.settle('a2', { outcome: 'ok', endedAt: 40, costUnits: 11 });

    const totals = rollup(rec.build());
    expect(totals.costByIntent.primary).toBe(5);
    expect(totals.costByIntent.fallback).toBe(11);
    expect(totals.costByIntent.retry).toBe(0);
  });

  it('treats a missing costUnits as zero rather than dropping the attempt', () => {
    const { graph } = reconstruct([
      span({ spanId: 'a1', startedAt: 0, endedAt: 50, outcome: 'error' }),
      span({ spanId: 'a2', startedAt: 100, endedAt: 150, costUnits: 20 }),
    ]);
    const totals = rollup(graph);
    expect(totals.attempts).toBe(2);
    expect(totals.totalCostUnits).toBe(20);
  });
});

describe('rollup: what it refuses', () => {
  it('refuses groups whose shape is only assumed', () => {
    const { graph } = reconstruct(fanout(5), { demandPolicy: () => 'all-of' });
    expect(() => rollup(graph)).toThrowError(/confidence "assumed"/);
    expect(rollup(graph, { includeAssumed: true }).logicalRequests).toBe(5);
  });

  it('names the assumed groups it refused', () => {
    const { graph } = reconstruct(fanout(2), { demandPolicy: () => 'all-of' });
    try {
      rollup(graph);
      throw new Error('rollup should have refused');
    } catch (error) {
      expect((error as Error).message).toContain(graph.groups[0]!.groupId);
    }
  });

  it('refuses a group whose attempts are out of ordinal order', () => {
    const graph = reconstruct(retryChain()).graph;
    const group = graph.groups[0]!;
    group.attempts.reverse();
    expect(() => rollup(graph)).toThrowError(/Sort each group's attempts by ordinal/);
  });

  it('returns null rates rather than NaN on an empty graph', () => {
    const totals = rollup({ groups: [] });
    expect(totals.requestSuccessRate).toBeNull();
    expect(totals.attemptSuccessRate).toBeNull();
    expect(totals.totalCostUnits).toBe(0);
  });
});

describe('compareNaiveModels: the two wrong answers, measured', () => {
  it('shows counting every attempt reporting a recovered request as 50 percent', () => {
    const comparison = compareNaiveModels(reconstruct(retryChain()).graph);
    expect(comparison.correct).toEqual({ requests: 1, successRate: 1, costUnits: 85 });
    expect(comparison.countEveryAttempt.requests).toBe(2);
    expect(comparison.countEveryAttempt.successRate).toBe(0.5);
  });

  it('shows collapsing by name cutting a five way fanout to one fifth of its cost', () => {
    const comparison = compareNaiveModels(recordedFanout(5, 40));
    expect(comparison.correct.requests).toBe(5);
    expect(comparison.correct.costUnits).toBe(200);
    expect(comparison.collapseByOperation.requests).toBe(1);
    expect(comparison.collapseByOperation.costUnits).toBe(40);
    const shortfall =
      1 - comparison.collapseByOperation.costUnits / comparison.correct.costUnits;
    expect(shortfall).toBeCloseTo(0.8);
  });

  it('shows collapsing by name failing to collapse a cross provider fallback', () => {
    const { graph } = reconstruct(
      [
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
      ],
      { fallbackFamilies: [['openai.chat', 'anthropic.messages']] },
    );
    const comparison = compareNaiveModels(graph);
    expect(comparison.correct.requests).toBe(1);
    // Two names, so the collapse keeps both and reports two requests and the
    // full bill. Collapsing does not even undercount consistently.
    expect(comparison.collapseByOperation.requests).toBe(2);
    expect(comparison.collapseByOperation.costUnits).toBe(65);
  });

  it('agrees with the correct model when every group holds one attempt', () => {
    const { graph } = reconstruct([
      span({ spanId: 'a1', parentSpanId: 'turn-1', startedAt: 0, endedAt: 10, costUnits: 3 }),
      span({ spanId: 'b1', parentSpanId: 'turn-2', startedAt: 0, endedAt: 10, costUnits: 4 }),
    ]);
    const comparison = compareNaiveModels(graph);
    expect(comparison.correct).toEqual(comparison.countEveryAttempt);
    expect(comparison.correct).toEqual(comparison.collapseByOperation);
  });

  it('reports null rates on an empty graph instead of dividing by zero', () => {
    const comparison = compareNaiveModels({ groups: [] });
    expect(comparison.correct.successRate).toBeNull();
    expect(comparison.collapseByOperation.successRate).toBeNull();
  });
});
