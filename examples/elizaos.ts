/**
 * ElizaOS Action Validator Example — Full runnable demonstration with action wiring.
 *
 * Demonstrates:
 *  1. Version-pinned integration against `@elizaos/core` `Action.validate` hook
 *     (pinned in `docs/integration-hooks.md` §2, blob `5f604e593854` / `eb3f3fc98cef`).
 *  2. `PreFlightInterceptor` construction with Soroban RPC and guard configuration.
 *  3. `createGuardValidator` and `guardAction` composing pre-flight simulation before
 *     action candidate selection.
 *  4. Two runs:
 *     - Run 1 (Allowed): valid & permitted transfer -> `validate` returns `true`.
 *     - Run 2 (Blocked): transfer violating policy -> `validate` returns `false`,
 *       `onBlocked` records the refusal reason code and human-readable explanation;
 *       action handler is never scheduled or executed.
 *  5. Undetermined handling note (fails closed by returning `false`).
 */
import { Account, Address, Keypair, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import {
  PreFlightInterceptor,
  createGuardValidator,
  fetchGuardPolicyAndWindow,
  guardAction,
  policyHash,
  policyToScVal,
  readGuardStatus,
  unsafeContractAddress,
  unsafeAccountAddress,
  type ContractCall,
  type ElizaActionLike,
  type GuardBlockedInfo,
  type PolicyConfig,
} from "../src/index.ts";

export const EXAMPLE_GUARD = unsafeContractAddress(
  "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44",
);
export const EXAMPLE_TOKEN = unsafeContractAddress(
  "CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB",
);
export const ALLOWED_RECIPIENT = unsafeAccountAddress(
  "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ",
);
export const BLOCKED_RECIPIENT = unsafeAccountAddress(
  "GDZOKF3HGA6XSKIEEPJC5ANON3IJ5OGZMCX7GEGJLZN7JFRKOO4N2HXM",
);

export interface ElizaTransferState {
  token?: string;
  from?: string;
  to?: string;
  amount?: string | number;
}

/** Map ElizaOS message / state parameters into a typed Soroban ContractCall */
export function toContractCall(_message: unknown, state: unknown): ContractCall | null {
  const s = (state ?? {}) as ElizaTransferState;
  if (!s.to || s.amount === undefined) return null;

  return {
    contract: unsafeContractAddress(s.token ?? EXAMPLE_TOKEN),
    fn: "transfer",
    args: [
      new Address(s.from ?? EXAMPLE_GUARD).toScVal(),
      new Address(s.to).toScVal(),
      nativeToScVal(BigInt(s.amount), { type: "i128" }),
    ],
  };
}

/**
 * Creates a mock RPC server simulating allowed and blocked responses for the ElizaOS example.
 */
export function createMockRpcServer() {
  const agent = Keypair.random();
  let simCount = 0;

  return {
    getAccount: async () => ({ sequenceNumber: () => "100" }),
    getLatestLedger: async () => ({ sequence: 1000 }),
    simulateTransaction: async (tx: unknown) => {
      simCount++;
      const txStr = JSON.stringify(tx);
      const isBlockedTarget =
        txStr.includes(BLOCKED_RECIPIENT) ||
        Boolean((tx as { toXDR?: () => string })?.toXDR?.()?.includes(BLOCKED_RECIPIENT));

      // Step 1 probe simulation succeeds.
      // Step 3 enforced simulation returns the blocked diagnostic event for blocked recipient.
      if (isBlockedTarget && simCount % 2 === 0) {
        return {
          error: "transaction failed",
          events: [
            {
              event: {
                contractId: EXAMPLE_GUARD,
                body: {
                  v0: {
                    topics: [
                      xdr.ScVal.scvSymbol("event_auth_checked"),
                      xdr.ScVal.scvSymbol("blocked"),
                      xdr.ScVal.scvSymbol("per_tx_cap_exceeded"),
                    ],
                    data: xdr.ScVal.scvMap([]),
                  },
                },
              },
            },
          ],
        };
      }

      return {
        minResourceFee: "150",
        result: { auth: [] },
        transactionData: {
          getReadOnly: () => [],
          getReadWrite: () => [],
        },
      };
    },
    agent,
  } as unknown as rpc.Server & { agent: Keypair };
}

export async function runElizaOSExample(serverOverride?: rpc.Server) {
  const mockServer = serverOverride ?? createMockRpcServer();
  const agent = Keypair.random();
  const source = Keypair.random();

  const interceptor = new PreFlightInterceptor({
    server: mockServer,
    networkPassphrase: "Test SDF Network ; September 2015",
    guard: EXAMPLE_GUARD,
    agent,
    source,
  });

  const blockedDecisions: GuardBlockedInfo[] = [];

  // Define base ElizaOS action
  let baseValidateRan = 0;
  const rawTransferAction: ElizaActionLike = {
    name: "TRANSFER_FUNDS",
    validate: async (_runtime, _message, state) => {
      baseValidateRan++;
      const s = (state ?? {}) as ElizaTransferState;
      // Basic sanity check: requires recipient and positive amount
      return Boolean(s.to && Number(s.amount) > 0);
    },
  };

  // Demonstrating createGuardValidator directly:
  const directValidator = createGuardValidator({
    interceptor,
    toContractCall,
  });

  // Guard the action with stellar-agent-guard validator (wraps createGuardValidator)
  const action = guardAction(rawTransferAction, {
    interceptor,
    toContractCall,
    onBlocked: (info) => {
      blockedDecisions.push(info);
    },
  });

  // ── Run 1: Allowed Action ────────────────────────────────────────────
  const allowedDirectVerdict = await directValidator(
    {},
    {},
    {
      from: EXAMPLE_GUARD,
      to: ALLOWED_RECIPIENT,
      amount: "25",
    },
  );

  const allowedVerdict = await action.validate(
    {},
    {},
    {
      from: EXAMPLE_GUARD,
      to: ALLOWED_RECIPIENT,
      amount: "25",
    },
  );

  // ── Run 2: Blocked Action (exceeds spend cap or policy violation) ─────
  const blockedVerdict = await action.validate(
    {},
    {},
    {
      from: EXAMPLE_GUARD,
      to: BLOCKED_RECIPIENT,
      amount: "1500",
    },
  );

  return {
    baseValidateRan,
    allowedDirectVerdict,
    allowedVerdict,
    blockedVerdict,
    blockedDecisions,
  };
}

/* -------------------------------------------------------------------------- */
/*         Optional ElizaOS provider example: guard policy status (#660)      */
/* -------------------------------------------------------------------------- */

/** A small, address-free snapshot an agent may include in its context. */
export interface ElizaPolicyStatus {
  hasPolicy: boolean;
  paused: boolean;
  accountFrozen: boolean;
  heartbeatExpired: boolean;
  /** Content fingerprint of the installed policy, or `null` when none is installed. */
  policyFingerprint: string | null;
}

/** Minimal structural provider shape an ElizaOS runtime consumes. */
export interface ElizaProviderLike {
  name: string;
  description: string;
  get: (
    runtime: unknown,
    message: unknown,
    state?: unknown,
  ) => Promise<{ text: string; values: Record<string, string> }>;
}

/**
 * Read pause state and policy fingerprint through documented public APIs only.
 *
 * `readGuardStatus()` reports account state and `fetchGuardPolicyAndWindow()`
 * reads the installed policy; `policyHash()` turns it into a fingerprint. No
 * address and no policy field is copied into the result.
 */
export async function getElizaPolicyStatus(params: {
  server: rpc.Server;
  guard: string;
  source: string;
  networkPassphrase?: string;
}): Promise<ElizaPolicyStatus> {
  const [status, policyRead] = await Promise.all([
    readGuardStatus({
      server: params.server,
      guard: params.guard,
      source: params.source,
      ...(params.networkPassphrase !== undefined
        ? { networkPassphrase: params.networkPassphrase }
        : {}),
    }),
    fetchGuardPolicyAndWindow(params.server, params.guard),
  ]);
  return {
    hasPolicy: status.has_policy && policyRead.policy !== null,
    paused: policyRead.policy?.paused ?? false,
    accountFrozen: status.admin_frozen,
    heartbeatExpired: status.heartbeat_expired,
    policyFingerprint: policyRead.policy ? policyHash(policyRead.policy) : null,
  };
}

/** Render the address-free status snapshot as one context line. */
export function formatPolicyStatusContext(status: ElizaPolicyStatus): string {
  return (
    `Guard policy status: paused=${String(status.paused)}, ` +
    `accountFrozen=${String(status.accountFrozen)}, ` +
    `heartbeatExpired=${String(status.heartbeatExpired)}, ` +
    `policyFingerprint=${status.policyFingerprint ?? "none"}`
  );
}

/**
 * Build an ElizaOS provider that reports the current pause state and policy
 * fingerprint before an action runs. The provider never exposes addresses or
 * full policy contents in the agent context.
 */
export function createPolicyStatusProvider(params: {
  server: rpc.Server;
  guard: string;
  source: string;
  networkPassphrase?: string;
}): ElizaProviderLike {
  return {
    name: "STELLAR_GUARD_POLICY_STATUS",
    description: "Reports whether the guard policy is paused and its content fingerprint.",
    get: async () => {
      const status = await getElizaPolicyStatus(params);
      return {
        text: formatPolicyStatusContext(status),
        values: {
          hasPolicy: String(status.hasPolicy),
          paused: String(status.paused),
          accountFrozen: String(status.accountFrozen),
          heartbeatExpired: String(status.heartbeatExpired),
          policyFingerprint: status.policyFingerprint ?? "none",
        },
      };
    },
  };
}

/** Mock RPC server that serves a paused policy and account status for the provider example. */
export function createMockProviderRpcServer() {
  const policy: PolicyConfig = {
    per_tx_cap: 1000n,
    window_secs: 60n,
    window_cap: 150n,
    assets: [EXAMPLE_TOKEN],
    protocols: [],
    recipients: [ALLOWED_RECIPIENT],
    allow_any_recipient: false,
    active_from: 0n,
    active_until: 0n,
    paused: true,
    dms_grace_secs: 0n,
  };
  const status = {
    has_policy: true,
    admin_frozen: false,
    heartbeat_expired: false,
    last_heartbeat: 1_700_000_000n,
    now: 1_700_000_005n,
  };
  const policyEntry = {
    key: {
      contractData: { key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Policy")]) },
    },
    val: { contractData: { val: policyToScVal(policy) } },
  };
  const windowEntry = {
    key: {
      contractData: { key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Window")]) },
    },
    val: { contractData: { val: xdr.ScVal.scvVoid() } },
  };
  return {
    getAccount: async () => new Account(Keypair.random().publicKey(), "1"),
    simulateTransaction: async () => ({ result: { retval: nativeToScVal(status) }, events: [] }),
    getLedgerEntries: async () => ({ entries: [policyEntry, windowEntry] }),
  } as unknown as rpc.Server;
}

/** Run the optional provider example against the mock RPC server. */
export async function runElizaOSProviderExample(serverOverride?: rpc.Server) {
  const server = serverOverride ?? createMockProviderRpcServer();
  const provider = createPolicyStatusProvider({
    server,
    guard: EXAMPLE_GUARD,
    source: Keypair.random().publicKey(),
    networkPassphrase: "Test SDF Network ; September 2015",
  });
  return await provider.get({}, {});
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runElizaOSExample().then((res) => {
    console.log("=== ElizaOS Validator Example Run ===");
    console.log("[Run 1: Allowed] Validation verdict (true => eligible):", res.allowedVerdict);
    console.log("[Run 2: Blocked] Validation verdict (false => dropped):", res.blockedVerdict);
    if (res.blockedDecisions.length > 0) {
      const b = res.blockedDecisions[0]!;
      console.log(`[Run 2: Blocked] adapter=${b.adapter} kind=${b.kind}`);
      console.log("[Run 2: Blocked] Reason:", b.reason ?? b.kind);
      console.log("[Run 2: Blocked] Explanation:", b.explanation);
    }
  });
}
