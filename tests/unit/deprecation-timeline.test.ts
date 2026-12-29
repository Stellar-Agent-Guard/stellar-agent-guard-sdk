import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { anchorsOf } from "../../scripts/check-doc-links.ts";

const DEPRECATIONS = "docs/deprecations.md";
const MIGRATION = "MIGRATION.md";

function deprecatedAliases(source: string): string[] {
  return [
    ...source.matchAll(/@deprecated[\s\S]{0,300}?export\s+(?:const|type)\s+([A-Za-z_$][\w$]*)/g),
  ].map((match) => match[1]!);
}

describe("deprecation timeline", () => {
  it("tracks every deprecated alias and links each replacement to a migration heading", () => {
    const markdown = readFileSync(DEPRECATIONS, "utf8");
    const lines = markdown.split("\n");
    const headerIndex = lines.findIndex((line) => /^\|\s*Symbol\s*\|/.test(line));
    assert.notEqual(headerIndex, -1, `${DEPRECATIONS} is missing the timeline table`);

    const headers = lines[headerIndex]!.split("|")
      .slice(1, -1)
      .map((cell) => cell.trim().toLowerCase());
    for (const required of [
      "symbol",
      "introduced",
      "deprecated",
      "planned removal",
      "replacement",
    ]) {
      assert.ok(headers.includes(required), `Timeline is missing the "${required}" column`);
    }

    const rows: string[][] = [];
    for (const line of lines.slice(headerIndex + 2)) {
      if (!line.startsWith("|")) break;
      rows.push(
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );
    }
    assert.ok(rows.length > 0, "Timeline must have a row for each deprecated alias");

    const migration = readFileSync(MIGRATION, "utf8");
    const migrationAnchors = anchorsOf(migration);
    for (const row of rows) {
      assert.equal(row.length, headers.length, `Malformed timeline row: ${row.join(" | ")}`);
      assert.ok(
        row.every((cell) => cell !== "" && cell !== "—"),
        `Incomplete row: ${row.join(" | ")}`,
      );
      const replacementLink = /\[[^\]]+\]\((\.\.\/MIGRATION\.md#[^)]+)\)/.exec(row[4]!);
      assert.ok(replacementLink, `Replacement must link to a migration heading: ${row[4]}`);
      const anchor = replacementLink[1]!.split("#")[1]!;
      assert.ok(migrationAnchors.has(anchor), `MIGRATION.md is missing heading #${anchor}`);
    }

    const sourceSymbols = [
      ...deprecatedAliases(readFileSync("src/preflight.ts", "utf8")),
      ...deprecatedAliases(readFileSync("src/reasons.ts", "utf8")),
    ].sort();
    const tableSymbols = rows.map((row) => row[0]!.replaceAll("`", "")).sort();
    assert.deepEqual(
      tableSymbols,
      sourceSymbols,
      "Timeline rows must match source @deprecated aliases",
    );
  });
});
