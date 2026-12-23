#!/usr/bin/env node
/**
 * Workflow hygiene guard (issue #694).
 *
 * CI runners are not free and a hung job can hold one for hours. `ci.yml` has
 * per-job timeouts, but nothing stopped a new workflow (or a new job in an
 * existing one) from shipping without one, and nothing asserted the
 * concurrency policy that issues #692 and #694 depend on:
 *
 *   - every job has an explicit `timeout-minutes`;
 *   - every workflow declares a `concurrency` group (so a second run of the
 *     same thing does not queue behind a stale one);
 *   - the supersedable workflows (`ci`, `release-dry-run`, `dependency-review`,
 *     `links`) set `cancel-in-progress: true` and key the group on both the
 *     workflow and the ref;
 *   - `publish` has `cancel-in-progress: false`: a publish is not recoverable
 *     halfway, so a new tag run must wait rather than cancel one.
 *
 * Dependency-free and offline: a small, line-oriented YAML scan is enough for
 * this repo's workflow shape (two-space job keys, four-space job options). It
 * is deliberately strict about that shape — if a workflow is reformatted into
 * something the scan cannot follow, the guard fails instead of going green.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS_DIR = join(ROOT, ".github/workflows");

/** Workflows whose superseded runs are safe to cancel (issue #692). */
export const CANCELABLE_WORKFLOWS = new Set([
  "ci",
  "release-dry-run",
  "dependency-review",
  "links",
]);

/** Workflows that must never cancel an in-progress run, by design. */
export const NEVER_CANCEL_WORKFLOWS = new Set(["publish"]);

export interface WorkflowSource {
  readonly name: string;
  readonly source: string;
}

export interface WorkflowAudit {
  readonly name: string;
  readonly jobs: readonly string[];
  readonly hasConcurrency: boolean;
  readonly cancelInProgress: boolean | null;
  readonly concurrencyGroup: string | null;
  readonly issues: readonly string[];
}

interface JobScan {
  readonly name: string;
  readonly hasTimeout: boolean;
}

function parseJobs(lines: readonly string[]): JobScan[] {
  const jobs: JobScan[] = [];
  const start = lines.findIndex((line) => /^jobs:\s*$/u.test(line));
  if (start === -1) return jobs;

  let current: { name: string; hasTimeout: boolean } | null = null;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\S/u.test(line)) break; // the next top-level key ends `jobs:`
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/u.exec(line);
    if (header?.[1]) {
      if (current) jobs.push(current);
      current = { name: header[1], hasTimeout: false };
      continue;
    }
    if (current && /^ {4}timeout-minutes:\s*\d+\s*$/u.test(line)) {
      current.hasTimeout = true;
    }
  }
  if (current) jobs.push(current);
  return jobs;
}

function parseConcurrency(lines: readonly string[]): {
  present: boolean;
  group: string | null;
  cancelInProgress: boolean | null;
} {
  const start = lines.findIndex((line) => /^concurrency:/u.test(line));
  if (start === -1) return { present: false, group: null, cancelInProgress: null };

  const inline = (lines[start] ?? "").replace(/^concurrency:\s*/u, "").trim();
  if (inline.length > 0) {
    return { present: true, group: inline, cancelInProgress: false };
  }

  let group: string | null = null;
  let cancelInProgress: boolean | null = null;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\S/u.test(line)) break;
    const groupMatch = /^\s+group:\s*(.+?)\s*$/u.exec(line);
    if (groupMatch?.[1]) group = groupMatch[1];
    const cancelMatch = /^\s+cancel-in-progress:\s*(true|false)\s*$/u.exec(line);
    if (cancelMatch?.[1]) cancelInProgress = cancelMatch[1] === "true";
  }
  return { present: true, group, cancelInProgress };
}

/** Audit one workflow source and return the findings for it. */
export function auditWorkflowSource({ name, source }: WorkflowSource): WorkflowAudit {
  const lines = source.split("\n");
  const jobs = parseJobs(lines);
  const concurrency = parseConcurrency(lines);
  const issues: string[] = [];

  if (jobs.length === 0) {
    issues.push(`${name}: no jobs found — the guard cannot verify timeouts`);
  }
  for (const job of jobs) {
    if (!job.hasTimeout) {
      issues.push(`${name}: job "${job.name}" has no explicit timeout-minutes`);
    }
  }

  if (!concurrency.present) {
    issues.push(`${name}: no concurrency group (issue #694)`);
  } else {
    if (CANCELABLE_WORKFLOWS.has(name)) {
      if (concurrency.cancelInProgress !== true) {
        issues.push(
          `${name}: concurrency must set cancel-in-progress: true so superseded runs are cancelled`,
        );
      }
      const group = concurrency.group ?? "";
      if (!group.includes("github.workflow") || !group.includes("github.ref")) {
        issues.push(
          `${name}: concurrency group must key on github.workflow and github.ref (found ${group || "none"})`,
        );
      }
    }
    if (NEVER_CANCEL_WORKFLOWS.has(name) && concurrency.cancelInProgress !== false) {
      issues.push(
        `${name}: an in-progress publish must never be cancelled; set cancel-in-progress: false (found ${String(
          concurrency.cancelInProgress,
        )})`,
      );
    }
  }

  return {
    name,
    jobs: jobs.map((job) => job.name),
    hasConcurrency: concurrency.present,
    cancelInProgress: concurrency.cancelInProgress,
    concurrencyGroup: concurrency.group,
    issues,
  };
}

/** Audit every `.yml`/`.yaml` file in a workflow directory. */
export function auditWorkflowFiles(directory = WORKFLOWS_DIR): WorkflowAudit[] {
  const files = readdirSync(directory)
    .filter((entry) => entry.endsWith(".yml") || entry.endsWith(".yaml"))
    .sort();
  return files.map((file) =>
    auditWorkflowSource({
      name: file.replace(/\.ya?ml$/u, ""),
      source: readFileSync(join(directory, file), "utf8"),
    }),
  );
}

/** Render a human-readable line per workflow for the passing case. */
export function renderAudit(audits: readonly WorkflowAudit[]): string {
  return audits
    .map((audit) => {
      const state =
        audit.cancelInProgress === true
          ? "cancel superseded"
          : audit.hasConcurrency
            ? "serialised"
            : "no concurrency";
      return `  ${audit.name}: ${audit.jobs.length} job(s), ${state}`;
    })
    .join("\n");
}

function main(): void {
  const audits = auditWorkflowFiles();
  const issues = audits.flatMap((audit) => audit.issues);
  if (issues.length > 0) {
    console.error("workflow hygiene check failed:");
    for (const issue of issues) console.error(`  - ${issue}`);
    process.exit(1);
  }
  console.log(`workflow hygiene check: ok (${audits.length} workflow(s))`);
  console.log(renderAudit(audits));
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
