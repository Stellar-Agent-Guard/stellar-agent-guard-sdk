#!/usr/bin/env node
/**
 * Unified test runner (issue #104).
 *
 * Reads `tests/test.config.ts` and drives Node's built-in test runner for the
 * requested project(s). Splitting the suites stayed, but the way they are
 * invoked does not: the transform, the file selection, and the concurrency rule
 * all come from one config, so unit and integration cannot drift apart again.
 *
 * Usage:
 *   npm test                      # unit project (default)
 *   npm run test:unit             # unit project, explicit
 *   npm run test:watch            # unit project, re-running on change
 *   npm run test:integration      # live testnet project (needs .env.phase2)
 *   npm run test:all              # every project in one run
 *   npm run test:coverage         # every project in one run, with coverage
 *
 * `all` runs a single Node invocation so coverage (when the `--coverage` flag is
 * passed) is reported across both projects in one report. It pins concurrency to
 * 1 for that run because the integration files share live on-chain state.
 *
 * Before spawning the test runner it also runs the offline fixture integrity
 * check (issue #744): every literal fixture path referenced from `tests/` must
 * exist and parse, and any unreferenced fixture is listed for review. Scanning
 * the test sources and parsing the fixtures takes only a few milliseconds, so
 * every test run gets the check without a separate CI step.
 */
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_PROJECTS,
  DEFAULT_PROJECT,
  SHARED_IMPORTS,
  TEST_PROJECTS,
  type TestProject,
} from "../tests/test.config.ts";
import {
  EPHEMERAL_ENV_FILE,
  EPHEMERAL_FIXTURE_PATH,
  isSharedFixtureMode,
  validatePhase2Env,
  warnIfSharedFixture,
} from "../tests/integration/harness.ts";
import { checkFixtureIntegrity, formatFixtureIntegrityReport } from "./check-fixture-integrity.ts";
import { deployPhase2Instance } from "./deploy-phase2-instance.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface RunPlan {
  label: string;
  files: string[];
  concurrency: number | null;
  needsEnvFile: boolean;
  /** Directories whose tests the offline guard blocks (issue #695). */
  offlineGuardDirs: string[];
  /** True when every selected file is guarded (a pure unit run). */
  strictOfflineGuard: boolean;
}

/** Files in a project's directory that match its pattern, in a stable order. */
function projectFiles(project: TestProject): string[] {
  return readdirSync(join(ROOT, project.dir))
    .filter((entry) => project.match.test(entry))
    .sort()
    .map((entry) => join(project.dir, entry));
}

function planFor(name: string): RunPlan {
  if (name === ALL_PROJECTS) {
    const projects = Object.values(TEST_PROJECTS);
    return {
      label: `${name} (${Object.keys(TEST_PROJECTS).join(", ")})`,
      files: projects.flatMap((project) => projectFiles(project)),
      // Shared on-chain state across the live files: never run them in parallel.
      concurrency: 1,
      needsEnvFile: projects.some((project) => project.needsEnvFile),
      offlineGuardDirs: projects
        .filter((project) => project.offlineGuard)
        .map((project) => project.dir),
      strictOfflineGuard: false,
    };
  }
  const project = TEST_PROJECTS[name];
  if (!project) {
    const known = [...Object.keys(TEST_PROJECTS), ALL_PROJECTS].join(", ");
    console.error(`unknown test project "${name}". Known projects: ${known}`);
    process.exit(2);
  }
  const files = projectFiles(project);
  return {
    label: `${name} — ${project.description}`,
    files,
    concurrency: project.concurrency,
    needsEnvFile: project.needsEnvFile,
    offlineGuardDirs: project.offlineGuard ? [project.dir] : [],
    // A project with the guard enabled has only guarded files, so a call with
    // no test frame in its stack is a failure rather than a hole.
    strictOfflineGuard: project.offlineGuard,
  };
}

/** Environment for the child runner, including the offline guard's scope. */
function childEnv(plan: RunPlan): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (plan.offlineGuardDirs.length > 0) {
    env["GUARD_OFFLINE_TEST_DIRS"] = plan.offlineGuardDirs.join(",");
    env["GUARD_OFFLINE_STRICT"] = plan.strictOfflineGuard ? "1" : "0";
  }
  return env;
}

