# Error catalog

Branch on the error class and its stable fields (`code`, `rule`, `kind`, `path`,
`reason`, `stage`), never on message text. Most operational errors extend
`GuardError`; invalid caller input is the deliberate `TypeError` exception.

**Retryable** in this catalog means exactly what
`isRetryableHeartbeatFailure()` returns for that class: `Yes` only for
`BroadcastError`, `RpcTimeoutError`, `SimulationError` and its
`RateLimitedError` subclass. **Fail-closed** says what the SDK does with the
action when the error is produced: `Yes` means no unverified approval is
returned; `N/A` means the error is rejected before any verdict or submission is
possible; `Ambiguous` means a transaction may already be on the network and the
caller must check before retrying.

## Logging an error

`JSON.stringify(error)` normally prints `{}` because `Error.message` is not
enumerable. Every error exported by the SDK (and `HeartbeatIntervalError` /
`InvokeRetryError` outside the `GuardError` root) implements `toJSON()`, so a
structured logger needs no custom replacer:

```ts no-check: fragment expects error from the surrounding example
JSON.stringify(error);
// {"name":"PolicyValidationError","message":"…","docsUrl":"https://github.com/Stellar-Agent-Guard/stellar-agent-guard-sdk/blob/main/docs/errors.md#policyvalidationerror","path":"p.json","failures":[…]}
```

The result carries `name`, `message`, `retryable`, every class-specific field
and a summarized `cause` (`{ name, message, code? }` for an `Error`, `{ type }`
for a non-error object — never a full request object or stack). Bigints become
decimal strings so `JSON.stringify` cannot throw. Diagnostic events, XDR
envelopes, signatures and raw payloads are omitted at every depth, including
nested fields such as `BroadcastError.failure.resultXdr`. Up to three nested
cause levels are kept; a cyclic cause becomes the marker `"[circular]"` instead
of recursing, and a non-Error cause such as a string stays a string.

`retryable` is a boolean computed from `isRetryable()` at serialization time,
so a queue consumer can read it without importing the SDK. It describes the
error class only — it does not prove the operation is safe to retry (a
`BroadcastError` may already be on the network). Use `isRetryable(error)` on a
live error as the authoritative check.

