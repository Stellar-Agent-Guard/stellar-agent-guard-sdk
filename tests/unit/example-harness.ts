/**
 * Shared harness for adapter example tests (issue #662).
 *
 * The example tests need three things everywhere: a fake Soroban RPC transport
 * that never touches the network, a logger that records what the SDK emitted,
 * and one valid policy fixture. Keeping them here makes the adapter example
 * tests shorter and stops each one from re-implementing its own mock server.
 */
import { Keypair, rpc, xdr } from "@stellar/stellar-sdk";
import {
  unsafeAccountAddress,
  unsafeContractAddress,
  type PolicyConfig,
  type ReadonlyPolicyConfig,
} from "../../src/index.ts";
import type { BlockedHookLogger } from "../../src/adapters/shared.ts";

export const HARNESS_GUARD = unsafeContractAddress(
  "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44",
);
export const HARNESS_TOKEN = unsafeContractAddress(
  "CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB",
);
export const HARNESS_ALLOWED_RECIPIENT = unsafeAccountAddress(
  "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ",
);
export const HARNESS_BLOCKED_RECIPIENT = unsafeAccountAddress(
  "GDZOKF3HGA6XSKIEEPJC5ANON3IJ5OGZMCX7GEGJLZN7JFRKOO4N2HXM",
);

/** A valid, fixed policy fixture that encodes cleanly and is not deny-all. */
export const TEST_POLICY: ReadonlyPolicyConfig = Object.freeze({
  per_tx_cap: 100n,
  window_secs: 3600n,
  window_cap: 500n,
  assets: [HARNESS_TOKEN],
  protocols: [],
  recipients: [HARNESS_ALLOWED_RECIPIENT],
  allow_any_recipient: false,
  active_from: 0n,
  active_until: 0n,
  paused: false,
  dms_grace_secs: 604800n,
}) satisfies PolicyConfig;

export interface CaptureLogger {
  readonly entries: ReadonlyArray<{
    level: "debug" | "info" | "warn" | "error";
    message: string;
    rest: readonly unknown[];
  }>;
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, ...rest: unknown[]): void;
  clear(): void;
}

// Compile-time proof that one logger satisfies both SDK logger shapes.
export type CaptureLoggerCompatibility = CaptureLogger & BlockedHookLogger;

/** Logger that keeps every call for assertions instead of writing to stdout. */
export function createCaptureLogger(): CaptureLogger {
  const entries: Array<{
    level: "debug" | "info" | "warn" | "error";
    message: string;
    rest: readonly unknown[];
  }> = [];
  const record =
    (level: "debug" | "info" | "warn" | "error") =>
    (message: string, ...rest: unknown[]): void => {
      entries.push({ level, message, rest });
    };
  return {
    entries,
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    clear() {
      entries.length = 0;
    },
  };
}

export interface FakeTransport {
  readonly server: rpc.Server;
  /** Names of RPC methods invoked on this transport. */
  readonly calls: readonly string[];
}

export interface FakeTransportOptions {
  /** Reason symbol emitted by the blocked enforced simulation. */
  blockedRecipientReason?: string;
}

/**
 * In-memory RPC server matching the adapter examples: one probe simulation and
 * one enforced simulation per call, with the blocked recipient refused.
 */
export function createFakeTransport(options: FakeTransportOptions = {}): FakeTransport {
  const blockedReason = options.blockedRecipientReason ?? "recipient_not_allowed";
  const calls: string[] = [];
  let simCount = 0;

  const server = {
    getAccount: async () => {
      calls.push("getAccount");
      return { sequenceNumber: () => "100" };
    },
    getLatestLedger: async () => {
      calls.push("getLatestLedger");
      return { sequence: 1000 };
    },
    simulateTransaction: async (tx: unknown) => {
      calls.push("simulateTransaction");
      simCount += 1;
      const txStr = JSON.stringify(tx);
      const isBlockedTarget =
        txStr.includes(HARNESS_BLOCKED_RECIPIENT) ||
        Boolean((tx as { toXDR?: () => string })?.toXDR?.()?.includes(HARNESS_BLOCKED_RECIPIENT));

      // Probe succeeds; the enforced simulation returns the blocked diagnostic.
      if (isBlockedTarget && simCount % 2 === 0) {
        return {
          error: "transaction failed",
          events: [
            {
              event: {
                contractId: HARNESS_GUARD,
                body: {
                  v0: {
                    topics: [
                      xdr.ScVal.scvSymbol("event_auth_checked"),
                      xdr.ScVal.scvSymbol("blocked"),
                      xdr.ScVal.scvSymbol(blockedReason),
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
    agent: Keypair.random(),
  } as unknown as rpc.Server;

  return { server, calls };
}
