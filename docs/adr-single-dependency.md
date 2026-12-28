# ADR: Single Runtime Dependency

- **Status:** Accepted
- **Scope:** `stellar-agent-guard-sdk` (`package.json` `dependencies` and all shipped `src/` modules)
- **Related:** [SDK Design Principles](design-principles.md#3-one-runtime-dependency), [Security Posture: Dependencies](security-posture.md), [Threat Model](threat-model.md)

## Context

`stellar-agent-guard-sdk` sits between autonomous agents and real funds protected
by an on-chain Soroban smart account (`__check_auth`). Every runtime dependency
expands the package's supply-chain attack surface: transitive packages,
install-time scripts, version conflicts across `instanceof`-sensitive XDR/ScVal
types, and browser bundle weight.

`package.json` currently declares `@stellar/stellar-sdk` as the sole entry in
`dependencies` (which resolves to 41 transitive packages across 12 direct
dependencies, inventoried in [Security Posture: Dependencies](security-posture.md#the-single-runtime-dependency)),
while `devDependencies` (TypeScript, ESLint, Prettier, `tsx`, `tinybench`, `c8`,
`@arethetypeswrong/cli`) never ship to consumers. Because this constraint shapes
architectural choices across the SDK — structural framework adapters, an
in-repo incremental SHA-256 implementation (`src/hash.ts`), and accepting
upstream RPC client limitations — it is recorded here as an architecture
decision record rather than remaining prose alone.

## Decision

**Keep `@stellar/stellar-sdk` as the sole runtime dependency in `package.json`,
declared with a floating `^17.x` semver range.**

All other SDK capabilities — framework integration, hashing, observability,
policy validation, and event/error decoding — are implemented using structural
typing against caller-supplied hooks, zero-dependency TypeScript/Web-standard
primitives, or `devDependencies` only. Dependency updates, range governance, and
advisory checks follow the
[dependency update and range policy](security-posture.md#dependency-range-caret-policy-historical-baseline-1701)
and the automated
[`dependency-review` gate](security-posture.md#where-the-gate-lives).

## Alternatives considered and rejected

| Alternative | Why it was rejected |
| --- | --- |
| **Zero runtime dependencies** (reimplementing Stellar XDR, StrKey, transaction building, and Soroban RPC in-house) | Encoding `ScVal`, building/signing Soroban transactions, StrKey validation, Ed25519 verification, and speaking Soroban RPC are irreducibly the platform SDK's job. Reimplementing XDR serialization and RPC wire formats would duplicate security-critical code, drift from protocol upgrades, and increase the risk of subtle signing or decoding bugs. |
| **Adding framework SDKs to `dependencies`** (`langchain`, `@elizaos/core`, `@modelcontextprotocol/sdk`, `ai`) | Pulls large, fast-moving dependency trees into every consumer's install even when they use only one framework or the core `PreFlightInterceptor` / `invoke` APIs. Structural typing against each host's pre-execution hook keeps adapters decoupled with zero runtime weight. |
| **Adding utility libraries** (structured logger, date/time library, HTTP/fetch wrapper, crypto polyfill, or schema validator) | Expands the transitive supply-chain surface and bundle size for concerns already handled in-repo: `SILENT_LOGGER` and isolated callbacks ([Design Principles §6](design-principles.md#6-logger-optional-silence)), injected `Clock` for deterministic timing, browser-safe SHA-256 in `src/hash.ts` ([Design Principles §5](design-principles.md#5-no-backend-browser-safe-core)), and typed validation in `src/policy.ts`. |
| **Pinning an exact `@stellar/stellar-sdk` version** (e.g. `17.3.0` without `^`) | In a library, exact pinning encourages duplicate copies of `@stellar/stellar-sdk` in consumers' dependency trees (breaking `instanceof` checks across XDR/Address types) and blocks consumers from receiving upstream security patches until this SDK releases. Reproducibility is handled by `package-lock.json` and `npm ci`; see the [dependency range policy](security-posture.md#dependency-range-caret-policy-historical-baseline-1701). |

## Conditions that would reopen this decision

Adding a second entry to `dependencies` requires an explicit maintainer decision
(`tier:maintainer-decision`, per
[Design Principles §3](design-principles.md#3-one-runtime-dependency)) and is
justified only when **all** of the following conditions are met:

1. **Irreducible platform or cryptographic need:** The capability cannot be
   implemented cleanly using `@stellar/stellar-sdk`, Web/Node standard APIs, or
   a small, auditable in-repo module (for example, a new Soroban cryptographic
   primitive or protocol transport not exposed by `@stellar/stellar-sdk`).
2. **Audited, minimal supply-chain footprint:** The candidate package and its
   full transitive tree pass license review, have no install scripts, minimize
   transitive package count, and pass the
   [`dependency-review` gate](security-posture.md#where-the-gate-lives) with
   zero `high` or `critical` advisories.
3. **Browser-safe core preserved:** If the dependency requires Node built-ins
   (`node:fs`, `node:net`, etc.), it is isolated behind an explicit subpath
   export (such as `./fs`) so `npm run test:browser` continues to pass for the
   root entry.
4. **Recorded rationale:** The pull request names what the dependency replaces,
   its transitive/unpacked size, why `@stellar/stellar-sdk` cannot cover it, and
   updates both [Security Posture: Dependencies](security-posture.md) and this
   ADR.

## Consequences

- `package.json` `dependencies` remains `["@stellar/stellar-sdk"]`, keeping
  the root bundle small and auditable via `npm run test:browser` and
  `npm run check:bundle-size`.
- Upstream limitations in `@stellar/stellar-sdk` ^17 (such as lacking
  per-request `AbortSignal` support on `getEvents`) are documented transparently
  rather than worked around by adding a second HTTP client dependency.
- Dependency range governance, lockfile auditing, and vulnerability gating
  remain anchored in [Security Posture: Dependencies](security-posture.md).