For blocked verdicts, see the [reason messages](../README.md#reason-messages-issue-96)
and [troubleshooting](troubleshooting.md#error-classes). For policy rule IDs,
see the [policy rules table](api/policy-schema.md#schema-enforced-vs-code-enforced-rules);
for policy field paths, see [policy JSON error paths](api/policy-json.md#error-paths).

## Checking an error with `isGuardError()`

`isGuardError(value)` returns true for every exported SDK error class and false
for lookalike plain objects. It checks a shared `Symbol.for` brand on the SDK
error prototypes, so it also works across duplicated package copies and realms
where `value instanceof GuardError` fails. It never throws for `null`,
primitives or proxies, and it narrows the value to `GuardError`.

Prefer `isGuardError(value)` over `value instanceof GuardError` when an error
may come from another copy of the package, another realm (worker, vm, iframe),
or a value passed in as `unknown`. Keep `instanceof` when both sides are known
to use the same module instance and you want the concrete subclass check.

## Which error should I catch?

- **Invalid argument or option?** `InvalidInputError`, `InvalidFeeCeilingError`,
  `PolicyEncodeError`, `AdapterConfigError`, `HeartbeatIntervalError`. Fix the
  caller; do not retry unchanged.
- **Policy file problem?** `PolicyFileReadError` (filesystem), then
  `PolicyValidationError` (SPEC rule failures), then `PolicyDecodeError`
  (wire-shape failures). The `path`/`code`/`reason`/`failures` fields distinguish them.
- **Guard refused the call?** `GuardBlockedError`. Read `reason` and use
  `explainReason(reason)`; this is a decision, not a transport failure.
- **Guard could not decide?** `GuardUndeterminedError` (aliased as
  `PreFlightUndeterminedError`) or `SimulationError` / `RateLimitedError` /
  `RpcTimeoutError`. Fail closed; retry only the classes marked `Yes` above.
- **Signature, submission or fee problem?** `SigningError`, `BroadcastError`,
  `InvokeRetryError`, `FeeCapExceededError`. Inspect `address`,
  `transactionHash`, `retry` and the fee fields before deciding whether to retry.
- **Heartbeat problem?** `HeartbeatBlockedError`, `HeartbeatDryRunError`,
  `HeartbeatIntervalError`, `HeartbeatStateStoreError`. These are reported
  through the heartbeat callback or warning channel.
- **Adapter or telemetry setup problem?** `AdapterMappingError`,
  `AdapterConfigError`, `ConcurrentTelemetryStreamError`.

## Broadcast failure result codes

A failed broadcast carries a transaction result code and, for a contract
failure, an operation code in `BroadcastError.failure.resultCode` (for example
`result=txInsufficientFee` or `invokeHostFunctionResult=trap`). The SDK checks
the failure in this order: a guard refusal in the diagnostic events, then
minimum fee, then stale-ledger resource limit, then sequence number. Use the
predicates below to get the same classification in your own code.

The code-level API is `isRetryable(error)` and `isFailClosed(error)` (exported
from the package root). `isRetryable()` returns `true` for a `BroadcastError` or
`InvokeRetryError` only when `retry.terminalFailure` (or `retryable`) is one of
the retry classes in this table. `isFailClosed()` is `false` for every
`BroadcastError`, including unclassified ones, because a failed broadcast is an
`error` outcome rather than an approval: branch on `outcome.kind` and
`failure.resultCode`, and never resubmit without checking `transactionHash`.

| Result code or message pattern | Classifier | Retry class | Disposition |
| --- | --- | --- | --- |
| `result=txInsufficientFee`, `txInsufficientFee`, `tx_insufficient_fee`, `tx too cheap`, `tx_too_cheap`, `minimum fee` | `isMinimumFeeBroadcastFailure()` | `min_fee` | **Retryable** — `invoke()` re-prices and retries within its budget; after exhaustion `isRetryable()` is `true` when `retry.terminalFailure === "min_fee"`. |
| `scecExceededLimit`, `exceeds amount specified`, `insufficient_refundable_fee`, `insufficient refundable fee` | `isStaleLedgerResourceFailure()` | `stale_ledger_resource_limit` | **Retryable** — the write size used a stale ledger snapshot; `invoke()` re-simulates and retries. |
| `tx_bad_seq`, `bad_seq`, `sequence number too low`, `sequence mismatch` | `isSequenceNumberFailure()` | `sequence_number_collision` | **Retryable** — another broadcaster used the sequence; `invoke()` refreshes it and retries. |
| `event_auth_checked` blocked diagnostic (any result code) | `reasonFromDiagnosticEvents()` | none | **Guard refused** — the outcome is `kind: "blocked"` with `charged: true`; `isRetryable()` is `false`. Fix the policy, call or account state. |
| Any other code (unclassified, for example `result=txFailed` or `invokeHostFunctionResult=trap` with no blocked diagnostic) | none | none | **Fail-closed** — the outcome is `kind: "error"` with `BroadcastError`, never retried; inspect `failure`, `diagnosticEvents` and `transactionHash`. |

## Error codes

The frozen `GUARD_ERROR_CODES` tuple is exported from the package root and
types `GuardErrorCode`. Every fixed string `code` or `kind` on an SDK error is a
member, and this table is checked against the tuple in
`tests/unit/errors.test.ts`.

| Code | Used by | Meaning |
| --- | --- | --- |
| `signer_timeout` | `SignerTimeoutError.code` | The agent signer did not produce a signature within its bound. |
| `fee_cap_exceeded` | `FeeCapExceededError.code` | The simulated fee would exceed the caller's `maxFeeCap`. |
| `rate_limited` | `RateLimitedError.kind` | The RPC kept answering HTTP 429 after bounded retries. |
| `telemetry.concurrent_stream` | `ConcurrentTelemetryStreamError.code` | A second telemetry stream was started on a listener that already has one. |
| `timeout` | `RpcTimeoutError.kind` | An RPC call was aborted or exceeded its timeout. |
| `dry_run` | `HeartbeatDryRunError.kind` | A heartbeat ran as a dry run and was never submitted. |
| `error` | `BroadcastError.kind`, `InvokeRetryError.kind` | A result-oriented failure outcome. |
| `EHEARTBEATSTATE` | `HeartbeatStateStoreError.code` | A file-backed heartbeat state file is corrupt or has an unsupported version. |

`PolicyFileReadError.code` is the platform errno string (`ENOENT`, `EACCES`,
`EISDIR`, `EFBIG`) or `null`, not an SDK error code.

## User-facing messages

`toUserMessage(error)` returns `{ message, nextStep, originalMessage }`: one
short sentence and one next step for an agent's end user, plus the original
technical message for logs and support. The reason text comes from the same
mapping as `explainReason()` (`reasonMessagesEn`). The user-facing fields never
include addresses, hashes or stack traces, and unknown errors fall back to a
generic sentence. See [troubleshooting](troubleshooting.md#error-classes).

## Error classes

### `GuardError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `GuardError` | Any | Base class for operational SDK errors; carries `message`, `name` and optional `cause`. Direct throws happen in heartbeat paths, but most failures use a subclass. | No | Depends on subclass | Branch on the concrete subclass; log `name`, `message` and `cause`. |

### `GuardUndeterminedError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `GuardUndeterminedError` | Pre-flight or submission | The guard made no decision. Fields: `stage` (`preflight` / `submission`), `detail`, `cause`. | No | Yes — no approval is returned | Inspect `cause`; check RPC health and guard state. A blocked verdict is a different class. |

### `PreFlightUndeterminedError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `PreFlightUndeterminedError` | Pre-flight | Compatibility alias for `GuardUndeterminedError`, not a distinct class; `error.name` is still `GuardUndeterminedError`. | No | Yes — same as `GuardUndeterminedError` | Catch `GuardUndeterminedError` in new code. |

### `InvalidInputError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `InvalidInputError` | Before RPC | A caller argument had the wrong shape. Fields: `field`, `rule`, optional `detail`; extends `TypeError`. Rules include `required`, `invalid_format`, `symbol_shape`, `array`, `typed_scval`, `missing_argument`. | No | N/A — rejected before work starts | Fix the named `field` according to `rule`. |

### `InvalidFeeCeilingError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `InvalidFeeCeilingError` | Config or per-call override | A fee ceiling was not a non-negative `bigint` in stroops. Fields: `field`, `value`; inherited `rule` is `non_negative_bigint`. | No | N/A — rejected before a policy is used | Pass a non-negative `bigint` such as `500_000n`; `0n` is a valid zero ceiling. |

### `SimulationError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `SimulationError` | `probe`, `simulate` or `preflight` | Simulation failed or produced no contract verdict. Fields: `stage`, `diagnosticEvents`, `cause`. | Yes | Yes — no verdict is trusted | Check RPC health, `stage`, `diagnosticEvents`, guard address and network. |

### `RateLimitedError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `RateLimitedError` | Pre-flight simulation | The RPC returned HTTP 429 after bounded retries. Fields: `kind = "rate_limited"`, `retryAfterMs` (`null` when the `Retry-After` header is absent or malformed, so the delay is unspecified), `attempts`, `stage`; extends `SimulationError`. | Yes | Yes — verdict cause is `rate_limited` | Wait `retryAfterMs`, then lower `maxConcurrentSimulations` or raise the RPC limit. |

### `SigningError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `SigningError` | Signing | An authorization signature could not be produced. Fields: `address`, `cause`. | No | Yes — no authorized transaction is submitted | Check signer identity, registered agent key, network passphrase and `address`. |

### `SignerTimeoutError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `SignerTimeoutError` | Signing | An `AgentSigner.signDigest()` call exceeded `signerTimeoutMs`. Fields: `code = "signer_timeout"`, `timeoutMs`, `address`, `cause`; extends `SigningError`. | No | Yes — nothing is broadcast | Check remote signer health and `timeoutMs`; raise `signerTimeoutMs` only if the signer is legitimately slow. |

### `AuthRefreshError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `AuthRefreshError` | Signing (auth refresh) | A signed auth entry was within `authRefreshMarginLedgers` of its signature expiration and could not be rebuilt/re-signed, or the current ledger could not be read. Fields: `address`, `expirationLedger`, `currentLedger` (`null` when unreadable), `marginLedgers`, `cause`; extends `SigningError`. | No | Yes — nothing is broadcast | Check signer availability and RPC health; raise `authRefreshMarginLedgers` only if the ledger cadence requires it. |

### `BroadcastError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `BroadcastError` | Submission | `sendTransaction` failed or the fee-bump budget was exhausted. Fields: `kind = "error"`, `transactionHash`, `attempts`, `lastFee`, `failure` (`resultXdr`, `resultCode`, `message`, `diagnosticEvents`), `detail`, `retry`. | Yes | Ambiguous — a submitted transaction may be on the network | If `transactionHash` exists, query `getTransaction` before resubmitting; otherwise inspect `retry.exhausted` and fee-bump bounds. |

### `FeeCapExceededError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `FeeCapExceededError` | Before broadcast | Caller fee ceiling exceeded. Fields: `code = "fee_cap_exceeded"`, `maxFeeCap`, `resourceFeeStroops`, `inclusionFeeStroops`, `totalFeeStroops`, `attempt`. Declared and exported, but no current SDK call site emits it. | No | Yes — nothing is broadcast | Raise the caller's ceiling only if the operator budget permits it; compare the resource and inclusion fee breakdown. |

### `ContractResponseError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `ContractResponseError` | Any contract read | A contract response did not match the expected shape. Fields: `field`, optional `stage`, `cause`. | No | Yes — malformed data is not treated as approval | Verify RPC/network, `networkPassphrase` and WASM compatibility; log `field` and `stage`. |

### `PolicyDecodeError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `PolicyDecodeError` | Policy read | A policy ScVal did not match the deployed wire shape. Field: `path` (dotted field path). | No | Yes — the unreadable policy is not used | Read `path`; compare it with [policy JSON error paths](api/policy-json.md#error-paths). |

### `PolicyEncodeError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `PolicyEncodeError` | Policy draft encode | A draft cannot be represented on-chain. Fields: `path`, `rule`, `failures`; rule IDs are `invalid_type`, `missing_field`, `invalid_address`, `invalid_symbol`, `integer_out_of_range`. Extends `InvalidInputError`. | No | N/A — no partial policy is produced | Fix every item in `failures` and check the [policy rules table](api/policy-schema.md#schema-enforced-vs-code-enforced-rules). |

### `PolicyFileReadError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `PolicyFileReadError` | Filesystem read | A policy file or cursor store could not be read. Fields: `path`, `code` (the raw errno, for example `ENOENT` or `ERROR_ACCESS_DENIED`, or `null`), `reason` (stable portable kind: `not_found`, `permission_denied`, `is_directory`, `invalid_json`, `io_error`), `cause`. The message names the path, never the file contents. | No | N/A — parsing never starts or corrupt cursor data is rejected | Branch on `reason`, not on `code` or the message. |

#### `PolicyFileReadError` reasons

`reason` is the portable classification; `code` keeps the raw runtime value,
which differs between POSIX (`EACCES`, `EPERM`) and Windows
(`ERROR_ACCESS_DENIED`, `ERROR_FILE_NOT_FOUND`, `ERROR_PATH_NOT_FOUND`,
`ERROR_PRIVILEGE_NOT_HELD`, `ERROR_DIRECTORY`).

| `reason` | Errno codes | Meaning | Remedy |
| --- | --- | --- | --- |
| `not_found` | `ENOENT`, `ENOTDIR`, `ERROR_FILE_NOT_FOUND`, `ERROR_PATH_NOT_FOUND` | The path does not exist or a parent component is not a directory. | Fix the path, or check that the file was deployed. |
| `permission_denied` | `EACCES`, `EPERM`, `ERROR_ACCESS_DENIED`, `ERROR_PRIVILEGE_NOT_HELD` | The process may not read the file or traverse the directory. | Fix ownership or mode (`chmod`), or run as a user with read access. |
| `is_directory` | `EISDIR`, `ERROR_DIRECTORY` | The path names a directory, not a JSON file. | Point the call at a file path inside the directory. |
| `invalid_json` | `EJSONPARSE` | A `JsonFileCursorStore` file is not valid cursor JSON (or holds a non-string value). | Delete the cursor file to start over, or pass `recoverCorrupt: true` to the store. |
| `io_error` | any other code, or `null` | Another filesystem failure, or the runtime reported no code. | Inspect `cause` and `code`; check disk and filesystem health. |

Invalid JSON in a **policy** file is reported as `PolicyDecodeError` (with a
`path` into the JSON), not as `PolicyFileReadError`; only the durable cursor
store uses `PolicyFileReadError` with `reason: "invalid_json"`.

### `PolicyFileTooLargeError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `PolicyFileTooLargeError` | Filesystem read | A policy file exceeded the configured byte cap before its contents were read. Fields: `path`, `code = "EFBIG"`, `size`, `maxBytes`, `cause`; extends `PolicyFileReadError`. | No | N/A — parsing never starts | Use a smaller policy file, or pass a larger `maxBytes` (default 1 MiB) to `loadPolicyFromFile()`. |

### `PolicyValidationError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `PolicyValidationError` | File validation | JSON parsed but SPEC §8 validation failed. Fields: `path`, `failures[]` (`path`, `rule`, `message`). | No | Yes — the invalid policy is not installed | Render every failure and match rule IDs in the [policy rules table](api/policy-schema.md#schema-enforced-vs-code-enforced-rules). |

### `AdapterMappingError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `AdapterMappingError` | Adapter mapping | A framework mapper threw or returned an invalid call. Fields: `field` (`toContractCall` / `toContractCalls`), `cause`. | No | Yes — the wrapped tool does not run | Fix the mapper named by `field`; see [call mapping failures](api/framework-adapters.md#call-mapping-and-mapping-failures). |

### `AdapterConfigError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `AdapterConfigError` | Adapter construction | Adapter options were missing or malformed. Fields: `field`, `expected`, `adapter`, `cause`. | No | N/A — construction fails before any action | Fix the named adapter option to match `expected`. |

### `GuardBlockedError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `GuardBlockedError` | Pre-flight or submission | The guard refused the call. Fields: `reason`, `code`, `explanation`, `stage`, `charged`, `detail`, `call`, `rawEvent`; `toJSON()` is logging-safe. | No | Yes — a refused call is never allowed | Use `explainReason(reason)` and the [reason messages](../README.md#reason-messages-issue-96); account-state blocks need admin/window/heartbeat action, not retries. |

### `RpcTimeoutError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `RpcTimeoutError` | Any RPC | A request exceeded its deadline. Fields: `kind = "timeout"`, `stage`, `aborted`, `deadline`, optional `timeoutMs`, `transactionHash`, `cause = "timeout"`. | Yes | Yes, until network state is checked | If `transactionHash` exists, query the network first; otherwise check RPC health, `signal` and `timeoutMs`. |

### `InvokeRetryError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `InvokeRetryError` | Invoke retry budget exhausted | A result-oriented error returned from `invoke()`, not thrown and not a `GuardError`. Fields: `kind = "error"`, `attempts`, `lastCause`, `retry`, `lastOutcome`, `transactionHash`. | No | Ambiguous — the last attempt may be on the network | Inspect `lastCause`, `retry` and `transactionHash` before any new submission. |

### `HeartbeatBlockedError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `HeartbeatBlockedError` | Heartbeat submission | The guard refused a heartbeat. Fields: `reason`, `detail`. | No | Yes — the failed beat is not counted | Read `reason`; unfreeze/resume heartbeat or fix account state before continuing. |

### `HeartbeatDryRunError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `HeartbeatDryRunError` | Heartbeat dry run | The transport was configured for `dryRun`, so no heartbeat was submitted. Fields: `kind = "dry_run"`, `verdict`, `reason`, `detail`. | No | N/A — no submission was requested | Remove `dryRun: true` when real heartbeats are required. |

### `HeartbeatIntervalError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `HeartbeatIntervalError` | Heartbeat setup | The interval is too long for the configured grace period; extends `Error`, not `GuardError`. Fields: `intervalMs`, `graceSecs`, `maxIntervalMs`. | No | N/A — the heartbeat never starts | Set `intervalMs` to at most `maxIntervalMs` (`graceSecs / 3`). |

### `HeartbeatStateStoreError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `HeartbeatStateStoreError` | Heartbeat state persistence | A file-backed heartbeat state store could not be read or decoded. Fields: `path`, `code` (`EHEARTBEATSTATE` for corrupt content or an unsupported version, or a filesystem errno), `cause`. | No | N/A — the scheduler warns and continues without the checkpoint | Check the state file and permissions; delete a corrupt file or pass `recoverCorrupt: true` to start over. |

### `ConcurrentTelemetryStreamError`

| Class | Typical stage | Meaning | Retryable | Fail-closed | First fix |
| --- | --- | --- | --- | --- | --- |
| `ConcurrentTelemetryStreamError` | Telemetry setup | A listener already owns an active stream. Fields: `code = "telemetry.concurrent_stream"`, `requested` (`watch` / `watchAll`). | No | N/A — the second stream is rejected before RPC or cursor movement | Abort/finish the existing stream or create a separate `GuardTelemetryListener`. |
