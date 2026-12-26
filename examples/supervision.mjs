/**
 * Supervision example (issue #709): the heartbeat and the telemetry listener in
 * one process, with isolated failures, a health line, and a bounded shutdown.
 *
 *  - The two loops share nothing but the shutdown. A telemetry outage is counted
 *    and the stream restarted; it never reaches the heartbeat.
 *  - SIGINT (or SIGTERM) stops both and exits within `stopTimeoutMs`, even when
 *    an RPC request in flight never settles.
 *  - Logs carry error names and codes, never messages: a transport error message
 *    can quote a full RPC URL, and an RPC URL can carry an API key.
 *
 * Dry mode uses in-memory stand-ins, so it needs no network and no secrets. Its
 * first telemetry polls fail on purpose to show the isolation:
 *   node --import tsx examples/supervision.mjs --dry-run
 *
 * Live (testnet; variables as in `.env.phase2.example`):
 *   STELLAR_GUARD=C... PHASE2_AGENT_SECRET=... \
 *   node --import tsx examples/supervision.mjs
 */
/* global AbortController */
import console from "node:console";
import process from "node:process";
import { clearInterval, clearTimeout, setInterval, setTimeout } from "node:timers";
import { pathToFileURL } from "node:url";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import {
  GuardTelemetryListener,
  fetchGuardPolicyAndWindow,
  isContractAddress,
  startHeartbeat,
} from "../src/index.ts";

/** A configuration mistake. Its message names a setting, never a value. */
class ConfigError extends Error {}

/** An error reduced to fields that cannot carry a URL or a secret. */
export function describeError(error) {
  if (!(error instanceof Error)) return typeof error;
  const code = "code" in error && typeof error.code === "string" ? error.code : null;
  return code !== null && /^[A-Za-z0-9_]+$/.test(code) ? `${error.name} (${code})` : error.name;
}

