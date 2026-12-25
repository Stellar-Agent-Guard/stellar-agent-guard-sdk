# Threat Model — SDK Layer

Contract-side threats are modeled in Contracts SPEC §10. This document covers the
SDK's own surface: pre-flight policy enforcement, verdict integrity, and the
trust chain between the agent, the SDK, and the guard contract.

Audit lens: every threat row names the asset, the threat, the SDK mitigation,
the residual risk, the on-chain backstop, and the evidence supporting the
mitigation (or documenting its limits).

The per-adapter fail-closed behaviour for allowed, blocked, undetermined, mapping
error and timeout verdicts — including whether the tool body runs and what the
model sees — is tabulated in the [framework adapters fail-closed table](./api/framework-adapters.md#fail-closed-behaviour-by-verdict).

Where each of those inputs actually enters or leaves the SDK — signer callbacks,
auth digests, RPC data, telemetry, logs, and adapters — is mapped separately in
the [attack-surface inventory](./attack-surface.md). That document is an
inventory of boundaries, not a second threat model: the threats stay here.
The full inventory of fail-closed paths, documented exceptions, and verifying
tests is maintained in [ADR: Fail-Closed Defaults](./adr-fail-closed.md).

---

## Trust chain

What a malicious RPC can do:

1. **Pre-flight lies are possible.** The SDK relays RPC-simulated results into
   `PreFlightInterceptor.check()` (call `preFlightCheck` in `src/preflight.ts`);
   an RPC that fabricates an `admissible` simulation is the only thing that can
   turn a `blocked` policy into `admissible`. The pre-flight verdict is a
   *prediction* of the chain's decision, not the decision itself.

2. **Pre-flight lies cannot forge the agent's signature or pass `__check_auth`.**
   The same chain that would grant the call also runs the enforced
   simulation (`enforcedCall` in `src/invoke.ts`); it re-verifies the agent's
   `SorobanAuthorizationEntry` against the registered key via
   `verifyAgentSignature` (`src/tx.ts`) and the guard's own `event_auth_checked
   / allowed` event. Whatever the pre-flight predicted, the contract's
   enforcement is the backstop: the broadcast path carries the signed authority
   the agent actually produced.

What a malicious RPC **cannot** do through the SDK:

- Forge the agent signature (only the agent key can produce a valid
  `BytesN<64>` signature over the 32-byte auth digest, and the host re-checks
  it).
- Pass `__check_auth` (the contract's enforcement runs regardless of the
  pre-flight result; a block there is the SDK's *blocked* outcome, not
  `undetermined`).
- Forge the guard's own decision event (`event_auth_checked/blocked/<reason>`
  is signed by the contract; `src/events.ts` decodes it from diagnostics).

The trust chain, in one line: RPC simulates → SDK reports pre-flight verdict →
guard `__check_auth` enforces on broadcast. Pre-flight shortcuts the network by
returning before broadcast; it does not remove the on-chain check.

---

## Threat table

| Asset | Threat | SDK mitigation | Residual risk | On-chain backstop | Evidence |
|---|---|---|---|---|---|
| Funds (SAC) | **Verdict inversion / fail-open regression** — code drifts so `admissible` papers over a `blocked` policy | Fail-closed defaults everywhere: `check()` yields `undetermined` (not `admissible`) on simulation failure, missing/invalid fee, or invalid input; no branch ever returns `admissible` from an error or `blocked` path | A single mislabeled branch could admit a refused call pre-broadcast (free, caught at enforcement) | `enforceCall` → `__check_auth` re-evaluates each broadcast; a block at enforcement is a real chain refusal | **Automated:** [invoke dry-run tests](../tests/unit/invoke-dry-run.test.ts) (invalid fees and technical failures), [pre-flight tests](../tests/unit/preflight.test.ts) (blocked verdict stays blocked), [transaction tests](../tests/unit/tx.test.ts) (guard block not retryable). **Live suite:** [enforcement tests](../tests/integration/enforcement.test.ts) (cap and allowlist refusals; pre-flight/enforcement parity). |
| Funds | **Stale cache verdict** — cached `admissible` outlives a changed policy | Cache keyed on policy revision + ledger seq; expires on ledger advance, TTL, or explicit `invalidate()`; a revision read failure bypasses the cache; optional `maxEntries` bounds cardinality with deterministic LRU eviction that only removes entries | A stale-verdict read of a policy change between TTLs is possible | – | **Automated:** [pre-flight cache tests](../tests/unit/preflight.test.ts) (ledger advancement, policy revision change, revision-read failure, TTL expiry, explicit invalidation and eviction pressure). |
| Funds | **Compromised agent runtime bypasses middleware entirely** — SDK is advisory at runtime; enforcement lives on-chain | `PreFlightInterceptor` is **zero-broadcast**: it refuses *before* broadcast (no hash, no state move) so skipping it only wastes the agent run; the guard account itself enforces `__check_auth` at broadcast for every authorized call | A malicious runtime that never calls the SDK at all can still act; the SDK cannot enforce against itself | On-chain `__check_auth` is the last predicate on every broadcast | **Automated:** [invoke tests](../tests/unit/invoke.test.ts) (initial policy block never broadcasts). **Live suite:** [interceptor tests](../tests/integration/interceptor.test.ts) (zero-broadcast admissible check), [enforcement tests](../tests/integration/enforcement.test.ts) (contract refusal and allowed transfer). **SDK limitation:** bypassing the SDK cannot be prevented by SDK code; these checks exercise the SDK and contract boundary, not a compromised runtime. |
| Liveness | **Malicious RPC feeds fake simulation results** — RPC simulates an `admissible` that the contract would deny | `invoke()` runs an **enforced simulation** (`enforcedCall` in `src/invoke.ts`) with the real signed auth entries; the contract's `event_auth_checked` is the emitted, contract-signed verdict | RPC could simulate an `admissible` that the contract also approves (no fix needed); a fabricated *positive* simulation still gets re-checked by `__check_auth` at broadcast | Contract `event_auth_checked` + `__check_auth` is authoritative | **Automated:** [invoke tests](../tests/unit/invoke.test.ts) (initial and re-simulation policy blocks stop broadcast), [dry-run tests](../tests/unit/invoke-dry-run.test.ts) (post-inclusion guard refusal stays blocked), [event tests](../tests/unit/events.test.ts) (blocked-event reason decoding). **Live suite:** [enforcement tests](../tests/integration/enforcement.test.ts) (pre-flight/enforcement parity). **SDK limitation:** neither unit mocks nor the live suite establish RPC honesty; final chain enforcement remains the authority. |
| Trust (agent identity) | **Malicious RPC / host feeds fake agent signatures** — RPC returns an auth entry attributed to a different key | `verifyAgentSignature` (`src/tx.ts`) verifies the 32-byte digest with Ed25519; only the registered agent key can satisfy it, and the host validates the same digest on broadcast | A compromised RPC can present a *valid* signature for a key the operator actually owns; nothing stops that operator's own reported key from being the attacker's subkey | Contract `event_auth_checked` + `Signature` type from `BytesN<64>` | **Automated:** [transaction signature tests](../tests/unit/tx.test.ts) (exact digest/signature pair, wrong key, mutated digest, malformed signatures). **SDK limitation:** local signature verification does not prove the operator registered the intended key or that RPC data is truthful. |
| Supply chain | **Single dependency** (`@stellar/stellar-sdk`) — a supply-chain compromise of the SDK itself or its sole dep breaks the guard | The SDK is a deliberately thin adapter layer with no network, no secrets, and no console/telemetry to a third party; the lockfile and published verification (`verifyGuardWasm` in `src/wasm.ts`) constrain what runs | A supply-chain takeover of the sole dep is not mitigated by this SDK layer — out of scope, tracked elsewhere | Contracts repo + on-chain WASM hash (`GUARD_WASM_HASH`) catch a changed bytecode | **Automated:** [WASM tests](../tests/unit/wasm.test.ts) (hash match/mismatch and expected pin). **Manual:** compare independently obtained contract artifact bytes and trusted hash; the real-artifact test in the same file requires `GUARD_WASM_FIXTURE`. **SDK limitation:** pin comparison cannot protect against a compromised SDK, dependency, or trust anchor. |

---

## Verification (tests)

The Evidence column is the threat-to-test traceability table. **Automated**
references are ordinary offline unit tests executed by `npm test`. **Live suite**
references name separately executed testnet scenarios; the
[recorded integration evidence](../tests/fixtures/integration-evidence.md)
describes prior runs and limitations. They are not evidence that a new live run
was performed for this change. **Manual** names a verification procedure, not an
assertion that a review was performed. **SDK limitation** identifies what no SDK
test can establish; the adjacent evidence covers the narrower mitigation.

Run `node scripts/check-threat-traceability.ts` after changing the threat table.
The required CI job checks that the table has a recognized structure, every row
has an evidence entry, and automated/live entries cite existing files from their
respective suites. This is a documentation-coverage gate, not a proof of
mitigation effectiveness: reviewers must inspect the linked tests and confirm
the claim and its limits match the assertions.

## Diagnostics and redaction

SDK diagnostics are not a safe-to-forward copy of an application request. The
default logger is silent, and an injected logger receives a copied metadata
object with sensitive-looking fields removed. The redaction is logger-only: it
does not mutate errors, adapter callbacks, or telemetry records.

| Surface | May contain application data | Safe default | Redaction point |
|---|---|---|---|
| `GuardError` fields | `SimulationError.diagnosticEvents`, `BroadcastError.failure.resultXdr` and diagnostic events, plus the original `cause` | Keep local; forward only the error class, `stage`, `path`, and a reviewed message | Error boundary in the integrator |
| Adapter `onDecision` / framework requests | Tool names, caller arguments, and framework request objects | Do not serialize the request without an application-specific allowlist | The callback supplied by the integrator |
| Adapter `onBlocked` | `call`, including Soroban arguments | Forward only `adapter`, `kind`, `reason`, and `explanation` unless the destination is trusted | The `onBlocked` sink |
| Telemetry with `includeRaw: false` (default) | Decoded event data only | Suitable for normal event handling, subject to the contract data policy | `diagnosticsToEvents` / listener decode |
| Telemetry with `includeRaw: true` | RPC/XDR source payloads, including raw diagnostic event data | Debugging only; keep short-lived and redact before incident sharing | The consumer's telemetry export |
| Injected logger metadata | SDK status fields and counters | Safe by default; private/secret/signer/signature/raw/diagnostic/payload/argument/password/passphrase/credential/authorization/token/API-key/access-key/seed/mnemonic fields are omitted at any depth and in any casing, including inside `Error` causes and arrays; URL credentials in messages and metadata are stripped while host and path remain | `resolveLogger` / `redactLogMeta` / `redactUrlCredentials` |

The SDK never logs private keys or signer output. It also does not place caller
arguments, raw RPC payloads or credentialed RPC URLs in its own logger metadata
or error messages: `tests/unit/transport.test.ts` proves a marker token in a
URL's userinfo or query string is absent from every surfaced message, JSON
error field and logger field across connection, timeout and HTTP failure paths,
while the host and path stay visible for diagnosis. `tests/unit/logger.test.ts`
pins the sensitive-key policy at any depth and casing, `Error` cause traversal,
cyclic metadata and non-mutation; `includeRaw` tests pin that an explicitly
requested public payload remains available to its caller.

---

## README link

This document now describes what pre-flight does and cannot stop. Link from the
README's "What it does" block (pre-flight handles interception only) under a
new "Trust & limitations" paragraph, and point auditors at `docs/threat-model.md`.
