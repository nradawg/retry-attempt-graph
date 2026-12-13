/**
 * Adapter from OTLP/JSON trace exports to `RawSpan`.
 *
 * Reads the shape an OpenTelemetry collector's file exporter writes: an
 * object with `resourceSpans[].scopeSpans[].spans[]`, an array of those, or
 * a JSONL string with one such object per line. Times come out in
 * milliseconds. Nothing is inferred here: grouping stays `reconstruct`'s job.
 */
import type { AttemptIntent, RawSpan } from './types.js';

export interface FromOtlpOptions {
  /** Attribute keys tried in order for the model. */
  modelAttributes?: string[];
  /** Attribute key holding the cost of the span. Omitted cost stays omitted. */
  costAttribute?: string;
  /** Keep only spans this returns true for, for example LLM calls only. */
  filter?: (span: { name: string; attributes: Record<string, unknown> }) => boolean;
}

const DEFAULT_MODEL_ATTRIBUTES = ['gen_ai.request.model', 'gen_ai.response.model'];
const INTENTS: readonly string[] = ['primary', 'retry', 'fallback', 'hedge', 'sample'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function anyValue(value: unknown): unknown {
  if (!isObject(value)) return undefined;
  if (typeof value.stringValue === 'string') return value.stringValue;
  if (typeof value.boolValue === 'boolean') return value.boolValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return Number(value.doubleValue);
  return undefined;
}

function attributeMap(attributes: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const entry of list(attributes)) {
    if (isObject(entry) && typeof entry.key === 'string') out[entry.key] = anyValue(entry.value);
  }
  return out;
}

/** Unix nanoseconds, as the string OTLP/JSON uses or a number, to milliseconds. */
function nanosToMillis(value: unknown, field: string, spanId: string): number {
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return Number(BigInt(value) / 1000n) / 1000;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value / 1e6;
  throw new TypeError(`fromOtlp: span ${spanId} has no usable ${field}`);
}

function parseInput(input: unknown): unknown[] {
  if (typeof input === 'string') {
    return input
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line, index) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          throw new TypeError(`fromOtlp: line ${index + 1} is not valid JSON`);
        }
      });
  }
  return Array.isArray(input) ? input : [input];
}

/**
 * Converts an OTLP/JSON trace export into spans `reconstruct` accepts.
 *
 * A status code of 2 (`STATUS_CODE_ERROR`) is an error and anything else is
 * ok. `attempt.group_id`, `attempt.ordinal` and `attempt.intent` attributes,
 * when present, become the call time tag.
 */
export function fromOtlp(input: unknown, options: FromOtlpOptions = {}): RawSpan[] {
  const modelKeys = options.modelAttributes ?? DEFAULT_MODEL_ATTRIBUTES;
  const out: RawSpan[] = [];
  for (const doc of parseInput(input)) {
    if (!isObject(doc) || !Array.isArray(doc.resourceSpans)) {
      throw new TypeError('fromOtlp: expected an object with a resourceSpans array');
    }
    for (const resource of doc.resourceSpans) {
      if (!isObject(resource)) continue;
      for (const scope of list(resource.scopeSpans)) {
        if (!isObject(scope)) continue;
        for (const raw of list(scope.spans)) {
          if (!isObject(raw)) continue;
          const spanId = raw.spanId;
          if (typeof spanId !== 'string' || spanId.length === 0) {
            throw new TypeError('fromOtlp: span without a spanId');
          }
          const name = typeof raw.name === 'string' ? raw.name : '';
          const attributes = attributeMap(raw.attributes);
          if (options.filter && !options.filter({ name, attributes })) continue;

          const status = isObject(raw.status) ? raw.status : {};
          const failed = status.code === 2 || status.code === 'STATUS_CODE_ERROR';
          const parent = raw.parentSpanId;
          const span: RawSpan = {
            spanId,
            parentSpanId: typeof parent === 'string' && parent.length > 0 ? parent : null,
            operation: name,
            startedAt: nanosToMillis(raw.startTimeUnixNano, 'startTimeUnixNano', spanId),
            endedAt: nanosToMillis(raw.endTimeUnixNano, 'endTimeUnixNano', spanId),
            outcome: failed ? 'error' : 'ok',
          };
          const model = modelKeys.map((key) => attributes[key]).find((v) => typeof v === 'string');
          if (typeof model === 'string') span.model = model;
          if (failed) {
            const kind = attributes['error.type'] ?? status.message;
            span.errorKind = typeof kind === 'string' && kind.length > 0 ? kind : null;
          }
          if (options.costAttribute !== undefined) {
            const cost = attributes[options.costAttribute];
            if (typeof cost === 'number' && Number.isFinite(cost)) span.costUnits = cost;
          }
          const groupId = attributes['attempt.group_id'];
          const ordinal = attributes['attempt.ordinal'];
          const intent = attributes['attempt.intent'];
          if (typeof groupId === 'string') span.attemptGroupId = groupId;
          if (typeof ordinal === 'number') span.ordinal = ordinal;
          if (typeof intent === 'string' && INTENTS.includes(intent)) {
            span.intent = intent as AttemptIntent;
          }
          out.push(span);
        }
      }
    }
  }
  return out;
}
