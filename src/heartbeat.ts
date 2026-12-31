/**
 * `startHeartbeat()` — keep a guard's dead-man switch alive.
 *
 * Every long-running agent must send a `heartbeat()` inside the policy's grace
 * window or the account self-freezes. Doing that with an ad-hoc
 * `setTimeout` loop gets the failure modes wrong: an event-loop stall silently
 * skips a beat, a transient RPC failure becomes an unhandled rejection, and
 * nothing reports that a beat was late until the account freezes.
 *
 * This module is the SDK-side primitive: a drift-aware scheduler that fires a
 * heartbeat on an interval, reports lateness instead of swallowing it, routes
 * every rejection to a callback, and stops cleanly (including mid-flight).
 *
 * ## Scope
 *
 * The client-side skip is a courtesy, not the guarantee: the contract also
 * deduplicates heartbeats within a ledger/grace rule. This scheduler skips a
 * beat that falls in the same wall-clock second as the previous accepted beat,
 * which saves a redundant round trip; it never claims to be the enforcement.
 */
import { Keypair, Operation, rpc, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";
import { DEFAULT_NETWORK_PASSPHRASE } from "./admin.ts";
import {
  BroadcastError,
  GuardError,
  SigningError,
  SimulationError,
  brandGuardErrorClass,
  guardErrorToJSON,
  redactedErrorMessage,
  type GuardErrorJSON,
} from "./errors.ts";
import { invoke, RpcTimeoutError, type InvokeDryRunVerdict, type InvokeOutcome } from "./invoke.ts";
import { unsafeContractAddress, type GuardStatus, type PolicyConfig } from "./policy.ts";
import { explainReason, GuardBlockedError } from "./reasons.ts";
import type { AgentSigner, AdminSigner } from "./tx.ts";

/** What one heartbeat submission reports back to the scheduler. */
export interface HeartbeatSubmission {
  /** Ledger the heartbeat committed to, when the submission knows it. */
  ledger?: number;
  /** The full invoke outcome, for callers that want it. */
  outcome?: InvokeOutcome;
}

/**
 * Cancellation contract handed to every submission attempt.
 *
 * `stop()` requests cancellation through `signal` before it starts waiting, so
 * a custom transport can abandon its own pending work instead of making
 * shutdown wait for a request it no longer needs. The signal is advisory: the
 * scheduler still waits for the submission promise to settle (subject to
 * `stop`'s optional deadline), because abandoning a promise cannot undo work
 * that already reached the network.
 */
export interface HeartbeatSubmitContext {
  /** Aborted when `stop()` begins. */
  signal: AbortSignal;
}

/**
 * Durable checkpoint for the last accepted beat (issue #462).
 *
 * `at` is epoch milliseconds, matching {@link HeartbeatBeat.at}. `ledger` is
 * the ledger the accepted submission committed to, when one is known.
 */
export interface HeartbeatState {
  at: number;
  ledger?: number;
}

/**
 * Optional persistence seam for heartbeat restart awareness.
 *
 * Both methods may be synchronous or asynchronous. Any load/save failure is
 * reported through `onWarning` and ignored: a checkpoint is an aid to honest
 * restarts, never a prerequisite for sending the next beat. The default is
 * {@link InMemoryHeartbeatStateStore}; use {@link JsonFileHeartbeatStateStore}
 * to keep the checkpoint across process restarts.
 */
export interface HeartbeatStateStore {
  load(): HeartbeatState | null | undefined | Promise<HeartbeatState | null | undefined>;
  save(state: HeartbeatState): void | Promise<void>;
}

/** In-memory {@link HeartbeatStateStore}; useful for tests and single-process agents. */
export class InMemoryHeartbeatStateStore implements HeartbeatStateStore {
  private state: HeartbeatState | null = null;

  load(): HeartbeatState | null {
    return this.state === null ? null : { ...this.state };
  }

  save(state: HeartbeatState): void {
    this.state = { at: state.at, ...(state.ledger === undefined ? {} : { ledger: state.ledger }) };
  }

  /** Drop the checkpoint (e.g. after an admin unfreeze resets the guard). */
  clear(): void {
    this.state = null;
  }
}

/** Version written into every file-backed heartbeat state document. */
export const HEARTBEAT_STATE_STORE_VERSION = 1;

/**
 * A file-backed heartbeat state store could not be read or decoded.
 *
 * Distinct from a missing file, which reads as `null` (first run). A corrupt
 * file or an unsupported document version throws this error unless the store
 * was constructed with `recoverCorrupt: true`.
 */
export class HeartbeatStateStoreError extends GuardError {
  /** The state file path. */
  readonly path: string;
  /** The Node errno code, or a store error code, when one is known. */
  readonly code: string | null;

  constructor(message: string, options: { path: string; code?: string | null; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.path = options.path;
    this.code = options.code ?? null;
  }
}

/** Options for {@link JsonFileHeartbeatStateStore}. */
export interface JsonFileHeartbeatStateStoreOptions {
  /** Path of the JSON file that backs the store. Parent directories are created on write. */
  path: string;
  /**
   * Treat an unreadable or corrupt state file as no checkpoint instead of
   * failing. Off by default: a corrupt checkpoint is an error unless the
   * caller explicitly chooses to start over.
   */
  recoverCorrupt?: boolean;
}

type NodeFsPromises = typeof import("node:fs/promises");
type NodePathModule = typeof import("node:path");

/**
 * Load Node filesystem modules lazily without a literal specifier.
 *
 * The package root must stay browser-safe (`npm run test:browser`), so a
 * `node:*` import cannot appear in the root module graph. The store is only
 * invoked in a Node process, so the modules are resolved when a method runs;
 * a non-literal specifier keeps browser bundlers from following it.
 */
async function loadNodeFsPromises(): Promise<NodeFsPromises> {
  const specifier = "node:fs/promises";
  return (await import(specifier)) as NodeFsPromises;
}

async function loadNodePath(): Promise<NodePathModule> {
  const specifier = "node:path";
  return (await import(specifier)) as NodePathModule;
}

function heartbeatErrnoCode(error: unknown): string | null {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return null;
}

/**
 * A durable {@link HeartbeatStateStore} kept in one versioned JSON document.
 *
 * - **Versioned document.** The file is `{ version: 1, at, ledger? }`; a file
 *   with an unknown version is treated as corrupt rather than guessed at.
 * - **Atomic writes.** Each save writes a uniquely named temporary file in the
 *   same directory and renames it over the target, so a killed process cannot
 *   leave a half-written document at `path`.
 * - **Serialized within one instance.** Load/save calls on one store instance
 *   run one at a time through a queue, so concurrent saves are serialized and
 *   the last queued save wins. Separate store instances/processes are not
 *   coordinated; each atomic rename publishes one complete document and the
 *   last writer wins (multi-process coordination is out of scope).
 * - **Missing is first run.** A missing file reads as `null`.
 * - **Corrupt is an error by default.** Invalid JSON, a bad shape or an
 *   unsupported version throws {@link HeartbeatStateStoreError}. Pass
 *   `recoverCorrupt: true` to treat it as no checkpoint and start over.
 */
export class JsonFileHeartbeatStateStore implements HeartbeatStateStore {
  /** The JSON file that backs this store. */
  readonly path: string;
  private readonly recoverCorrupt: boolean;
  /** Serializes every operation on this instance. */
  private queue: Promise<unknown> = Promise.resolve();
  private tempCounter = 0;

  constructor(options: JsonFileHeartbeatStateStoreOptions) {
    if (
      options === null ||
      typeof options !== "object" ||
      typeof options.path !== "string" ||
      options.path.length === 0
    ) {
      throw new TypeError("JsonFileHeartbeatStateStore requires a { path: string } options object");
    }
    this.path = options.path;
    this.recoverCorrupt = options.recoverCorrupt ?? false;
  }

  load(): Promise<HeartbeatState | null> {
    return this.enqueue(() => this.readState());
  }

  save(state: HeartbeatState): Promise<void> {
    return this.enqueue(async () => {
      if (typeof state.at !== "number" || !Number.isFinite(state.at)) {
        throw new TypeError("heartbeat state at must be a finite number");
      }
      if (
        state.ledger !== undefined &&
        (typeof state.ledger !== "number" || !Number.isFinite(state.ledger))
      ) {
        throw new TypeError("heartbeat state ledger must be a finite number when present");
      }
      const next: HeartbeatState = {
        at: state.at,
        ...(state.ledger === undefined ? {} : { ledger: state.ledger }),
      };
      const current = await this.readState();
      if (current !== null && current.at === next.at && current.ledger === next.ledger) return;
      await this.writeAtomic(next);
    });
  }

  /** Run one operation after every previously queued operation. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readState(): Promise<HeartbeatState | null> {
    const fs = await loadNodeFsPromises();
    let text: string;
    try {
      text = await fs.readFile(this.path, "utf8");
    } catch (error) {
      const code = heartbeatErrnoCode(error);
      if (code === "ENOENT" || this.recoverCorrupt) return null;
      throw new HeartbeatStateStoreError(
        `cannot read heartbeat state store '${this.path}'${code === null ? "" : ` (${code})`}`,
        { path: this.path, code, cause: error },
      );
    }

    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new TypeError("heartbeat state must contain a JSON object");
      }
      const document = parsed as Record<string, unknown>;
      if (document.version !== HEARTBEAT_STATE_STORE_VERSION) {
        throw new TypeError(`unsupported heartbeat state version ${String(document.version)}`);
      }
      if (typeof document.at !== "number" || !Number.isFinite(document.at)) {
        throw new TypeError("heartbeat state 'at' must be a finite number");
      }
      if (
        document.ledger !== undefined &&
        (typeof document.ledger !== "number" || !Number.isFinite(document.ledger))
      ) {
        throw new TypeError("heartbeat state 'ledger' must be a finite number when present");
      }
      return {
        at: document.at,
        ...(document.ledger === undefined ? {} : { ledger: document.ledger as number }),
      };
    } catch (cause) {
      if (this.recoverCorrupt) return null;
      throw new HeartbeatStateStoreError(
        `heartbeat state store '${this.path}' is corrupt or has an unsupported version; ` +
          `delete it or pass recoverCorrupt: true to start over`,
        { path: this.path, code: "EHEARTBEATSTATE", cause },
      );
    }
  }

  private async writeAtomic(state: HeartbeatState): Promise<void> {
    const [fs, nodePath] = await Promise.all([loadNodeFsPromises(), loadNodePath()]);
    await fs.mkdir(nodePath.dirname(this.path), { recursive: true });
    const tempPath = `${this.path}.${process.pid}.${++this.tempCounter}.tmp`;
    const document = {
      version: HEARTBEAT_STATE_STORE_VERSION,
      at: state.at,
      ...(state.ledger === undefined ? {} : { ledger: state.ledger }),
    };
    try {
      await fs.writeFile(tempPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
      await fs.rename(tempPath, this.path);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/**
 * A late beat's skew details, reported after its submission result is known.
 *
 * `deadline` is the cadence slot the beat belonged to (not a re-anchored future
 * deadline). `missedBeats` is the live handle counter at callback time, so it
 * includes the skipped slots and the late increment for this beat.
 */
export interface HeartbeatLateBeat {
  at: number;
  lateMs: number;
  deadline: number;
  missedBeats: number;
}

/** One fired beat, as handed to `onBeat`. */
export interface HeartbeatBeat {
  /** Epoch milliseconds the beat fired. */
  at: number;
  /**
   * How late the beat fired past its scheduled deadline (>= 0). Agents alert on
   * lateness — a beat that lands after the next slot has effectively been
   * missed even though the transaction still succeeded.
   */
  lateMs: number;
  /** Ledger the heartbeat committed to, when the submission reported one. */
  ledger?: number;
  /**
   * How many attempts this beat took (1 = the first attempt was accepted).
   *
   * A beat that needed a retry took more than one attempt, and an operator
   * watching a flaky RPC wants to see that without counting callbacks. Absent
   * only when a caller hands `onBeat` a beat of its own making.
   */
  attempt?: number;
}

/**
 * The guard refused the heartbeat.
 *
 * A refusal is a *decision*, not a transport failure: retrying it would only
 * add load to a call the guard has already refused, so it is never retried
 * (see `isRetryableHeartbeatFailure`). It is reported through `onError` like
 * any other failed beat, because a refused heartbeat does not keep the
 * dead-man switch alive — silently treating it as a beat would be the worst
 * possible outcome for an operator.
 */
export class HeartbeatBlockedError extends GuardError {
  /** The contract's reason symbol, when the outcome carried one. */
  readonly reason: string | null;
  /** The pipeline's detail line, when it carried one. */
  readonly detail: string | undefined;

  constructor(params: { reason: string | null; detail?: string | undefined }) {
    const explanation = params.reason
      ? explainReason(params.reason)
      : "the guard refused the heartbeat without stating a reason";
    super(
      `stellar-agent-guard blocked the heartbeat${params.reason ? ` (${params.reason})` : ""}: ${explanation}` +
        (params.detail ? `\n${params.detail}` : ""),
    );
    this.name = "HeartbeatBlockedError";
    this.reason = params.reason;
    this.detail = params.detail;
  }
}

/**
 * The submission ran as a dry run, so no heartbeat reached the guard.
 *
 * A dry-run outcome is not a policy refusal and not a transport failure: the
 * pipeline priced and simulated the call but stopped before broadcast. The
 * dead-man switch is therefore untouched, and the scheduler reports this typed
 * error through `onError` instead of counting the beat (issue #292). It is
 * never retried as a backoff attempt — a dry run is a submission configuration,
 * not a transient fault — while the normal cadence keeps trying the next beat.
 */
export class HeartbeatDryRunError extends GuardError {
  /** The outcome discriminator a caller can branch on. */
  readonly kind = "dry_run" as const;
  /** The dry run's policy verdict, when it reached one. */
  readonly verdict: InvokeDryRunVerdict;
  /** The contract's refusal reason, when the dry run reported one. */
  readonly reason: string | null;
  /** The pipeline's detail line, when it carried one. */
  readonly detail: string | null;

  constructor(params: {
    verdict: InvokeDryRunVerdict;
    reason: string | null;
    detail: string | null;
  }) {
    const explanation = params.reason
      ? explainReason(params.reason)
      : `dry run verdict: ${params.verdict}`;
    super(
      `stellar-agent-guard heartbeat ran as a dry run and never reached the guard ` +
        `(verdict: ${params.verdict}${params.reason ? `, reason: ${params.reason}` : ""}): ` +
        explanation +
        (params.detail ? `\n${params.detail}` : ""),
    );
    this.name = "HeartbeatDryRunError";
    this.verdict = params.verdict;
    this.reason = params.reason;
    this.detail = params.detail;
  }
}

/**
 * True when a heartbeat submission failure is worth retrying (issue #340).
 *
 * Only a *transport* failure qualifies: the RPC was unreachable, the request
 * timed out, or the simulation could not run. Those are the failures a later
 * attempt can plausibly fix, and they are the ones that used to freeze an
 * account when an outage landed near the grace boundary.
 *
 * Two things are deliberately **not** retryable:
 *
 * - a **policy block** (`GuardBlockedError`, `HeartbeatBlockedError`, or a
 *   blocked `invoke` outcome): the guard made a decision, and hammering a call
 *   it has already refused only adds load;
 * - a **dry run** (`HeartbeatDryRunError`): the submission never reached the
 *   guard, and re-sending the same dry-run configuration cannot fix that;
 * - anything the SDK cannot classify: an unknown error is reported, not
 *   retried, because retrying a deterministic failure is just load.
 */
export function isRetryableHeartbeatFailure(error: unknown): boolean {
  if (error instanceof GuardBlockedError) return false;
  if (error instanceof HeartbeatBlockedError) return false;
  if (error instanceof HeartbeatDryRunError) return false;
  // A signer timeout is a local configuration/callback failure: replaying the
  // same heartbeat cannot make a stalled signer answer, and a timeout is never
  // automatically retried (issue #472).
  if (error instanceof SigningError) return false;
  if (error instanceof BroadcastError) return true;
  if (error instanceof RpcTimeoutError) return true;
  if (error instanceof SimulationError) return true;
  return false;
}

/**
 * The bounded retry policy applied to a failed heartbeat submission (#340).
 *
 * Retries are **opt-in**: with no `retry` option the scheduler makes exactly
 * one attempt per beat, so the SDK never adds RPC load a caller did not ask
 * for. An operator who knows the RPC path is flaky opts in with a small
 * budget (`{ maxAttempts: 3 }`), which is bounded by construction: the
 * attempts per beat are capped, and the delay between them is capped too.
 */
export interface HeartbeatRetryOptions {
  /**
   * Total attempts per beat, including the first. Default 1 (no retry).
   * Must be an integer >= 1.
   */
  maxAttempts?: number;
  /**
   * Base full-jitter window in milliseconds. Default 250. The delay before
   * attempt *n* is a uniform sample from `[0, min(maxDelayMs, baseDelayMs *
   * 2^(n-1)))`.
   */
  baseDelayMs?: number;
  /** Upper bound for every full-jitter window in milliseconds. Default 5,000. */
  maxDelayMs?: number;
  /**
   * RNG used for the full-jitter sample; it must return a value in [0, 1).
   * Inject it to make the backoff deterministic in tests.
   */
  random?: () => number;
}

/** The defaults behind `HeartbeatRetryOptions` (issue #340). */
export const DEFAULT_HEARTBEAT_RETRY_OPTIONS = {
  /** One attempt per beat: retries are opt-in. */
  maxAttempts: 1,
  /** Base full-jitter window, in milliseconds. */
  baseDelayMs: 250,
  /** Upper bound for every full-jitter window, in milliseconds. */
  maxDelayMs: 5_000,
} as const;

/** Bounds for one `stop()` call. Both are optional; without either, stop is graceful and unbounded. */
export interface HeartbeatStopOptions {
  /**
   * How long to wait for the in-flight submission (and the loop teardown)
   * before returning. `stop()` always requests cancellation first; on a fired
   * deadline it stops waiting and reports `reason: "timeout"`.
   */
  timeoutMs?: number;
  /** Cancels the wait (not the scheduler, which `stop()` already stopped). */
  signal?: AbortSignal;
}

/**
 * What `stop()` observed. A graceful stop waits for the in-flight submission to
 * settle; a bounded stop can return before that, and says so.
 */
export interface HeartbeatStopResult {
  /**
   * `completed` — the loop and any in-flight submission settled before the
   * bound. `timeout` / `aborted` — `stop()` returned first; the submission was
   * asked to cancel and its eventual result, if any, follows the normal
   * `onBeat` / `onError` channels.
   */
  reason: "completed" | "timeout" | "aborted";
  /** True when the submission (if one was in flight) settled before return. */
  settled: boolean;
  /** The in-flight submission's value when it settled successfully. */
  submission?: HeartbeatSubmission | void;
  /** The in-flight submission's terminal error when it settled with one. */
  error?: unknown;
}

/**
 * A JSON-serializable snapshot of a heartbeat handle (issue #461).
 *
 * The summary is process-local: counters start at zero for each handle and live
 * only in memory for that handle's lifetime. They are not restored from a
 * `stateStore` and are not shared across processes. No signer output,
 * signature, transaction hash or transaction XDR is included.
 */
export interface HeartbeatSummary {
  /** Beats whose submission was accepted (`onBeat` fired for each one). */
  beatsAccepted: number;
  /** Beats whose submission ended in failure (`onError` fired for each one). */
  submissionsFailed: number;
  /** Beats reported as late through `onLateBeat`. */
  beatsLate: number;
  /** Epoch ms of the last accepted beat, or `null`. */
  lastBeatAt: number | null;
  /** Class name of the most recent failed beat's error, or `null`. */
  lastErrorClass: string | null;
  /** Message of the most recent failed beat's error, or `null`. */
  lastErrorMessage: string | null;
  /** Milliseconds elapsed since this handle started. */
  uptimeMs: number;
}

/** The running scheduler, returned by `startHeartbeat`. */
export interface HeartbeatHandle {
  /**
   * Stop the scheduler. Idempotent, and by default resolves once an in-flight
   * beat has settled — so after `await stop()` no further submission can occur
   * and none is in progress.
   *
   * Stopping first aborts the submission context's `signal` (a request to
   * cancel) and then waits for the submission promise. Pass `timeoutMs` or a
   * `signal` to bound that wait; when the bound fires, `stop()` returns with
   * `reason: "timeout"` / `"aborted"` and `settled: false` instead of hanging
   * on a transport that ignores cancellation. No beat is scheduled or sent
   * after the call.
   *
   * Calling `stop()` again — concurrently or after it resolved — returns the
   * same shared result (or, for an already-aborted handle, a resolved
   * `{ reason: "completed", settled: true }`), never rejects and starts no
   * extra beat. Stopping after a fatal beat error still resolves with the
   * documented result; failures are reported through `onError`, not `stop()`.
   */
  stop(options?: HeartbeatStopOptions): Promise<HeartbeatStopResult>;
  /** Epoch ms of the last successfully submitted beat, or `null`. */
  readonly lastBeatAt: number | null;
  /** Beats that fired later than `maxSkewMs` or whose cadence slots were skipped. */
  readonly missedBeats: number;
  /** True once stopped (by `stop()` or by the abort signal). */
  readonly stopped: boolean;
  /**
   * Process-local, JSON-serializable snapshot of this handle's counters and
   * last error. Returns a fresh object each call.
   */
  summary(): HeartbeatSummary;
}

/**
 * Thrown before the first beat when the requested interval is unsafe for the
 * account's dead-man grace window: beating less often than once per
 * `grace / 3` leaves room for a single missed beat to freeze the account.
 */
export class HeartbeatIntervalError extends Error {
  readonly intervalMs: number;
  readonly graceSecs: bigint;
  readonly maxIntervalMs: number;

  constructor(intervalMs: number, graceSecs: bigint, maxIntervalMs: number) {
    super(
      `heartbeat interval ${intervalMs}ms exceeds one third of the dead-man grace window ` +
        `(${graceSecs}s → at most ${maxIntervalMs}ms); a single missed beat could freeze the account`,
    );
    this.name = "HeartbeatIntervalError";
    this.intervalMs = intervalMs;
    this.graceSecs = graceSecs;
    this.maxIntervalMs = maxIntervalMs;
  }

  /** JSON-safe representation for structured loggers. */
  toJSON(): GuardErrorJSON {
    return guardErrorToJSON(this);
  }
}
brandGuardErrorClass(HeartbeatIntervalError);

/** Parameters to the default submission, `submitHeartbeat()`. */
export interface SubmitHeartbeatParams {
  server: rpc.Server;
  /** The guard smart account to heartbeat. */
  guard: string;
  /** The account's registered agent signer (Keypair or `AgentSigner`). */
  signer: AgentSigner | Keypair;
  /**
   * Classic account that pays the fee and supplies the sequence number.
   * Defaults to `signer` when it is a `Keypair`; required otherwise, since an
   * `AgentSigner` is a signing capability, not a fee-paying account.
   */
  source?: Keypair | AdminSigner;
  networkPassphrase?: string;
  pollAttempts?: number;
  pollIntervalMs?: number;
  /** Cancellation forwarded to the underlying `invoke()` pipeline. */
  signal?: AbortSignal;
  /**
   * Bound on the agent's `signDigest()` call, in milliseconds; `0` disables it.
   * A fired bound is a `SignerTimeoutError` and is never retried.
   */
  signerTimeoutMs?: number;
}

export interface HeartbeatOptions {
  /** The guard smart account to keep alive. */
  guard: string;
  /** The account's registered agent signer (Keypair or `AgentSigner`). */
  signer: AgentSigner | Keypair;
  /**
   * How often to beat, in ms. The first beat fires immediately on start, then
   * every `intervalMs`. Must be positive.
   */
  intervalMs: number;
  /**
   * Lateness tolerated before a beat counts as missed. Defaults to `0`
   * (strict): set it to your scheduler's tolerable drift (e.g. `2_000` for a
   * 30s interval) if timer jitter should not be reported as lateness.
   *
   * Must be a finite, non-negative number: a negative threshold would make
   * every beat look late, and a non-finite one would make the lateness report
   * meaningless. Both are rejected before the first beat (issue #341). A beat
   * is late for `onLateBeat` only when `lateMs > maxSkewMs`; equality is
   * tolerated jitter, not lateness.
   */
  maxSkewMs?: number;
  onBeat?: (beat: HeartbeatBeat) => void;
  /**
   * Fires after a beat whose `lateMs` exceeded `maxSkewMs`, once its submission
   * result is known whether it succeeded or failed. Callback errors are
   * isolated. Jitter within `maxSkewMs` and on-time beats never fire it.
   */
  onLateBeat?: (beat: HeartbeatLateBeat) => void;
  onError?: (error: unknown) => void;
  signal?: AbortSignal;

  /**
   * Optional durable checkpoint of the last accepted beat. Loaded before the
   * loop starts (to report restart lateness honestly) and saved only after an
   * accepted beat. Load/save failures go to `onWarning` and never stop the loop.
   */
  stateStore?: HeartbeatStateStore;

  /** Required for the default submission (unless `submit` is supplied). */
  server?: rpc.Server;
  /** Classic fee/sequence account; defaults to `signer` when it is a Keypair. */
  source?: Keypair | AdminSigner;
  networkPassphrase?: string;
  pollAttempts?: number;
  pollIntervalMs?: number;
  /**
   * Bound on each `AgentSigner.signDigest()` call in the default submission, in
   * milliseconds. `0` keeps the signer unbounded. It is independent of the
   * `invoke()` deadline: whichever bound fires first decides the error class.
   */
  signerTimeoutMs?: number;

  /**
   * Optional read of the live policy, used to validate the interval against
   * `dms_grace_secs` before the first beat. If it resolves to a policy with a
   * window, an unsafe interval throws `HeartbeatIntervalError`; if it resolves
   * to `null` or rejects, the check is skipped with an `onWarning`. Providing
   * `graceSecs` directly avoids the read.
   */
  readPolicy?: () => Promise<PolicyConfig | null>;
  /**
   * A known grace window, in seconds, for the pre-start interval check.
   *
   * Accepted values: a non-negative `bigint` (exact, any size) or a
   * non-negative safe integer. A fractional, non-finite, negative or
   * unsafe-precision number is rejected before the scheduler starts: the
   * `BigInt` conversion it feeds would either throw with an opaque message
   * or silently carry a rounded value into the `interval <= grace/3` check
   * (issue #341).
   */
  graceSecs?: number | bigint;
  /** Warning channel. The SDK carries no logger; this keeps it that way. */
  onWarning?: (message: string) => void;

  /**
   * Bounded retry for a failed submission (issue #340).
   *
   * Omitted → one attempt per beat, exactly as before. A configured policy
   * retries a *transport* failure with full-jitter backoff; a policy block is
   * never retried.
   */
  retry?: HeartbeatRetryOptions;

  /**
   * Replace the submission step (testing seam, or a custom transport). Receives
   * the beat and a cancellation context whose `signal` aborts when `stop()`
   * begins. Defaults to `submitHeartbeat()`.
   */
  submit?: (
    beat: HeartbeatBeat,
    context: HeartbeatSubmitContext,
  ) => Promise<HeartbeatSubmission | void>;
  /**
   * Default deadline for a graceful `stop()`. Omitted → `stop()` waits
   * indefinitely for an in-flight submission (the pre-existing behaviour).
   * `stop({ timeoutMs })` overrides it for one call.
   */
  stopTimeoutMs?: number;
  /** Clock seam (epoch ms). Defaults to `Date.now`. */
  now?: () => number;
  /** Wait seam. Defaults to an abortable `setTimeout`. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** The default poll delay: a `setTimeout` an abort cancels outright. */
function defaultWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAgentSigner(signer: AgentSigner | Keypair): signer is AgentSigner {
  return typeof (signer as AgentSigner).signDigest === "function";
}

/**
 * Submit a single `heartbeat()` to the guard with the agent's authorization.
 *
 * The heartbeat is a guard call like any other, so it goes through `invoke()`
 * with the agent's `guardAuth` (the custom account's own authorization) and a
 * classic `source` that pays the fee.
 */
export async function submitHeartbeat(params: SubmitHeartbeatParams): Promise<HeartbeatSubmission> {
  const source = params.source ?? (isAgentSigner(params.signer) ? undefined : params.signer);
  if (!source) {
    throw new Error(
      "submitHeartbeat requires `source`: an AgentSigner is a signing capability, not a fee-paying classic account",
    );
  }
  const outcome = await invoke({
    server: params.server,
    source,
    call: { contract: unsafeContractAddress(params.guard), fn: "heartbeat", args: [] },
    networkPassphrase: params.networkPassphrase ?? DEFAULT_NETWORK_PASSPHRASE,
    guardAuth: { guard: unsafeContractAddress(params.guard), agent: params.signer },
    ...(params.pollAttempts !== undefined ? { pollAttempts: params.pollAttempts } : {}),
    ...(params.pollIntervalMs !== undefined ? { pollIntervalMs: params.pollIntervalMs } : {}),
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
    ...(params.signerTimeoutMs !== undefined ? { signerTimeoutMs: params.signerTimeoutMs } : {}),
  });
  const ledger = outcome.kind === "allowed" ? outcome.submission.ledger : null;
  return {
    outcome,
    ...(ledger !== null && ledger !== undefined ? { ledger } : {}),
  };
}

/** Parameters to `heartbeat()`: `submitHeartbeat()`'s, plus the status re-read. */
export interface HeartbeatParams extends SubmitHeartbeatParams {
  /**
   * Re-read the guard's `status()` once the heartbeat is accepted, to confirm
   * `LastHeartbeat` moved. Defaults to `true`.
   */
  verify?: boolean;
  /** Replace the submission step (testing seam). Defaults to `submitHeartbeat()`. */
  submit?: (params: SubmitHeartbeatParams) => Promise<HeartbeatSubmission>;
}

/** What a confirmed `heartbeat()` reports back. */
export interface HeartbeatResult {
  /** Hash of the accepted heartbeat transaction. */
  transactionHash: string;
  /** Ledger the heartbeat committed to, when the network reported one. */
  ledger: number | null;
  /**
   * The guard's `status()` read back after the heartbeat, or `null` when
   * `verify: false` or the read failed (the heartbeat itself still landed).
   */
  status: GuardStatus | null;
  /** `status.last_heartbeat`, or `null` when no status was read back. */
  lastHeartbeat: bigint | null;
  /**
   * True only when the re-read shows the effect: a non-zero `LastHeartbeat` and
   * a dead-man switch that is not expired. False means "not confirmed", never
   * "failed" — the transaction was accepted either way.
   */
  verified: boolean;
  /** The full invoke outcome, for callers that want the raw submission. */
  outcome: InvokeOutcome;
}

/**
 * Read the guard's `status()` view (a simulation; nothing is submitted).
 *
 * `source` only supplies the simulation's source account.
 */
export async function readGuardStatus(params: {
  server: rpc.Server;
  guard: string;
  source: string;
  networkPassphrase?: string;
}): Promise<GuardStatus> {
  const account = await params.server.getAccount(params.source);
  const tx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: params.networkPassphrase ?? DEFAULT_NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.invokeContractFunction({ contract: params.guard, function: "status", args: [] }),
    )
    .setTimeout(30)
    .build();
  const sim = await params.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new SimulationError(`reading guard status failed: ${sim.error}`, {
      stage: "simulate",
    });
  }
  const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  if (retval === undefined) {
    throw new SimulationError("reading guard status returned no value", {
      stage: "simulate",
    });
  }
  return scValToNative(retval) as GuardStatus;
}

/**
 * Sign and submit one `heartbeat()` and confirm its effect (issue #75).
 *
 * `submitHeartbeat()` plus the parts a one-shot caller needs: it resolves only
 * for an accepted heartbeat, and throws for every other outcome so a refusal can
 * never be mistaken for a beat:
 *
 * - `HeartbeatBlockedError` — the guard refused; `reason` is the contract's
 *   symbol (`heartbeat_expired`: the dead-man switch already fired, an admin
 *   must unfreeze; `admin_frozen`: an admin froze the account) and the message
 *   carries `explainReason`'s guidance;
 * - `HeartbeatDryRunError` — the pipeline stopped before broadcast;
 * - `BroadcastError` — submitted but unconfirmed (do not rebroadcast blindly) or
 *   rejected by the network; a pipeline error is rethrown as-is.
 */
export async function heartbeat(params: HeartbeatParams): Promise<HeartbeatResult> {
  const { verify = true, submit = submitHeartbeat, ...submitParams } = params;
  const submission = await submit(submitParams);
  const outcome = submission.outcome;
  if (outcome === undefined) throw new GuardError("heartbeat produced no outcome");
  const classification = classifyHeartbeatOutcome(outcome);
  if (classification.kind !== "allowed" || outcome.kind !== "allowed") {
    throw (classification as { error: unknown }).error;
  }

  let status: GuardStatus | null = null;
  if (verify) {
    const source =
      submitParams.source ?? (isAgentSigner(submitParams.signer) ? null : submitParams.signer);
    if (source) {
      try {
        status = await readGuardStatus({
          server: submitParams.server,
          guard: submitParams.guard,
          source: await source.publicKey(),
          ...(submitParams.networkPassphrase !== undefined
            ? { networkPassphrase: submitParams.networkPassphrase }
            : {}),
        });
      } catch {
        // The heartbeat is already on the ledger; an unreadable status only
        // means it is unconfirmed, which `verified: false` reports.
        status = null;
      }
    }
  }
  return {
    transactionHash: outcome.submission.hash,
    ledger: outcome.submission.ledger,
    status,
    lastHeartbeat: status ? status.last_heartbeat : null,
    verified: status !== null && status.last_heartbeat !== 0n && !status.heartbeat_expired,
    outcome,
  };
}

async function resolveGrace(
  options: HeartbeatOptions,
): Promise<{ grace: bigint | null; readable: boolean }> {
  if (options.graceSecs !== undefined) {
    const grace =
      typeof options.graceSecs === "bigint" ? options.graceSecs : BigInt(options.graceSecs);
    return { grace, readable: true };
  }
  if (options.readPolicy) {
    try {
      const policy = await options.readPolicy();
      if (policy) return { grace: policy.dms_grace_secs, readable: true };
      return { grace: null, readable: false };
    } catch {
      return { grace: null, readable: false };
    }
  }
  return { grace: null, readable: false };
}

function defaultSubmit(
  options: HeartbeatOptions,
): (beat: HeartbeatBeat, context: HeartbeatSubmitContext) => Promise<HeartbeatSubmission> {
  return async (_beat, context) => {
    if (!options.server) {
      throw new Error("startHeartbeat needs `server` (or an explicit `submit`) to send heartbeats");
    }
    return submitHeartbeat({
      server: options.server,
      guard: options.guard,
      signer: options.signer,
      ...(options.source !== undefined ? { source: options.source } : {}),
      ...(options.networkPassphrase !== undefined
        ? { networkPassphrase: options.networkPassphrase }
        : {}),
      ...(options.pollAttempts !== undefined ? { pollAttempts: options.pollAttempts } : {}),
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.signerTimeoutMs !== undefined
        ? { signerTimeoutMs: options.signerTimeoutMs }
        : {}),
      signal: context.signal,
    });
  };
}

/**
 * Assert that an option the scheduler will call is callable.
 *
 * A `wait` that is not a function kills the loop on its first tick with an
 * error nobody sees (the loop's rejection is swallowed on purpose), so the
 * misconfiguration is caught here instead, where the stack still points at
 * the caller's code (issue #341).
 */
function assertFunctionOption(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== "function") {
    throw new TypeError(`heartbeat ${name} must be a function, received ${typeof value}`);
  }
}

