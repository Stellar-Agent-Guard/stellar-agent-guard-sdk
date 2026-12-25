# Decode-path benchmarks

`check()` is RPC-bound end to end, but the work that surrounds the round trip —
encoding the policy to ScVal, decoding the verdict, decoding guard events out of
the simulation diagnostics — is pure CPU and runs on every call. For a fleet of
agents on an embedded runtime (a browser agent UI, an edge worker) that per-call
cost is what decides whether the guard fits the budget, so it is measured rather
than assumed.

These numbers are **informational**. They are a reference point to compare a
change against on the same class of machine, not a pass/fail gate.

## How to run

```bash
npm run bench
```

The script is `benches/check-decode.bench.ts`, built on
[`tinybench`](https://github.com/tinylibs/tinybench) (`time: 1000` ms per task,
warmup enabled). The fixture builders live in `benches/fixtures.ts` and are
deterministic: addresses are derived from a hash, and the verdict and event
payloads are read from the committed
[`tests/fixtures/contract-fixtures.json`](../tests/fixtures/contract-fixtures.json)
so the benchmark cannot drift from the vocabulary the SDK actually supports.

## Targets

| Target | Function | Input |
| --- | --- | --- |
| Encode | `policyToScVal` | An 8192-entry allowlist (`LARGE_POLICY_ENTRIES`) — the contract-side worst case |
| Policy decode | `decodePolicy` | The ScVal produced by the encode target |
| Verdict decode | `decodeCheckResult` | Every committed outcome in `contract-fixtures.json` (20 payloads) |
| Event decode | `guardEventsFromDiagnostics` | 20 raw diagnostic events built from the fixture's base64 `ScVal` topics |

The three targets the issue names are encode, verdict decode, and event decode.
`decodePolicy` is the read-side counterpart of the encode target and costs
nothing to measure alongside it, so it is included.

## Baseline

Measured 2026-09-28 on:

- Node `v22.23.1` (the package targets Node >= 24; the numbers move with the runtime)
- Linux 6.17, x86_64
- Intel Core i7 (i5-6300U) @ 2.40 GHz

| Target | ops/sec (mean) | median ms/op |
| --- | ---: | ---: |
| `policyToScVal` (8192-entry allowlist) | 29 | 33.98 |
| `decodePolicy` (8192-entry allowlist) | 8 | 135.83 |
| `decodeCheckResult` (20 outcomes) | 2,061,496 | 0.0005 |
| `guardEventsFromDiagnostics` (20 diagnostic events) | 1,990 | 0.4849 |

Reading the numbers:

- The verdict decode is effectively free (sub-microsecond per payload), which is
  what should be true of a discriminated-union tag check.
- The event decode is roughly half a millisecond for a twenty-event batch — the
  cost is the base64 `ScVal` parsing per topic, not the batch size.
- The two policy operations dominate because they walk an 8192-element `Vec`
  twice (once to build, once to validate) at worst-case size. A realistic policy
  with a handful of recipients is orders of magnitude below the encode column.

## Why there is no CI gate

CI runs `npm run bench:compare` informationally and never fails the build on wall-time
(`.github/workflows/ci.yml`, the `decode-path benchmarks (informational)` step,
`continue-on-error: true`). Shared GitHub runners have noisy, virtualised CPUs,
a shared L2 cache, and neighbours running unrelated work; a timing threshold
derived from any committed baseline would flake on exactly the runner class CI
uses. The honest use of a benchmark is a before/after comparison recorded in a
PR's description, on a machine where the only thing that changed is the code.

## CI gate timing summary (issue #693)

The required `ci` job records the wall-clock duration of every gate with
`scripts/ci-gate-timing.sh` and appends the result to a TSV in `$RUNNER_TEMP`.
A final `gate timing summary` step (`if: always()`) renders a table of gate,
pass/fail state, duration and exit code with `scripts/render-gate-timings.sh`.
This makes a slow gate visible on the PR without opening the raw log — for
example, it shows the test suite or the pack/install checks regressing even when
the run stays green.

The table uses shell timestamps only (no extra dependency) and never fails the
job. If the token cannot write `$GITHUB_STEP_SUMMARY` (some fork PRs), the step
prints a notice and skips the table. These numbers are diagnostic only; they do
not gate a merge, for the same reason the benchmarks below do not.

## Automated comparison & tolerance model (issue #495)

To catch regressions without manually inspecting raw console outputs:

```bash
npm run bench:compare
```

1. **Repeated Samples & Spread:** `bench:compare` runs `tinybench` with `iterations >= 5` (`MIN_BENCHMARK_SAMPLES = 5`) and records the median (`p50`), the Median Absolute Deviation (`MAD`) spread, and the sample count (`n`).
2. **Deterministic Variance-Band Rule:**
   - **Minimum sample refusal:** If `n < 5`, the script refuses to issue a pass/regression verdict (`insufficient-samples`).
   - **Band overlap => no regression:** The current variance band is `[median - 2×MAD, median + 2×MAD]` (clamped at `0`) and the baseline tolerance band is `[baseline × (1 - 0.50), baseline × (1 + 0.50)]`. When the two bands overlap, the script declares **no regression** and explicitly states that the bands overlap.
   - **Separated bands => regression / faster:** A regression is flagged only when the entire current variance band lies strictly above the baseline tolerance band (`currentLow > baselineHigh`), and a speedup is flagged when it lies strictly below (`currentHigh < baselineLow`).
3. **Limits of the Rule:**
   - MAD is non-parametric and resilient to isolated outliers, but it assumes roughly unimodal latency distributions; bimodal GC pauses or sustained CPU throttling on shared runners can widen `2×MAD` enough to mask a real small regression inside the overlap band.
   - A 50% baseline tolerance still reflects shared-runner noise rather than tight hardware bounds. Treat `bench:compare` as a coarse advisory signal, and use before/after runs on dedicated hardware when validating micro-optimizations.
4. **Advisory, Never Gating:** The step is strictly informational (`continue-on-error: true`). Timing noise will never redden a PR build or block merges.
5. **Explicit Re-baselining:** To update the committed baseline numbers when code optimizations land:
   ```bash
   npm run bench:rebaseline -- --reason="Optimized ScVal Vec traversal in decodePolicy"
   ```
   An explicit `--reason` argument is required, ensuring any baseline change is accompanied by a documented, reviewed justification.
