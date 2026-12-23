# ADR: Fail-Closed Defaults

- **Status:** Accepted
- **Scope:** `stellar-agent-guard-sdk` (all public entry points, adapters, and helpers)
- **Related:** [SDK Design Principles](design-principles.md#1-fail-closed-an-undetermined-verdict-halts), [Threat Model](threat-model.md), [Enforcement Scope](enforcement-scope.md)

## Context

The SDK sits between an autonomous agent and real funds protected by an on-chain
Soroban smart account (`__check_auth`). Throughout the README, API docs, and
[threat model](threat-model.md), the SDK commits to **failing closed**: whenever
the SDK cannot establish that an action is permitted, priced, or decoded cleanly,
it refuses to proceed rather than guessing or defaulting to allow.

This decision record collects in one place:

1. Every SDK path that chooses refusal or halt over action, and the exact
   decision it returns or throws.
2. Every documented exception where the SDK retries, caches, or passes through,
   and why each exception preserves the fail-closed posture.
3. The unit tests that pin each path against regressions.

## Decision

**Default to refusal, never to permission, and never flatten an unknown failure
into a policy block.**

Three rules govern every path below:

1. **Unknown is not allowed.** A transport outage, timeout, malformed RPC
   payload, missing fee, or unexpected exception yields `undetermined` (or
   `kind: "error"` on the submission pipeline), never `admissible` or `allowed`.
2. **Unknown is distinct from blocked.** Only a contract-emitted
   `event_auth_checked / blocked / <reason>` (or staged rolling-window overflow
   in `checkBatch()`) produces `blocked`. Adapters still halt on both, so an
   agent cannot proceed either way while operators can tell an infrastructure
   failure apart from a policy refusal.
3. **Every exception is explicit, bounded, and backed by on-chain `__check_auth`.**
   No default-allow branch exists without a maintainer decision recorded under
   `tier:maintainer-decision` ([Design Principles §1](design-principles.md#1-fail-closed-an-undetermined-verdict-halts)).

## Paths that fail closed

| Area | Trigger / failure condition | Fail-closed decision | Verifying tests |
| --- | --- | --- | --- |
| Pre-flight check (`PreFlightInterceptor.check`) | Simulation error without guard block event, RPC/transport failure, invalid/missing/negative `minResourceFee`, or unexpected non-`InvalidInputError` throw | Returns `{ allowed: false, kind: "undetermined", detail, error }`; never `admissible` | [`tests/unit/preflight.test.ts`](../tests/unit/preflight.test.ts), [`tests/unit/invoke-dry-run.test.ts`](../tests/unit/invoke-dry-run.test.ts) |
| Throw-on-refusal helpers (`assertAllowed`, `assertBatchAllowed`) | `blocked`, `undetermined`, or transport error from `check()` / `checkBatch()` | Throws `GuardBlockedError` on `blocked` and `GuardUndeterminedError` on `undetermined`/transport failure; never resolves | [`tests/unit/preflight.test.ts`](../tests/unit/preflight.test.ts) |
| Pre-flight batch staging (`PreFlightInterceptor.checkBatch`) | Any call `blocked`/`undetermined`, failed or malformed `Policy`/`Window` read for a positive transfer, or batch `deadlineMs`/`signal` expiry | Batch returns `admissible: false` (`kind: "blocked"` or `"undetermined"`); unread state is never treated as `0n`; remaining calls after deadline are marked `undetermined` | [`tests/unit/preflight.test.ts`](../tests/unit/preflight.test.ts) |
| Pre-flight cache (`PreFlightInterceptor`) | `undetermined` verdict, unreadable `policyRevision`, failed `getLatestLedger`, or bound expiry during lookup | Never caches `undetermined`; refuses cached reuse without a fresh ledger marker; fired bound returns `undetermined` immediately | [`tests/unit/preflight.test.ts`](../tests/unit/preflight.test.ts) |
| RPC bounds & deadlines (`withRpcAbort`, `invoke`, `check`, admin submit helpers) | Default 30s `timeoutMs`, overall `deadlineMs` expiry (even after simulation approval), or caller `AbortSignal` | Short-circuits before RPC when pre-aborted; returns `error` (`invoke`) or `undetermined` (`check` / `dryRun`) carrying `RpcTimeoutError`; never broadcasts past deadline | [`tests/unit/invoke.test.ts`](../tests/unit/invoke.test.ts), [`tests/unit/invoke-deadline-stages.test.ts`](../tests/unit/invoke-deadline-stages.test.ts), [`tests/unit/preflight.test.ts`](../tests/unit/preflight.test.ts), [`tests/unit/admin.test.ts`](../tests/unit/admin.test.ts) |
| Invocation signing & fee caps (`invoke`, `enforceCall`) | Unsupported credential type, missing signer, malformed `result.auth`, `signerTimeoutMs` expiry (`SignerTimeoutError`), or total/bumped fee exceeding `maxFeeStroops` / `feeBump.maxInclusionFee` | Returns `kind: "error"` before assembly/broadcast; never retries signer timeouts or fee-cap breaches | [`tests/unit/invoke.test.ts`](../tests/unit/invoke.test.ts), [`tests/unit/tx.test.ts`](../tests/unit/tx.test.ts) |
| Broadcast & polling (`invoke`, `submitAndPoll`) | Ambiguous broadcast response with no transaction hash; unconfirmed transaction after polling budget; post-inclusion guard block | Missing hash throws/surfaces `BroadcastError` (`kind: "error"`); unconfirmed returns `kind: "pending"` (never `allowed`, never auto-rebroadcast); post-inclusion refusal returns `kind: "blocked"` with `charged: true` | [`tests/unit/invoke.test.ts`](../tests/unit/invoke.test.ts), [`tests/unit/invoke-dry-run.test.ts`](../tests/unit/invoke-dry-run.test.ts), [`tests/unit/tx.test.ts`](../tests/unit/tx.test.ts) |
| Dry run (`invoke({ dryRun: true })`) | Guard block, simulation error, invalid `minResourceFee`, or deadline/abort | Never enters assembly or `sendTransaction`; invalid fee degrades `admissible` to `verdict: "undetermined"` (`admissible: false`) | [`tests/unit/invoke-dry-run.test.ts`](../tests/unit/invoke-dry-run.test.ts) |
| Sequential multi-call (`invokeMany`) | First `blocked` outcome, expired `deadlineMs`, or aborted `signal` | Stops by default (`stopOnBlocked: true`) and marks all later calls `status: "skipped"` without executing them | [`tests/unit/invoke-many.test.ts`](../tests/unit/invoke-many.test.ts) |
| Framework adapters (LangChain, ElizaOS, MCP, Vercel AI) | `blocked` verdict, `undetermined` verdict, mapper throw/malformed call (`AdapterMappingError`), or any non-admissible entry in a batch | Halts before the tool/action handler runs (error `ToolMessage`, `false`, `isError: true`, or thrown `GuardBlockedError` / `GuardUndeterminedError`) | [`tests/unit/adapter-conformance.test.ts`](../tests/unit/adapter-conformance.test.ts), [`tests/unit/adapters.test.ts`](../tests/unit/adapters.test.ts), [`tests/unit/vercelai-adapter.test.ts`](../tests/unit/vercelai-adapter.test.ts) |
| Cost pre-checking (`CostPreChecker`) | Missing, negative, or non-integer simulation resource fee or failed simulation | Fails closed with `ContractResponseError` / non-admissible result instead of substituting `0n` | [`tests/unit/cost.test.ts`](../tests/unit/cost.test.ts), [`tests/unit/invoke-dry-run.test.ts`](../tests/unit/invoke-dry-run.test.ts) |
| Policy defaults, encoding & decoding (`src/policy.ts`, `src/policy-schema.ts`) | `DEFAULT_GUARD_POLICY`, invalid draft in `policyToScVal()`, or unknown/malformed `CheckResult` in `decodeCheckResult()` | Default policy starts with zero caps and empty allowlists (`allow_any_recipient: false`); invalid drafts throw `PolicyValidationError`; unknown tags or reasons throw typed decode errors instead of returning `Allowed` | [`tests/unit/default-policy.test.ts`](../tests/unit/default-policy.test.ts), [`tests/unit/policy.test.ts`](../tests/unit/policy.test.ts), [`tests/unit/decode-policy-fuzz.test.ts`](../tests/unit/decode-policy-fuzz.test.ts), [`tests/unit/policy-schema.test.ts`](../tests/unit/policy-schema.test.ts) |
| Event decoding & telemetry (`src/events.ts`, `src/telemetry.ts`) | Unknown event topic or malformed XDR event payload | `interpret()` returns `null` (never guesses); listener isolates and counts malformed events (`onMalformed`) without delivering them | [`tests/unit/events.test.ts`](../tests/unit/events.test.ts), [`tests/unit/telemetry.test.ts`](../tests/unit/telemetry.test.ts), [`tests/unit/telemetry-watch.test.ts`](../tests/unit/telemetry-watch.test.ts) |
| Signature & WASM verification (`verifyAgentSignature`, `verifyGuardWasm`) | Any signature/digest mismatch, invalid key length, or WASM SHA-256 mismatch | Returns `false` / fails verification; never accepts truncated or altered payloads | [`tests/unit/tx.test.ts`](../tests/unit/tx.test.ts), [`tests/unit/wasm.test.ts`](../tests/unit/wasm.test.ts) |
| Admin confirmation & heartbeat (`waitForAdminOp`, `waitForTransaction`, `Heartbeat`) | Unbranded/hashless outcome, confirmation timeout/abort, RPC error, unrecognized tx status, or non-`allowed` heartbeat outcome | Rejects unbranded outcomes with `InvalidInputError`; reports timeout/abort as `pending` and RPC/unknown status as `undetermined` (never `confirmed`, never rebroadcasts); heartbeat does not advance `lastBeatAt` | [`tests/unit/admin.test.ts`](../tests/unit/admin.test.ts), [`tests/unit/wait-for-transaction.test.ts`](../tests/unit/wait-for-transaction.test.ts), [`tests/unit/heartbeat.test.ts`](../tests/unit/heartbeat.test.ts) |

## Documented exceptions and why they are safe

Each path below either retries, caches, opts out of a local bound, or skips
refusal by design. Every exception is narrowly scoped and cannot turn a policy
refusal into an authorized on-chain action.

| Exception | Scope & default | Why it is safe | Verifying tests |
| --- | --- | --- | --- |
| Bounded retries on non-policy broadcast rejections (`invoke`) | Enabled by default with bounded attempts (`retry.maxAttempts: 3`, `feeBump.maxAttempts: 3`, optional `maxRetries`) for `stale_ledger_resource_limit`, `sequence_number_collision`, and `min_fee` only | A rejected transaction commits zero state changes on-chain. Every retry restarts the full `probe -> sign -> enforce -> submit` pipeline against fresh ledger state, so `__check_auth` re-runs on every attempt. Guard `Auth` refusals, `SignerTimeoutError`, and `FeeCapExceededError` are never retried; fee bumps respect `feeBump.maxInclusionFee` and `maxFeeStroops`. | [`tests/unit/invoke.test.ts`](../tests/unit/invoke.test.ts), [`tests/unit/invoke-onretry.test.ts`](../tests/unit/invoke-onretry.test.ts), [`tests/unit/tx.test.ts`](../tests/unit/tx.test.ts) |
| Single bounded retry on HTTP 429 (`PreFlightInterceptor`) | Enabled by default; at most 1 retry after capped backoff (`rateLimit.maxBackoffMs`, default 5,000 ms) | Pre-flight simulation is read-only and never broadcasts. The retry consumes the caller's `signal`/`timeoutMs` bound, and a second 429 fails closed as `undetermined` (`cause: "rate_limited"`). | [`tests/unit/preflight.test.ts`](../tests/unit/preflight.test.ts) |
| Opt-in verdict cache & in-flight coalescing (`PreFlightInterceptor`) | Cache is **off by default** (`cache` option); coalescing is on by default (`coalesceInFlight: true`) only for concurrent identical checks without `onStep` | The cache stores only definitive `admissible`/`blocked` verdicts (never `undetermined`), keys on config + call + policy revision + ledger, caps TTL at one ledger close (5s), attaches provenance (`cached`, `observedLedger`, `ageMs`), supports `forceFresh: true`, and is backstopped by on-chain `__check_auth` on broadcast. Coalescing retains nothing after settlement and enforces each caller's own `signal`/`timeoutMs`. | [`tests/unit/preflight.test.ts`](../tests/unit/preflight.test.ts) |
| Explicit local-bound opt-outs (`timeoutMs: 0`, `signerTimeoutMs: 0`, `authRefreshMarginLedgers: 0`) | Opt-in (`timeoutMs` defaults to 30s; `authRefreshMarginLedgers` defaults to 5 ledgers; `signerTimeoutMs` defaults to unbounded) | Disabling a per-call timeout never converts an error into an approval and never disables an active `deadlineMs` or `AbortSignal`. Disabling auth refresh can only let an expiring signature fail on-chain (fail-closed), never bypass `__check_auth`. | [`tests/unit/invoke.test.ts`](../tests/unit/invoke.test.ts), [`tests/unit/invoke-deadline-stages.test.ts`](../tests/unit/invoke-deadline-stages.test.ts), [`tests/unit/preflight.test.ts`](../tests/unit/preflight.test.ts) |
| Non-fund-moving adapter pass-through (`toContractCall` → `null` / `toContractCalls` → `[]` or `null`) | Opt-in per tool via the caller's mapper | Represents an explicit application declaration that a tool makes no guarded contract call (whereas throwing or returning a malformed call fails closed as `undetermined`). Any unexpected guarded call still hits on-chain `__check_auth`. | [`tests/unit/adapter-conformance.test.ts`](../tests/unit/adapter-conformance.test.ts), [`tests/unit/adapters.test.ts`](../tests/unit/adapters.test.ts) |
| Advisory observer hook isolation (`onStep`, `onRetry`, `onQueue`, `onSubmitted`, `onVerdict`, adapter hooks, `logger`) | Always active when a hook or logger is supplied | Observer hooks receive frozen/copied payloads and their synchronous throws or rejected promises are swallowed rather than failing the call. Isolation preserves the guard's actual verdict: a broken webhook or log sink can neither turn a refusal into permission nor alter an already-decided outcome. | [`tests/unit/invoke.test.ts`](../tests/unit/invoke.test.ts), [`tests/unit/adapters.test.ts`](../tests/unit/adapters.test.ts), [`tests/unit/adapter-conformance.test.ts`](../tests/unit/adapter-conformance.test.ts), [`tests/unit/logger.test.ts`](../tests/unit/logger.test.ts) |
| Read-only on-chain validator fallback (`previewSetPolicy`) | Active only in `previewSetPolicy()` when `validate_policy` is absent or unreachable | `previewSetPolicy()` never signs or broadcasts; SDK-side `validateGuardPolicy()` and `validatePolicyForEncoding()` remain authoritative for the preview, and `submitSetPolicy()` still enforces on-chain validation on submission. | [`tests/unit/admin.test.ts`](../tests/unit/admin.test.ts) |
| Opt-in continuation after block (`invokeMany({ stopOnBlocked: false })`) | Opt-in (`stopOnBlocked` defaults to `true`) | Each subsequent call in the sequence still goes through the full fail-closed `invoke()` pipeline and on-chain `__check_auth` independently; the blocked call itself is never broadcast. | [`tests/unit/invoke-many.test.ts`](../tests/unit/invoke-many.test.ts) |

## Consequences

- Any new API surface that handles RPC responses, fees, policy data, or adapter
  control flow must define its fail-closed outcome (`undetermined` or typed
  `error`) and add a unit test pinning it.
- Adding a new exception requires updating this record and following the
  maintainer-decision exception path in
  [Design Principles §1](design-principles.md#1-fail-closed-an-undetermined-verdict-halts).
