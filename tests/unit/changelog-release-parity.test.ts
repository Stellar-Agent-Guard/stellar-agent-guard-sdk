/**
 * Release record parity (issue #713).
 *
 * `docs/publishing-history.md` and `CHANGELOG.md` both record releases. Every
 * version the history names must have a changelog section, and the newest section
 * must be the `package.json` version, so a release cannot update only one.
 *
 * A gap that is deliberate is written down in the changelog itself:
 *
 *   <!-- changelog-parity: no-entry 0.1.1: reason -->
 *
 * The marker covers exactly the version it names, needs a reason, and fails once
 * that version has a section.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;

/** Released versions in the changelog, top to bottom; `[Unreleased]` is skipped. */
function changelogVersions(changelog: string): string[] {
  const heading = new RegExp(String.raw`^## \[(${VERSION})\]`, "gm");
  return [...changelog.matchAll(heading)].map((match) => match[1]!);
}

/** Versions the publishing history names: the header and each `## Release`. */
function publishedVersions(history: string): string[] {
  const current = new RegExp(String.raw`^\*\*Current published version:\*\* \`(${VERSION})\``, "m");
  const releases = new RegExp(String.raw`^## Release (${VERSION})`, "gm");
  const header = current.exec(history);
  assert.ok(header, "publishing-history.md must state the current published version");
  return [...new Set([header[1]!, ...[...history.matchAll(releases)].map((match) => match[1]!)])];
}

/** Versions with a documented reason for having no changelog section. */
function exemptVersions(changelog: string): string[] {
  const marker = new RegExp(
    String.raw`<!-- changelog-parity: no-entry (${VERSION}): \S[\s\S]*?-->`,
    "g",
  );
  return [...changelog.matchAll(marker)].map((match) => match[1]!);
}

/** Every disagreement between the three records; empty when they agree. */
function parityFailures(changelog: string, history: string, packageVersion: string): string[] {
  const documented = changelogVersions(changelog);
  const exempt = exemptVersions(changelog);
  const failures: string[] = [];
  for (const version of publishedVersions(history)) {
    if (!documented.includes(version) && !exempt.includes(version)) {
      failures.push(`${version} is in publishing-history.md but has no CHANGELOG.md section`);
    }
  }
  if (documented[0] !== packageVersion && !exempt.includes(packageVersion)) {
    failures.push(
      `package.json is ${packageVersion} but the newest CHANGELOG.md section is ${documented[0] ?? "missing"}`,
    );
  }
  for (const version of exempt) {
    if (documented.includes(version)) {
      failures.push(`${version} has a CHANGELOG.md section; remove its no-entry marker`);
    } else if (version !== packageVersion && !publishedVersions(history).includes(version)) {
      failures.push(`the no-entry marker for ${version} matches no recorded version`);
    }
  }
  return failures;
}

describe("changelog and publishing history parity (issue #713)", () => {
  const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

  it("agrees across CHANGELOG.md, publishing-history.md and package.json", () => {
    const { version } = JSON.parse(read("package.json")) as { version: string };
    const failures = parityFailures(
      read("CHANGELOG.md"),
      read("docs/publishing-history.md"),
      version,
    );
    assert.deepEqual(failures, []);
  });

  const history =
    "**Current published version:** `0.2.0` — x\n\n## Release 0.1.0 (Manual)\n\n## Release 0.2.0\n";
  const changelog = "## [Unreleased]\n\n## [0.2.0] - 2026-01-02\n\n## [0.1.0] - 2026-01-01\n";

  it("accepts matching records", () => {
    assert.deepEqual(parityFailures(changelog, history, "0.2.0"), []);
  });

  it("names a published version with no section", () => {
    const missing = changelog.replace("## [0.1.0] - 2026-01-01\n", "");
    assert.deepEqual(parityFailures(missing, history, "0.2.0"), [
      "0.1.0 is in publishing-history.md but has no CHANGELOG.md section",
    ]);
  });

  it("names a package.json version the changelog has not reached", () => {
    assert.deepEqual(parityFailures(changelog, history, "0.3.0"), [
      "package.json is 0.3.0 but the newest CHANGELOG.md section is 0.2.0",
    ]);
  });

  it("honours a marker for exactly the version it names, with a reason", () => {
    const missing = changelog.replace("## [0.1.0] - 2026-01-01\n", "");
    const marked = (marker: string) => parityFailures(`${missing}${marker}\n`, history, "0.2.0");
    assert.deepEqual(marked("<!-- changelog-parity: no-entry 0.1.0: predates this file -->"), []);
    assert.equal(marked("<!-- changelog-parity: no-entry 0.1.0: -->").length, 1);
    assert.equal(marked("<!-- changelog-parity: no-entry 0.1.9: typo -->").length, 2);
  });

  it("rejects a marker that is no longer needed", () => {
    const stale = `${changelog}<!-- changelog-parity: no-entry 0.2.0: not published yet -->\n`;
    assert.deepEqual(parityFailures(stale, history, "0.2.0"), [
      "0.2.0 has a CHANGELOG.md section; remove its no-entry marker",
    ]);
  });
});
