import type { RawSpan } from '../src/types.js';

/** Builds a span with the boring fields already filled in. */
export function span(
  init: Partial<RawSpan> & { spanId: string; startedAt: number; endedAt: number },
): RawSpan {
  return {
    parentSpanId: 'turn-1',
    operation: 'llm.generate',
    outcome: 'ok',
    ...init,
  };
}

/** A failed attempt followed by a successful replacement, the canonical retry. */
export function retryChain(): RawSpan[] {
  return [
    span({ spanId: 'a1', startedAt: 0, endedAt: 100, outcome: 'error', costUnits: 40 }),
    span({ spanId: 'a2', startedAt: 150, endedAt: 260, outcome: 'ok', costUnits: 45 }),
  ];
}

/** Five concurrent calls, the canonical self consistency fanout. */
export function fanout(width = 5): RawSpan[] {
  return Array.from({ length: width }, (_unused, i) =>
    span({ spanId: `s${i}`, startedAt: i, endedAt: 300 + i, outcome: 'ok', costUnits: 40 }),
  );
}
