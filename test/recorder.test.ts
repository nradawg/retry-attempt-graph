import { describe, expect, it } from 'vitest';
import { AttemptGraphError, AttemptRecorder } from '../src/index.js';

function recorder(): AttemptRecorder {
  return new AttemptRecorder();
}

describe('AttemptRecorder: shapes it accepts', () => {
  it('records a retry chain as one group of three attempts', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'llm.generate', demand: 'one-of', parentSpanId: 'turn-1' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0, model: 'm' });
    g.settle('a1', { outcome: 'error', endedAt: 10, costUnits: 5 });
    g.begin({ spanId: 'a2', intent: 'retry', startedAt: 20, model: 'm' });
    g.settle('a2', { outcome: 'error', endedAt: 30, costUnits: 5 });
    g.begin({ spanId: 'a3', intent: 'retry', startedAt: 40, model: 'm' });
    g.settle('a3', { outcome: 'ok', endedAt: 50, costUnits: 7 });

    const graph = rec.build();
    expect(graph.groups).toHaveLength(1);
    const group = graph.groups[0]!;
    expect(group.demand).toBe('one-of');
    expect(group.confidence).toBe('recorded');
    expect(group.attempts.map((a) => a.ordinal)).toEqual([0, 1, 2]);
    expect(group.attempts.map((a) => a.wave)).toEqual([0, 1, 2]);
  });

  it('puts concurrent samples in one wave', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'llm.generate', demand: 'all-of', expectedWidth: 3 });
    for (const id of ['s1', 's2', 's3']) g.begin({ spanId: id, intent: 'sample', startedAt: 0 });
    for (const id of ['s1', 's2', 's3']) g.settle(id, { outcome: 'ok', endedAt: 90, costUnits: 12 });

    const group = rec.build().groups[0]!;
    expect(group.waves).toBe(1);
    expect(group.attempts.map((a) => a.wave)).toEqual([0, 0, 0]);
    expect(group.demand).toBe('all-of');
  });

  it('keeps a hedge in the wave it shadows', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'llm.generate', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.begin({ spanId: 'a2', intent: 'hedge', startedAt: 20 });
    g.settle('a2', { outcome: 'ok', endedAt: 40, costUnits: 9 });
    g.settle('a1', { outcome: 'ok', endedAt: 80, costUnits: 9 });

    const group = rec.build().groups[0]!;
    expect(group.waves).toBe(1);
    expect(group.attempts.map((a) => a.intent)).toEqual(['primary', 'hedge']);
  });

  it('accepts a fallback that changes model', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'llm.generate', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0, model: 'gpt-4o' });
    g.settle('a1', { outcome: 'error', endedAt: 10 });
    g.begin({ spanId: 'a2', intent: 'fallback', startedAt: 20, model: 'claude-3-5-sonnet' });
    g.settle('a2', { outcome: 'ok', endedAt: 40, costUnits: 11 });

    const group = rec.build().groups[0]!;
    expect(group.attempts[1]!.intent).toBe('fallback');
    expect(group.attempts[1]!.model).toBe('claude-3-5-sonnet');
  });

  it('lets a retry top up a fanout that lost one sample', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'llm.generate', demand: 'all-of', expectedWidth: 3 });
    for (const id of ['s1', 's2', 's3']) g.begin({ spanId: id, intent: 'sample', startedAt: 0, model: 'm' });
    g.settle('s1', { outcome: 'ok', endedAt: 90, costUnits: 10 });
    g.settle('s2', { outcome: 'error', endedAt: 91, costUnits: 3 });
    g.settle('s3', { outcome: 'ok', endedAt: 92, costUnits: 10 });
    g.begin({ spanId: 's4', intent: 'retry', startedAt: 100, model: 'm' });
    g.settle('s4', { outcome: 'ok', endedAt: 190, costUnits: 10 });

    const group = rec.build().groups[0]!;
    expect(group.demand).toBe('all-of');
    expect(group.waves).toBe(2);
    expect(group.attempts.map((a) => a.intent)).toEqual(['sample', 'sample', 'sample', 'retry']);
  });

  it('closing twice returns the same frozen group', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.settle('a1', { outcome: 'ok', endedAt: 1 });
    expect(g.close()).toBe(g.close());
    expect(g.closed).toBe(true);
    expect(g.width).toBe(1);
  });
});

