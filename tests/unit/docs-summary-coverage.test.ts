/** GitBook navigation coverage for public documentation pages. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, it } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const docs = join(root, "docs");
const summaryPath = join(docs, "SUMMARY.md");

/** Internal files must have an explicit reason for exclusion. */
const excluded = new Map<string, string>([
  ["SUMMARY.md", "Navigation manifest, not a content page"],
]);

function allMarkdown(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...allMarkdown(full));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(full);
    }
  }
  return files;
}

function navigationTargets(markdown: string): string[] {
  const links = [...markdown.matchAll(/^\s*[-*]\s+\[[^\]]+\]\(([^)]+)\)/gm)];
  return links
    .map((match) => decodeURIComponent(match[1] ?? ""))
    .map((target) => target.split("#")[0] ?? "")
    .filter((target) => target.endsWith(".md"));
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
    const message = "Missing docs/SUMMARY.md entries: " + missing.join(", ");
    assert.deepEqual(missing, [], message);
  });

  it("rejects summary links to missing Markdown files", () => {
    const summary = readFileSync(summaryPath, "utf8");
    const targets = navigationTargets(summary);
    const missing = targets.filter((target) => !existsSync(resolve(docs, target)));
    const message = "Broken docs/SUMMARY.md entries: " + missing.join(", ");
    assert.deepEqual(missing, [], message);
  });

  it("keeps documented exclusions small and valid", () => {
    assert.ok(excluded.size <= 5, "Too many exclusions");
    for (const [path, reason] of excluded) {
      assert.ok(reason.trim().length > 10, "Missing reason: " + path);
      assert.ok(existsSync(join(docs, path)), "Stale exclusion: " + path);
    }
  });
});
