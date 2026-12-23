/**
 * The policy rotation walkthrough (issue #710), run against an in-memory chain:
 * a dry run or a failed preview must never submit, and the step names must stay
 * the ones in the runbook's approval checklist.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Account, Address, Keypair, SorobanDataBuilder, type rpc, xdr } from "@stellar/stellar-sdk";
import { GUARD_ADDRESS, singleRecipientPayer } from "../../examples/policy-cookbook.ts";
import { ROTATION_STEPS, rotatePolicy } from "../../examples/policy-rotation.ts";
import { policyHash } from "../../src/policy-json.ts";
import { policyToScVal, type ReadonlyPolicyConfig } from "../../src/policy.ts";

describe("policy rotation example (issue #710)", () => {
  const admin = Keypair.random();
  const candidate: ReadonlyPolicyConfig = { ...singleRecipientPayer, per_tx_cap: 300n };

  /** A chain with one installed policy, which a broadcast replaces. */
  function chain(options: { transaction?: string; installs?: ReadonlyPolicyConfig } = {}) {
    let installed: ReadonlyPolicyConfig = singleRecipientPayer;
    let sent = 0;
    const authorization = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(admin.publicKey()).toScAddress(),
          nonce: 1n,
          signatureExpirationLedger: 11_000,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(GUARD_ADDRESS).toScAddress(),
            functionName: "set_policy",
            args: [],
          }),
        ),
        subInvocations: [],
      }),
    });
    const entry = (val: xdr.ScVal) => ({ val: { contractData: { val } } });
    const server = {
      getLedgerEntries: async () => ({
        entries: [entry(policyToScVal(installed)), entry(xdr.ScVal.scvMap([]))],
      }),
      getAccount: async () => new Account(admin.publicKey(), "1"),
      getLatestLedger: async () => ({ sequence: 1_000 }),
      simulateTransaction: async () => ({
        result: { auth: [authorization], retval: xdr.ScVal.scvVec([xdr.ScVal.scvBool(true)]) },
        minResourceFee: "1000",
        transactionData: new SorobanDataBuilder(),
        latestLedger: 1_000,
      }),
      sendTransaction: async () => {
        sent += 1;
        installed = options.installs ?? candidate;
        return { status: "PENDING", hash: "rotation_hash" };
      },
      getTransaction: async () => ({
        status: options.transaction ?? "SUCCESS",
        ledger: 1_001,
        events: { contractEventsXdr: [] },
      }),
    } as unknown as rpc.Server;
    return { server, sent: () => sent };
  }

  async function rotate(
    overrides: Partial<Parameters<typeof rotatePolicy>[0]> = {},
    ledger = chain(),
  ) {
    const lines: string[] = [];
    const result = await rotatePolicy({
      server: ledger.server,
      guard: GUARD_ADDRESS,
      admin,
      policy: candidate,
      networkPassphrase: "Test SDF Network ; September 2015",
      dryRun: false,
      approvedHash: policyHash(candidate),
      waitTimeoutMs: 20,
      pollIntervalMs: 1,
      log: (line) => lines.push(line),
      ...overrides,
    });
    return { result, output: lines.join("\n"), sent: ledger.sent() };
  }

  it("submits once and verifies the installed policy hash", async () => {
    const { result, output, sent } = await rotate();
    assert.deepEqual(result, {
      status: "rotated",
      step: "Verify",
      policyHash: policyHash(candidate),
      transactionHash: "rotation_hash",
    });
    assert.equal(sent, 1);
    assert.match(output, /\[Diff\] ~ per_tx_cap: 250 -> 300/);
    const steps = [...output.matchAll(/^\[(\w+)\]/gm)].map((match) => match[1]);
    assert.deepEqual([...new Set(steps)], [...ROTATION_STEPS]);
  });

  it("prints the diff and submits nothing in a dry run, even with an approval", async () => {
    const { result, output, sent } = await rotate({ dryRun: true });
    assert.equal(result.status, "dry_run");
    assert.equal(sent, 0);
    assert.match(output, /per_tx_cap: 250 -> 300/);
  });

  it("stops at a failed preview and prints the failure source", async () => {
    const invalid = { ...candidate, per_tx_cap: -1n };
    const { result, output, sent } = await rotate({ policy: invalid });
    assert.equal(result.status, "preview_failed");
    assert.equal(sent, 0);
    assert.match(output, /\[Preview\] sdk failure at per_tx_cap/);
  });

  it("refuses a missing approval or one for another policy", async () => {
    for (const approvedHash of [undefined, policyHash(singleRecipientPayer)]) {
      const { result, sent } = await rotate({ approvedHash });
      assert.equal(result.status, "not_approved");
      assert.equal(sent, 0);
    }
  });

  it("does nothing when the policy is already installed", async () => {
    const { result, sent } = await rotate({ policy: singleRecipientPayer });
    assert.equal(result.status, "unchanged");
    assert.equal(sent, 0);
  });

  it("never reports success, or submits again, without a confirmation", async () => {
    for (const transaction of ["NOT_FOUND", "FAILED"]) {
      const { result, sent } = await rotate({}, chain({ transaction }));
      assert.equal(result.status, "not_confirmed", transaction);
      assert.equal(result.transactionHash, "rotation_hash");
      assert.equal(sent, 1);
    }
  });

  it("fails verification when the chain holds a different policy", async () => {
    const { result } = await rotate({}, chain({ installs: singleRecipientPayer }));
    assert.equal(result.status, "verify_failed");
  });

  it("uses the step names of the runbook's approval checklist, and is linked there", () => {
    const runbook = readFileSync(
      new URL("../../docs/admin-incident-runbook.md", import.meta.url),
      "utf8",
    );
    const checklist = runbook.split("### Approval checklist")[1]!.split("\n### ")[0]!;
    const rows = checklist.split("\n").filter((line) => line.startsWith("| "));
    assert.deepEqual(
      rows.slice(1).map((row) => row.split("|")[1]!.trim()),
      [...ROTATION_STEPS],
    );
    assert.match(runbook, /\]\(\.\.\/examples\/policy-rotation\.ts\)/);
  });
});
