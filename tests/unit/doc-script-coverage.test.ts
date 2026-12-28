/**
 * Verifies that every script in package.json is either documented in the
 * CONTRIBUTING.md script reference table or listed in the internal allowlist
 * (issue #716).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

/**
 * Internal or one-off scripts intentionally excluded from the contributor-facing
 * script reference table in CONTRIBUTING.md. Each entry requires a reason.
 */
const INTERNAL_SCRIPT_ALLOWLIST: Record<string, string> = {
  prepublishOnly: "npm lifecycle hook executed automatically before publish/pack.",
  "policy-schema:bootstrap":
    "One-off bootstrapper for vendoring the policy schema ahead of upstream.",
  "vectors:auth-digest": "Internal generator for auth-digest test vectors.",
};

interface ScriptDocRow {
  script: string;
  purpose: string;
  ci: string;
}

function parseScriptReferenceTable(contributingMd: string): ScriptDocRow[] {
  const sectionStart = contributingMd.indexOf("### Script reference");
  assert.notEqual(
    sectionStart,
    -1,
    "CONTRIBUTING.md must contain a '### Script reference' section",
  );

  const afterHeading = contributingMd.slice(sectionStart + "### Script reference".length);
  const nextHeadingOffset = afterHeading.search(/\n##+ /);
  const sectionBody =
    nextHeadingOffset === -1 ? afterHeading : afterHeading.slice(0, nextHeadingOffset);

  const rows: ScriptDocRow[] = [];
  for (const rawLine of sectionBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = line
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
    if (cells.length !== 3) continue;
    const [scriptCell, purposeCell, ciCell] = cells;
    if (!scriptCell || !purposeCell || !ciCell) continue;
    // Skip header and separator rows
    if (scriptCell === "Script" || /^-+$/.test(scriptCell)) continue;

    const match = /^`([^`]+)`$/.exec(scriptCell);
    assert.ok(match?.[1], `Script column must wrap script name in backticks: ${scriptCell}`);
    rows.push({
      script: match[1],
      purpose: purposeCell,
      ci: ciCell,
    });
  }
  return rows;
}

describe("package.json script documentation coverage", () => {
  const root = process.cwd();
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const pkgScripts = Object.keys(pkg.scripts ?? {});
  const contributingMd = readFileSync(join(root, "CONTRIBUTING.md"), "utf8");
  const documentedRows = parseScriptReferenceTable(contributingMd);

  it("documents every public package.json script in CONTRIBUTING.md or lists it in the internal allowlist", () => {
    const documentedSet = new Set(documentedRows.map((r) => r.script));
    const allowlistSet = new Set(Object.keys(INTERNAL_SCRIPT_ALLOWLIST));

    const missing = pkgScripts.filter(
      (name) => !documentedSet.has(name) && !allowlistSet.has(name),
    );
    assert.deepEqual(
      missing,
      [],
      `Undocumented package.json scripts (add to CONTRIBUTING.md Script reference or INTERNAL_SCRIPT_ALLOWLIST): ${missing.join(", ")}`,
    );
  });

  it("includes non-empty purpose and CI status for every documented script and has no stale or duplicate entries", () => {
    const pkgSet = new Set(pkgScripts);
    const seen = new Set<string>();

    for (const row of documentedRows) {
      assert.ok(!seen.has(row.script), `Duplicate script entry in CONTRIBUTING.md: ${row.script}`);
      seen.add(row.script);
      assert.ok(
        pkgSet.has(row.script),
        `Documented script does not exist in package.json: ${row.script}`,
      );
      assert.ok(row.purpose.length > 0, `Script ${row.script} must have a non-empty purpose`);
      assert.ok(row.ci.length > 0, `Script ${row.script} must state whether CI runs it`);
    }
  });

  it("keeps the internal allowlist valid, documented, and disjoint from the public table", () => {
    const pkgSet = new Set(pkgScripts);
    const documentedSet = new Set(documentedRows.map((r) => r.script));

    for (const [name, reason] of Object.entries(INTERNAL_SCRIPT_ALLOWLIST)) {
      assert.ok(pkgSet.has(name), `Allowlisted script does not exist in package.json: ${name}`);
      assert.ok(
        !documentedSet.has(name),
        `Allowlisted script ${name} is also in CONTRIBUTING.md table`,
      );
      assert.ok(
        reason.trim().length > 0,
        `Allowlisted script ${name} must have a documented reason`,
      );
    }
  });
});
