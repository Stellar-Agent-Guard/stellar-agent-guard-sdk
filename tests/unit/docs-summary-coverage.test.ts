/** GitBook navigation coverage: every public docs page must be discoverable. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, it } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const docs = join(root, "docs");
const summaryPath = join(docs, "SUMMARY.md");

/** Internal/non-navigation files only. Add a reason for each new exclusion. */
const excluded = new Map<string, string>([
  ["SUMMARY.md", "GitBook navigation manifest, not a content page"],
]);

function allMarkdown(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory()
      ? allMarkdown(full)
      : entry.isFile() && entry.name.endsWith(".md")
        ? [full]
        : [];
  });
}

function navigationTargets(markdown: string): string[] {
  return [...markdown.matchAll(/^\\s*[-*]\\s+\\[[^\\]]+\\]\\(([^)]+)\\)/gm)]
    .map((match) => decodeURIComponent((match[1] ?? "").split("#")[0] ?? ""))
    .filter((path) => path.endsWith(".md"));
}

describe("GitBook SUMMARY.md coverage (#702)", () => {
  it("lists every public docs Markdown page or explains its exclusion", () => {
    const summary = readFileSync(summaryPath, "utf8");
    const listed = new Set(
      navigationTargets(summary).map((target) => resolve(docs, target)),
    );
    const missing = allMarkdown(docs)
      .filter((file) => !excluded.has(relative(docs, file).split(sep).join("/")))
      .filter((file) => !listed.has(file))
      .map((file) => relative(root, file).split(sep).join("/"));
    assert.deepEqual(
      missing,
      [],
      "Missing docs/SUMMARY.md navigation entries: " + missing.join(", "),
    );
  });

  it("does not link to missing Markdown pages", () => {
    const targets = navigationTargets(readFileSync(summaryPath, "utf8"));
    const missing = targets.filter((target) => !existsSync(resolve(docs, target)));
    assert.deepEqual(
      missing,
      [],
      "Broken docs/SUMMARY.md entries: " + missing.join(", "),
    );
  });

  it("keeps documented exclusions small and valid", () => {
    assert.ok(
      excluded.size <= 5,
      "Review navigation exclusions; more than five is too many",
    );
    for (const [path, reason] of excluded) {
      assert.ok(reason.trim().length > 10, "Exclusion requires a reason: " + path);
      assert.ok(existsSync(join(docs, path)), "Stale exclusion: " + path);
    }
  });
});