/**
 * Validate every scheduler input before anything is scheduled or submitted
 * (issue #341).
 *
 * These inputs are the difference between "the agent is late" and "the agent
 * is misconfigured": a negative `maxSkewMs` makes every beat look late, a
 * `NaN` or fractional grace window makes the `interval <= grace/3` check
 * meaningless, and a non-callable `wait` kills the loop silently. All of them
 * fail here — before the first beat, and before the grace window is even read
 * from the chain — with an error that names the offending field.
 */
function assertHeartbeatOptions(options: HeartbeatOptions): void {
  const { intervalMs } = options;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`heartbeat intervalMs must be a positive number, received ${intervalMs}`);
  }
  if (options.maxSkewMs !== undefined) {
    const maxSkewMs = options.maxSkewMs;
    if (!Number.isFinite(maxSkewMs) || maxSkewMs < 0) {
      throw new RangeError(
        `heartbeat maxSkewMs must be a finite, non-negative number, received ${maxSkewMs}`,
      );
    }
  }
  if (options.stopTimeoutMs !== undefined) {
    const stopTimeoutMs = options.stopTimeoutMs;
    if (!Number.isFinite(stopTimeoutMs) || stopTimeoutMs < 0) {
      throw new RangeError(
        `heartbeat stopTimeoutMs must be a finite, non-negative number, received ${stopTimeoutMs}`,
      );
    }
  }
  if (options.signerTimeoutMs !== undefined) {
    const signerTimeoutMs = options.signerTimeoutMs;
    if (!Number.isFinite(signerTimeoutMs) || signerTimeoutMs < 0) {
      throw new RangeError(
        `heartbeat signerTimeoutMs must be a finite, non-negative number, received ${signerTimeoutMs}`,
      );
    }
  }
  if (options.graceSecs !== undefined) {
    const graceSecs = options.graceSecs;
    if (typeof graceSecs === "bigint") {
      if (graceSecs < 0n) {
        throw new RangeError(
          `heartbeat graceSecs must be a non-negative bigint, received ${graceSecs}`,
        );
      }
    } else if (typeof graceSecs === "number") {
      // A safe integer is the only number that survives the `BigInt` conversion
      // unchanged; a fractional one throws, and an imprecise one would carry a
      // rounded value into the grace check.
      if (!Number.isSafeInteger(graceSecs) || graceSecs < 0) {
        throw new RangeError(
          `heartbeat graceSecs must be a non-negative safe integer, received ${graceSecs}`,
        );
      }
    } else {
      throw new TypeError(
        `heartbeat graceSecs must be a number or a bigint, received ${typeof graceSecs}`,
      );
    }
  }
  assertFunctionOption("onBeat", options.onBeat);
  assertFunctionOption("onLateBeat", options.onLateBeat);
  assertFunctionOption("onError", options.onError);
  assertFunctionOption("onWarning", options.onWarning);
  if (options.stateStore !== undefined) {
    if (typeof options.stateStore !== "object" || options.stateStore === null) {
      throw new TypeError(
        `heartbeat stateStore must be an object, received ${typeof options.stateStore}`,
      );
    }
    assertFunctionOption("stateStore.load", options.stateStore.load);
    assertFunctionOption("stateStore.save", options.stateStore.save);
  }
  assertFunctionOption("readPolicy", options.readPolicy);
  assertFunctionOption("submit", options.submit);
  assertFunctionOption("now", options.now);
  assertFunctionOption("wait", options.wait);
  if (options.retry !== undefined) {
    if (typeof options.retry !== "object" || options.retry === null) {
      throw new TypeError(`heartbeat retry must be an object, received ${typeof options.retry}`);
    }
    assertFunctionOption("retry.random", options.retry.random);
  }
}

