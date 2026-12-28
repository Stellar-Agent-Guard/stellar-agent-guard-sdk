/**
 * Structured SDK failures.
 *
 * Callers should branch on an error class (or on the class attached to a result-
 * oriented `invoke` error outcome), not by matching human-readable messages that
 * may change as the Stellar SDK evolves. Operational SDK errors extend
 * `GuardError`, so a single `instanceof GuardError` check covers transport,
 * signing, policy and simulation failures. Invalid caller input is the deliberate
 * exception: `InvalidInputError` extends `TypeError` so a malformed argument is
 * distinguishable from an operational failure.
 */
import type { InvokeRetryMetadata } from "./retry.ts";

/**
 * Every fixed string discriminant an SDK error can carry.
 *
 * `code` and `kind` fields are stable machine-readable labels for a UI, a
 * metrics dimension or a docs table. The tuple is frozen and exported from the
 * package root so a consumer can enumerate the complete set, and
 * `tests/unit/errors.test.ts` fails if an error class uses a literal that is not
 * listed here or if `docs/errors.md` drifts from the tuple.
 */
export const GUARD_ERROR_CODES = Object.freeze([
  "signer_timeout",
  "fee_cap_exceeded",
  "rate_limited",
  "telemetry.concurrent_stream",
  "timeout",
  "dry_run",
  "error",
  "EHEARTBEATSTATE",
] as const);

/** Union of the stable error codes exported in {@link GUARD_ERROR_CODES}. */
export type GuardErrorCode = (typeof GUARD_ERROR_CODES)[number];

