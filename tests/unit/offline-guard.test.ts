/**
 * Contract tests for the unit suite's offline guard (issue #695).
 *
 * The guard's job is to fail loudly when a unit test reaches for the network.
 * These tests spawn a real child test file — one `fetch()` and one
 * `rpc.Server` call — because that is the only way to prove the `--import`
 * wiring and the thrown message, and because a direct call inside this file
 * would be blocked by the guard imported for the unit project itself.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnFile } from "./spawn-file.ts";
import {
  guardedStackFrame,
  isLoopbackUrl,
  isOfflineGuardDisabled,
  shouldBlockNetworkCall,
} from "./offline-guard.ts";

const ROOT = resolve(join(fileURLToPath(import.meta.url), "..", "..", ".."));
// Relative on purpose: on Windows an absolute `D:\...` path passed to
// `--import` is parsed as the `d:` URL scheme. The runner starts this file
// with `cwd: ROOT`.
const GUARD = "./tests/unit/offline-guard.ts";

const PROBE = `
import { test } from "node:test";
import { rpc } from "@stellar/stellar-sdk";

test("calls fetch", async () => {
  await fetch("https://example.invalid/offline-guard-probe");
});

test("calls the stellar rpc transport", () => {
  new rpc.Server("https://example.invalid").getHealth();
});
`;

/** Run the probe test file under the guard and return the captured output. */
async function runProbe(extraEnv: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(ROOT, ".offline-guard-probe-"));
  try {
    await writeFile(join(dir, "probe.test.mjs"), PROBE, "utf8");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GUARD_OFFLINE_TEST_DIRS: dir,
      GUARD_OFFLINE_STRICT: "1",
      ...extraEnv,
    };
    // Node marks test-runner child processes; the marker makes a nested
    // `node --test` refuse to run files at all.
    delete env["NODE_TEST_CONTEXT"];
    return await spawnFile(
      process.execPath,
      ["--import", "tsx", "--import", GUARD, "--test", join(dir, "probe.test.mjs")],
      { env },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("offline guard caller scoping", () => {
  it("names the guarded test file from a stack frame", () => {
    const stack = [
      "Error",
      "    at fetch (file:///repo/tests/unit/offline-guard.ts:1:1)",
      "    at file:///repo/tests/unit/invoke.test.ts:42:9",
    ].join("\n");
    assert.equal(guardedStackFrame(stack, ["tests/unit"]), "tests/unit/invoke.test.ts:42:9");
  });

  it("does not attribute an integration frame to the unit suite", () => {
    const stack = ["Error", "    at file:///repo/tests/integration/invoke.test.ts:7:1"].join("\n");
    assert.equal(guardedStackFrame(stack, ["tests/unit"]), null);
  });

  it("allows only loopback URLs so local test servers stay usable", () => {
    assert.equal(isLoopbackUrl("http://127.0.0.1:8000/rpc"), true);
    assert.equal(isLoopbackUrl("http://localhost:8000/rpc"), true);
    assert.equal(isLoopbackUrl(new URL("http://[::1]:8000/rpc")), true);
    assert.equal(isLoopbackUrl("https://soroban-testnet.stellar.org"), false);
    assert.equal(isLoopbackUrl("http://localhost.example.com:8000"), false);
    assert.equal(isLoopbackUrl("not a url"), false);
    assert.equal(isLoopbackUrl(undefined), false);
  });

  it("blocks an unattributed call only in a strict (pure unit) run", () => {
    assert.deepEqual(shouldBlockNetworkCall("Error", ["tests/unit"], true), {
      block: true,
      testFile: null,
    });
    assert.deepEqual(shouldBlockNetworkCall("Error", ["tests/unit"], false), {
      block: false,
      testFile: null,
    });
  });
});

describe("offline guard in a spawned unit test process", () => {
  it("fails fetch and Stellar RPC calls with a message naming the test file", async () => {
    const result = await runProbe();
    assert.notEqual(
      result.code,
      0,
      `a network call must fail the unit test process\n${result.stdout}\n${result.stderr}`,
    );
    const output = `${result.stdout}\n${result.stderr}`;
    assert.match(output, /offline network guard/);
    assert.match(
      output,
      /fetch\(\) was blocked in .*\.offline-guard-probe-[^/]+\/probe\.test\.mjs/,
    );
    assert.match(output, /rpc\.Server#getHealth\(\) was blocked in/);
    assert.match(output, /calls fetch/);
    assert.match(output, /calls the stellar rpc transport/);
  });

  it("honours the explicit opt-out only when the value is exactly `1`", () => {
    assert.equal(isOfflineGuardDisabled({ GUARD_OFFLINE_ALLOW: "1" }), true);
    assert.equal(isOfflineGuardDisabled({ GUARD_OFFLINE_ALLOW: "true" }), false);
    assert.equal(isOfflineGuardDisabled({}), false);
  });
});