describe('AttemptRecorder: the concurrency rules that make the tag mean something', () => {
  it('refuses a retry opened while the attempt it replaces is still running', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of', groupId: 'g1' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    expect(() => g.begin({ spanId: 'a2', intent: 'retry', startedAt: 5 })).toThrowError(
      /still in\s+flight|still in flight/,
    );
    try {
      g.begin({ spanId: 'a2', intent: 'retry', startedAt: 5 });
      throw new Error('begin should have refused');
    } catch (error) {
      const err = error as AttemptGraphError;
      expect(err).toBeInstanceOf(AttemptGraphError);
      expect(err.code).toBe('badSequence');
      expect(err.message).toContain('hedge');
      expect(err.subjects).toContain('a1');
    }
    // A refusal must not burn the span id: the caller fixes the intent and
    // records the same span, rather than tripping over a duplicate id next.
    expect(() => g.begin({ spanId: 'a2', intent: 'hedge', startedAt: 5 })).not.toThrow();
  });

  it('refuses a hedge opened when nothing is in flight', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.settle('a1', { outcome: 'error', endedAt: 10 });
    expect(() => g.begin({ spanId: 'a2', intent: 'hedge', startedAt: 20 })).toThrowError(
      /nothing to\s*hedge|nothing to hedge/,
    );
  });

  it('refuses a retry that follows a success', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.settle('a1', { outcome: 'ok', endedAt: 10 });
    expect(() => g.begin({ spanId: 'a2', intent: 'retry', startedAt: 20 })).toThrowError(
      /Nothing retries a success/,
    );
  });

  it('refuses a second retry that claims an already replaced failure', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.settle('a1', { outcome: 'error', endedAt: 10 });
    g.begin({ spanId: 'a2', intent: 'retry', startedAt: 20 });
    g.settle('a2', { outcome: 'ok', endedAt: 30 });
    expect(() => g.begin({ spanId: 'a3', intent: 'retry', startedAt: 40 })).toThrowError(
      /already been replaced/,
    );
  });

  it('refuses a retry or fallback as the first attempt in a group', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    expect(() => g.begin({ spanId: 'a1', intent: 'retry', startedAt: 0 })).toThrowError(
      /first attempt/,
    );
    expect(() => g.begin({ spanId: 'a2', intent: 'fallback', startedAt: 0 })).toThrowError(
      /first attempt/,
    );
  });

  it('refuses a fallback that did not change model', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0, model: 'gpt-4o' });
    g.settle('a1', { outcome: 'error', endedAt: 10 });
    expect(() =>
      g.begin({ spanId: 'a2', intent: 'fallback', startedAt: 20, model: 'gpt-4o' }),
    ).toThrowError(/just a retry/);
  });

  it('refuses a retry that did change model', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0, model: 'gpt-4o' });
    g.settle('a1', { outcome: 'error', endedAt: 10 });
    expect(() =>
      g.begin({ spanId: 'a2', intent: 'retry', startedAt: 20, model: 'gpt-4o-mini' }),
    ).toThrowError(/is a fallback/);
  });
});

describe('AttemptRecorder: the demand rules', () => {
  it('refuses a primary in an all-of group', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'all-of' });
    expect(() => g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 })).toThrowError(
      /no privileged first attempt/,
    );
  });

  it('refuses a sample in a one-of group', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    expect(() => g.begin({ spanId: 'a1', intent: 'sample', startedAt: 0 })).toThrowError(
      /demand "one-of"/,
    );
  });

  it('refuses a hedge in an all-of group', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'all-of' });
    g.begin({ spanId: 's1', intent: 'sample', startedAt: 0 });
    expect(() => g.begin({ spanId: 'h1', intent: 'hedge', startedAt: 1 })).toThrowError(
      /thrown away when the original wins/,
    );
  });

  it('refuses a second primary', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.settle('a1', { outcome: 'error', endedAt: 5 });
    expect(() => g.begin({ spanId: 'a2', intent: 'primary', startedAt: 10 })).toThrowError(
      /at most one\s*primary|at most one primary/,
    );
  });

  it('refuses an unrecognised demand', () => {
    const rec = recorder();
    expect(() =>
      rec.openGroup({ operation: 'op', demand: 'best-effort' as unknown as 'one-of' }),
    ).toThrowError(/never records/);
  });

  it('refuses expectedWidth on a one-of group', () => {
    const rec = recorder();
    expect(() =>
      rec.openGroup({ operation: 'op', demand: 'one-of', expectedWidth: 3 }),
    ).toThrowError(/no intended width/);
  });

  it('refuses a nonsensical expectedWidth', () => {
    const rec = recorder();
    expect(() =>
      rec.openGroup({ operation: 'op', demand: 'all-of', expectedWidth: 0 }),
    ).toThrowError(/at least one/);
  });
});