/** The retry policy with every default filled in. */
interface ResolvedHeartbeatRetry {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  random: () => number;
}

/**
 * Fill in the retry defaults and reject an unusable policy (issue #340).
 *
 * The bounds are checked here, before the first beat, so a typo in the retry
 * budget cannot turn into an unbounded storm of heartbeats.
 */
function resolveRetryOptions(options: HeartbeatRetryOptions | undefined): ResolvedHeartbeatRetry {
  const maxAttempts = options?.maxAttempts ?? DEFAULT_HEARTBEAT_RETRY_OPTIONS.maxAttempts;
  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_HEARTBEAT_RETRY_OPTIONS.baseDelayMs;
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_HEARTBEAT_RETRY_OPTIONS.maxDelayMs;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(
      `heartbeat retry.maxAttempts must be an integer >= 1, received ${maxAttempts}`,
    );
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError(
      `heartbeat retry.baseDelayMs must be finite and >= 0, received ${baseDelayMs}`,
    );
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new RangeError(
      `heartbeat retry.maxDelayMs must be finite and >= 0, received ${maxDelayMs}`,
    );
  }

  return { maxAttempts, baseDelayMs, maxDelayMs, random: options?.random ?? Math.random };
}

/**
 * Full-jitter delay before the next attempt (issue #340).
 *
 * The exponential value is only the window: multiplying it by an independent
 * random sample spreads agents that hit the same RPC outage instead of
 * releasing them in a synchronized thundering herd.
 */
