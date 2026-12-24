/**
 * Policy rotation walkthrough (issue #710): replace the installed policy one
 * verified step at a time.
 *
 * The step names are the ones in the approval checklist of
 * `docs/admin-incident-runbook.md` (§ "Rotating a policy"); a unit test keeps
 * the two lists equal.
 *
 * Start with a dry run. It performs the reads, prints the diff and the policy
 * hash, and submits nothing:
 *   STELLAR_GUARD=C... PHASE2_ADMIN_SECRET=... \
 *   node --import tsx examples/policy-rotation.ts ./policy.json --dry-run
 *
 * After a second operator has reviewed that output, submit exactly that policy:
 *   ... examples/policy-rotation.ts ./policy.json --approved-hash=<policy hash>
 *
 * The approved hash ties the submission to what was reviewed: an edited file has
 * a different hash and is refused. It records a human decision, it does not
 * replace one, and this example never makes that decision itself.
 */
import { pathToFileURL } from "node:url";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import { loadPolicyFromFile } from "../src/fs.ts";
import {
  InvalidInputError,
  fetchGuardPolicyAndWindow,
  formatPolicyDiff,
  isContractAddress,
  policyHash,
  previewSetPolicy,
  submitSetPolicy,
  waitForAdminOp,
  type AdminOpWaitResult,
  type AdminSigner,
  type ContractAddress,
  type ReadonlyPolicyConfig,
} from "../src/index.ts";

/** The rotation steps, in order, named as in the runbook's approval checklist. */
export const ROTATION_STEPS = ["Preview", "Diff", "Approve", "Submit", "Wait", "Verify"] as const;
export type RotationStep = (typeof ROTATION_STEPS)[number];

export interface PolicyRotationConfig {
  server: rpc.Server;
  guard: ContractAddress;
  admin: Keypair | AdminSigner;
  /** The policy to install. */
  policy: ReadonlyPolicyConfig;
  networkPassphrase: string;
  /** Stop after the diff. Nothing is signed or sent. */
  dryRun: boolean;
  /** The policy hash a second operator approved. Required unless `dryRun`. */
  approvedHash?: string | undefined;
  /** Bound on the confirmation wait, in milliseconds. */
  waitTimeoutMs?: number | undefined;
  pollIntervalMs?: number | undefined;
  log?: (line: string) => void;
}

/** How far the rotation got. Only `rotated` means the new policy is in force. */
export interface PolicyRotationResult {
  status:
    | "dry_run"
    | "unchanged"
    | "preview_failed"
    | "not_approved"
    | "submit_failed"
    | "not_confirmed"
    | "verify_failed"
    | "rotated";
  /** The last step that ran. */
  step: RotationStep;
  policyHash: string;
  transactionHash: string | null;
}

export async function rotatePolicy(config: PolicyRotationConfig): Promise<PolicyRotationResult> {
  const { server, guard, admin, policy, networkPassphrase } = config;
  const print = config.log ?? console.log;
  const log = (step: RotationStep, line: string) => print(`[${step}] ${line}`);

  // Preview: read-only. Any failure stops here, before anything is signed.
  const preview = await previewSetPolicy({ server, guard, policy, admin, networkPassphrase });
  const finish = (
    status: PolicyRotationResult["status"],
    step: RotationStep,
    transactionHash: string | null = null,
  ): PolicyRotationResult => ({ status, step, policyHash: preview.policyHash, transactionHash });

  if (!preview.valid) {
    for (const failure of preview.failures) {
      log("Preview", `${failure.source} failure at ${failure.path}: ${failure.message}`);
    }
    log("Preview", "stopped; nothing was submitted");
    return finish("preview_failed", "Preview");
  }
  log("Preview", `valid; policy hash ${preview.policyHash}`);

  // Diff: what the second operator reviews.
  if (preview.diff.length === 0) {
    log("Diff", "the installed policy already matches; nothing to rotate");
    return finish("unchanged", "Diff");
  }
  if (preview.current === null) log("Diff", "no policy is installed; diffing against deny-all");
  for (const line of formatPolicyDiff(preview.diff).split("\n")) log("Diff", line);
  if (config.dryRun) {
    log("Diff", "dry run; nothing was submitted");
    return finish("dry_run", "Diff");
  }

  // Approve: the decision was made by a person; this only checks what it covers.
  if (config.approvedHash !== preview.policyHash) {
    log(
      "Approve",
      config.approvedHash === undefined
        ? "no approved hash was supplied; nothing was submitted"
        : `the approval covers ${config.approvedHash}, not this policy; nothing was submitted`,
    );
    return finish("not_approved", "Approve");
  }
  log("Approve", "the approved hash matches this policy");

  // Submit: exactly once. No later step submits again.
  const outcome = await submitSetPolicy({
    server,
    guard,
    admin,
    policy,
    networkPassphrase,
    pollIntervalMs: config.pollIntervalMs,
  });
  log("Submit", `set_policy outcome: ${outcome.kind}`);

  // Wait: read-only, by hash. An outcome with no hash never reached the network.
  let inclusion: AdminOpWaitResult;
  try {
    inclusion = await waitForAdminOp(outcome, {
      server,
      timeoutMs: config.waitTimeoutMs,
      pollIntervalMs: config.pollIntervalMs,
    });
  } catch (error) {
    if (!(error instanceof InvalidInputError) || error.field !== "outcome") throw error;
    log("Submit", "no transaction hash was returned; do not assume the policy changed");
    return finish("submit_failed", "Submit");
  }
  const { transactionHash } = inclusion;
  log("Wait", `${inclusion.status}: ${inclusion.detail}`);
  if (inclusion.status !== "confirmed") {
    log("Wait", `look up ${transactionHash} before doing anything else; do not submit again`);
    return finish("not_confirmed", "Wait", transactionHash);
  }

  // Verify: read the installed policy back instead of trusting the submission.
  const installed = (await fetchGuardPolicyAndWindow(server, guard)).policy;
  const installedHash = installed === null ? null : policyHash(installed);
  if (installedHash !== preview.policyHash) {
    log(
      "Verify",
      `installed hash is ${installedHash ?? "missing"}, expected ${preview.policyHash}`,
    );
    return finish("verify_failed", "Verify", transactionHash);
  }
  log("Verify", `the installed policy hash is ${installedHash}`);
  return finish("rotated", "Verify", transactionHash);
}

async function main(args: readonly string[]): Promise<void> {
  const path = args.find((arg) => !arg.startsWith("--"));
  const approvedHash = args.find((arg) => arg.startsWith("--approved-hash="))?.split("=")[1];
  const guard = process.env.STELLAR_GUARD;
  const secret = process.env.PHASE2_ADMIN_SECRET;
  if (!path) throw new Error("usage: policy-rotation.ts <policy.json> --dry-run|--approved-hash=…");
  if (!isContractAddress(guard)) throw new Error("STELLAR_GUARD must be a contract (C...) address");
  if (!secret) throw new Error("set PHASE2_ADMIN_SECRET");

  const result = await rotatePolicy({
    server: new rpc.Server(process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org"),
    guard,
    admin: Keypair.fromSecret(secret),
    policy: await loadPolicyFromFile(path, { guardAddress: guard }),
    networkPassphrase:
      process.env.STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015",
    dryRun: args.includes("--dry-run"),
    approvedHash,
  });
  if (!["dry_run", "unchanged", "rotated"].includes(result.status)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
