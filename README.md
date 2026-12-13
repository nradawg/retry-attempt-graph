# retry-attempt-graph

Keep a retry, a fallback and a deliberate parallel sample distinguishable from each other, at the point where you write the span and at the point where you read the log back.

```ts
import { AttemptRecorder, reconstruct, rollup } from 'retry-attempt-graph';

// Write time. The recorder hands you the group id, ordinal and wave to stamp
// onto the span, and refuses intents its own state contradicts.
const recorder = new AttemptRecorder();
const group = recorder.openGroup({
  operation: 'llm.generate',
  parentSpanId: 'turn-1',
  demand: 'one-of',          // the caller keeps exactly one result
});

group.begin({ spanId: 'a1', intent: 'primary', startedAt: t0, model: 'gpt-4o' });
group.settle('a1', { outcome: 'error', endedAt: t1, costUnits: 40 });
group.begin({ spanId: 'a2', intent: 'fallback', startedAt: t2, model: 'claude-3-5-sonnet' });
group.settle('a2', { outcome: 'ok', endedAt: t3, costUnits: 45 });

rollup(recorder.build());
// logicalRequests: 1, requestSuccessRate: 1, attemptSuccessRate: 0.5,
// totalCostUnits: 85, intendedCostUnits: 45, redundantCostUnits: 40

// Read time, for logs written before any of that existed.
const { graph, unresolved } = reconstruct(spansFromYourTracer);
```

## A retry and a second sample are the same two spans

Both are a sibling span with the same operation name under the same parent. New span id, same parent id, and that is the entire model most tracing gives you. It has nothing in it that separates the two, so every metric built on it has to pick a side, and both sides are wrong by large amounts in opposite directions.

**Count both.** A request that failed once and succeeded on the retry now reports 50 percent success. Its spend also looks exactly like a genuine two way parallel sample, so the cost per successful request looks fine while the reliability number looks broken.

**Collapse duplicates by name.** A self consistency fanout of five silently becomes one, cutting the reported cost of that call by 80 percent. The invoice does not move. Only the report does.

`compareNaiveModels` computes both wrong answers next to the right one, because the size of the gap is a better argument than the reasoning that predicts it:

```ts
compareNaiveModels(reconstruct(retryChain).graph);
// correct:            { requests: 1, successRate: 1,   costUnits: 85 }
// countEveryAttempt:  { requests: 2, successRate: 0.5, costUnits: 85 }
// collapseByOperation:{ requests: 1, successRate: 1,   costUnits: 45 }
```

## Two axes, not one bit

The reason one model cannot hold both cases is that there are two independent facts and the naive model has room for neither.

**Dispatch.** Were the attempts issued one after another, each in response to the previous outcome, or issued together? A call made because something failed cannot overlap the call that failed, because the failure is not known until that call ends. So overlap proves concurrency and a gap proves sequencing, and both are visible in the timestamps.

**Demand.** How many of the results does the caller keep? This is not visible anywhere. Five concurrent calls where one result is used and five where all five are used write identical spans.

Crossing them gives the shapes people actually run. A retry is sequential and one-of. A fallback is a retry that moved model. A hedge is concurrent and one-of. A self consistency fanout is concurrent and all-of. Serial sampling is the rare fifth. Every one of those is a distinct row in a cost report and they are not interchangeable, which is why the tag has to carry a group id, an ordinal within the group, and an intent.

## What the recorder refuses

A tag anybody can write anything into is a second opinion, not evidence. So the write side checks each intent against its own state, and the two checks that carry the weight are mirror images:

- A `retry` may not be opened while the attempt it replaces is still in flight. That is a hedge. The difference is not cosmetic: a hedge is spend the caller chose, a retry is spend a failure forced, and they land in different columns.
- A `hedge` may only be opened while something IS in flight. With nothing running there is nothing to hedge, and the attempt is either a retry of a failure or the start of a separate request.

Around those: a `fallback` whose model did not change is just a retry, and a `retry` whose model did change is a fallback, so both are rejected with the correction named. A group cannot hold two `primary` attempts. `sample` and `hedge` cannot share a group, because one is a result the caller keeps and the other is one it throws away. Closing a group with an attempt still in flight fails, since an attempt with no outcome contributes no success, no failure and no cost, so instead of surfacing as a problem it disappears from both the success rate and the bill. An `all-of` group opened with `expectedWidth` fails to close if it is short, which is the guard against a fanout that lost attempts to a crash quietly reporting a narrower fanout and a smaller charge.

Attempts are placed in **waves** rather than a flat list. A wave is a concurrency generation: attempts in one wave were in flight together, and a higher wave was dispatched only after every attempt in the previous one settled. That is what lets a single group hold a three way fanout plus the one replacement it needed, without a nested group to describe it.

## Reconstructing groups from logs that never carried the tag

This is the part with no clean answer, so the module names what it cannot decide instead of filling it in.

The reconstructor has two facts: overlap, and outcome. Those resolve a strict chain, meaning every wave holds one attempt and every attempt but the last failed. Nothing retries a success and nothing samples in reaction to a failure, so the caller kept at most one result, and the group is `one-of` at confidence `inferred`.

Everything else falls into one of three named holes, returned in `unresolved` rather than guessed:

