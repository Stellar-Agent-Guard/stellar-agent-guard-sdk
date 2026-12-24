<!--
Pull request template — aligned with CONTRIBUTING.md.

One commit per logical unit, per file: see CONTRIBUTING.md "One commit per logical unit, per file".
Every checkbox below is either checked with evidence or left unchecked with the
reason stated in the Summary — no silent skips.
-->

## Summary

<!-- What changed, why, and any live-suite evidence path or public-API docs/changelog note. Close issues with "Closes #<n>". -->

Closes #

## Checklist

- [ ] **One file per commit & Conventional Commits** — every commit touches
      exactly one file (`git show --stat HEAD`) and uses `<type>(<scope>): <summary>`.
- [ ] **Public API, docs & changelog** — if the public surface changed: updated
      [`docs/api-reference.md`](https://github.com/stellar-agent-guard/stellar-agent-guard-sdk/blob/main/docs/api-reference.md)
      (and affected docs/README snippets), added an **Unreleased** row to
      [`CHANGELOG.md`](https://github.com/stellar-agent-guard/stellar-agent-guard-sdk/blob/main/CHANGELOG.md),
      and ran `npm run test:types`, `npm run check:docs`,
      `node scripts/check-doc-links.ts`, plus packaging checks
      (`npm run build && npm run test:exports && npm run test:pack && npm run test:packed-install`)
      if exports or `package.json` changed — **or** this change does not alter
      the public API or user-facing behavior.
- [ ] **Live-suite evidence (enforcement path)** — if this PR touches
      `src/tx.ts`, `src/invoke.ts`, `src/policy.ts`, or `src/preflight.ts`:
      `npm run test:integration` was re-run,
      [`tests/fixtures/integration-evidence.md`](https://github.com/stellar-agent-guard/stellar-agent-guard-sdk/blob/main/tests/fixtures/integration-evidence.md)
      was updated **in this PR** (state the evidence path/run in Summary), and
      the [Module-level security review checklist](https://github.com/stellar-agent-guard/stellar-agent-guard-sdk/blob/main/CONTRIBUTING.md#module-level-security-review-checklist)
      was completed — **or** this PR does not touch the enforcement path.
- [ ] **Local gates green** — `npm run typecheck`, `npm run lint`,
      `npm run format:check`, `npm run check:strict-ratchet`, and `npm test`
      (plus `npm run test:coverage:floor` when touching `src/preflight.ts`,
      `src/policy.ts`, `src/invoke.ts`, or `src/telemetry.ts`).