function fullJitterDelay(attempt: number, options: ResolvedHeartbeatRetry): number {
  const window = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const sample = options.random();
  // A custom RNG should return [0, 1), but clamp a bad edge value rather than
  // allowing a production retry policy to be disabled by an out-of-range sample.
  const normalized = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1) : 0;
  return Math.floor(window * normalized);
}

/** A one-line rendering of a failure, for the retry warning. */
function describeFailure(error: unknown): string {
  return redactedErrorMessage(error);
}

/** The error's class name for the summary, without exposing the error object. */
function errorClassName(error: unknown): string {
  if (error instanceof Error) return error.constructor?.name || error.name || "Error";
  return typeof error;
}

/** The error's message for the summary, without exposing the error object. */
function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "[unprintable]";
  }
}

/** Warning callbacks are diagnostics only; a broken one must not stop the loop. */
function warnSafely(options: HeartbeatOptions, message: string): void {
  try {
    options.onWarning?.(message);
  } catch {
    /* ignored by design: observability must never gate the dead-man switch */
  }
}

/** Load a checkpoint, treating a malformed or failing store as no checkpoint. */
async function loadHeartbeatState(options: HeartbeatOptions): Promise<HeartbeatState | null> {
  if (!options.stateStore) return null;
  try {
    const state = await options.stateStore.load();
    if (state === null || state === undefined) return null;
    if (typeof state.at !== "number" || !Number.isFinite(state.at)) {
      warnSafely(options, "heartbeat stateStore returned an invalid checkpoint; ignoring it");
      return null;
    }
    return {
      at: state.at,
      ...(typeof state.ledger === "number" && Number.isFinite(state.ledger)
        ? { ledger: state.ledger }
        : {}),
    };
  } catch (error) {
    warnSafely(
      options,
      `heartbeat stateStore load failed; continuing without a checkpoint: ${describeFailure(error)}`,
    );
    return null;
  }
}

