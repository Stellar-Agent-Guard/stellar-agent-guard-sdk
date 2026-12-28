# Adapter author guide

This guide describes how to add a new framework adapter to the SDK and how to
keep its tests offline.

## Find the pre-execution hook

A framework integration is useful only when it can **refuse execution before
the tool body runs**. Find the framework's pre-execution hook (a continuation
form such as `wrapToolCall`, an `Action.validate`, or a wrapped `execute`),
prove it can return without calling the handler, and only then wire the guard.

## Map the call

Implement `toContractCall` / `toContractCalls` to turn the framework's request
into one or more `ContractCall` values. A `null` or empty result means "not
fund-moving" and passes through untouched. A throw or a malformed value is a
mapping failure and must fail closed as `undetermined`.

## Fail closed on mapping errors

Never treat a mapping failure as "allowed". Report it through `onMappingError`
and halt as `undetermined`.

## Add conformance tests

Drive the new adapter through the shared harness in
`tests/unit/adapter-conformance.test.ts` so it agrees with the other adapters on
the verdict matrix, observer isolation and signal/timeout forwarding.

## Injected transport helper (offline tests)

Adapter tests must not make real network calls. Use an injected transport: pass
a stubbed `rpc.Server` (or the `server` field) whose methods return canned
responses, and assert the exact RPC call count.

```ts
import { PreFlightInterceptor } from "stellar-agent-guard-sdk";

const calls: string[] = [];
const server = {
  getAccount: async () => ({ sequenceNumber: () => "1" }),
  getLatestLedger: async () => {
    calls.push("getLatestLedger");
    return { sequence: 1 };
  },
  simulateTransaction: async () => ({
    minResourceFee: "100",
    result: { auth: [] },
    transactionData: { getReadOnly: () => [], getReadWrite: () => [] },
  }),
} as unknown as import("@stellar/stellar-sdk").rpc.Server;

const interceptor = new PreFlightInterceptor({
  server,
  networkPassphrase: "Test SDF Network ; September 2015",
  guard: "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44" as never,
  agent: {} as never,
  source: {} as never,
});

// ... drive the adapter, then assert `calls.length`.
```

The helper keeps adapter tests offline and lets them assert transport-level
behaviour such as URL handling and abort.
EOF
echo done