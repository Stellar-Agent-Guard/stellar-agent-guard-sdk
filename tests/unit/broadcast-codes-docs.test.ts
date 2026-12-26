/**
 * Broadcast result-code mapping table coverage (issue #671).
 *
 * `docs/errors.md` lists every broadcast result code the SDK classifies and the
 * disposition that follows. This suite pins the table against the classifiers
 * in `src/tx.ts` and the advisory `isRetryable()` predicate, so the documentation
 * cannot drift from the code.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { BroadcastError } from "../../src/errors.ts";
import { isRetryable } from "../../src/error-predicates.ts";
import {
  isMinimumFeeBroadcastFailure,
  isSequenceNumberFailure,
  isStaleLedgerResourceFailure,
} from "../../src/tx.ts";

type ClassifierName =
  | "isMinimumFeeBroadcastFailure"
  | "isStaleLedgerResourceFailure"
  | "isSequenceNumberFailure";

const CLASSIFIERS: Record<ClassifierName, (failure: Failure) => boolean> = {
  isMinimumFeeBroadcastFailure,
  isStaleLedgerResourceFailure,
  isSequenceNumberFailure,
};

interface Failure {
  resultXdr: string | null;
  resultCode: string | null;
  message: string;
  diagnosticEvents: unknown[];
}

interface TableRow {
  codes: string[];
  classifier: string | null;
  retryClass: string | null;
  disposition: string;
}

const page = readFileSync(resolve(process.cwd(), "docs/errors.md"), "utf8");
const sectionStart = page.indexOf("\n## Broadcast failure result codes\n");
assert.notEqual(
  sectionStart,
  -1,
  'docs/errors.md must contain a "## Broadcast failure result codes" section',
);
const section = page.slice(
  sectionStart,
  page.indexOf("\n## ", sectionStart + 1) === -1
    ? undefined
    : page.indexOf("\n## ", sectionStart + 1),
);

function parseRows(markdown: string): TableRow[] {
  const rows: TableRow[] = [];
  let inTable = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith("| Result code")) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    if (line.startsWith("| ---")) continue;
    if (!line.startsWith("|")) {
      if (rows.length > 0) break;
      continue;
    }
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    const codeCell = cells[0] ?? "";
    const classifierCell = cells[1] ?? "";
    const retryCell = cells[2] ?? "";
    const disposition = cells[3] ?? "";
    const classifierMatch = /`(\w+)\(\)`/.exec(classifierCell);
    rows.push({
      codes: [...codeCell.matchAll(/`([^`]+)`/g)].map((match) => match[1]!),
      classifier: classifierMatch ? classifierMatch[1]! : null,
      retryClass: /`(\w+)`/.exec(retryCell)?.[1] ?? null,
      disposition,
    });
  }
  return rows;
}

const rows = parseRows(section);

describe("docs/errors.md broadcast result-code table (issue #671)", () => {
  it("names the code-level predicates and documents unclassified codes", () => {
    assert.match(section, /isRetryable\(\)/);
    assert.match(section, /isFailClosed\(\)/);
    assert.match(section, /unclassified/i);
  });

  it("parses the expected rows", () => {
    assert.ok(rows.length >= 4, `expected at least 4 table rows, found ${rows.length}`);
  });

  for (const row of rows) {
    if (row.classifier === null) {
      it("unclassified row is fail-closed and not retryable", () => {
        assert.match(row.disposition, /fail-closed/i);
        for (const code of row.codes) {
          const failure = makeFailure(code);
          for (const classifier of Object.values(CLASSIFIERS)) {
            assert.equal(classifier(failure), false, `${code} must not be classified`);
          }
          assert.equal(isRetryable(new BroadcastError("failed", { transactionHash: null })), false);
        }
      });
      continue;
    }

    if (row.classifier === "reasonFromDiagnosticEvents") {
      it("guard-refusal row is a blocked decision, not retryable", () => {
        assert.match(row.disposition, /guard refus/i);
        const failure = makeFailure("invokeHostFunctionResult=trap");
        for (const classifier of Object.values(CLASSIFIERS)) {
          assert.equal(classifier(failure), false, "a trap alone is not a retry class");
        }
        assert.equal(
          isRetryable(new BroadcastError({ attempts: 1, lastFee: 100n, failure })),
          false,
        );
      });
      continue;
    }

    const classifierName = row.classifier as ClassifierName;
    it(`each code classified by ${classifierName} matches its table disposition`, () => {
      assert.ok(classifierName in CLASSIFIERS, `unknown classifier ${classifierName}`);
      assert.ok(row.codes.length > 0, "row must list at least one code or message pattern");
      for (const code of row.codes) {
        const failure = makeFailure(code);
        assert.equal(
          CLASSIFIERS[classifierName](failure),
          true,
          `${classifierName} must recognise ${code}`,
        );

        if (/retryable/i.test(row.disposition)) {
          assert.ok(row.retryClass, "retryable row must name its retry class");
          const error = new BroadcastError({
            attempts: 1,
            lastFee: 100n,
            failure,
            retry: {
              attempts: 1,
              maxAttempts: 1,
              retried: false,
              exhausted: true,
              totalDelayMs: 0,
              retries: [],
              terminalFailure: row.retryClass as
                | "min_fee"
                | "stale_ledger_resource_limit"
                | "sequence_number_collision",
              terminalCause: "undetermined",
              outcome: "error",
            },
          });
          assert.equal(isRetryable(error), true, `${code} must be retryable via terminalFailure`);
        } else {
          assert.equal(
            isRetryable(new BroadcastError({ attempts: 1, lastFee: 100n, failure })),
            false,
            `${code} must not be retryable`,
          );
        }
      }
    });
  }
});

function makeFailure(code: string): Failure {
  return {
    resultXdr: null,
    resultCode: code,
    message: code,
    diagnosticEvents: [],
  };
}
