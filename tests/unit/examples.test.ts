/**
 * Unit tests verifying runnable framework adapter examples in examples/ directory.
 *
 * Ensures no dead code in documentation/examples, matching evidence culture.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runLangChainExample } from "../../examples/langchain.ts";
import { runElizaOSExample, runElizaOSProviderExample } from "../../examples/elizaos.ts";
import { runMcpExample } from "../../examples/mcp.ts";
import { runVercelAiExample } from "../../examples/vercelai.ts";
import { GuardBlockedError } from "../../src/reasons.ts";
import { validateGuardPolicy } from "../../src/policy.ts";
import {
  HARNESS_GUARD,
  TEST_POLICY,
  createCaptureLogger,
  createFakeTransport,
} from "./example-harness.ts";
import { spawnFile } from "./spawn-file.ts";

/** Fail the test if the example tries to make a real network call. */
async function withoutNetwork<T>(run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("example test made a network call");
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("runnable framework adapter examples", () => {
  it("exposes a valid test policy and a capture logger from the shared harness", () => {
    assert.deepEqual(validateGuardPolicy(TEST_POLICY, HARNESS_GUARD), []);
    const logger = createCaptureLogger();
    logger.error("blocked hook failed", new Error("boom"));
    assert.equal(logger.entries.length, 1);
    assert.equal(logger.entries[0]!.level, "error");
    assert.equal(logger.entries[0]!.message, "blocked hook failed");
    logger.clear();
    assert.equal(logger.entries.length, 0);
  });

  it("executes LangChain middleware example with allowed and blocked runs", async () => {
    const transport = createFakeTransport();
    const res = await withoutNetwork(() => runLangChainExample(transport.server));
    assert.ok(transport.calls.length > 0, "the example must use the fake transport");

    // Run 1: Allowed
    assert.equal(res.allowedToolRan, true, "allowed tool body should execute");
    assert.deepEqual(res.allowedResult, { content: '{"success":true,"transferred":"50"}' });

    // Run 2: Blocked
    assert.equal(res.blockedToolRan, false, "blocked tool body must never execute");
    assert.ok("status" in res.blockedResult && res.blockedResult.status === "error");
    const content = (res.blockedResult as { content: string }).content;
    assert.match(content, /stellar-agent-guard blocked 'transfer_tokens': recipient_not_allowed/);
    assert.match(content, /No transaction was submitted, so nothing was spent and no fee was paid/);

    // Decisions observed
    assert.equal(res.decisionsObserved.length, 2);
    assert.equal(res.decisionsObserved[0]!.kind, "admissible");
    assert.equal(res.decisionsObserved[1]!.kind, "blocked");

    // Operator alerting: the onBlocked hook fires once with the shared payload
    assert.equal(res.blockedInfos.length, 1);
    assert.equal(res.blockedInfos[0]!.adapter, "langchain");
    assert.equal(res.blockedInfos[0]!.kind, "blocked");
    assert.equal(res.blockedInfos[0]!.reason, "recipient_not_allowed");
    assert.equal(res.blockedInfos[0]!.call?.fn, "transfer");
    assert.match(res.blockedInfos[0]!.explanation, /recipient/i);
  });

  it("executes ElizaOS validator example with allowed and blocked runs", async () => {
    const transport = createFakeTransport({ blockedRecipientReason: "per_tx_cap_exceeded" });
    const res = await withoutNetwork(() => runElizaOSExample(transport.server));
    assert.ok(transport.calls.length > 0, "the example must use the fake transport");

    // Base validate was consulted for both runs
    assert.equal(res.baseValidateRan, 2);

    // Run 1: Allowed
    assert.equal(
      res.allowedDirectVerdict,
      true,
      "direct validator must return true for allowed state",
    );
    assert.equal(res.allowedVerdict, true, "allowed action must validate to true");

    // Run 2: Blocked
    assert.equal(res.blockedVerdict, false, "blocked action must validate to false");
    assert.equal(res.blockedDecisions.length, 1);
    assert.equal(res.blockedDecisions[0]!.adapter, "elizaos");
    assert.equal(res.blockedDecisions[0]!.kind, "blocked");
    if (res.blockedDecisions[0]!.kind === "blocked") {
      assert.equal(res.blockedDecisions[0]!.reason, "per_tx_cap_exceeded");
      assert.match(
        res.blockedDecisions[0]!.explanation,
        /exceeds the policy's per-transaction cap/,
      );
    }
    assert.equal(res.blockedDecisions[0]!.call?.fn, "transfer");
  });

  it("runs the optional ElizaOS provider example without exposing addresses or policy contents", async () => {
    const res = await runElizaOSProviderExample();

    assert.match(res.text, /Guard policy status: paused=true/);
    assert.match(res.text, /policyFingerprint=[0-9a-f]{64}/);
    assert.equal(res.values["paused"], "true");
    assert.equal(res.values["hasPolicy"], "true");
    // No address and no full policy contents in the agent context.
    assert.doesNotMatch(res.text, /[GC][A-Z2-7]{55}/);
    assert.doesNotMatch(res.text, /per_tx_cap|recipients|assets/);
    assert.ok(
      !JSON.stringify(res).includes("GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ"),
    );
  });

  it("executes the MCP adapter example at both boundaries", async () => {
    const transport = createFakeTransport();
    const res = await withoutNetwork(() => runMcpExample(transport.server));
    assert.ok(transport.calls.length > 0, "the example must use the fake transport");

    // Run 1: Allowed — the registered handler runs.
    assert.equal(res.allowedHandlerRan, true);
    assert.equal(res.allowedResult.content[0]?.text, "transferred");

    // Run 2: Blocked — the handler never runs, the client gets an error result.
    assert.equal(res.blockedHandlerRan, false);
    assert.ok("isError" in res.blockedResult && res.blockedResult.isError === true);
    assert.match(res.blockedResult.content[0]?.text ?? "", /recipient_not_allowed/);

    // Operator alerting through the shared hook.
    assert.equal(res.blockedInfos.length, 1);
    assert.equal(res.blockedInfos[0]!.adapter, "mcp");
    assert.equal(res.blockedInfos[0]!.reason, "recipient_not_allowed");

    // Client boundary: refused before the request was sent.
    assert.equal(res.requestSent, false);
    assert.ok("isError" in res.clientResult && res.clientResult.isError === true);
  });

  it("executes Vercel AI SDK adapter example with allowed and blocked runs", async () => {
    const transport = createFakeTransport();
    const res = await withoutNetwork(() => runVercelAiExample(transport.server));
    assert.ok(transport.calls.length > 0, "the example must use the fake transport");

    // Run 1: Allowed — wrapped tool execute runs.
    assert.equal(res.allowedToolRan, true, "allowed tool body should execute");
    assert.deepEqual(res.allowedResult, {
      success: true,
      recipient: "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ",
      amount: "50",
    });

    // Run 2: Blocked — tool execute must never run; throws GuardBlockedError.
    assert.equal(res.blockedToolRan, false, "blocked tool body must never execute");
    assert.ok(
      res.blockedError instanceof GuardBlockedError,
      "must throw GuardBlockedError on refusal",
    );
    assert.equal(res.blockedError.reason, "recipient_not_allowed");
    assert.equal(res.blockedError.stage, "preflight");
    assert.match(res.blockedError.message, /recipient_not_allowed/);

    // Decisions observed through onDecision hook.
    assert.equal(res.decisionsObserved.length, 2);
    assert.equal(res.decisionsObserved[0]!.kind, "admissible");
    assert.equal(res.decisionsObserved[1]!.kind, "blocked");
  });
});

/** A `.mjs` example's path, for a child process and for a dynamic import. */
function exampleUrl(name: string): URL {
  return new URL(`../../examples/${name}`, import.meta.url);
}

describe("HTTP service example (issue #708)", () => {
  const RECIPIENT = "GAOBCRXTCO4ZCBNHALJUMJJ5JDXNOUZ7U6VZJX4UBTXAHQEO66IPU6PH";
  const GUARD = "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44";
  const TOKEN = "CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB";
  const VALID = JSON.stringify({ to: RECIPIENT, amount: "73912" });

  /** Serve the example with a stubbed verdict and send it one request. */
  async function request(
    check: () => Promise<unknown>,
    init: { method?: string; path?: string; body?: string } = {},
  ) {
    const { createService } = (await import(exampleUrl("http-service.mjs").href)) as {
      createService: (options: Record<string, unknown>) => Server;
    };
    let checks = 0;
    const logs: string[] = [];
    const record = (message: string, meta?: unknown) =>
      void logs.push(`${message} ${JSON.stringify(meta)}`);
    const server = createService({
      interceptor: {
        check: () => {
          checks += 1;
          return check();
        },
      },
      guard: GUARD,
      token: TOKEN,
      logger: { debug: record, info: record, warn: record, error: record },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const method = init.method ?? "POST";
      const response = await fetch(`http://127.0.0.1:${port}${init.path ?? "/check"}`, {
        method,
        ...(method === "GET" ? {} : { body: init.body ?? VALID }),
      });
      const body = (await response.json()) as Record<string, unknown>;
      return { status: response.status, body, checks, logs: logs.join("\n") };
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  }

  it("parses as JavaScript", async () => {
    const path = fileURLToPath(exampleUrl("http-service.mjs"));
    const result = await spawnFile(process.execPath, ["--check", path]);
    assert.equal(result.code, 0, result.stderr);
  });

  it("answers 200 only for an admissible verdict", async () => {
    const res = await request(async () => ({ kind: "admissible" }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { verdict: "admissible" });
  });

  it("answers 403 with the reason for a block", async () => {
    const res = await request(async () => ({
      kind: "blocked",
      reason: "per_tx_cap_exceeded",
      explanation: "over the cap",
    }));
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, {
      verdict: "blocked",
      reason: "per_tx_cap_exceeded",
      explanation: "over the cap",
    });
  });

  it("answers 503 for an undetermined verdict or a throw, without the detail", async () => {
    const detail = "https://rpc.example/v1/key unreachable";
    for (const check of [
      async () => ({ kind: "undetermined", detail }),
      async () => {
        throw new Error(detail);
      },
    ]) {
      const res = await request(check);
      assert.equal(res.status, 503);
      assert.equal(res.body.verdict, "undetermined");
      assert.doesNotMatch(JSON.stringify(res.body) + res.logs, /rpc\.example/);
    }
  });

  it("answers 400 for an invalid body and never consults the guard", async () => {
    const invalid = [
      "",
      "{not json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ to: "GNOTANADDRESS", amount: "1" }),
      JSON.stringify({ to: RECIPIENT }),
      JSON.stringify({ to: RECIPIENT, amount: 1 }),
      JSON.stringify({ to: RECIPIENT, amount: "0" }),
      JSON.stringify({ to: RECIPIENT, amount: "-1" }),
      JSON.stringify({ to: RECIPIENT, amount: "1.5" }),
      JSON.stringify({ to: RECIPIENT, amount: (2n ** 127n).toString() }),
      JSON.stringify({ to: RECIPIENT, amount: "1", padding: "x".repeat(8_192) }),
    ];
    for (const body of invalid) {
      const res = await request(async () => ({ kind: "admissible" }), { body });
      assert.equal(res.status, 400, body.slice(0, 80));
      assert.equal(res.body.verdict, "invalid");
      assert.equal(res.checks, 0);
    }
  });

  it("answers 404 and 405 outside POST /check", async () => {
    const admissible = async () => ({ kind: "admissible" });
    assert.equal((await request(admissible, { path: "/other" })).status, 404);
    assert.equal((await request(admissible, { method: "GET" })).status, 405);
  });

  it("logs the outcome but nothing from the body", async () => {
    const res = await request(async () => ({ kind: "admissible" }));
    assert.match(res.logs, /admissible/);
    assert.doesNotMatch(res.logs, new RegExp(`${RECIPIENT}|73912`));
  });

  it("takes the policy path from the environment only", async () => {
    const { readConfig, createServiceFromEnv } = (await import(
      exampleUrl("http-service.mjs").href
    )) as {
      readConfig: (env: Record<string, string>) => { policyPath: string };
      createServiceFromEnv: (env: Record<string, string>) => Promise<unknown>;
    };
    const env = {
      STELLAR_GUARD: GUARD,
      STELLAR_TOKEN: TOKEN,
      PHASE2_AGENT_SECRET: "unused",
      PHASE2_ADMIN_SECRET: "unused",
    };
    assert.throws(() => readConfig(env), /GUARD_POLICY_PATH/);
    const configured = { ...env, GUARD_POLICY_PATH: "/nonexistent/policy.json" };
    assert.equal(readConfig(configured).policyPath, "/nonexistent/policy.json");
    // An unreadable policy stops startup; the service never listens without one.
    await assert.rejects(createServiceFromEnv(configured), { name: "PolicyFileReadError" });
  });
});

describe("supervision example (issue #709)", () => {
  interface Supervisor {
    health: () => { beats: number; telemetryFailures: number; events: number };
    stop: () => Promise<{ heartbeat: string; telemetry: string }>;
  }
  interface SupervisionModule {
    dryRunOptions: (options?: { failedPolls?: number }) => Record<string, unknown>;
    startSupervision: (options: Record<string, unknown>) => Promise<Supervisor>;
    stopOnSignals: (supervisor: Supervisor, target: unknown) => void;
    describeError: (error: unknown) => string;
  }
  const load = async () =>
    (await import(exampleUrl("supervision.mjs").href)) as unknown as SupervisionModule;

  async function until(condition: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("keeps beating while every telemetry poll fails, and never logs a URL", async () => {
    const example = await load();
    const lines: string[] = [];
    const dry = example.dryRunOptions({ failedPolls: Infinity });
    const supervisor = await example.startSupervision({
      ...dry,
      heartbeat: { ...(dry.heartbeat as object), intervalMs: 50 },
      pollIntervalMs: 1,
      telemetryRestartMs: 1,
      healthIntervalMs: 20,
      log: (line: string) => lines.push(line),
    });
    try {
      await until(() => supervisor.health().telemetryFailures >= 2, "telemetry to fail twice");
      const before = supervisor.health().beats;
      await until(() => supervisor.health().beats > before, "a beat after the failures");
      await until(() => lines.some((line) => line.startsWith("health:")), "a health line");
    } finally {
      assert.deepEqual(await supervisor.stop(), { heartbeat: "completed", telemetry: "completed" });
    }
    const output = lines.join("\n");
    assert.match(output, /telemetry failed: Error; the heartbeat is unaffected/);
    assert.doesNotMatch(output, /https?:|not-a-real-key/);
    const { beats } = supervisor.health();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(supervisor.health().beats, beats, "no beat after stop()");
  });

  it("SIGINT stops within the bound even when neither loop ever settles", async () => {
    const example = await load();
    const never = new Promise<never>(() => {});
    const dry = example.dryRunOptions();
    const supervisor = await example.startSupervision({
      ...dry,
      heartbeat: { ...(dry.heartbeat as object), submit: () => never },
      listener: {
        watchAll: () => ({ [Symbol.asyncIterator]: () => ({ next: () => never }) }),
        health: () => ({ state: "running" }),
      },
      stopTimeoutMs: 100,
      log: () => {},
    });
    const target = Object.assign(new EventEmitter(), { exit: (_code: number) => {} });
    const exited = new Promise<number>((resolve) => {
      target.exit = resolve;
    });
    example.stopOnSignals(supervisor, target);
    const startedAt = Date.now();
    target.emit("SIGINT");
    assert.equal(await exited, 1, "an unclean stop exits 1");
    assert.ok(Date.now() - startedAt < 5_000);
    assert.deepEqual(await supervisor.stop(), { heartbeat: "timeout", telemetry: "timeout" });
  });

  it("reduces an error to its name and code", async () => {
    const { describeError } = await load();
    const secret = "https://rpc.example/v1/key";
    assert.equal(describeError(new TypeError(secret)), "TypeError");
    assert.equal(
      describeError(Object.assign(new Error(secret), { code: "ECONNRESET" })),
      "Error (ECONNRESET)",
    );
    assert.equal(describeError(Object.assign(new Error(), { code: secret })), "Error");
    assert.equal(describeError(secret), "string");
  });

  // Windows has no catchable SIGINT for a child process: kill() just ends it.
  it(
    "runs in dry mode and exits cleanly on a real SIGINT",
    { skip: process.platform === "win32", timeout: 30_000 },
    async () => {
      const path = fileURLToPath(exampleUrl("supervision.mjs"));
      const child = spawn(process.execPath, ["--import", "tsx", path, "--dry-run"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
      const collect = (chunk: Buffer) => {
        const waiting = !output.includes("health:");
        output += chunk.toString("utf8");
        if (waiting && output.includes("health:")) child.kill("SIGINT");
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      try {
        assert.equal(await closed, 0, output);
      } finally {
        child.kill("SIGKILL");
      }
      assert.match(output, /stopped: .*"heartbeat":"completed","telemetry":"completed"/);
      assert.doesNotMatch(output, /https?:|not-a-real-key/);
    },
  );

  it("is linked from the agent runtime guide", () => {
    const guide = readFileSync(new URL("../../docs/agent-runtime.md", import.meta.url), "utf8");
    assert.match(guide, /\]\(\.\.\/examples\/supervision\.mjs\)/);
  });
});
