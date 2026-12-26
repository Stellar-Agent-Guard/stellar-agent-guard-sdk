/**
 * Benchmark comparison tests (issue #495).
 *
 * Validates baseline parsing, tolerance-based evaluation, and re-baselining rules.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import {
  computeSampleStats,
  evaluateComparison,
  parseCommittedBaseline,
  rebaselineDocs,
  DEFAULT_TOLERANCE_PERCENT,
  MIN_BENCHMARK_SAMPLES,
} from "../../scripts/compare-benchmarks.ts";

describe("benchmark comparison harness (issue #495)", () => {
  it("parses the committed baseline from docs/benchmarks.md", async () => {
    const doc = await readFile("docs/benchmarks.md", "utf8");
    const baseline = parseCommittedBaseline(doc);

    assert.ok(baseline.has("policyToScVal"), "must contain policyToScVal baseline");
    assert.ok(baseline.has("decodePolicy"), "must contain decodePolicy baseline");
    assert.ok(baseline.has("decodeCheckResult"), "must contain decodeCheckResult baseline");
    assert.ok(
      baseline.has("guardEventsFromDiagnostics"),
      "must contain guardEventsFromDiagnostics baseline",
    );

    const policyBaseline = baseline.get("policyToScVal")!;
    assert.ok(policyBaseline.opsPerSecond > 0);
    assert.ok(policyBaseline.medianMs > 0);
  });

  it("evaluates comparisons against the 50% tolerance correctly", () => {
    assert.equal(DEFAULT_TOLERANCE_PERCENT, 50, "Default tolerance must be 50%");

    // 1. Within tolerance (+20% increase)
    const within = evaluateComparison(12, 10, 50);
    assert.equal(within.status, "within-tolerance");
    assert.equal(within.deltaPercent, 20);

    // 2. Faster (-25% decrease)
    const faster = evaluateComparison(7.5, 10, 50);
    assert.equal(faster.status, "faster");
    assert.equal(faster.deltaPercent, -25);

    // 3. Regression (> 50% increase)
    const regression = evaluateComparison(16, 10, 50);
    assert.equal(regression.status, "regression");
    assert.equal(regression.deltaPercent, 60);
  });

  it("computes median and MAD spread from repeated samples and enforces the minimum sample rule", () => {
    const stats = computeSampleStats([10, 12, 11, 14, 13]);
    assert.equal(stats.sampleCount, 5);
    assert.equal(stats.medianMs, 12);
    assert.equal(stats.spreadMs, 1);

    // Refuses to judge when fewer than MIN_BENCHMARK_SAMPLES are available
    const tooSmall = evaluateComparison(20, 10, 50, {
      spreadMs: 0.5,
      sampleCount: MIN_BENCHMARK_SAMPLES - 1,
    });
    assert.equal(tooSmall.status, "insufficient-samples");
    assert.match(tooSmall.message, /verdict refused/);

    // Declares no regression when the current variance band overlaps the baseline tolerance band
    // Baseline 10 ± 50% => [5, 15]. Current 16 ± 2×1 => [14, 18] (overlaps [14, 15]).
    const overlap = evaluateComparison(16, 10, 50, {
      spreadMs: 1,
      sampleCount: MIN_BENCHMARK_SAMPLES,
    });
    assert.equal(overlap.status, "within-tolerance");
    assert.match(overlap.message, /no regression — bands overlap/);

    // Declares regression only when the entire current variance band lies above the baseline band
    // Baseline 10 ± 50% => [5, 15]. Current 20 ± 2×1 => [18, 22] (strictly above 15).
    const separated = evaluateComparison(20, 10, 50, {
      spreadMs: 1,
      sampleCount: MIN_BENCHMARK_SAMPLES,
    });
    assert.equal(separated.status, "regression");
  });

  it("rebaselineDocs requires an explicit non-empty reason", () => {
    const dummyDocs = "## Baseline\nMeasured 2026-09-28\n| `policyToScVal` | 29 | 33.98 |";
    const newResults = [
      { key: "policyToScVal", name: "policyToScVal", opsPerSecond: 35, medianMs: 25.5 },
    ];

    assert.throws(
      () => rebaselineDocs(dummyDocs, newResults, ""),
      /Re-baselining requires an explicit --reason argument/,
    );
    assert.throws(
      () => rebaselineDocs(dummyDocs, newResults, "   "),
      /Re-baselining requires an explicit --reason argument/,
    );

    const updated = rebaselineDocs(dummyDocs, newResults, "Tested optimization");
    assert.match(updated, /Tested optimization/);
    assert.match(updated, /25\.5/);
  });

  it("package.json wires bench:compare and bench:rebaseline", async () => {
    const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
      scripts?: Record<string, string>;
    };

    assert.ok(pkg.scripts?.["bench:compare"], "bench:compare must be defined");
    assert.ok(pkg.scripts?.["bench:rebaseline"], "bench:rebaseline must be defined");
  });
});