/**
 * Chain checkpoint writes so an older save cannot overwrite a newer one.
 *
 * The loop never awaits this chain: a slow or stuck store cannot delay a beat.
 */
function persistHeartbeatState(
  options: HeartbeatOptions,
  chain: { current: Promise<void> },
  state: HeartbeatState,
): void {
  if (!options.stateStore) return;
  chain.current = chain.current.then(async () => {
    try {
      await options.stateStore?.save(state);
    } catch (error) {
      warnSafely(
        options,
        `heartbeat stateStore save failed; the checkpoint is stale: ${describeFailure(error)}`,
      );
    }
  });
}

/** The result of one heartbeat submission attempt. */
type HeartbeatAttemptResult =
  | { ok: true; submission: HeartbeatSubmission | void }
  | { ok: false; error: unknown; retryable: boolean };

/** The result of one beat, after any configured retries. */
type BeatSubmissionResult =
  | {
      ok: true;
      attempt: number;
      ledger?: number;
      submission: HeartbeatSubmission | void;
    }
  | { ok: false; attempt: number; error: unknown };

/**
 * The classification of one resolved submission outcome (issue #292).
 *
 * Only an `allowed` outcome — a heartbeat the guard actually accepted — is a
 * beat. Everything else is reported, never counted: a refusal is a decision, a
 * pipeline error is a failure, and a dry run never reaches the guard at all.
 * The `kind` tells the caller (and the retry policy) which of those it is.
 */
