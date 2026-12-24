# HTTP Service Example — Checking a Transfer Over `node:http`

[`examples/http-service.mjs`](../../examples/http-service.mjs) puts one guarded
action behind an HTTP endpoint using only `node:http`. It loads a policy from
disk, constructs one `PreFlightInterceptor`, and answers each request with a
structured verdict.

## Responses

`POST /check` with `{ "to": "G...", "amount": "100" }`. `amount` is a string in
the token's smallest unit, because a JSON number loses precision above 2^53.

| Status | Body | Meaning |
| --- | --- | --- |
| `200` | `{ "verdict": "admissible" }` | The guard would authorize this transfer now. |
| `400` | `{ "verdict": "invalid", "error" }` | Not a transfer request. The guard was not consulted. |
| `403` | `{ "verdict": "blocked", "reason", "explanation" }` | The guard refused. `reason` is a [reason code](../reason-codes.md). |
| `503` | `{ "verdict": "undetermined", "error" }` | No verdict could be reached, so the call is refused. |

Only `200` permits the action. A `503` is not "probably fine": retry the check,
do not proceed ([fail-closed defaults](../adr-fail-closed.md)).

## Running it

```bash
GUARD_POLICY_PATH=./policy.json STELLAR_GUARD=C... STELLAR_TOKEN=C... \
PHASE2_AGENT_SECRET=... PHASE2_ADMIN_SECRET=... \
node --import tsx examples/http-service.mjs
```

The policy file is [policy JSON](../api/policy-json.md). A missing or invalid
file stops startup.

## What it does and does not do

- **The policy path is configuration.** It comes from `GUARD_POLICY_PATH`; no
  request field can change which file is read.
- **The chain decides.** A single check is judged by the policy installed on the
  guard, not by the file. Compare the two with `policyDiff()` before relying on
  the file ([production readiness](../production-readiness.md#1-policy-review)).
- **It never submits.** An `admissible` answer is advisory and can be out of date
  by the time a transaction is broadcast; the contract decides again then.
- **Bodies are never logged.** A log line holds the status and verdict only. The
  RPC failure detail is kept out of responses as well, since it can name the
  provider.
- **It is not production-ready.** There is no authentication, TLS or rate
  limiting, so it listens on loopback only.