describe('AttemptRecorder: closing', () => {
  it('refuses to close with attempts still in flight, and names them', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'all-of', groupId: 'g1' });
    g.begin({ spanId: 's1', intent: 'sample', startedAt: 0 });
    g.begin({ spanId: 's2', intent: 'sample', startedAt: 0 });
    g.settle('s1', { outcome: 'ok', endedAt: 5 });
    try {
      g.close();
      throw new Error('close should have refused');
    } catch (error) {
      const err = error as AttemptGraphError;
      expect(err.code).toBe('unsettled');
      expect(err.message).toContain('"s2"');
      expect(err.message).toContain('abandoned');
    }
  });

  it('refuses to close an empty group', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    expect(() => g.close()).toThrowError(/without recording a single attempt/);
  });

  it('refuses to close an all-of group narrower than it declared', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'all-of', expectedWidth: 5, groupId: 'g1' });
    for (const id of ['s1', 's2', 's3']) {
      g.begin({ spanId: id, intent: 'sample', startedAt: 0 });
      g.settle(id, { outcome: 'ok', endedAt: 10, costUnits: 4 });
    }
    expect(() => g.close()).toThrowError(/5 way fanout as a 3 way one/);
  });

  it('refuses to begin on a closed group', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.settle('a1', { outcome: 'ok', endedAt: 1 });
    g.close();
    expect(() => g.begin({ spanId: 'a2', intent: 'hedge', startedAt: 2 })).toThrowError(
      /already closed/,
    );
  });
});

describe('AttemptRecorder: identity and input guards', () => {
  it('refuses a span id used twice, even across groups', () => {
    const rec = recorder();
    const g1 = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g1.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    const g2 = rec.openGroup({ operation: 'op', demand: 'one-of' });
    expect(() => g2.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 })).toThrowError(
      /recorded twice/,
    );
  });

  it('refuses a blank span id', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    expect(() => g.begin({ spanId: '', intent: 'primary', startedAt: 0 })).toThrowError(
      /non empty string/,
    );
  });

  it('refuses a duplicate group id', () => {
    const rec = recorder();
    rec.openGroup({ operation: 'op', demand: 'one-of', groupId: 'g1' });
    expect(() => rec.openGroup({ operation: 'op', demand: 'one-of', groupId: 'g1' })).toThrowError(
      /opened twice/,
    );
  });

  it('refuses a NaN start time', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    expect(() => g.begin({ spanId: 'a1', intent: 'primary', startedAt: Number.NaN })).toThrowError(
      /not a finite number/,
    );
  });

  it('refuses settling a span the group never began', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    expect(() => g.settle('nope', { outcome: 'ok', endedAt: 1 })).toThrowError(
      /never recorded\s*an attempt|never recorded an attempt/,
    );
  });

  it('refuses settling the same span twice', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    g.settle('a1', { outcome: 'error', endedAt: 5 });
    expect(() => g.settle('a1', { outcome: 'ok', endedAt: 6 })).toThrowError(/settled twice/);
  });

  it('refuses a span that ends before it starts', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 100 });
    expect(() => g.settle('a1', { outcome: 'ok', endedAt: 90 })).toThrowError(/before it started/);
  });

  it('refuses a NaN or negative cost', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    expect(() =>
      g.settle('a1', { outcome: 'ok', endedAt: 1, costUnits: Number.NaN }),
    ).toThrowError(/poisons every total/);
    expect(() => g.settle('a1', { outcome: 'ok', endedAt: 1, costUnits: -3 })).toThrowError(
      /poisons every total/,
    );
  });

  it('build closes every open group and refuses if any is unsettled', () => {
    const rec = recorder();
    const g = rec.openGroup({ operation: 'op', demand: 'one-of' });
    g.begin({ spanId: 'a1', intent: 'primary', startedAt: 0 });
    expect(() => rec.build()).toThrowError(/still in\s*flight|still in flight/);
  });
});