type HeartbeatOutcomeClassification =
  | { kind: "allowed" }
  | { kind: "blocked"; error: HeartbeatBlockedError; retryable: false }
  | { kind: "error"; error: unknown; retryable: boolean }
  | { kind: "dry_run"; error: HeartbeatDryRunError; retryable: false }
  | { kind: "unclassified"; error: GuardError; retryable: false };

/**
 * Classify a resolved `invoke()` outcome explicitly (issue #292).
 *
 * `invoke()` is result-oriented: a refusal (`blocked`), a pipeline failure
 * (`error`) and a dry run (`dry_run`) all resolve normally. Treating any
 * resolved promise as a beat therefore let a live agent freeze while the
 * scheduler reported success and suppressed the same-second retry. The switch
 * is exhaustive over the outcome arms so a new arm fails closed here instead of
 * being silently counted as an accepted beat.
 */
function classifyHeartbeatOutcome(outcome: InvokeOutcome): HeartbeatOutcomeClassification {
  switch (outcome.kind) {
    case "allowed":
      return { kind: "allowed" };
    case "blocked":
      // The guard refused the heartbeat. A refusal is a decision: it is
      // reported and never retried as a backoff attempt.
      return {
        kind: "blocked",
        error: new HeartbeatBlockedError({ reason: outcome.reason, detail: outcome.detail }),
        retryable: false,
      };
    case "pending":
      // A pending heartbeat was submitted but unconfirmed. Avoid rebroadcast.
      return {
        kind: "error",
        error: new BroadcastError(outcome.detail, { transactionHash: outcome.transactionHash }),
        retryable: false,
      };
    case "error":
      // A pipeline failure. The typed error says whether it was a transport
      // problem (retryable) or something the SDK cannot classify.
      return {
        kind: "error",
        error: outcome.error,
        retryable: isRetryableHeartbeatFailure(outcome.error),
      };
    case "dry_run":
      // The pipeline stopped before broadcast, so nothing reached the guard.
      return {
        kind: "dry_run",
        error: new HeartbeatDryRunError({
          verdict: outcome.verdict,
          reason: outcome.reason,
          detail: outcome.detail,
        }),
        retryable: false,
      };
    default: {
      // Unreachable for the current union. Kept as a runtime fail-closed arm:
      // an outcome shape this SDK does not understand is reported, never
      // counted as a beat.
      const unexpected = outcome as { kind?: unknown };
      return {
        kind: "unclassified",
        error: new GuardError(
          `stellar-agent-guard heartbeat returned an unrecognized outcome kind ` +
            `(${String(unexpected.kind)}); no heartbeat is counted`,
        ),
        retryable: false,
      };
    }
  }
}

