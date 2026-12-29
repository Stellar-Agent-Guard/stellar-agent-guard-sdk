# Heartbeat cadence: grace, interval and jitter

The dead-man switch stays alive only while accepted heartbeats arrive inside the
policy's grace window (`dms_grace_secs`). Three numbers decide whether a single
missed beat freezes the account:

- **Grace (`G`)** — the policy's `dms_grace_secs` window, in seconds.
- **Interval (`I`)** — `intervalMs` passed to `startHeartbeat()`, in
  milliseconds.
- **Worst-case delay (`D`)** — the largest extra time a beat can take beyond its
  scheduled slot: timer/skew tolerance (`maxSkewMs`), bounded retry backoff, and
  the time to sign, submit and confirm one heartbeat.

## The arithmetic

The scheduler fires on a fixed cadence from the start, not "interval after the
previous beat finishes". If one slot is missed (the process stalls, a beat is
refused, or an RPC outage consumes it), the next accepted beat is at least two
intervals after the previous accepted one:

```text
one missed beat:   2 × I + D  <  G
two missed beats:  3 × I + D  <  G
```

`startHeartbeat()` enforces the hard safety bound before the first beat:

```text
I <= G / 3
```

In SDK terms, `maxIntervalMs = Number((grace * 1000n) / 3n)` and a slower
interval throws `HeartbeatIntervalError` **before** any RPC or first beat. With
`I <= G / 3`, a single missed beat consumes at most `2 × G / 3`, leaving `G / 3`
for `D`. That margin is the difference between "late" and "frozen".

The recommended operational ratio is tighter:

```text
I <= G / 6
```

That leaves room for two missed beats (`3 × G / 6 = G / 2`) and still reserves
half the grace window for retry, confirmation and human response.

## Worked example: seven-day grace

A seven-day grace window is:

```text
G = 7 × 24 × 60 × 60 = 604,800 s
```

| Quantity | Formula | Value |
| --- | --- | --- |
| Hard maximum interval | `G / 3` | `201,600 s` = 56 h = 2 days 8 h |
| Recommended interval | `G / 6` | `100,800 s` = 28 h = 1 day 4 h |
| One missed beat at hard max | `2 × 201,600 s` | `403,200 s` = 4 days 16 h |
| Remaining margin at hard max | `G − 403,200 s` | `201,600 s` = 2 days 8 h |
| One missed beat at recommended | `2 × 100,800 s` | `201,600 s` = 2 days 8 h |
| Two missed beats at recommended | `3 × 100,800 s` | `302,400 s` = 3 days 12 h |
| Remaining margin at recommended | `G − 302,400 s` | `302,400 s` = 3 days 12 h |

For example, with `graceSecs: 604_800`, a `24h` interval
(`intervalMs: 86_400_000`) passes the `G / 3` check with margin. An interval of
`60h` (`216_000_000 ms`) exceeds the hard maximum and is rejected at start.

Remember to keep `G` longer than the worst-case human recovery time too: a
grace shorter than the on-call response target turns every incident into a
freeze.

## Jitter and why it is bounded

Jitter exists so a fleet of agents does not act in lockstep.

- **Retry full jitter.** When a heartbeat transport failure is retried, the
  delay before attempt *n* is a uniform sample from
  `[0, min(maxDelayMs, baseDelayMs × 2ⁿ⁻¹))` (defaults: `baseDelayMs: 250`,
  `maxDelayMs: 5_000`, `maxAttempts: 1`). A fleet that hits the same RPC outage
  spreads its retries instead of releasing a synchronized thundering herd.
  `retry.random` makes the sample deterministic in tests.
- **The bound is the point.** An unbounded random delay is indistinguishable
  from a missed beat: it eats the `G` margin, can push a retry past the next
  cadence slot, and can freeze the account. Every source of delay is therefore
  capped: `maxDelayMs` caps each backoff window, `maxAttempts` caps the number
  of attempts, `maxSkewMs` defines the tolerated lateness before a beat is
  reported as missed, and the SDK's `I <= G / 3` rule reserves the remaining
  grace budget.
- **Reporting skew, not hiding it.** `maxSkewMs` (default `0`) is a reporting
  threshold, not extra grace. A beat fires and then reports `lateMs`; when
  `lateMs > maxSkewMs`, `missedBeats` increments and `onLateBeat` fires. Equality
  is tolerated jitter, not lateness.

## What happens on a missed beat

A beat is **missed** when its cadence slot passes without an accepted
heartbeat: the timer woke late beyond `maxSkewMs`, the submission failed, the
guard refused it, it ran as a dry run, or one or more slots expired while a
submission was in flight. The scheduler does not fire a catch-up burst for stale
slots; it skips them, counts each once in `handle.missedBeats`, and waits for
the next future deadline.

- A refused heartbeat is a decision (`HeartbeatBlockedError`), never retried.
- A transport failure is retried only when `retry.maxAttempts > 1` and only for
  retryable failures (`isRetryableHeartbeatFailure()`); every failed beat goes
  to `onError`.
- A late beat reports `lateMs` through `onBeat` and, when beyond `maxSkewMs`,
  fires `onLateBeat({ at, lateMs, deadline, missedBeats })` after its result is
  known (success or failure).
- A restart with a `stateStore` restores the last accepted beat and emits one
  initial late report if the checkpoint is already past due.

Missed-beat reporting in detail:

- [Reporting material lateness (issue #463)](api-reference.md#reporting-material-lateness-issue-463)
- [Skipping stale cadence slots (issue #339)](api-reference.md#skipping-stale-cadence-slots-issue-339)
- [Restart awareness (issue #462)](api-reference.md#restart-awareness-issue-462)
- [Keep the dead-man switch alive](agent-runtime.md#1-keep-the-dead-man-switch-alive)
- [Production readiness: dead-man switch](production-readiness.md#2-dead-man-switch-grace-and-interval)
