/**
 * Tests for the workflow hygiene guard (issue #694).
 *
 * The guard's value is that it fails on a *future* edit: a new job without a
 * timeout, a workflow that forgets concurrency, or a publish that would cancel
 * an in-progress release. These tests exercise those failures against
 * synthetic workflow sources so the committed workflows are not the only
 * evidence.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { auditWorkflowFiles, auditWorkflowSource } from "../../scripts/check-workflow-hygiene.ts";

const BASE = `
name: sample
on:
  pull_request:
concurrency:
  group: "\${{ github.workflow }}-\${{ github.ref }}"
  cancel-in-progress: true
jobs:
  sample:
    name: sample
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`;

describe("workflow hygiene guard", () => {
  it("passes the committed workflows", () => {
    const audits = auditWorkflowFiles();
    const issues = audits.flatMap((audit) => audit.issues);
    assert.deepEqual(issues, []);
    assert.ok(audits.length >= 8, "every workflow in .github/workflows must be audited");
  });

  it("fails a job that has no explicit timeout", () => {
    const audit = auditWorkflowSource({
      name: "sample",
      source: BASE.replace("    timeout-minutes: 10\n", ""),
    });
    assert.ok(
      audit.issues.some((issue) => issue.includes('job "sample" has no explicit timeout-minutes')),
      audit.issues.join("\n"),
    );
  });

  it("fails a workflow with no concurrency group", () => {
    const audit = auditWorkflowSource({
      name: "sample",
      source: BASE.replace(/concurrency:\n(?: {2}.*\n)+/u, ""),
    });
    assert.ok(
      audit.issues.some((issue) => issue.includes("no concurrency group")),
      audit.issues.join("\n"),
    );
  });

  it("fails a supersedable workflow that does not cancel older runs", () => {
    const audit = auditWorkflowSource({
      name: "ci",
      source: BASE.replace("cancel-in-progress: true", "cancel-in-progress: false"),
    });
    assert.ok(
      audit.issues.some((issue) => issue.includes("cancel-in-progress: true")),
      audit.issues.join("\n"),
    );
  });

  it("fails a publish workflow that would cancel an in-progress publish", () => {
    const audit = auditWorkflowSource({
      name: "publish",
      source: BASE.replace("cancel-in-progress: true", "cancel-in-progress: true"),
    });
    assert.ok(
      audit.issues.some((issue) => issue.includes("must never be cancelled")),
      audit.issues.join("\n"),
    );
  });

  it("keeps the ci group keyed on both workflow and ref", () => {
    const audit = auditWorkflowSource({
      name: "ci",
      source: BASE.replace(
        'group: "${{ github.workflow }}-${{ github.ref }}"',
        'group: "${{ github.workflow }}"',
      ),
    });
    assert.ok(
      audit.issues.some((issue) => issue.includes("github.workflow and github.ref")),
      audit.issues.join("\n"),
    );
  });
});
