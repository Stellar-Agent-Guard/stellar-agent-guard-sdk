/**
 * Guard for the admin outcome field reference (issue #678).
 *
 * The table in docs/api-reference.md must document every field of
 * `AdminOutcomeMetadata`. A field added to the interface without a row fails
 * here, so the reference cannot drift from the type.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

function read(path: string): string {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

/** Field names declared directly on `interface AdminOutcomeMetadata`. */
function metadataFields(): string[] {
  const source = read("src/admin.ts");
  const match = /export interface AdminOutcomeMetadata \{([\s\S]*?)\n\}/.exec(source);
  assert.ok(match, "could not find AdminOutcomeMetadata in src/admin.ts");
  const fields: string[] = [];
  for (const line of match[1]!.split("\n")) {
    const field = /^\s*([A-Za-z_][A-Za-z0-9_]*)\??\s*:/.exec(line);
    if (field) fields.push(field[1]!);
  }
  return fields;
}

interface AdminFieldRow {
  field: string;
  presence: string;
  meaning: string;
  safeAction: string;
}

/** Rows of the `#### Admin outcome fields` table in docs/api-reference.md. */
function documentedFields(): AdminFieldRow[] {
  const markdown = read("docs/api-reference.md");
  const heading = "#### Admin outcome fields";
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${heading} in docs/api-reference.md`);
  const lines = markdown.slice(start + heading.length).split("\n");
  const rows: AdminFieldRow[] = [];
  let inTable = false;
  for (const line of lines) {
    if (!line.startsWith("|")) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells[0] === "Field" || /^:?-{3,}:?$/.test(cells[0] ?? "")) continue;
    rows.push({
      field: (cells[0] ?? "").replace(/^`|`$/g, ""),
      presence: cells[1] ?? "",
      meaning: cells[2] ?? "",
      safeAction: cells[3] ?? "",
    });
  }
  return rows;
}

describe("admin outcome field reference (issue #678)", () => {
  const fields = metadataFields();
  const rows = documentedFields();

  it("documents every AdminOutcomeMetadata field exactly once", () => {
    const documented = rows.map((row) => row.field);
    assert.equal(new Set(documented).size, documented.length, "duplicate field row");
    assert.deepEqual([...documented].sort(), [...fields].sort());
  });

  it("fills presence, meaning and safe action for every row, linking the runbook", () => {
    for (const row of rows) {
      assert.ok(row.presence.length > 0, `missing presence for ${row.field}`);
      assert.ok(row.meaning.length > 0, `missing meaning for ${row.field}`);
      assert.ok(row.safeAction.length > 20, `safe action too short for ${row.field}`);
      assert.ok(
        row.safeAction.includes("admin-incident-runbook.md"),
        `safe action for ${row.field} must link the admin incident runbook`,
      );
    }
  });

  it("states which fields exist for a pending outcome", () => {
    const markdown = read("docs/api-reference.md");
    assert.match(markdown, /pending`? outcome[\s\S]*?admin\.op[\s\S]*?admin\.guard/);
    assert.match(markdown, /admin-incident-runbook\.md/);
  });
});
