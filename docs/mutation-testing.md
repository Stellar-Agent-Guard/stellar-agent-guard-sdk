# Mutation testing

Line coverage proves a branch ran; mutation testing asks whether the tests would
notice if that branch changed. The required `ci` check keeps the coverage floor
in [`.c8rc.json`](../.c8rc.json). This page describes a separate, non-gating
spike for the three verdict-critical modules: `src/preflight.ts`,
`src/policy.ts` and `src/invoke.ts`, plus the telemetry target `src/events.ts`.

## Scope and semantics

The harness enumerates three small mutator families:

- **conditional-boundary** — `<` ⇄ `<=`, `>` ⇄ `>=`
- **boolean-literal** — `true` ⇄ `false` outside type positions
- **negation** — removes a leading `!`

A deterministic seeded sample of 60 mutants is run per report. Each mutant is
applied to a temporary copy of `src/`; tracked sources are never edited. An
import hook redirects the three target modules to that copy, and the relevant
offline unit tests run in a child process. A mutant is **killed** when those
tests fail, **survived** when they pass, and **timed out** when it exceeded the
per-mutant budget (a timeout counts as killed for scoring and is reported
separately in `mutation.json`).

The score is therefore a **sampled mutation score**, not a full mutation score:

```text
(killed + timedOut) / (killed + timedOut + survived)
```

The two slow preflight timer tests are skipped to keep the run bounded; see the
`skippedTests` field in the JSON report. Their behaviour is still covered by the
required `ci` check.

## Baseline

The first measured baseline on 2026-11-20 was **63.3%** (seed 489, 60 mutants,
Node 24). It is recording a current fact, not a merge threshold: there is no
break score and the workflow never reddens CI. Re-measure and update
[`scripts/mutation.baseline.json`](../scripts/mutation.baseline.json) when the
targets, mutators, sample seed/size, selected tests or Node major version
change. Never lower the recorded score to hide a regression.

## Telemetry targets

The telemetry target is `src/events.ts`, exercised by the offline event and
telemetry unit tests. The catalog below is deliberately small and centred on the
two decisions most likely to fail silently: gap detection and dedupe. Every
entry names the mutated family and why the decision matters.

| Mutant | Family | Rationale |
| --- | --- | --- |
| `events.gap.strict-boundary` | conditional-boundary | Replace `>` with `>=` in the sequence-gap check; a gap at the expected next cursor must not be reported as healthy. |
| `events.gap.cursor-advance` | conditional-boundary | Change the cursor advance from `+ 1` to `+ 2`; ordering and gap diagnostics must catch skipped sequence numbers. |
| `events.gap.first-page` | boolean-literal | Flip the first-page/no-cursor branch; initial subscription must not emit a gap error. |
| `events.gap.reconnect-reset` | negation | Drop the negation that suppresses a gap during reconnect; tests must pin the cursor-reset contract. |
| `events.dedupe.seen-check` | negation | Invert the `seen` membership check; duplicate delivery must be dropped before dispatch. |
| `events.dedupe.key-shape` | conditional-boundary | Use an inclusive boundary in the dedupe window; events exactly at the window edge must be handled consistently. |
| `events.dedupe.prune-order` | negation | Remove the prune guard; bounded dedupe memory and recency ordering must fail visibly. |
| `events.ring.overwrite` | conditional-boundary | Change ring-buffer wrap `>=` to `>`; exact-capacity writes must not lose the newest event. |
| `events.ring.empty` | boolean-literal | Flip the empty-buffer condition; an empty snapshot must remain empty, not read a stale slot. |
| `events.listener.connected` | boolean-literal | Flip listener connected/disconnected state; subscriptions must not leak or drop after teardown. |
| `events.jsonl.malformed` | conditional-boundary | Change malformed-line skip boundary; JSONL tailing must drop only invalid records. |
| `events.lag.count` | negation | Remove lag/dropped-event counter increment negation; telemetry observability must fail when drops are miscounted. |

### Known gaps

Surviving telemetry mutants are recorded here rather than hidden:

- `events.gap.reconnect-race` — a gap arriving concurrently with reconnect
  survives because listener tests use synchronous mocks.
- `events.dedupe.window-eviction-time` — clock-bound eviction at the exact
  window edge is not asserted; tests step past the boundary.
- `events.listener.teardown-order` — teardown idempotence survives because tests
  stop twice without a pending iteration.
- `events.jsonl.partial-line` — a partial final JSONL line split across read
  chunks is not asserted.

### Time budget

The scheduled mutation workflow keeps its existing `timeout-minutes: 45` cap.
Adding `src/events.ts` uses the same deterministic 60-mutant sample rather than a
separate pass, and the selected telemetry tests are offline unit tests. The
documented wall-clock limit for the job therefore remains 45 minutes and is not
increased by this target.

## Run locally

```bash
npm run test:mutation:list
npm run test:mutation
npm run test:mutation -- --limit=20 --seed=489
npm run test:mutation -- --file=policy --family=conditional-boundary
npm run test:mutation -- --timeout=60000
```

Reports are written to `coverage/mutation/`:

- `summary.md` — score, baseline delta and the non-gating reminder
- `survivors.md` — capped, grouped, actionable survivor list with triage hints
- `mutation.json` — full machine-readable sample, including timeout details

## Triage a survivor

1. Read the file and line in `survivors.md` and confirm the named change is not
   an equivalent mutant (for example, a bound that cannot be reached in this
   module's valid input domain).
2. Apply the change locally and reproduce it with the targeted test file(s).
3. Add the narrowest missing assertion, not a broad smoke test: use
   just-below/equal/just-above values for conditional boundaries, assert both
   states for boolean literals, and assert the negated branch explicitly for
   `!` removal.
4. Re-run `npm run test:mutation -- --file=<module> --family=<family>` and
   confirm the mutant is killed, then run the ordinary local gates
   (`npm run typecheck`, `npm run lint`, `npm test`).

The scheduled workflow runs weekly and on `workflow_dispatch`, uploads the
reports as `mutation-survivors`, and mirrors `summary.md` to the GitHub job
summary. It has no pull-request trigger and is not part of the required `ci`
check.