function nodeArgs(plan: RunPlan, coverage: boolean, watch: boolean): string[] {
  const args: string[] = [];
  for (const loader of SHARED_IMPORTS) args.push("--import", loader);
  if (plan.offlineGuardDirs.length > 0) {
    // A relative specifier avoids the Windows absolute-path trap in the ESM
    // loader (`D:\...` is parsed as the `d:` URL scheme). The child runs with
    // `cwd: ROOT`, so this resolves to the same file on every platform.
    args.push("--import", "./tests/unit/offline-guard.ts");
  }
  args.push("--test");
  if (watch) args.push("--watch");
  if (plan.concurrency !== null) args.push(`--test-concurrency=${plan.concurrency}`);
  if (coverage) args.push("--experimental-test-coverage");
  args.push(...plan.files);
  return args;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const coverage = argv.includes("--coverage");
  const watch = argv.includes("--watch");
  const repeatFlag = argv.includes("--repeat");
  const timesIndex = argv.indexOf("--times");
  let times = 20;
  if (timesIndex !== -1 && argv[timesIndex + 1]) {
    const parsedTimes = Number(argv[timesIndex + 1]);
    if (!Number.isNaN(parsedTimes)) {
      times = parsedTimes;
    }
  }
  const MAX_REPEAT_TIMES = 50;
  if (times > MAX_REPEAT_TIMES) {
    console.error(`--times ${times} exceeds maximum allowed limit of ${MAX_REPEAT_TIMES}`);
    process.exit(1);
  }
  const name =
    argv.find(
      (arg) => !arg.startsWith("--") && (timesIndex === -1 || argv[timesIndex - 1] !== "--times"),
    ) ?? DEFAULT_PROJECT;

  if (repeatFlag || timesIndex !== -1) {
    for (let i = 1; i <= times; i++) {
      const seed = Math.floor(Math.random() * 1_000_000_000);
      console.log(`[repeat] iteration ${i}/${times} (seed: ${seed})`);
      const childArgs = [
        ...argv.filter(
          (arg) =>
            arg !== "--repeat" &&
            arg !== "--times" &&
            (timesIndex === -1 || argv[timesIndex + 1] !== arg),
        ),
      ];
      const res = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/run-tests.ts", ...childArgs],
        {
          stdio: "inherit",
          env: { ...process.env, TEST_SEED: String(seed) },
        },
      );
      if (res.status !== 0) {
        console.error(`[repeat] failure on iteration ${i} (seed: ${seed}), exiting`);
        process.exit(res.status ?? 1);
      }
    }
    return;
  }

  const plan = planFor(name);

  const fixtureReport = checkFixtureIntegrity(ROOT);
  if (fixtureReport.unreferenced.length > 0) {
    console.log(formatFixtureIntegrityReport(fixtureReport));
  }

  if (plan.files.length === 0) {
    console.error(`no test files matched for project "${name}"`);
    process.exit(1);
  }

  if (plan.needsEnvFile) {
    if (isSharedFixtureMode()) {
      warnIfSharedFixture();
      const envValidation = validatePhase2Env();
      if (!envValidation.ok) {
        console.error(envValidation.message);
        process.exit(1);
      }
    } else {
      console.log(
        "[live] ephemeral mode (default): deploying isolated testnet fixture instance...",
      );
      const ephemeral = await deployPhase2Instance({
        ephemeral: true,
        envPath: EPHEMERAL_ENV_FILE,
        fixturesPath: EPHEMERAL_FIXTURE_PATH,
        quiet: false,
      });
      process.env["GUARD_EPHEMERAL_ENV_FILE"] = ephemeral.envPath;
      process.env["GUARD_EPHEMERAL_FIXTURE"] = ephemeral.fixturesPath;
    }
  }

  console.log(`running ${plan.label} (${plan.files.length} file(s), node ${process.version})`);
  if (plan.needsEnvFile && coverage) {
    console.log(
      "coverage includes the live project: .env.phase2 must be present or that part fails",
    );
  }

  const cleanupEphemeral = () => {
    if (!isSharedFixtureMode() && process.env["GUARD_KEEP_EPHEMERAL"] !== "1") {
      try {
        if (process.env["GUARD_EPHEMERAL_ENV_FILE"]) {
          rmSync(process.env["GUARD_EPHEMERAL_ENV_FILE"], { force: true });
        }
        if (process.env["GUARD_EPHEMERAL_FIXTURE"]) {
          rmSync(process.env["GUARD_EPHEMERAL_FIXTURE"], { force: true });
        }
      } catch {
        // Ignored
      }
    }
  };

  // Watch mode resolves the project's files once, at startup, exactly as a
  // one-shot run does, and then hands the terminal to the runner. A file added
  // to the project after startup is therefore not watched until the run is
  // restarted; edits to files already in the plan re-run in place.
  if (watch) {
    console.log("watching for changes — press Ctrl+C to stop");
    const child = spawn(process.execPath, nodeArgs(plan, coverage, watch), {
      cwd: ROOT,
      stdio: "inherit",
      env: childEnv(plan),
    });
    child.on("error", (error: Error) => {
      cleanupEphemeral();
      console.error(`failed to start the test runner: ${error.message}`);
      process.exit(1);
    });
    child.on("exit", (code, signal) => {
      cleanupEphemeral();
      // A signal-terminated runner is the normal Ctrl+C path, not a failure.
      process.exit(signal ? 0 : (code ?? 1));
    });
    return;
  }

  const result = spawnSync(process.execPath, nodeArgs(plan, coverage, watch), {
    cwd: ROOT,
    stdio: "inherit",
    env: childEnv(plan),
  });

  cleanupEphemeral();

  if (result.error) {
    console.error(`failed to start the test runner: ${result.error.message}`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
