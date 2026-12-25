/**
 * Invariants of the unified test-runner configuration (issue #104).
 *
 * `tests/test.config.ts` is the single source of truth for how the suites run.
 * These assertions are what keep it honest: a project that points at a directory
 * with no matching files, or a config edit that drops the shared transform, or a
 * live project that stops being serialised, fails here instead of surfacing as a
 * silently-skipped suite or a flaky integration run.
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { Account, Keypair, rpc, xdr } from "@stellar/stellar-sdk";
import { ALL_PROJECTS, DEFAULT_PROJECT, SHARED_IMPORTS, TEST_PROJECTS } from "../test.config.ts";
import {
  DEFAULT_HELPER_RPC_TIMEOUT_MS,
  DEFAULT_HELPER_TX_TIMEOUT_MS,
  DEPLOY_COMMAND,
  ENV_EXAMPLE_FILE,
  ENV_FILE,
  LIVE_SUITE_WORKFLOW_TIMEOUT_MS,
  REQUIRED_PHASE2_KEYS,
  assertPreconditions,
  guardTokenBalance,
  installPolicy,
  loadPhase2Config,
  missingEnvFileMessage,
  missingPhase2KeysMessage,
  parseEnvContent,
  readContract,
  readPolicy,
  readStatus,
  readWindowTotal,
  transfer,
  validatePhase2Env,
  withHelperTimeout,
  type Phase2Config,
} from "../integration/harness.ts";
import { unsafeContractAddress } from "../../src/policy.ts";

describe("unified test-runner configuration", () => {
  it("routes every project through the same TypeScript transform", () => {
    assert.ok(SHARED_IMPORTS.length > 0, "at least one shared loader must be configured");
    assert.ok(
      SHARED_IMPORTS.includes("tsx"),
      "the unit and integration projects decode the same src/ modules and must share the tsx loader",
    );
  });

  it("keeps `npm test` on the offline unit project", () => {
    assert.equal(DEFAULT_PROJECT, "unit");
    assert.ok(TEST_PROJECTS[DEFAULT_PROJECT], "the default project must exist in the config");
    assert.equal(TEST_PROJECTS[DEFAULT_PROJECT]?.needsEnvFile, false);
  });

  for (const [name, project] of Object.entries(TEST_PROJECTS)) {
    it(`project "${name}" matches at least one file in ${project.dir}`, () => {
      const entries = readdirSync(resolve(process.cwd(), project.dir));
      const matched = entries.filter((entry) => project.match.test(entry));
      assert.ok(
        matched.length > 0,
        `project "${name}" is configured for ${project.dir} but no file there matches ${String(
          project.match,
        )}`,
      );
    });
  }

  it("serialises the live testnet project so its files cannot race on shared on-chain state", () => {
    assert.equal(TEST_PROJECTS.integration?.concurrency, 1);
  });

  it("marks only the live testnet project as requiring an env file", () => {
    assert.equal(TEST_PROJECTS.integration?.needsEnvFile, true);
    assert.equal(TEST_PROJECTS.unit?.needsEnvFile, false);
  });

  it("enables the offline guard for the unit project only", () => {
    assert.equal(TEST_PROJECTS.unit?.offlineGuard, true);
    assert.equal(TEST_PROJECTS.integration?.offlineGuard, false);
  });

  it("uses `all` as the selector that runs every configured project", () => {
    assert.equal(ALL_PROJECTS, "all");
    assert.equal(ALL_PROJECTS in TEST_PROJECTS, false, "`all` is a selector, not a project");
  });
});

describe("integration harness env-missing entry check parity", () => {
  it("fails with single actionable not-found message when env file is absent", () => {
    const result = validatePhase2Env(null);
    assert.equal(result.ok, false);
    assert.equal(result.message, missingEnvFileMessage());
    assert.ok(result.message?.includes(`${ENV_FILE} was not found`));
    assert.ok(result.message?.includes(`cp ${ENV_EXAMPLE_FILE} ${ENV_FILE}`));
    assert.ok(result.message?.includes(DEPLOY_COMMAND));
  });

  it("fails with single actionable incomplete message listing all missing keys when env is empty", () => {
    const result = validatePhase2Env({});
    assert.equal(result.ok, false);
    assert.deepEqual(result.missingKeys, [...REQUIRED_PHASE2_KEYS]);
    assert.equal(result.message, missingPhase2KeysMessage(REQUIRED_PHASE2_KEYS));
    assert.ok(
      result.message?.includes(
        `.env.phase2 is incomplete: ${REQUIRED_PHASE2_KEYS.length} required key(s) are missing:`,
      ),
    );
    for (const key of REQUIRED_PHASE2_KEYS) {
      assert.ok(result.message?.includes(`- ${key}`));
    }
    assert.ok(result.message?.includes(`cp ${ENV_EXAMPLE_FILE} .env.phase2`));
    assert.ok(result.message?.includes(DEPLOY_COMMAND));
  });

  it("lists only the specific missing keys when env is partially populated", () => {
    const partial = {
      PHASE2_GUARD: unsafeContractAddress(
        "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44",
      ),
      PHASE2_TOKEN: unsafeContractAddress(
        "CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB",
      ),
    };
    const result = validatePhase2Env(partial);
    assert.equal(result.ok, false);
    assert.equal(result.missingKeys?.length, 4);
    assert.ok(!result.missingKeys?.includes("PHASE2_GUARD"));
    assert.ok(!result.missingKeys?.includes("PHASE2_TOKEN"));
    assert.ok(result.missingKeys?.includes("PHASE2_ADMIN_SECRET"));
    assert.ok(result.missingKeys?.includes("PHASE2_AGENT_SECRET"));
    assert.ok(result.missingKeys?.includes("PHASE2_RECIPIENT_SECRET"));
    assert.ok(result.missingKeys?.includes("PHASE2_OUTSIDER_SECRET"));
  });

  it("passes validation when all required Phase 2 keys are populated", () => {
    const complete: Record<string, string> = {};
    for (const key of REQUIRED_PHASE2_KEYS) {
      complete[key] = "test-value";
    }
    const result = validatePhase2Env(complete);
    assert.equal(result.ok, true);
    assert.equal(result.message, undefined);
    assert.equal(result.missingKeys, undefined);
  });

  it("parses env file content ignoring comments, blank lines, and whitespace", () => {
    const raw = `
# This is a comment
PHASE2_GUARD=CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44

  # Another comment
PHASE2_TOKEN=CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB
PHASE2_EXTRA=some=complex=value
`;
    const parsed = parseEnvContent(raw);
    assert.equal(
      parsed["PHASE2_GUARD"],
      "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44",
    );
    assert.equal(
      parsed["PHASE2_TOKEN"],
      "CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB",
    );
    assert.equal(parsed["PHASE2_EXTRA"], "some=complex=value");
    assert.equal(parsed["# This is a comment"], undefined);
  });
});

describe("integration harness waiting helper timeouts (#741)", () => {
  const GUARD = unsafeContractAddress("CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44");
  const TOKEN = unsafeContractAddress("CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB");

  function dummyConfig(): Phase2Config {
    return {
      rpcUrl: "https://mock-rpc.invalid",
      guard: GUARD,
      token: TOKEN,
      keys: {
        admin: Keypair.random(),
        agent: Keypair.random(),
        recipient: Keypair.random(),
        outsider: Keypair.random(),
      },
      policy: {
        per_tx_cap: 1000n,
        window_secs: 60n,
        window_cap: 150n,
        assets: [TOKEN],
        protocols: [],
        recipients: [],
        allow_any_recipient: false,
        active_from: 0n,
        active_until: 0n,
        paused: false,
        dms_grace_secs: 0n,
      },
    };
  }

  const stalled = <T>(): Promise<T> => new Promise<T>(() => {});

  it("defines documented positive defaults well within the live-suite workflow timeout", () => {
    assert.ok(DEFAULT_HELPER_RPC_TIMEOUT_MS > 0);
    assert.ok(DEFAULT_HELPER_TX_TIMEOUT_MS >= DEFAULT_HELPER_RPC_TIMEOUT_MS);
    assert.ok(DEFAULT_HELPER_TX_TIMEOUT_MS < LIVE_SUITE_WORKFLOW_TIMEOUT_MS);
  });

  it("rejects non-positive or non-finite timeoutMs values", async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () => withHelperTimeout("readContract", "getAccount", bad, async () => "ok"),
        /readContract.*getAccount/,
      );
    }
  });

  it("fails readContract with helper name and stalled stage (getAccount and simulateTransaction)", async () => {
    const config = dummyConfig();
    const stalledGetAccount = {
      getAccount: () => stalled(),
    } as unknown as rpc.Server;

    await assert.rejects(
      () =>
        readContract(stalledGetAccount, TOKEN, "balance", [], config.keys.admin.publicKey(), {
          timeoutMs: 10,
        }),
      (err: Error) => {
        assert.match(err.message, /readContract/);
        assert.match(err.message, /getAccount/);
        return true;
      },
    );

    const stalledSimulate = {
      getAccount: async (addr: string) => new Account(addr, "1"),
      simulateTransaction: () => stalled(),
    } as unknown as rpc.Server;

    await assert.rejects(
      () =>
        readContract(stalledSimulate, TOKEN, "balance", [], config.keys.admin.publicKey(), {
          timeoutMs: 10,
        }),
      (err: Error) => {
        assert.match(err.message, /readContract/);
        assert.match(err.message, /simulateTransaction/);
        return true;
      },
    );
  });

  it("fails guardTokenBalance, readPolicy, readStatus, and readWindowTotal with helper name and stage", async () => {
    const config = dummyConfig();
    const stalledRpc = {
      getAccount: () => stalled(),
      getLedgerEntries: () => stalled(),
    } as unknown as rpc.Server;

    await assert.rejects(
      () => guardTokenBalance(stalledRpc, config, { timeoutMs: 10 }),
      /guardTokenBalance.*getAccount/,
    );
    await assert.rejects(
      () => readPolicy(stalledRpc, config, { timeoutMs: 10 }),
      /readPolicy.*getAccount/,
    );
    await assert.rejects(
      () => readStatus(stalledRpc, config, { timeoutMs: 10 }),
      /readStatus.*getAccount/,
    );
    await assert.rejects(
      () => readWindowTotal(stalledRpc, config, { timeoutMs: 10 }),
      /readWindowTotal.*getLedgerEntries/,
    );
  });

  it("fails installPolicy and transfer with helper name and invoke stage", async () => {
    const config = dummyConfig();
    const stalledRpc = {
      getAccount: () => stalled(),
    } as unknown as rpc.Server;

    await assert.rejects(
      () => installPolicy(stalledRpc, config, config.policy, { timeoutMs: 10 }),
      /installPolicy.*invoke/,
    );
    await assert.rejects(
      () => transfer(stalledRpc, config, 10n, config.keys.recipient.publicKey(), { timeoutMs: 10 }),
      /transfer.*invoke/,
    );
  });

  it("fails assertPreconditions with helper name and stage on forced stall", async () => {
    const config = dummyConfig();
    const stalledContract = {
      getContractInstance: () => stalled(),
    } as unknown as rpc.Server;

    await assert.rejects(
      () => assertPreconditions(stalledContract, config, { timeoutMs: 10 }),
      /assertPreconditions.*getContractInstance/,
    );

    const stalledAccountEntry = {
      getContractInstance: async () => ({}),
      getAccount: async (addr: string) => new Account(addr, "1"),
      simulateTransaction: async (_tx: unknown) => ({
        result: {
          retval: xdr.ScVal.scvMap([
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol("has_policy"),
              val: xdr.ScVal.scvBool(true),
            }),
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol("admin_frozen"),
              val: xdr.ScVal.scvBool(false),
            }),
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol("heartbeat_expired"),
              val: xdr.ScVal.scvBool(false),
            }),
          ]),
        },
      }),
      getAccountEntry: () => stalled(),
    } as unknown as rpc.Server;

    await assert.rejects(
      () => assertPreconditions(stalledAccountEntry, config, { timeoutMs: 10 }),
      /assertPreconditions.*readPolicy|assertPreconditions.*getAccountEntry/,
    );
  });

  it("fails loadPhase2Config when ephemeral deployment stalls", async () => {
    const prevFixture = process.env["GUARD_FIXTURE"];
    const prevEphemeralEnv = process.env["GUARD_EPHEMERAL_ENV_FILE"];
    const prevPhase2Path = process.env["PHASE2_ENV_FILE_PATH"];
    delete process.env["GUARD_FIXTURE"];
    process.env["GUARD_EPHEMERAL_ENV_FILE"] = "nonexistent-ephemeral-test.env";
    try {
      await assert.rejects(
        () =>
          loadPhase2Config({
            timeoutMs: 10,
            deploy: () => stalled(),
          }),
        /loadPhase2Config.*deployPhase2Instance/,
      );
    } finally {
      if (prevFixture === undefined) delete process.env["GUARD_FIXTURE"];
      else process.env["GUARD_FIXTURE"] = prevFixture;
      if (prevEphemeralEnv === undefined) delete process.env["GUARD_EPHEMERAL_ENV_FILE"];
      else process.env["GUARD_EPHEMERAL_ENV_FILE"] = prevEphemeralEnv;
      if (prevPhase2Path === undefined) delete process.env["PHASE2_ENV_FILE_PATH"];
      else process.env["PHASE2_ENV_FILE_PATH"] = prevPhase2Path;
    }
  });
});
