# Security posture: dependencies

This document records the SDK's runtime supply-chain surface, what is actually
used from it, how the dependency range is governed, and where the automated
dependency gate lives. It is the answer to issue #84. For the architecture
decision record covering why `@stellar/stellar-sdk` is the sole runtime
dependency, the alternatives rejected, and the conditions that would reopen the
rule, see [ADR: Single Runtime Dependency](adr-single-dependency.md).

## The single runtime dependency

`package.json` declares exactly one runtime dependency:

```json
"dependencies": {
  "@stellar/stellar-sdk": "^17.0.1"
}
```

Everything else in the manifest is a `devDependency` (TypeScript, ESLint, `tsx`,
`tinybench`, `@types/node`). The transitive production tree — the SDK's entire
supply-chain surface — is `@stellar/stellar-sdk` plus its dependencies. As of
`package-lock.json` in this repo the resolved version is `@stellar/stellar-sdk@17.0.1`,
pulling in 41 transitive packages across 12 direct dependencies of the SDK
(`axios`, `@noble/ed25519`, `@noble/hashes`, `@exodus/bytes`, `@stellar/js-xdr`,
`bignumber.js`, `commander`, `eventsource`, `feaxios`, `smol-toml`,
`uint8array-extras`, `@types/json-schema`).

## What is imported (`src/`)

The table below is the complete set of `@stellar/stellar-sdk` imports in the
shipped source (`src/`). Tests, benchmarks and scripts are not listed: they are
not part of the published artifact.

| Source | Symbols imported |
|---|---|
| `src/policy.ts` | `Address`, `nativeToScVal`, `rpc`, `scValToNative`, `xdr` |
| `src/tx.ts` | `Account`, `Address`, `Keypair`, `SorobanDataBuilder`, `StrKey`, `Transaction`, `TransactionBuilder`, `rpc`, `scValToNative`, `verify` (aliased `verifyEd25519`), `xdr`; plus a lazy dynamic import of `authorizeEntry` |
| `src/telemetry.ts` | `rpc`, `scValToNative`, `xdr` |
| `src/preflight.ts` | `Keypair`, `StrKey`, `rpc`, `xdr` |
| `src/cost.ts` | `SorobanDataBuilder` |
| `src/admin.ts` | `Keypair`, `StrKey`, `rpc`, `xdr` |
| `src/invoke.ts` | `Account`, `Address`, `Keypair`, `Operation`, `rpc`, `scValToNative`, `xdr` |

Unique symbols across the whole surface:

- **Key/crypto**: `Keypair`, `StrKey`, `verify` (Ed25519).
- **Transactions**: `Account`, `Transaction`, `TransactionBuilder`, `Operation`,
  `SorobanDataBuilder`.
- **Contract data / conversion**: `Address`, `nativeToScVal`, `scValToNative`,
  `xdr` (the `ScVal`, `LedgerKey`, `SorobanAuthorizationEntry`,
  `HashIdPreimage`… types), and `authorizeEntry`.
- **RPC**: the `rpc` namespace — used as `rpc.Server` (13 call sites) and
  `rpc.Api` (19 type references).

Notably, large parts of the dependency are **not** used: the Horizon client,
`federation`, `webauth`, `stellartoml`, `friendbot`, `contract` client
generation, and the `axios`-based HTTP client entry points are never imported
from `src/`.

## Tree-shaking reality (ESM vs CJS)

Our package is **pure ESM**: `"type": "module"` and an `exports` map that
publishes only the `import` condition (`./dist/index.js`). There is no CJS build,
so a CommonJS consumer cannot `require()` this SDK — it must `await import()` it.
An ESM consumer or bundler can tree-shake the SDK's own modules, but that does
not extend to the dependency:

- `@stellar/stellar-sdk@17` is a **dual build** — its `exports` map exposes both
  `import` (ESM, `lib/esm/…`) and `require` (CJS, `lib/cjs/…`), and it declares
  `"sideEffects": ["./lib/**/base/scval.js"]`. When a bundler resolves the ESM
  build it can tree-shake in principle; when a CJS consumer resolves the `require`
  condition it gets the CJS build, which is **not tree-shakable at all**.
- Every import above targets the package **root barrel** (`"@stellar/stellar-sdk"`),
  not the narrower subpaths the package exposes (`@stellar/stellar-sdk/rpc`,
  `/xdr`, `/base`, `/contract`). The root barrel re-exports all namespaces
  (`horizon`, `rpc`, `contract`, `xdr`, `webauth`, `federation`, …), so a bundler
  has to walk that whole export graph even though the runtime reachable set is
  small.

Consequence: **unused import weight is real.** The dependency is ~62 MB unpacked
on disk, and a consumer pays for whatever their resolver pulls in — potentially
more than this SDK uses — because the root barrel is the entry point. The
practical mitigations, if weight ever becomes a concern, are to import from the
subpaths (`/rpc`, `/xdr`) and to keep the SDK ESM-only so bundlers can do their
job; neither changes today's correctness.

## Audit result

`npm audit --omit=dev` (production tree only), run against the committed
lockfile, returns verbatim:

```
found 0 vulnerabilities
```

Exit status `0`. The production tree currently has no known advisories. This is
a point-in-time fact, not a guarantee: the gate below re-checks on every pull
request.

### Supply-chain provenance