/** Resolve after `ms`, or as soon as `signal` aborts. */
function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** True when `promise` settled within `ms`; false when the bound fired first. */
async function settlesWithin(promise, ms) {
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Start both loops.
 *
 * @param {{
 *   heartbeat: import("../src/index.ts").HeartbeatOptions,
 *   listener: GuardTelemetryListener,
 *   log?: (line: string) => void,
 *   pollIntervalMs?: number,
 *   telemetryRestartMs?: number,
 *   healthIntervalMs?: number,
 *   stopTimeoutMs?: number,
 * }} options
 */
export async function startSupervision({
  heartbeat,
  listener,
  log = console.log,
  pollIntervalMs = 5_000,
  telemetryRestartMs = 5_000,
  healthIntervalMs = 30_000,
  stopTimeoutMs = 10_000,
}) {
  const abort = new AbortController();
  const counts = { beats: 0, beatFailures: 0, events: 0, telemetryFailures: 0 };

  // Loop 1. An unsafe interval throws here, before anything is running.
  const beat = await startHeartbeat({
    ...heartbeat,
    onBeat: () => {
      counts.beats += 1;
    },
    onError: (error) => {
      counts.beatFailures += 1;
      log(`heartbeat failed: ${describeError(error)}`);
    },
    onWarning: () => log("heartbeat warning: the grace window or saved state could not be read"),
  });

  // Loop 2. `watchAll()` already retries a failed poll; when that budget is
  // spent the stream ends, so start it again. The listener keeps its cursor.
  async function superviseTelemetry() {
    const onFailure = (error) => {
      counts.telemetryFailures += 1;
      log(`telemetry failed: ${describeError(error)}; the heartbeat is unaffected`);
    };
    while (!abort.signal.aborted) {
      try {
        const stream = listener.watchAll({
          signal: abort.signal,
          pollIntervalMs,
          onStreamError: onFailure,
        });
        for await (const event of stream) {
          counts.events += 1;
          log(`guard event: ${event.kind}`);
        }
      } catch (error) {
        onFailure(error);
      }
      await delay(telemetryRestartMs, abort.signal);
    }
  }
  const telemetryDone = superviseTelemetry();

  const health = () => ({
    ...counts,
    missedBeats: beat.missedBeats,
    lastBeatAt: beat.lastBeatAt === null ? null : new Date(beat.lastBeatAt).toISOString(),
    telemetryState: listener.health().state,
  });
  const healthTimer = setInterval(
    () => log(`health: ${JSON.stringify(health())}`),
    healthIntervalMs,
  );

  let stopping;
  /** Stop both loops. Idempotent; resolves within `stopTimeoutMs`. */
  function stop() {
    stopping ??= (async () => {
      clearInterval(healthTimer);
      abort.abort();
      const [heartbeatResult, telemetrySettled] = await Promise.all([
        beat.stop({ timeoutMs: stopTimeoutMs }),
        settlesWithin(telemetryDone, stopTimeoutMs),
      ]);
      const result = {
        heartbeat: heartbeatResult.reason,
        telemetry: telemetrySettled ? "completed" : "timeout",
      };
      log(`stopped: ${JSON.stringify({ ...result, ...health() })}`);
      return result;
    })();
    return stopping;
  }

  return { health, stop };
}

/**
 * Stop on SIGINT or SIGTERM, then exit: 0 when both loops finished, 1 when a
 * bound fired. The explicit exit matters, because a request that ignored
 * cancellation would otherwise keep the process alive.
 */
export function stopOnSignals(supervisor, target = process) {
  const onSignal = () => {
    void supervisor.stop().then(({ heartbeat, telemetry }) => {
      target.exit(heartbeat === "completed" && telemetry === "completed" ? 0 : 1);
    });
  };
  target.once("SIGINT", onSignal);
  target.once("SIGTERM", onSignal);
}

const DRY_GUARD = "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44";

/** Supervision over in-memory stand-ins; the first `failedPolls` polls reject. */
export function dryRunOptions({ failedPolls = 6 } = {}) {
  let polls = 0;
  const server = {
    getLatestLedger: async () => ({ sequence: 1_000 }),
    getEvents: async () => {
      polls += 1;
      if (polls <= failedPolls) {
        // Quotes a fake keyed URL on purpose: it must not appear in the output.
        throw new Error("request to https://rpc.example/v1/not-a-real-key failed");
      }
      return { events: [], cursor: String(polls), latestLedger: 1_000 + polls };
    },
  };
  return {
    heartbeat: {
      guard: DRY_GUARD,
      signer: Keypair.random(),
      intervalMs: 1_000,
      maxSkewMs: 250,
      graceSecs: 6n,
      submit: async () => {},
    },
    // Only the two RPC methods the listener calls are stood in for.
    listener: new GuardTelemetryListener({ server, guard: DRY_GUARD }),
    pollIntervalMs: 200,
    telemetryRestartMs: 200,
    healthIntervalMs: 1_000,
    stopTimeoutMs: 2_000,
  };
}

/** Live options: the interval is derived from the installed policy's grace. */
export async function liveOptions(env) {
  const guard = env.STELLAR_GUARD;
  const secret = env.PHASE2_AGENT_SECRET;
  if (!isContractAddress(guard))
    throw new ConfigError("STELLAR_GUARD must be a contract (C...) address");
  if (!secret) throw new ConfigError("set PHASE2_AGENT_SECRET");
  const server = new rpc.Server(env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org");

  const { policy } = await fetchGuardPolicyAndWindow(server, guard);
  if (policy === null || policy.dms_grace_secs === 0n) {
    throw new ConfigError(
      "the guard has no dead-man switch configured; there is nothing to keep alive",
    );
  }
  return {
    heartbeat: {
      server,
      guard,
      signer: Keypair.fromSecret(secret),
      networkPassphrase: env.STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015",
      // Half the grace/3 maximum, so one missed beat never freezes the account.
      intervalMs: Math.floor((Number(policy.dms_grace_secs) * 1_000) / 6),
      graceSecs: policy.dms_grace_secs,
      maxSkewMs: 2_000,
      retry: { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 10_000 },
    },
    listener: new GuardTelemetryListener({ server, guard }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const dryRun = process.argv.includes("--dry-run");
    const options = dryRun ? dryRunOptions() : await liveOptions(process.env);
    stopOnSignals(await startSupervision(options));
    console.log(`supervising${dryRun ? " (dry run)" : ""}; press Ctrl+C to stop`);
  } catch (error) {
    // Startup reads the network too, so its errors get the same treatment.
    const reason = error instanceof ConfigError ? error.message : describeError(error);
    console.error(`could not start: ${reason}`);
    process.exitCode = 1;
  }
}
