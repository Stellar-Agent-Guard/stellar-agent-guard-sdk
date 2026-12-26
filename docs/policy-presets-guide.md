# Choosing a Policy Preset Safely

The contracts repository ships four reviewed starting-point policies
(`docs/policy-templates.md` upstream). The SDK vendors them as
[`tests/fixtures/vendor/policy-presets.json`](../tests/fixtures/vendor/policy-presets.json),
and a unit test installs each one through the vendored schema validator, so every
preset below is known to validate. A preset is a **starting point, not a
production policy**: every address in it is a fixture, and the caps are sized for
an example agent, not yours.

The SDK's own safe baseline is `DEFAULT_GUARD_POLICY`, which is deny-all. See the
[Policy Cookbook](policy-cookbook.md) for recipes built by widening it.

## Which preset fits which deployment

| Preset | Intended use | Shape | Validation result |
| --- | --- | --- | --- |
| `day-trader` | An agent that swaps on one DEX, small per-trade size, short window | `per_tx_cap` 50 000, `window_cap` 250 000 per 300 s, one asset, one protocol (`swap`, `add_liquidity`), one recipient, dead-man's switch 300 s | Valid, no advisories |
| `payments-bot` | An agent that pays a fixed list of recipients | `per_tx_cap` 1 000, `window_cap` 10 000 per 3 600 s, one asset, no protocols, two recipients, dead-man's switch 86 400 s | Valid, no advisories |
| `watch-only` | A deployed but inert guard: monitoring, staging, or an emergency stand-down | `paused: true`, all caps `0`, empty allowlists | Valid; two `empty_vector_noop` advisories (`assets`, `recipients`) — by design |
| `max-security` | A treasury-style agent where a loss must stay small | `per_tx_cap` 100, `window_cap` 500 per 3 600 s, one asset, no protocols, one recipient, dead-man's switch 3 600 s | Valid, no advisories |

"Valid" means `validateGuardPolicyAgainstSchema()` reports nothing beyond the
`empty_vector_noop` advisories listed; the round-trip is pinned by
`tests/unit/policy-schema.test.ts`.

## Required edits before production

Do these for **every** preset before an agent signs anything on mainnet:

1. **Replace every address.** `assets`, `protocols[].contract` and `recipients`
   are fixtures. An allowlist that names someone else's contract authorises it.
2. **Re-size the caps.** Decide what losing one full `window_cap` would cost,
   then set `per_tx_cap` and `window_cap` to the smallest values the agent's task
   needs. `window_secs` must be greater than `0` whenever `window_cap` is.
3. **Keep `allow_any_recipient` false** unless the agent really must pay
   unknown addresses.
4. **Choose `dms_grace_secs` deliberately.** It is how long the guard keeps
   authorising after the last heartbeat; see
   [heartbeat cadence](heartbeat-cadence.md).
5. **Validate with the guard address supplied**, install, then read the policy
   back and diff it (see the snippet below and the
   [production readiness checklist](production-readiness.md)).

Preset-specific edits:

| Preset | Minimum edits |
| --- | --- |
| `day-trader` | Replace the DEX contract and its `fns`; confirm both listed functions are needed; shrink `per_tx_cap`/`window_cap` to your trade size. |
| `payments-bot` | Replace both recipients with your payees; remove any payee you do not pay regularly. |
| `watch-only` | Do not install as-is on an agent that must act: it is paused with zero caps. To go live, add assets and recipients, set non-zero caps and `window_secs`, then set `paused: false` in a **separate, reviewed** change. |
| `max-security` | Replace the single recipient and asset; keep the caps tight and raise them only with a documented reason. |

## What the deny-all baseline reports

`DEFAULT_GUARD_POLICY` is deny-all: no assets, no protocols, no recipients,
`allow_any_recipient: false`, zero caps. It blocks every transfer, which is the
point, and it is what a fresh guard enforces until a policy is installed.
Validating it returns exactly two advisories and no hard failures:

- `assets` — `empty_vector_noop`: SAC token transfers will never be allowed.
- `recipients` — `empty_vector_noop`: no recipient will be allowed while `allow_any_recipient` is false.

They are advisories because the contract accepts the policy; they tell a reviewer it cannot move funds until the allowlists are populated.

```ts
import {
  DEFAULT_GUARD_POLICY,
  describePolicy,
  validateGuardPolicy,
} from "stellar-agent-guard-sdk";

// A deny-all baseline: inspect what the validator says before widening it.
const failures = validateGuardPolicy(DEFAULT_GUARD_POLICY);
const rules = failures.map((failure) => failure.rule);

// Human-readable summary for the reviewer.
const summary = describePolicy(DEFAULT_GUARD_POLICY, { detail: true });

console.log(rules, summary);
```

After your edits, validate with the guard address so the `self_as_*` rules run:

```ts
import { validateGuardPolicy, type ReadonlyPolicyConfig } from "stellar-agent-guard-sdk";

declare const edited: ReadonlyPolicyConfig;
declare const guardAddress: string;

const remaining = validateGuardPolicy(edited, { guardAddress });
if (remaining.length > 0) {
  throw new Error(`policy not ready: ${remaining.map((f) => f.rule).join(", ")}`);
}
```