Releases are published with `npm publish --provenance` from `.github/workflows/publish.yml`
(GitHub Actions OIDC, `id-token: write` on the publish job only), linking the tarball to this
repository and workflow run. Consumers verify with `npm audit signatures`; see
[Verifying package provenance](releasing.md#verifying-package-provenance).

## Dependency range: caret policy (historical baseline `^17.0.1`)

**Decision: keep the floating `^17.0.1` range; do not pin an exact version.**

Rationale:

- **Consumers control resolution.** This is a library. The consumer's lockfile
  decides the exact version installed, so a caret here does not force an
  unreviewed upgrade on anyone — it only permits a consumer to dedupe to a
  newer 17.x when they choose to.
- **Exact pinning harms consumers.** Pinning `17.0.1` in a library encourages
  duplicate copies of `@stellar/stellar-sdk` in consumers' trees (breaking
  identity-sensitive code such as `instanceof` checks across the XDR types) and
  forces a release of this SDK for every upstream patch, which blocks timely
  security uptake.
- **Semver + reproducibility are handled elsewhere.** `^17` allows only
  backwards-compatible 17.x updates. Reproducibility comes from the committed
  `package-lock.json` — verified by `npm ci` leaving `git status` clean — and
  range risk is surfaced by the dependency gate below.

Do not "panic-pin". If an upstream 17.x release ever regresses, the correct
response is to constrain the range deliberately with a recorded reason, not to
default to an exact pin.

## Contributor dependency update policy (issue #700)

**Allowed range.** The only production dependency is `@stellar/stellar-sdk`, currently
declared as `^17.3.0` in `package.json`. Keep the caret within major version 17:
this library lets downstream applications resolve compatible 17.x updates and
deduplicate SDK instances. Do not silently broaden to 18.x or pin to an exact
release. A major upgrade or temporary range restriction requires an explicit
compatibility/security rationale and maintainer approval. The older 17.0.1
snapshot elsewhere on this page is historical; the manifest and committed
lockfile are authoritative for current versions.

**Every dependency PR (runtime or development):**
1. Describe the package, old/new resolved versions, why it is needed, and
   whether it changes the published runtime tree. Commit `package.json` and
   `package-lock.json` together; use `npm install` to update the lockfile,
   then `npm ci` to verify a reproducible clean install.
2. Include `npm audit --omit=dev` and `npm audit` output (or a documented
   advisory/mitigation), plus the result of the
   [dependency-review workflow](../.github/workflows/dependency-review.yml).
   Never hide audit failures with `|| true`.
3. Run `npm run typecheck`, `npm run lint`, `npm test`,
   `npm run check:docs` and `npm run build`; attach results to the PR.
   A maintainer reviews and approves the dependency change before merging.

**Runtime dependency bump:** additionally run `npm run test:integration`,
`npm run test:packed-install`, `npm run test:types:packed` and
`npm run test:browser`; inspect the resulting dependency graph and
public API compatibility. Changes affecting the security-sensitive
`src/preflight.ts`, `src/invoke.ts`, `src/tx.ts`, `src/policy.ts`,
`src/admin.ts`, `src/cost.ts`, or the guard-signing/RPC/auth path require
a fresh live-suite run and its recorded evidence before approval (see
[CI evidence gate](../.github/workflows/ci.yml) and
[live suite](../.github/workflows/live-suite.yml)).
Treat a Stellar SDK runtime bump that can change these behaviors as requiring
live evidence even if no source file changed.

**Development-only bump:** the shared static, unit, docs, and build checks
above suffice unless tooling changes published output, types, dependency
resolution, or enforcement behavior; in those cases apply the runtime checks
and live-evidence rule. Maintainers approve both categories, and may request
additional targeted regression tests.

## Where the gate lives

The dependency gate is [`.github/workflows/dependency-review.yml`](../.github/workflows/dependency-review.yml).

- **Tool**: the GitHub `dependency-review-action` (advisory-based), chosen over
  `npm audit --audit-level=high`. `npm audit` reports the whole lockfile, cannot
  cleanly distinguish packages a PR adds, and has no first-class allowlist — the
  usual workaround is `|| true`, which this repo forbids. The action diffs the
  PR's dependency changes against the GitHub Advisory Database instead.
- **Threshold**: fails on `high` and `critical` severity. Moderate and low are
  reported but do not fail.
- **Allowlist**: reviewed advisories are accepted by adding their GHSA id to
  `allow-ghsas`. This is the only sanctioned suppression; there is no `|| true`
  and no `continue-on-error`.
- **Trigger and prerequisite**: `pull_request` only, and it requires the
  repository's GitHub Dependency graph (enabled by default on public repos).
- **Gating**: the check fails the job on its own. To make it a required merge
  check, add `dependency-review` to the branch-protection ruleset — it is kept
  out of `ci.yml` so that the `ci` job stays the single, secret-free required
  check it is documented to be.

## Secret scanning

`npm run check:secrets` runs in both the required `ci` job and the Windows
offline-gates job. It scans every existing text file tracked by Git and fails
with a non-zero status when it finds a match. Detection output contains only
the file, line number and pattern name; it never prints the matched credential
or source line.

The configured patterns cover:

- Stellar secret seeds (`S` plus 55 Base32 characters) and PEM/OpenSSH private
  key markers.
- GitHub personal/OAuth/app/fine-grained token prefixes, AWS access key IDs,
  Slack tokens, Stripe secret/restricted keys, Google API keys, OpenAI API keys
  and npm tokens.

This is a best-effort pattern scan, not proof that a repository is secret-free.
If a match is a false positive, first prefer changing the example so it no
longer resembles a credential. If a test must preserve a *synthetic* fixture
value, add an allowlist entry in `scripts/check-secrets.ts` scoped to that exact
value and exact fixture path, with a justification; do not allowlist a broad
pattern, directory or real credential. The scanner self-test creates a fake
seed in memory, so no complete seed needs to be committed as a test vector.