const URL_IN_TEXT = /https?:\/\/[^\s"'`<>]+/gi;

/**
 * Remove credentials and query strings from any http(s) URL in `text`.
 *
 * RPC endpoints often carry an API token in the userinfo (`user:token@host`)
 * or the query string (`?api_key=token`). Errors and log lines keep the host
 * and path — which is what an operator needs to locate the endpoint — but never
 * the secret parts. Non-URL text is returned unchanged.
 */
export function redactUrlCredentials(text: string): string {
  if (!/https?:\/\//i.test(text)) return text;
  return text.replace(URL_IN_TEXT, (match) => {
    let candidate = match;
    let suffix = "";
    // A URL in prose may end in punctuation ("...token)."): move it out so the
    // URL parser sees the real URL, then put it back.
    while (candidate.length > 0 && /[).,;:!?]$/.test(candidate)) {
      suffix = candidate.slice(-1) + suffix;
      candidate = candidate.slice(0, -1);
    }
    try {
      const parsed = new URL(candidate);
      if (
        parsed.username === "" &&
        parsed.password === "" &&
        parsed.search === "" &&
        parsed.hash === ""
      ) {
        return match;
      }
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      return `${parsed.toString()}${suffix}`;
    } catch {
      // Not a parseable URL: still strip a userinfo/query tail conservatively.
      const withoutCredentials = candidate.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1");
      const withoutQuery = withoutCredentials.replace(/[?#].*$/, "");
      return `${withoutQuery}${suffix}`;
    }
  });
}

/** Redact URLs in an error message (or arbitrary thrown value) for display. */
export function redactedErrorMessage(error: unknown): string {
  return redactUrlCredentials(error instanceof Error ? error.message : String(error));
}

function hasUrlCredentials(value: unknown, seen: WeakSet<object>): boolean {
  if (typeof value === "string") return redactUrlCredentials(value) !== value;
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Error) {
    if (redactUrlCredentials(value.message) !== value.message) return true;
    if (value.stack !== undefined && redactUrlCredentials(value.stack) !== value.stack) return true;
    if ("cause" in value && hasUrlCredentials((value as { cause?: unknown }).cause, seen))
      return true;
    for (const key of Object.keys(value)) {
      if (hasUrlCredentials((value as unknown as Record<string, unknown>)[key], seen)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some((item) => hasUrlCredentials(item, seen));
  return Object.values(value as Record<string, unknown>).some((item) =>
    hasUrlCredentials(item, seen),
  );
}

function cloneSanitized<T>(value: T, seen: WeakMap<object, unknown>): T {
  if (typeof value === "string") return redactUrlCredentials(value) as T;
  if (value === null || typeof value !== "object") return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached as T;
  if (value instanceof Error) {
    const clone = Object.create(Object.getPrototypeOf(value)) as Error;
    seen.set(value, clone);
    Object.defineProperty(clone, "name", {
      value: value.name,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(clone, "message", {
      value: redactUrlCredentials(value.message),
      configurable: true,
      writable: true,
    });
    if (value.stack !== undefined) {
      Object.defineProperty(clone, "stack", {
        value: redactUrlCredentials(value.stack),
        configurable: true,
        writable: true,
      });
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === "name" || key === "message" || key === "stack") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      if ("value" in descriptor) {
        Object.defineProperty(clone, key, {
          ...descriptor,
          value: cloneSanitized(descriptor.value, seen),
        });
      } else {
        Object.defineProperty(clone, key, descriptor);
      }
    }
    return clone as T;
  }
  if (Array.isArray(value)) {
    const clone: unknown[] = [];
    seen.set(value, clone);
    for (const item of value) clone.push(cloneSanitized(item, seen));
    return clone as T;
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  // Leave runtime objects with internal state (Headers, AbortSignal, ...) alone:
  // they have no enumerable string fields to leak, and cloning them breaks them.
  if (prototype !== Object.prototype && prototype !== null) return value;
  const clone: Record<string, unknown> = {};
  seen.set(value, clone);
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    clone[key] = cloneSanitized(item, seen);
  }
  return clone as T;
}

/**
 * Return `error` with URLs stripped of credentials in its message, stack and
 * own fields (including Axios-style `config.url` and `response.config.url`).
 * The original value is returned untouched when it contains no credentialed
 * URL, so callers that compare errors by identity keep working.
 */
export function sanitizeSurfacedError<T>(error: T): T {
  if (!hasUrlCredentials(error, new WeakSet<object>())) return error;
  return cloneSanitized(error, new WeakMap<object, unknown>());
}

function causeOptions(cause: unknown): ErrorOptions | undefined {
  return cause === undefined ? undefined : { cause: sanitizeSurfacedError(cause) };
}

/**
 * Published location of the error catalog. Every serialized error builds its
 * absolute documentation link from this one constant, so moving the docs
 * changes only this line.
 */
export const GUARD_ERROR_DOCS_BASE_URL =
  "https://github.com/Stellar-Agent-Guard/stellar-agent-guard-sdk/blob/main/docs/errors.md";

/** GitHub-style heading anchor for an error class in `docs/errors.md`. */
export function guardErrorDocsAnchor(errorName: string): string {
  return errorName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s/g, "-");
}

/** Absolute documentation URL for an error class's catalog section. */
export function guardErrorDocsUrl(errorName: string): string {
  return `${GUARD_ERROR_DOCS_BASE_URL}#${guardErrorDocsAnchor(errorName)}`;
}

/** The JSON-serializable shape `toJSON()` returns for a guard error. */
export interface GuardErrorJSON {
  name: string;
  message: string;
  docsUrl: string;
  /**
   * Whether the error class is retryable, computed from `isRetryable()` at
   * serialization time. Describes the error class only; it does not prove the
   * operation is safe to retry.
   */
  retryable: boolean;
  [field: string]: unknown;
}

/**
 * Shared brand on every SDK error prototype.
 *
 * `Symbol.for` is global across realms and duplicated package copies, so
 * `isGuardError()` works where `instanceof GuardError` does not.
 */
const GUARD_ERROR_BRAND = Symbol.for("stellar-agent-guard.sdk.GuardError");

/** Mark an error class as an SDK error for {@link isGuardError}. Internal. */
export function brandGuardErrorClass(ctor: { prototype: object }): void {
  Object.defineProperty(ctor.prototype, GUARD_ERROR_BRAND, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

/**
 * True when `value` is an SDK error, checked by brand rather than prototype.
 *
 * Prefer this over `instanceof GuardError` when the error may cross a realm or
 * come from another copy of the package. It never throws, including for null,
 * primitives and hostile proxies, and it narrows to {@link GuardError}.
 */
export function isGuardError(value: unknown): value is GuardError {
  if (typeof value !== "object" || value === null) return false;
  try {
    return (value as Record<symbol, unknown>)[GUARD_ERROR_BRAND] === true;
  } catch {
    return false;
  }
}

let retryablePredicate: (error: unknown) => boolean = () => false;

/** Install the authoritative retryability classifier. Internal. */
export function registerRetryablePredicate(predicate: (error: unknown) => boolean): void {
  retryablePredicate = predicate;
}

/** Read the serialized retryable flag for an error. Internal. */
export function errorRetryableFlag(error: unknown): boolean {
  return retryablePredicate(error);
}

/**
 * Parse an HTTP `Retry-After` header to milliseconds relative to `nowMs`.
 *
 * Accepts numeric seconds (non-negative) or an HTTP date (clamped to zero for
 * a past date). An absent or malformed value returns `null`, meaning the delay
 * is unspecified; callers must not invent a wait from it.
 */
export function parseRetryAfterMs(header: unknown, nowMs: number): number | null {
  if (typeof header !== "string" && typeof header !== "number") return null;
  const text = String(header).trim();
  if (text.length === 0) return null;
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(text);
  if (Number.isFinite(at)) return Math.max(0, at - nowMs);
  return null;
}

/**
 * Fields that are never copied into a serialized error.
 *
 * Diagnostic events, raw events, XDR envelopes and signatures are large and
 * may contain signed material; a log line is not the place for them. The
 * check is applied at every depth, so a nested payload (for example
 * `BroadcastError.failure.resultXdr`) is filtered too.
 */
const UNSERIALIZABLE_ERROR_KEYS = new Set([
  "diagnosticEvents",
  "diagnosticEventsXdr",
  "rawEvent",
  "resultXdr",
  "envelopeXdr",
  "resultMetaXdr",
  "signatures",
  "signature",
  "authEntry",
  "rawArguments",
]);

const MAX_SERIALIZE_DEPTH = 3;
/** Nested cause levels serialized: 0, 1 and 2 (three causes deep). */
const MAX_CAUSE_DEPTH = 2;

/** True for an XDR/ScVal-like value, which must never be dumped into a log. */
function isXdrLike(value: object): boolean {
  return typeof (value as { toXDR?: unknown }).toXDR === "function";
}

/**
 * Convert one error field to a JSON-safe value.
 *
 * Bigints become decimal strings (`JSON.stringify` throws on a raw bigint),
 * nested errors and XDR values are summarized instead of serialized, and
 * anything past {@link MAX_SERIALIZE_DEPTH} is truncated so a hostile or deeply
 * nested value cannot expand a log line without bound.
 */
function serializeErrorField(value: unknown, depth: number): unknown {
  if (value === undefined || value === null) return value;
  const type = typeof value;
  if (type === "bigint") return (value as bigint).toString();
  if (type === "string") return redactUrlCredentials(value as string);
  if (type === "number" || type === "boolean") return value;
  if (type === "function" || type === "symbol") return undefined;
  if (value instanceof Error) return summarizeCause(value, 0);
  if (value instanceof Uint8Array) return "[binary omitted]";
  if (Array.isArray(value)) {
    if (depth >= MAX_SERIALIZE_DEPTH) return "[truncated]";
    return value
      .map((entry) => serializeErrorField(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value === "object") {
    if (isXdrLike(value)) return "[XDR omitted]";
    if (depth >= MAX_SERIALIZE_DEPTH) return "[truncated]";
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (UNSERIALIZABLE_ERROR_KEYS.has(key)) continue;
      const serialized = serializeErrorField(entry, depth + 1);
      if (serialized !== undefined) out[key] = serialized;
    }
    return out;
  }
  return String(value);
}

/**
 * Summarize a `cause` instead of stringifying it blindly.
 *
 * An error keeps its `name`/`message` (and a string/number `code`, when it has
 * one) but not its stack; a non-error object is reduced to its constructor name
 * so a request/response object never leaks into a log. Three cause levels are
 * kept; a repeated error in the chain becomes the marker `"[circular]"` and a
 * deeper cause is omitted.
 */
function summarizeCause(cause: unknown, depth: number, seen: Set<object> = new Set()): unknown {
  if (cause === undefined || cause === null) return cause;
  if (cause instanceof Error) {
    if (seen.has(cause)) return "[circular]";
    seen.add(cause);
    const summary: Record<string, unknown> = {
      name: cause.name,
      message: redactUrlCredentials(cause.message),
    };
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") summary.code = code;
    const nested = (cause as { cause?: unknown }).cause;
    if (depth < MAX_CAUSE_DEPTH && nested !== undefined) {
      summary.cause = summarizeCause(nested, depth + 1, seen);
    }
    return summary;
  }
  const type = typeof cause;
  if (type === "string" || type === "number" || type === "boolean") return cause;
  if (type === "bigint") return (cause as bigint).toString();
  if (type === "object") {
    const name = (cause as { constructor?: { name?: string } }).constructor?.name;
    return { type: name && name !== "Object" ? name : "Object" };
  }
  return String(cause);
}

/**
 * Build the JSON form of an error from its own enumerable fields.
 *
 * Shared by both error roots (`GuardError` and `InvalidInputError`), so every
 * subclass — including ones this file does not know about — serializes its
 * class-specific fields without a per-class method. `name` is included because
 * `Error.message` and `stack` are non-enumerable and would otherwise vanish; the
 * fields a subclass deliberately exposes (e.g. `stage`, `path`, `rule`,
 * `failures`, `reason`) are copied as-is, minus payloads that must not be
 * logged.
 */
export function guardErrorToJSON(error: Error): GuardErrorJSON {
  const json: GuardErrorJSON = {
    name: error.name,
    message: redactUrlCredentials(error.message),
    docsUrl: guardErrorDocsUrl(error.name),
    retryable: errorRetryableFlag(error),
  };
  for (const [key, value] of Object.entries(error)) {
    if (key === "name" || key === "message" || key === "cause") continue;
    if (UNSERIALIZABLE_ERROR_KEYS.has(key)) continue;
    const serialized = serializeErrorField(value, 0);
    if (serialized !== undefined) json[key] = serialized;
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined) json.cause = summarizeCause(cause, 0);
  return json;
}

/** Base class for every error deliberately produced by this SDK. */
export class GuardError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    const safeOptions =
      options?.cause === undefined
        ? options
        : { ...options, cause: sanitizeSurfacedError(options.cause) };
    super(redactUrlCredentials(message), safeOptions);
    this.name = new.target.name;
  }

  /**
   * JSON-safe representation for structured loggers.
   *
   * `JSON.stringify(error)` normally yields `{}` because `message` is not
   * enumerable. This returns `name`, `message`, every class-specific field and
   * a summarized `cause`, while excluding diagnostic events, XDR envelopes and
   * signatures. Unknown subclasses inherit it, so no logger needs to know each
   * class.
   */
  toJSON(): GuardErrorJSON {
    return guardErrorToJSON(this);
  }
}
brandGuardErrorClass(GuardError);

/**
 * Thrown by `assertAllowed` (or an adapter's pre-execution interceptor) when the guard
 * could not reach a decision (e.g. transport failure, simulation error, missing state).
 *
 * Distinct from `GuardBlockedError`: an action that is undetermined was never ruled on
 * by policy, but must fail closed so an agent is not given an unverified green light.
 */
export class GuardUndeterminedError extends GuardError {
  readonly stage: "preflight" | "submission";
  readonly detail: string;

  constructor(
    detailOrMessage: string,
    options: { stage?: "preflight" | "submission"; detail?: string; cause?: unknown } = {},
  ) {
    const message = detailOrMessage.startsWith("stellar-agent-guard could not determine")
      ? detailOrMessage
      : `stellar-agent-guard could not determine this action's status\n${detailOrMessage}`;
    super(message, causeOptions(options.cause));
    this.name = "GuardUndeterminedError";
    this.stage = options.stage ?? "preflight";
    this.detail = options.detail ?? detailOrMessage;
  }
}

/**
 * A caller-supplied value had the wrong shape or type.
 *
 * This is an `InputError` in the platform sense: it is thrown before the SDK
 * does any work with the value, so a caller can distinguish a programmer error
 * from a policy verdict or a transport failure. Extending `TypeError` keeps the
 * conventional `instanceof TypeError` check working for invalid inputs.
 */
export class InvalidInputError extends TypeError {
  /** The input field that failed validation. */
  readonly field: string;
  /** Stable rule identifier for the failed check. */
  readonly rule: string;
  /** Optional human-readable detail with the offending value. */
  readonly detail?: string | undefined;

  constructor(field: string, rule: string, detail?: string) {
    const safeDetail = detail === undefined ? undefined : redactUrlCredentials(detail);
    const message = safeDetail
      ? `Invalid input for '${field}': violates rule '${rule}' (${safeDetail})`
      : `Invalid input for '${field}': violates rule '${rule}'`;
    super(message);
    this.name = new.target.name;
    this.field = field;
    this.rule = rule;
    if (safeDetail !== undefined) {
      this.detail = safeDetail;
    }
  }

  /** JSON-safe representation; same contract as `GuardError.toJSON()`. */
  toJSON(): GuardErrorJSON {
    return guardErrorToJSON(this);
  }
}
brandGuardErrorClass(InvalidInputError);

/**
 * A fee ceiling violated the legacy bigint-only input contract.
 *
 * Fee ceilings describe a spend policy, not a signed delta: a negative value
 * would make every real quote appear over budget, and routing a `number`
 * through would hide the precision loss the SDK deliberately refuses. Valid
 * base-10 integer strings are normalized before this error can be thrown.
 * Rejected at the configuration boundary (constructor) and again before a
 * per-call override is used, so neither path can silently become a policy.
 */
export class InvalidFeeCeilingError extends InvalidInputError {
  /** The rejected value, kept for callers that report the bad input. */
  readonly value: unknown;

  constructor(field: string, value: unknown) {
    const received =
      typeof value === "bigint"
        ? `${value}n`
        : typeof value === "string"
          ? JSON.stringify(value)
          : String(value);
    super(field, "non_negative_bigint", `expected a non-negative bigint, got ${received}`);
    this.value = value;
  }
}

/** A simulation could not run, or ran without producing a contract verdict. */
export class SimulationError extends GuardError {
  readonly stage: "probe" | "simulate" | "preflight";
  readonly diagnosticEvents: unknown[];

  constructor(
    message: string,
    options: {
      stage: SimulationError["stage"];
      cause?: unknown;
      diagnosticEvents?: readonly unknown[];
    },
  ) {
    super(message, causeOptions(options.cause));
    this.stage = options.stage;
    this.diagnosticEvents = [...(options.diagnosticEvents ?? [])];
  }
}

/**
 * The RPC kept answering HTTP 429 (rate limited) after the bounded retry, so no
 * simulation ran (issue #40).
 *
 * Still fail-closed: it is the `error` of an `undetermined` pre-flight verdict
 * whose `cause` is `"rate_limited"`, never a refusal and never an approval. The
 * remedy is operational, not a policy change: lower `maxConcurrentSimulations`,
 * or raise the RPC's limit (self-hosted RPC).
 */
export class RateLimitedError extends SimulationError {
  /** Machine-readable discriminant; mirrors the verdict's `cause`. */
  readonly kind = "rate_limited" as const;
  /** The server's `Retry-After`, in milliseconds, when it sent one. */
  readonly retryAfterMs: number | null;
  /** Simulation attempts made, including the first. */
  readonly attempts: number;

  constructor(options: {
    stage: SimulationError["stage"];
    retryAfterMs: number | null;
    attempts: number;
    cause?: unknown;
  }) {
    super(
      `the RPC rate-limited the simulation (HTTP 429) on ${options.attempts} attempt(s)` +
        (options.retryAfterMs !== null ? `; Retry-After ${options.retryAfterMs}ms` : ""),
      { stage: options.stage, cause: options.cause },
    );
    this.retryAfterMs = options.retryAfterMs;
    this.attempts = options.attempts;
  }
}

/** A transaction could not be signed for submission. */
export class SigningError extends GuardError {
  /** Account/contract whose authorization could not be produced, when known. */
  readonly address: string | null;

  constructor(message: string, options: { address?: string | null; cause?: unknown } = {}) {
    super(message, causeOptions(options.cause));
    this.address = options.address ?? null;
  }
}

/**
 * An `AgentSigner.signDigest()` call exceeded its per-signer bound (issue #472).
 *
 * Extends `SigningError` so existing signing checks still match, but keeps its
 * own class so a remote-signer stall is distinguishable from a policy refusal,
 * a broken signer, or the generic `RpcTimeoutError` produced by `deadlineMs`.
 * Like `RpcTimeoutError`, the bound is local: it stops the SDK from waiting but
 * cannot cancel work already running inside the host's signer.
 */
export class SignerTimeoutError extends SigningError {
  /** Stable discriminant for callers that branch without `instanceof`. */
  readonly code = "signer_timeout" as const;
  /** The bound that fired, in milliseconds. */
  readonly timeoutMs: number;

  constructor(params: { timeoutMs: number; address?: string | null; cause?: unknown }) {
    super(`agent signer did not produce a signature within ${params.timeoutMs}ms`, {
      ...(params.address !== undefined ? { address: params.address } : {}),
      cause: params.cause,
    });
    this.name = "SignerTimeoutError";
    this.timeoutMs = params.timeoutMs;
  }
}

/**
 * A guard auth entry was close to its signature expiration and could not be
 * rebuilt and re-signed (issue #422).
 *
 * Distinct from a generic `SigningError` because the failure is specifically
 * about *extending* an entry that the pipeline had already accepted: the
 * caller's remedy is signer/network health, not the authorization contents,
 * and nothing was broadcast. `expirationLedger` is the entry's original
 * (near-expiry) ledger, `currentLedger` the ledger it was compared against and
 * `marginLedgers` the configured margin that triggered the refresh.
 */
export class AuthRefreshError extends SigningError {
  /** The signature expiration ledger carried by the entry that needed refreshing. */
  readonly expirationLedger: number | null;
  /** The ledger sequence the refresh check used as "now"; `null` when it could not be read. */
  readonly currentLedger: number | null;
  /** The configured margin, in ledgers, below which an entry is refreshed. */
  readonly marginLedgers: number;

  constructor(
    message: string,
    options: {
      address?: string | null;
      expirationLedger?: number | null;
      currentLedger: number | null;
      marginLedgers: number;
      cause?: unknown;
    },
  ) {
    super(message, {
      ...(options.address !== undefined ? { address: options.address } : {}),
      ...(options.cause !== undefined ? { cause: options.cause } : {}),
    });
    this.expirationLedger = options.expirationLedger ?? null;
    this.currentLedger = options.currentLedger;
    this.marginLedgers = options.marginLedgers;
  }
}

export interface BroadcastFailurePayload {
  resultXdr: string | null;
  resultCode: string | null;
  message: string;
  diagnosticEvents: unknown[];
}

export interface BroadcastFailureParams {
  attempts: number;
  lastFee: bigint;
  failure: BroadcastFailurePayload;
  detail?: string | undefined;
  /** Structured retry metadata; additive, and safe to log. */
  retry?: InvokeRetryMetadata | undefined;
}

/** Submission failed after assembly, or the RPC rejected the send request. */
export class BroadcastError extends GuardError {
  readonly kind = "error" as const;
  /** Present once the RPC has assigned a hash; absent for pre-send failures. */
  readonly transactionHash: string | null;
  readonly attempts?: number | undefined;
  readonly lastFee?: bigint | undefined;
  readonly failure?: BroadcastFailurePayload | undefined;
  readonly detail?: string | undefined;
  /** Structured retry metadata; present when a retry budget was involved. */
  readonly retry?: InvokeRetryMetadata | undefined;

  constructor(
    message: string,
    options?: {
      transactionHash?: string | null;
      cause?: unknown;
      retry?: InvokeRetryMetadata | undefined;
    },
  );
  constructor(params: BroadcastFailureParams);
  constructor(
    messageOrParams: string | BroadcastFailureParams,
    options: {
      transactionHash?: string | null;
      cause?: unknown;
      retry?: InvokeRetryMetadata | undefined;
    } = {},
  ) {
    if (typeof messageOrParams === "string") {
      super(messageOrParams, causeOptions(options.cause));
      this.name = "BroadcastError";
      this.transactionHash = options.transactionHash ?? null;
      this.attempts = undefined;
      this.lastFee = undefined;
      this.failure = undefined;
      this.detail = undefined;
      this.retry = options.retry;
    } else {
      const detail = messageOrParams.detail ?? messageOrParams.failure.message;
      super(
        `stellar-agent-guard broadcast failed: minimum fee not met after ${messageOrParams.attempts} attempt(s) (last fee: ${messageOrParams.lastFee} stroops)\n${detail}`,
      );
      this.name = "BroadcastError";
      this.transactionHash = null;
      this.attempts = messageOrParams.attempts;
      this.lastFee = messageOrParams.lastFee;
      this.failure = messageOrParams.failure;
      this.detail = detail;
      this.retry = messageOrParams.retry;
    }
  }

  get error(): BroadcastError {
    return this;
  }
}

/** A caller's `maxFeeCap` would be exceeded by the transaction `invoke()` is
 * about to broadcast.
 *
 * Raised as a fail-closed `error` outcome **before** `sendTransaction`, never as
 * a guard refusal: the guard approved the call and the network priced it, the
 * caller's own spend ceiling is what stopped it. The breakdown is carried as
 * exact stroop `bigint`s so an operator can see *which* half grew — a resource
 * fee spike versus a fee-bump retry's inclusion fee — without parsing text.
 */
export class FeeCapExceededError extends GuardError {
  /** Stable code for consumers that branch on the failure. */
  readonly code = "fee_cap_exceeded" as const;
  /** The ceiling supplied as `maxFeeCap`. */
  readonly maxFeeCap: bigint;
  /** Simulated resource fee, in stroops. */
  readonly resourceFeeStroops: bigint;
  /** Inclusion fee the attempt would have declared, in stroops. */
  readonly inclusionFeeStroops: bigint;
  /** `resourceFeeStroops + inclusionFeeStroops`, in stroops. */
  readonly totalFeeStroops: bigint;
  /** 0-based pipeline attempt whose price breached the cap. */
  readonly attempt: number;

  constructor(params: {
    maxFeeCap: bigint;
    resourceFeeStroops: bigint;
    inclusionFeeStroops: bigint;
    attempt: number;
  }) {
    const totalFeeStroops = params.resourceFeeStroops + params.inclusionFeeStroops;
    super(
      `fee cap exceeded: total ${totalFeeStroops} stroops ` +
        `(resource ${params.resourceFeeStroops} + inclusion ${params.inclusionFeeStroops}) ` +
        `exceeds maxFeeCap ${params.maxFeeCap} stroops; nothing was broadcast`,
    );
    this.maxFeeCap = params.maxFeeCap;
    this.resourceFeeStroops = params.resourceFeeStroops;
    this.inclusionFeeStroops = params.inclusionFeeStroops;
    this.totalFeeStroops = totalFeeStroops;
    this.attempt = params.attempt;
  }
}

/** A contract response did not match the API shape the SDK understands. */
export class ContractResponseError extends GuardError {
  /** The exact field of the contract response that did not match. */
  readonly field: string;
  /**
   * The pipeline stage that read the field, when the failure has one
   * (`"probe"`, `"simulate"`, `"preflight"`, `"assemble"`).
   *
   * Additive: a malformed value is reported with the same typed error
   * everywhere, and the stage says *where* the bad value was seen — the
   * distinction a caller needs to tell a bad simulation apart from a bad
   * policy payload.
   */
  readonly stage?: string | undefined;

  constructor(message: string, options: { field: string; stage?: string; cause?: unknown }) {
    super(message, causeOptions(options.cause));
    this.field = options.field;
    if (options.stage !== undefined) this.stage = options.stage;
  }
}

/** A policy ScVal did not match the deployed `PolicyConfig` wire shape. */
export class PolicyDecodeError extends GuardError {
  /** Dotted field path at which decoding failed. */
  readonly path: string;

  constructor(message: string, options: { path: string; cause?: unknown }) {
    super(message, causeOptions(options.cause));
    this.path = options.path;
  }
}

/**
/**
 * Stable identifiers for policy *encoding* failures.
 *
 * Deliberately separate from `POLICY_RULE_IDS` (SPEC §8 semantics): these rules
 * describe whether a draft can be represented as the contract's `PolicyConfig`
 * at all, not whether the resulting policy is sensible. A SPEC rule id would be
 * misleading for an integer that simply does not fit the wire type.
 */
export type PolicyEncodingRuleId =
  | "invalid_type"
  | "missing_field"
  | "invalid_address"
  | "invalid_symbol"
  | "integer_out_of_range";

/** One actionable, field-level reason a policy draft cannot be encoded. */
export interface PolicyEncodingFailure {
  /** Dotted path into the policy object, e.g. `protocols[1].fns[0]`. */
  path: string;
  /** Stable rule identifier for the failed encoding check. */
  rule: PolicyEncodingRuleId;
  /** Human-readable detail naming the offending value. */
  message: string;
}

/**
 * A policy draft could not be encoded as contract `ScVal` because one or more
 * fields violate the wire contract.
 *
 * The policy-editor counterpart to `PolicyDecodeError`: both report a dotted
 * `path`, so the same form can highlight a field whether the bad value came
 * from a draft before submission or from a policy read back off-chain. Every
 * failure is collected before the error is thrown, and no partial `ScVal` is
 * ever produced — `failures` is the complete list a form should render, while
 * `path`/`rule`/`field` describe the first one.
 *
 * This is invalid caller input (it is caught before any RPC or encoding work),
 * so it extends `InvalidInputError` and remains an `instanceof TypeError`.
 */
export class PolicyEncodeError extends InvalidInputError {
  /** Dotted path of the first failure; equal to `failures[0]?.path`. */
  readonly path: string;
  /** Every encoding failure found, in policy field order. */
  readonly failures: readonly PolicyEncodingFailure[];

  constructor(failures: readonly PolicyEncodingFailure[]) {
    const [first, ...rest] = failures;
    if (first === undefined) {
      throw new TypeError("PolicyEncodeError requires at least one failure");
    }
    super(
      first.path,
      first.rule,
      rest.length === 0 ? first.message : `${first.message} (and ${rest.length} more failure(s))`,
    );
    this.path = first.path;
    this.failures = Object.freeze(failures.map((failure) => Object.freeze({ ...failure })));
  }
}

/**
 * A policy file could not be read from disk (issue #105).
 *
 * Distinct from `PolicyDecodeError` on purpose: "the file is not there" is an
 * operational problem with a filesystem path, while "the bytes are not a
 * policy" is a content problem. `code` preserves the platform errno
 * (`ENOENT`, `EACCES`, `EISDIR`, ...) so a shell script can branch on the cause
 * without parsing a message.
 */
/**
 * Stable classification of a filesystem read failure (issue #673).
 *
 * `code` carries the raw runtime errno and differs between POSIX (`EACCES`) and
 * Windows (`ERROR_ACCESS_DENIED`); `reason` is the portable value to branch on.
 */
export type PolicyFileReadReason =
  | "not_found"
  | "permission_denied"
  | "is_directory"
  | "invalid_json"
  | "io_error";

/** Runtime errno codes (POSIX and Windows) mapped to a stable reason. */
const POLICY_FILE_READ_REASONS: Readonly<Record<string, PolicyFileReadReason>> = {
  ENOENT: "not_found",
  ENOTDIR: "not_found",
  ERROR_FILE_NOT_FOUND: "not_found",
  ERROR_PATH_NOT_FOUND: "not_found",
  EACCES: "permission_denied",
  EPERM: "permission_denied",
  ERROR_ACCESS_DENIED: "permission_denied",
  ERROR_PRIVILEGE_NOT_HELD: "permission_denied",
  EISDIR: "is_directory",
  ERROR_DIRECTORY: "is_directory",
  EJSONPARSE: "invalid_json",
};

/** Map an errno code, POSIX or Windows, to the stable reason; unknown codes are `io_error`. */
export function policyFileReadReason(code: string | null | undefined): PolicyFileReadReason {
  if (typeof code !== "string") return "io_error";
  return POLICY_FILE_READ_REASONS[code.toUpperCase()] ?? "io_error";
}

export class PolicyFileReadError extends GuardError {
  /** The path the caller asked to load. */
  readonly path: string;
  /** The Node errno code, when the runtime reported one. */
  readonly code: string | null;
  /**
   * Stable failure kind to branch on instead of matching OS message text:
   * `not_found`, `permission_denied`, `is_directory`, `invalid_json` or
   * `io_error`. Derived from `code` when not passed explicitly.
   */
  readonly reason: PolicyFileReadReason;

  constructor(
    message: string,
    options: {
      path: string;
      code?: string | null;
      reason?: PolicyFileReadReason;
      cause?: unknown;
    },
  ) {
    super(message, causeOptions(options.cause));
    this.path = options.path;
    this.code = options.code ?? null;
    this.reason = options.reason ?? policyFileReadReason(this.code);
  }
}

/**
 * A policy file is larger than the configured maximum byte size (issue #675).
 *
 * Extends {@link PolicyFileReadError} so existing catch-sites keep working,
 * with `code = "EFBIG"` so a script can branch without parsing the message.
 * `size` and `maxBytes` expose both numbers. The size check runs on the file
 * stat before any content is read, so a hostile or mistaken path cannot
 * exhaust memory at startup.
 */
export class PolicyFileTooLargeError extends PolicyFileReadError {
  /** The file's size in bytes when it was checked. */
  readonly size: number;
  /** The maximum byte size that was allowed. */
  readonly maxBytes: number;

  constructor(options: { path: string; size: number; maxBytes: number; cause?: unknown }) {
    super(
      `policy file '${options.path}' is ${options.size} bytes, exceeding the maximum of ` +
        `${options.maxBytes} bytes`,
      { path: options.path, code: "EFBIG", cause: options.cause },
    );
    this.size = options.size;
    this.maxBytes = options.maxBytes;
  }
}

/**
 * A policy file parsed as JSON but failed SPEC §8 policy validation (issue #105).
 *
 * Every failure is carried, not just the first one: a policy file is edited as
 * a whole, so reporting one violation per run would turn a form fix into a
 * guessing game. The validator's structured `path`/`rule`/`message` shape is
 * reused rather than flattened into a string.
 */
export class PolicyValidationError extends GuardError {
  /** The file that failed validation. */
  readonly path: string;
  /** Every policy failure, in the validator's order. */
  readonly failures: ReadonlyArray<import("./policy.ts").PolicyFailure>;

  constructor(
    message: string,
    options: {
      path: string;
      failures: ReadonlyArray<import("./policy.ts").PolicyFailure>;
      cause?: unknown;
    },
  ) {
    super(message, causeOptions(options.cause));
    this.path = options.path;
    this.failures = [...options.failures];
  }
}

/**
 * An adapter's call mapper could not produce a contract call.
 *
 * `toContractCall`/`toContractCalls` is application code: when it throws, or
 * returns something that is not a contract call, the adapter fails closed and
 * reports an `undetermined` halt rather than letting the action through. The
 * original failure is kept as `cause`, and `field` names the mapper to fix.
 */
export class AdapterMappingError extends GuardError {
  /** The mapper option that failed. */
  readonly field: "toContractCall" | "toContractCalls";

  constructor(
    message: string,
    options: { field: "toContractCall" | "toContractCalls"; cause?: unknown },
  ) {
    super(message, causeOptions(options.cause));
    this.field = options.field;
  }
}

/**
 * An adapter was constructed with misconfigured options.
 *
 * This is a programmer error, not a policy refusal: it is thrown at
 * construction time, before the adapter ever sees an agent action, so a code
 * bug in the integration fails fast instead of killing the first tool call of

 * production. The `field` names the offending option and `expected` describes
 * the shape it must have, so the fix is obvious without reading this SDK's
 * source.
 */
export class AdapterConfigError extends GuardError {
  /** Option key that was missing or had the wrong type. */
  readonly field: string;
  /** Human-readable description of the expected shape. */
  readonly expected: string;
  /** Adapter identifier, e.g. `"langchain"` or `"elizaos"`. */
  readonly adapter: string;

  constructor(
    message: string,
    options: { field: string; expected: string; adapter: string; cause?: unknown },
  ) {
    super(message, causeOptions(options.cause));
    this.field = options.field;
    this.expected = options.expected;
    this.adapter = options.adapter;
  }
}