/**
 * Run one submission attempt and classify what came back (issues #292, #340).
 *
 * A heartbeat can fail in two shapes: the submission throws, or it *resolves*
 * with an outcome that is not an allowed submission — `invoke()` reports a
 * policy block, a pipeline failure and a dry run as outcomes, not as throws.
 * Only an `allowed` outcome counts as a beat; every other resolved outcome is
 * returned as a failure so it never advances `lastBeatAt`/`lastBeatSecond`.
 */
async function attemptSubmission(
  submit: (
    beat: HeartbeatBeat,
    context: HeartbeatSubmitContext,
  ) => Promise<HeartbeatSubmission | void>,
  beat: HeartbeatBeat,
  context: HeartbeatSubmitContext,
): Promise<HeartbeatAttemptResult> {
  let submission: HeartbeatSubmission | void;
  try {
    submission = await submit(beat, context);
  } catch (error) {
    return { ok: false, error, retryable: isRetryableHeartbeatFailure(error) };
  }

  const outcome = submission?.outcome;
  // A custom `submit` that omits the outcome opts out of outcome
  // classification: its resolved promise is the only evidence available, so it
  // is treated as an accepted beat. The default submission always reports an
  // outcome, which is why the classification below is the path that matters.
  if (outcome === undefined) return { ok: true, submission };

  const classification = classifyHeartbeatOutcome(outcome);
  if (classification.kind === "allowed") return { ok: true, submission };
  return { ok: false, error: classification.error, retryable: classification.retryable };
}

/**
 * Start beating. Resolves once any pre-start grace validation has run (which is
 * why it is async), and returns a handle to the running scheduler.
 *
 * ## Scheduling
 *
 * Beats are scheduled on a **fixed cadence from the start**, not "interval
 * after the previous beat finished", so a slow beat does not push every later
 * one. A submission that outlives one or more slots does not trigger a
 * catch-up burst: the stale slots are counted in `missedBeats` and the next
 * beat waits for the next future deadline. The first beat fires immediately, so
 * a freshly started agent registers without waiting a full interval.
 *
 * ## Lateness and failures
 *
 * A beat that fires more than `maxSkewMs` past its deadline increments
 * `missedBeats` and is reported through `onBeat`'s `lateMs`; every cadence slot
 * skipped while a submission was in flight is counted too. A submission
 * failure goes to `onError` and never escapes as an unhandled rejection.
 *
 * Only an `allowed` outcome advances `lastBeatAt` and the same-second dedupe
 * marker. A `blocked` outcome is reported as a typed `HeartbeatBlockedError`,
 * an `error` outcome as its typed pipeline error, and a `dry_run` outcome as a
 * `HeartbeatDryRunError`; none of them counts as a beat, so the next cadence
 * tries again instead of suppressing the retry (issue #292).
 *
 * ## Stopping
 *
 * `stop()` requests cancellation through the submission context's `signal` and
 * then waits for the in-flight submission to settle, preserving graceful
 * teardown. A custom transport that cannot guarantee settlement can be bounded
 * with `stopTimeoutMs` or `stop({ timeoutMs })`; when that bound fires, stop
 * returns `{ reason: "timeout", settled: false }` instead of hanging. The
 * submission's eventual result, if it arrives, is reported through the usual
 * `onBeat` / `onError` channels.
 *
 * ## Retries (issue #340)
 *
 * With a `retry` policy, a *transport* failure is retried with bounded
 * full-jitter backoff; a policy block is never retried. The attempt that
 * failed and the delay before the next one are announced through `onWarning`,
 * and the failure that ends the beat is reported once through `onError`.
 */
