import { describe, expect, it } from 'vitest';
import { fromOtlp, reconstruct, rollup } from '../src/index.js';

const T0 = 1_700_000_000_000_000_000n;
const ns = (ms: number): string => String(T0 + BigInt(ms) * 1_000_000n);
const attr = (key: string, value: Record<string, unknown>) => ({ key, value });

function otlpSpan(init: {
  spanId: string;
  start: number;
  end: number;
  error?: boolean | string;
  model?: string;
  cost?: number;
  parent?: string;
  name?: string;
  extra?: unknown[];
}) {
  return {
    traceId: '5b8efff798038103d269b633813fc60c',
    spanId: init.spanId,
    parentSpanId: init.parent ?? 'aaaaaaaaaaaaaaaa',
    name: init.name ?? 'chat',
    kind: 3,
    startTimeUnixNano: ns(init.start),
    endTimeUnixNano: ns(init.end),
    attributes: [
      ...(init.model ? [attr('gen_ai.request.model', { stringValue: init.model })] : []),
      ...(init.cost !== undefined ? [attr('cost.units', { intValue: String(init.cost) })] : []),
      ...(init.extra ?? []),
    ],
    status: init.error
      ? { code: init.error === true ? 2 : init.error, message: 'rate limited' }
      : {},
  };
}

const wrap = (spans: unknown[]) => ({
  resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: 't' }, spans }] }],
});

describe('fromOtlp', () => {
  it('feeds a failed call and its fallback into reconstruct as one request', () => {
    const doc = wrap([
      otlpSpan({ spanId: '01', start: 0, end: 100, error: true, model: 'gpt-4o', cost: 40 }),
      otlpSpan({ spanId: '02', start: 150, end: 260, model: 'claude-3-5-sonnet', cost: 45 }),
    ]);
    const spans = fromOtlp(doc, { costAttribute: 'cost.units' });
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({
      spanId: '01',
      parentSpanId: 'aaaaaaaaaaaaaaaa',
      operation: 'chat',
      model: 'gpt-4o',
      outcome: 'error',
      errorKind: 'rate limited',
      costUnits: 40,
    });
    expect(spans[1]!.startedAt - spans[0]!.startedAt).toBe(150);
    expect(spans[1]!.endedAt - spans[1]!.startedAt).toBe(110);

    const { graph, unresolved } = reconstruct(spans);
    expect(unresolved).toHaveLength(0);
    expect(graph.groups).toHaveLength(1);
    expect(graph.groups[0]!.attempts.map((a) => a.intent)).toEqual(['primary', 'fallback']);
    const report = rollup(graph);
    expect(report.logicalRequests).toBe(1);
    expect(report.totalCostUnits).toBe(85);
  });

  it('accepts the string status code, an array of exports and JSONL', () => {
    const a = wrap([otlpSpan({ spanId: '01', start: 0, end: 10, error: 'STATUS_CODE_ERROR' })]);
    const b = wrap([otlpSpan({ spanId: '02', start: 20, end: 30 })]);
    const fromArray = fromOtlp([a, b]);
    expect(fromArray.map((s) => s.outcome)).toEqual(['error', 'ok']);
    const jsonl = `${JSON.stringify(a)}\n\n${JSON.stringify(b)}\n`;
    expect(fromOtlp(jsonl)).toEqual(fromArray);
  });

  it('treats an empty parent id as a root and prefers error.type', () => {
    const doc = wrap([
      {
        ...otlpSpan({
          spanId: '01',
          start: 0,
          end: 10,
          error: true,
          extra: [attr('error.type', { stringValue: 'timeout' })],
        }),
        parentSpanId: '',
      },
    ]);
    const [span] = fromOtlp(doc);
    expect(span!.parentSpanId).toBeNull();
    expect(span!.errorKind).toBe('timeout');
    expect(span!.costUnits).toBeUndefined();
    expect(span!.model).toBeUndefined();
  });

  it('carries the call time tag and applies the filter', () => {
    const doc = wrap([
      otlpSpan({
        spanId: '01',
        start: 0,
        end: 10,
        extra: [
          attr('attempt.group_id', { stringValue: 'g1' }),
          attr('attempt.ordinal', { intValue: '0' }),
          attr('attempt.intent', { stringValue: 'primary' }),
        ],
      }),
      otlpSpan({ spanId: '02', start: 20, end: 30, name: 'db.query' }),
    ]);
    const spans = fromOtlp(doc, { filter: (s) => s.name === 'chat' });
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ attemptGroupId: 'g1', ordinal: 0, intent: 'primary' });
  });

  it('rejects input that is not an OTLP export', () => {
    expect(() => fromOtlp({ spans: [] })).toThrow(TypeError);
    expect(() => fromOtlp('not json')).toThrow(/line 1/);
    const bad = wrap([{ ...otlpSpan({ spanId: '01', start: 0, end: 1 }), endTimeUnixNano: 'x' }]);
    expect(() => fromOtlp(bad)).toThrow(/endTimeUnixNano/);
    const noId = wrap([{ ...otlpSpan({ spanId: '01', start: 0, end: 1 }), spanId: '' }]);
    expect(() => fromOtlp(noId)).toThrow(/spanId/);
  });
});
