#!/usr/bin/env node
/**
 * Build the TypeDoc API reference and gate it on export documentation (#720).
 *
 * `typedoc.json` enables `validation.notDocumented`, which makes TypeDoc warn
 * about every exported symbol that has no doc comment. A warning does not stop
 * a build, so this script turns it into a ratchet, the same way
 * `check-strict-ratchet.mjs` guards the compiler flags:
 *
 * - every warning must either be absent or be listed in
 *   `scripts/api-docs-baseline.json` (the documentation debt that existed when
 *   the gate was introduced);
 * - a NEW undocumented export (or any other new TypeDoc warning) fails the run;
 * - documenting a baseline symbol is encouraged: stale baseline entries are
 *   reported so the list only ever shrinks.
 *
 * The HTML is written to `docs/generated/` (git-ignored, outside the published
 * `files` allow-list). Usage: `npm run docs:api`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_PATH = resolve(ROOT, "scripts/api-docs-baseline.json");
const TYPEDOC_BIN = resolve(ROOT, "node_modules/typedoc/bin/typedoc");

const run = spawnSync(process.execPath, [TYPEDOC_BIN], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
const lines = output.split(/\r?\n/);

if (run.status !== null && run.status !== 0 && !lines.some((l) => l.startsWith("[warning]"))) {
  process.stderr.write(output);
  process.stderr.write(`typedoc failed with exit code ${run.status}\n`);
  process.exit(run.status);
}

/** Warnings, normalised so a baseline entry does not depend on the checkout path. */
const warnings = lines
  .filter(
    (line) =>
      line.startsWith("[warning]") &&
      !/^\[warning\]\s*Found \d+ errors? and \d+ warnings?/.test(line),
  )
  .map((line) =>
    line.replace(/^\[warning\]\s*/, "").replace(/defined in [^,]*?\/(src\/)/, "defined in $1"),
  )
  .sort()
  .filter((w, i, all) => all.indexOf(w) === i);

const baseline = new Set<string>(
  (JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as { warnings: string[] }).warnings,
);

const fresh = warnings.filter((w) => !baseline.has(w));
const stale = [...baseline].filter((w) => !warnings.includes(w));

if (stale.length > 0) {
  console.log(
    `${stale.length} baseline entr${stale.length === 1 ? "y is" : "ies are"} fixed — remove ${
      stale.length === 1 ? "it" : "them"
    } from scripts/api-docs-baseline.json:`,
  );
  for (const entry of stale) console.log(`  - ${entry}`);
}

if (fresh.length > 0) {
  console.error(`API docs check failed: ${fresh.length} new TypeDoc warning(s).`);
  console.error("Add a JSDoc comment to each exported symbol below (see CONTRIBUTING.md):");
  for (const warning of fresh) console.error(`  - ${warning}`);
  process.exit(1);
}

console.log(
  `API docs built in docs/generated (${warnings.length} known baseline warning(s), no new ones).`,
);