export async function startHeartbeat(options: HeartbeatOptions): Promise<HeartbeatHandle> {
  // Every input is checked before the scheduler exists: an invalid skew
  // threshold, grace window or callback must not reach the first beat (issue
  // #341), and an unusable retry budget must not become a request storm
  // (issue #340).
  assertHeartbeatOptions(options);
  const retry = resolveRetryOptions(options.retry);

  const { intervalMs } = options;
  const maxSkewMs = options.maxSkewMs ?? 0;
  const now = options.now ?? (() => Date.now());
  const wait = options.wait ?? defaultWait;

  const { grace, readable } = await resolveGrace(options);
  if (grace !== null && grace > 0n) {
    const maxIntervalMs = Number((grace * 1000n) / 3n);
    if (intervalMs > maxIntervalMs) {
      throw new HeartbeatIntervalError(intervalMs, grace, maxIntervalMs);
    }
  } else if (!readable) {
    options.onWarning?.(
      "dead-man grace window unavailable; skipping the interval <= grace/3 check. " +
        "Pass `graceSecs` or a `readPolicy` to enforce it before the first beat.",
    );
  }

  const stored = await loadHeartbeatState(options);
  const startedAt = now();

  let stopped = false;
  let lastBeatAt: number | null = stored?.at ?? null;
  const summaryCounters: {
    beatsAccepted: number;
    submissionsFailed: number;
    beatsLate: number;
    lastErrorClass: string | null;
    lastErrorMessage: string | null;
  } = {
    beatsAccepted: 0,
    submissionsFailed: 0,
    beatsLate: 0,
    lastErrorClass: null,
    lastErrorMessage: null,
  };
  let missedBeats = 0;
  let lastBeatSecond: number | null = stored ? Math.floor(stored.at / 1000) : null;
  // A restored checkpoint anchors the cadence to the previous accepted beat.
  // A future-skewed checkpoint is clamped to "now" so it can never stall the
  // dead-man switch.
  const restoredDue = stored === null ? null : stored.at + intervalMs;
  let deadline = restoredDue === null ? startedAt : Math.min(restoredDue, startedAt + intervalMs);
  let initialLate: HeartbeatLateBeat | null = null;
  if (restoredDue !== null && deadline < startedAt) {
    const skipped = Math.floor((startedAt - deadline) / intervalMs) + 1;
    initialLate = {
      at: startedAt,
      lateMs: startedAt - restoredDue,
      deadline: restoredDue,
      missedBeats: skipped,
    };
    missedBeats = skipped;
    deadline += skipped * intervalMs;
  }
  const storeWrites: { current: Promise<void> } = { current: Promise.resolve() };
  const reportInitialLate = (): void => {
    if (initialLate === null) return;
    summaryCounters.beatsLate += 1;
    try {
      options.onLateBeat?.(initialLate);
    } catch {
      /* a broken observer must not stop the scheduler on restart */
    }
  };
  const controller = new AbortController();
  // Submission cancellation is separate from the scheduler's wait controller:
  // stopping always requests it, while the loop preserves graceful teardown.
  const submissionController = new AbortController();
  const submissionContext: HeartbeatSubmitContext = { signal: submissionController.signal };
  let beatInFlight = false;
  let lastBeatResult: BeatSubmissionResult | null = null;

  const external = options.signal;
  const onExternalAbort = () => {
    void stop();
  };

  const submit = options.submit ?? defaultSubmit(options);

  // Settles when the loop has fully exited, so `stop()` can await teardown
  // (including an in-flight beat) rather than returning early.
  let resolveLoopDone: () => void = () => {};
  const loopDone = new Promise<void>((resolve) => {
    resolveLoopDone = resolve;
  });

  let stopPromise: Promise<HeartbeatStopResult> | undefined;

  function completedStopResult(inFlightAtStop: boolean): HeartbeatStopResult {
    if (!inFlightAtStop || lastBeatResult === null) {
      return { reason: "completed", settled: true };
    }
    if (lastBeatResult.ok) {
      return {
        reason: "completed",
        settled: true,
        submission: lastBeatResult.submission,
      };
    }
    return { reason: "completed", settled: true, error: lastBeatResult.error };
  }

  function waitForStop(
    stopOptions: HeartbeatStopOptions | undefined,
    inFlightAtStop: boolean,
  ): Promise<HeartbeatStopResult> {
    const timeoutMs = stopOptions?.timeoutMs ?? options.stopTimeoutMs;
    const signal = stopOptions?.signal;

    if (signal?.aborted) {
      return Promise.resolve({ reason: "aborted", settled: false });
    }
    if (timeoutMs === undefined && signal === undefined) {
      return loopDone.then(() => completedStopResult(inFlightAtStop));
    }

    return new Promise<HeartbeatStopResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (result: HeartbeatStopResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const onAbort = () => finish({ reason: "aborted", settled: false });

      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => finish({ reason: "timeout", settled: false }), timeoutMs);
      }
      loopDone.then(() => finish(completedStopResult(inFlightAtStop)));
    });
  }

  function summary(): HeartbeatSummary {
    return {
      beatsAccepted: summaryCounters.beatsAccepted,
      submissionsFailed: summaryCounters.submissionsFailed,
      beatsLate: summaryCounters.beatsLate,
      lastBeatAt,
      lastErrorClass: summaryCounters.lastErrorClass,
      lastErrorMessage: summaryCounters.lastErrorMessage,
      uptimeMs: Math.max(0, now() - startedAt),
    };
  }

  function stop(stopOptions?: HeartbeatStopOptions): Promise<HeartbeatStopResult> {
    if (stopOptions?.timeoutMs !== undefined) {
      const timeoutMs = stopOptions.timeoutMs;
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        return Promise.reject(
          new RangeError(
            `heartbeat stop timeoutMs must be a finite, non-negative number, received ${timeoutMs}`,
          ),
        );
      }
    }
    if (stopPromise) return stopPromise;

    const inFlightAtStop = beatInFlight;
    stopped = true;
    controller.abort();
    submissionController.abort();
    external?.removeEventListener("abort", onExternalAbort);
    stopPromise = waitForStop(stopOptions, inFlightAtStop);
    return stopPromise;
  }

  /**
   * Submit one beat, retrying a retryable failure with bounded backoff
   * (issue #340).
   *
   * The attempts and the final failure are both reported, each exactly once:
   * the attempt that failed and the delay before the next one are announced
   * through `onWarning`, and the failure that ends the beat is returned to
   * the caller, which reports it through `onError`.
   */
  async function submitBeat(beat: HeartbeatBeat): Promise<BeatSubmissionResult> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const result = await attemptSubmission(submit, beat, submissionContext);
      if (result.ok) {
        const ledger = result.submission?.ledger;
        return {
          ok: true,
          attempt,
          ...(ledger !== undefined ? { ledger } : {}),
          submission: result.submission,
        };
      }
      // A policy block (or a failure the SDK cannot classify) is final, and so
      // is an exhausted budget: retrying either adds load without a chance of
      // a different answer.
      if (!result.retryable || attempt >= retry.maxAttempts || stopped) {
        return { ok: false, attempt, error: result.error };
      }
      const delay = fullJitterDelay(attempt, retry);
      try {
        options.onWarning?.(
          `heartbeat submission failed on attempt ${attempt} of ${retry.maxAttempts}; ` +
            `retrying in ${delay}ms: ${describeFailure(result.error)}`,
        );
      } catch {
        /* a broken warning handler must not kill the scheduler */
      }
      // The backoff uses the same abortable wait as the cadence, so a stop
      // during the delay ends the wait at once instead of idling until it
      // expires.
      await wait(delay, controller.signal);
      if (stopped) return { ok: false, attempt, error: result.error };
    }
  }

  async function run(): Promise<void> {
    reportInitialLate();

    // A submission can outlive several cadence slots. Advance over every slot
    // that is already stale instead of firing the backlog back-to-back; each
    // skipped slot is counted once for `missedBeats`.
    const skipExpiredSlots = (): void => {
      const current = now();
      if (deadline > current) return;
      // Count the whole stale range arithmetically so a large clock jump cannot
      // spin the loop once per skipped slot.
      const skipped = Math.floor((current - deadline) / intervalMs) + 1;
      deadline += skipped * intervalMs;
      missedBeats += skipped;
    };

    while (!stopped) {
      await wait(Math.max(0, deadline - now()), controller.signal);
      if (stopped) break;

      const at = now();
      const due = deadline;
      const lateMs = Math.max(0, at - due);
      deadline += intervalMs;
      skipExpiredSlots();

      const second = Math.floor(at / 1000);
      if (lastBeatSecond !== null && second === lastBeatSecond) {
        // Same wall-clock second as the last accepted beat: skip the redundant
        // submission. The contract also dedupes; this only saves the round trip.
        continue;
      }

      if (lateMs > maxSkewMs) missedBeats += 1;

      beatInFlight = true;
      const result = await submitBeat({ at, lateMs });
      beatInFlight = false;
      lastBeatResult = result;
      skipExpiredSlots();

      if (stopped) break;

      if (lateMs > maxSkewMs) {
        summaryCounters.beatsLate += 1;
        try {
          options.onLateBeat?.({ at, lateMs, deadline: due, missedBeats });
        } catch {
          /* as with onBeat/onError, observer bugs cannot kill the loop */
        }
      }

      if (!result.ok) {
        summaryCounters.submissionsFailed += 1;
        summaryCounters.lastErrorClass = errorClassName(result.error);
        summaryCounters.lastErrorMessage = errorMessageOf(result.error);
        try {
          options.onError?.(result.error);
        } catch {
          /* ditto: a broken error handler must not kill the scheduler */
        }
        continue;
      }

      lastBeatAt = at;
      summaryCounters.beatsAccepted += 1;
      lastBeatSecond = second;
      persistHeartbeatState(options, storeWrites, {
        at,
        ...(result.ledger !== undefined ? { ledger: result.ledger } : {}),
      });
      try {
        options.onBeat?.({
          at,
          lateMs,
          attempt: result.attempt,
          ...(result.ledger !== undefined ? { ledger: result.ledger } : {}),
        });
      } catch {
        // The consumer's callback is theirs to get wrong; it must not stop the
        // dead-man switch from being kept alive.
      }
    }
  }

  if (external?.aborted) {
    stopped = true;
    submissionController.abort();
    reportInitialLate();
    return {
      stop: async () => ({ reason: "completed", settled: true }),
      summary,
      get lastBeatAt() {
        return lastBeatAt;
      },
      get missedBeats() {
        return missedBeats;
      },
      get stopped() {
        return true;
      },
    };
  }
  external?.addEventListener("abort", onExternalAbort, { once: true });

  void run().then(resolveLoopDone, resolveLoopDone);

  return {
    stop,
    summary,
    get lastBeatAt() {
      return lastBeatAt;
    },
    get missedBeats() {
      return missedBeats;
    },
    get stopped() {
      return stopped;
    },
  };
}