- **`dispatch`** when two spans neither overlap by more than the clock tolerance nor separate by more than it. Inside the skew window the timestamps are not evidence, and read one way the spans are deliberate parallel spend while read the other they are recovery.
- **`grouping`** when a call follows a successful one with nothing in between. That is either a separate logical request or a second sample of the same one. Counting them as two inflates the denominator, folding them into one hides a sample and its cost.
- **`demand`** for anything concurrent. This one is not a gap in the implementation. It is not recoverable in principle.

Two things do resolve cases that would otherwise be refused. **Interleaving**: if another child of the same parent ran to completion inside the gap, the two sides were dispatched from different call sites, because retries and samples come from one call site and do not have unrelated work scheduled between them. That splits at confidence `inferred`. **Policy**: `onSuccessfulPredecessor: 'split'` and `demandPolicy` let you supply what the trace does not record, and everything decided that way is marked `assumed`. `rollup` refuses `assumed` groups unless you pass `includeAssumed`, because a spend report should say which parts of it rest on a belief about your own instrumentation.

### The fallback is the case signature matching cannot reach

A fallback to a different model is still a retry, and it shares no request signature with the attempt it replaces. Model, parameters and often the operation name all changed, which is what a fallback is. Anything that clusters attempts by request signature, prompt hash or operation name misses it by construction, and the miss is expensive: one recovered request gets reported as one failure plus one unrelated success.

Timing does not care what was sent. A fallback under one operation name groups by exactly the same rule as any other replacement, and `deriveIntents` names it `fallback` rather than `retry` because it ran on a model the attempt it replaced did not use.

When the operation name changes too, the sibling spans land in different buckets and the group is missed. `fallbackFamilies` declares the interchangeable names. Better, `learnFamilies` reads them off whatever part of the log is already tagged: if a tagged group contains both `openai.chat` and `anthropic.messages`, those two names have been observed serving one logical request, and the pair applies to the untagged part of the same log. Partial instrumentation is the normal state of a rollout, and an observation from it is worth more than a heuristic. Learned families come back in `learnedFamilies` so the inference is auditable.

## Two denominators, always both

An attempt is one dispatched call. A request is one result the caller needed. A `one-of` group of three attempts is three attempts and one request. An `all-of` group of five is five attempts and five requests.

`rollup` returns `requestSuccessRate` and `attemptSuccessRate` together and never one alone, because both are true and publishing either as "success rate" is where the bug is. Cost is split the same way: `intendedCostUnits` is what the caller consumed, `redundantCostUnits` is everything else, and the two always sum to `totalCostUnits` exactly. For a `one-of` group the consumed result is the first one that arrived, not the first one dispatched, since a hedge exists precisely because the later call can finish first.

## Feeding it OTLP JSON

`fromOtlp` turns an OTLP/JSON trace export (an object with `resourceSpans`, an array of them, or a JSONL string with one per line, as the collector's file exporter writes) into the spans `reconstruct` takes. Times come out in milliseconds, status code 2 is an error, and the model is read from `gen_ai.request.model`.

```ts
import { fromOtlp, reconstruct } from 'retry-attempt-graph';

const spans = fromOtlp(fs.readFileSync('traces.jsonl', 'utf8'), {
  costAttribute: 'cost.units',              // your own attribute; omitted cost stays zero
  filter: (s) => s.name.startsWith('chat'), // keep the LLM calls
});
const { graph, unresolved } = reconstruct(spans);
```

## Known limitations

**Demand cannot be recovered from a trace, at all.** A concurrent set that is not tagged needs a `demandPolicy` or it stays unresolved. This is the largest limitation and it is not fixable inside this module: a five way hedge and a five way fanout write identical spans.

**A chain of serial samples that all failed is read as a retry chain.** Sequential attempts where every one errored satisfy the strict chain rule, and serial sampling produces the same spans. Sequential successes are refused, so only the all-failed case is misread.

**Refusing two sequential successes is aggressive by default.** A loop that calls the same tool twice under one parent is common and will land in `unresolved` until you set `onSuccessfulPredecessor: 'split'`, which marks the resulting groups `assumed`.

**Spans with no parent are never grouped.** A retry recorded at the top level of a trace comes back as two singleton groups. Treating unrelated trace roots as siblings would let a failed root in one trace adopt a later root from another.

**Interleaving evidence requires the sibling to sit entirely inside the gap.** A long running sibling that straddles the boundary does not count, so a real split can still be refused.

**A bucket holding both tagged and untagged spans is refused, not merged.** During a rollout that means the mixed call sites report as unresolved until they are fully instrumented.

**Waves are flat, not nested.** A fanout where one sample was retried is one group with two waves. Which specific sample the replacement belongs to is not represented, so per sample recovery cannot be measured from the reconstructed graph.

**Cost is whatever you put in `costUnits`, and an omitted value is zero.** The module validates that costs are finite and non negative and sums nothing it was not given.

**The clock tolerance is one global number.** Spans from a fast local process and spans from a distant one are held to the same skew allowance.

## Test

```bash
npm install
npm test   # 98 tests: intent refusals, wave assignment, fallback grouping,
           # the three unresolved reasons, and the two naive models failing
```

## License

MIT
