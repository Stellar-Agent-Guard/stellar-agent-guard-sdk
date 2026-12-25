# Framework Adapters API

The SDK provides plug-and-play middleware for AI agent orchestration frameworks.

## LangChain

```ts no-check: fragment expects interceptor from the surrounding example
import { createLangChainGuardMiddleware } from "stellar-agent-guard-sdk";

const middleware = createLangChainGuardMiddleware({
  interceptor,
  toContractCall: (request) => ({
    contractId: request.args.contractId,
    method: request.args.method,
    args: request.args.args,
  }),
});
```

Halts execution by returning without calling `handler(request)` if the interceptor blocks the planned action.

When the interceptor returns an `undetermined` verdict, the LangChain middleware returns an error `ToolMessage` (as it does for `blocked`) whose content carries the verdict's `detail`, and the tool body is never entered. It never throws for a guard verdict.

## ElizaOS

```ts no-check: fragment expects interceptor from the surrounding example
import { createGuardValidator } from "stellar-agent-guard-sdk";

const validate = createGuardValidator({
  interceptor,
  toContractCall: (message) => ({
    contractId: message.content.contractId,
    method: message.content.method,
    args: message.content.args,
  }),
});
```

Returns `false` from the action validator if the interceptor refuses the call, filtering the action out before execution.
When the interceptor returns an `undetermined` verdict, the ElizaOS validator returns `false` (fail-closed) and emits the verdict's `cause` through the validator's context so the runtime can surface it.

Optional pattern: an [ElizaOS policy status provider example](../examples/elizaos.md#policy-status-provider-example) reports the pause state and policy fingerprint before an action runs, using public SDK reads only and no new dependency.

## Fail-closed behaviour by verdict

The tables below state, for each adapter, what the framework does and what the
model sees for every verdict. "Tool body runs" answers whether the framework
handler/tool `execute` is entered. Timeout means the pre-flight check hit its
`timeoutMs` or was aborted and therefore produced an `undetermined` verdict.

### LangChain

| Verdict | Framework action | What the model sees | Tool body runs |
| --- | --- | --- | --- |
| `allowed` | Calls `handler(request)` and returns its result unchanged. | The tool result. | Yes |
| `blocked` | Returns an error `ToolMessage` carrying the `reason` and explanation; never calls `handler(request)`. | Error `ToolMessage` content naming the refusal reason. | No |
| `undetermined` | Returns an error `ToolMessage` carrying the verdict `detail`; never throws. | Error `ToolMessage` content with the undetermined detail. | No |
| `mapping error` | Returns an error `ToolMessage` naming the mapping failure (`AdapterMappingError` cause); `onMappingError` fires before `onBlocked`. | Error `ToolMessage` content naming the mapping failure. | No |
| `timeout` | The check yields `undetermined`, so the middleware returns an error `ToolMessage`. | Error `ToolMessage` content with the timeout/undetermined detail. | No |

### ElizaOS

| Verdict | Framework action | What the model sees | Tool body runs |
| --- | --- | --- | --- |
| `allowed` | `validate` returns `true` and the action proceeds to execution. | The action and its normal result. | Yes |
| `blocked` | `validate` returns `false`; `onBlocked` carries the `reason` and explanation. | Action filtered out (validator `false`). | No |
| `undetermined` | `validate` returns `false`; `onBlocked` surfaces `undetermined`; fails closed. | Action filtered out (validator `false`). | No |
| `mapping error` | `validate` returns `false`; `onMappingError` fires, then `onBlocked` reports `undetermined`. | Action filtered out (validator `false`). | No |
| `timeout` | The check yields `undetermined`; `validate` returns `false`; fails closed. | Action filtered out (validator `false`). | No |

### MCP

| Verdict | Framework action | What the model sees | Tool body runs |
| --- | --- | --- | --- |
| `allowed` | Calls the registered tool handler and returns its result unchanged. | The normal MCP tool result. | Yes |
| `blocked` | Returns an `isError: true` MCP result with the reason and explanation; the handler is never called. | MCP error result naming the refusal reason. | No |
| `undetermined` | Returns an `isError: true` MCP result with the verdict `detail`. | MCP error result with the undetermined detail. | No |
| `mapping error` | Returns an `isError: true` MCP result naming the mapping failure; `onMappingError` fires before `onBlocked`. | MCP error result naming the mapping failure. | No |
| `timeout` | The check yields `undetermined`, so the tool handler returns an `isError: true` result. | MCP error result with the timeout/undetermined detail. | No |

### Vercel AI SDK

| Verdict | Framework action | What the model sees | Tool body runs |
| --- | --- | --- | --- |
| `allowed` | Calls the wrapped `execute` and returns its result or async iterable unchanged. | The tool result or stream chunks. | Yes |
| `blocked` | Throws `GuardBlockedError` before `execute` is entered. | Thrown tool error in the AI SDK error stream. | No |
| `undetermined` | Throws `GuardUndeterminedError` (`PreFlightUndeterminedError`) before `execute` is entered. | Thrown tool error in the AI SDK error stream. | No |
| `mapping error` | Throws `GuardUndeterminedError` with the `AdapterMappingError` as `cause` before `execute` is entered. | Thrown tool error in the AI SDK error stream. | No |
| `timeout` | The check yields `undetermined`, so the wrapper throws `GuardUndeterminedError` before `execute`. | Thrown tool error in the AI SDK error stream. | No |

`tests/unit/adapter-conformance.test.ts` drives every adapter through these
verdicts and pins the documented rows that can be tested offline.

## Verdict handling parity

Both adapters consume the same interceptor verdicts but map them to different return shapes. The shared test harness in `tests/integration/adapters.test.ts` drives a single verdict-fixture table through both adapters and asserts the documented behavior below.

| Verdict                         | LangChain middleware                                                                           | ElizaOS validator                                                                             |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `admissible`                      | Calls `handler(request)` and returns its result (pass).                                                  | Returns `true` and the action proceeds to execution (pass).                                                  |
| `blocked(reason)`                 | Returns without calling `handler(request)`; the block message carries the verdict's `reason` (halt-with-message). | Returns `false`; the action is filtered out and the validator context carries the verdict's `reason` (halt-with-message).  |
| `undetermined(cause)`              | Returns an error `ToolMessage` carrying the verdict's `detail`; the tool body never runs (halt-with-message).            | Returns `false` (fail-closed); `onBlocked` surfaces `undetermined` (halt-with-message). |

## Call mapping and mapping failures

`toContractCall`/`toContractCalls` is application code, and the adapters pin one
contract for what it may return:

| Mapper result | Adapter behavior |
| --- | --- |
| A valid `ContractCall` (or ordered array) | The call(s) are checked before the handler runs. |
| `null` / empty array | Not fund-moving: the action is passed through untouched, with no invented verdict. |
| Throws, or returns a malformed value | **Fail-closed halt.** The handler never runs and the failure is reported as an `undetermined` halt (`AdapterMappingError` is the cause). LangChain returns an error `ToolMessage`, ElizaOS returns `false`, MCP returns `isError: true`, and the Vercel AI adapter throws `PreFlightUndeterminedError`. |

A malformed value is anything that is not `{ contract, fn, args }` with a
non-empty `contract` and `fn` and an array of `args`. Because the mapping failed
before any call existed, the `onBlocked` payload for this halt has
`kind: "undetermined"`, `reason: null` and no `call` field.

### `onMappingError` vs `onBlocked`

A mapping failure is safe but ambiguous: it halts as `undetermined`, the same
`kind` a failed enforcement run produces, so an operator alert cannot tell a
broken integration from a guard that never ruled. `onMappingError` (issue #453)
is the unambiguous signal. It fires once, immediately before the fail-closed
halt, on every adapter; `onBlocked` still fires afterwards for compatibility.

| Hook | Fires for | Payload | Use it for |
| --- | --- | --- | --- |
| `onMappingError` | Only a mapper that threw or returned a malformed call. Never for a guard verdict. | `{ adapter, tool, errorClass, error }`; `request` only when opted in. | Paging the team that owns the integration, grouping mapper bugs. |
| `onBlocked` | Every halt: a `blocked` refusal, an `undetermined` enforcement run, and (for compatibility) a mapping failure. | `{ adapter, kind, reason, call?, explanation }`. | Policy/operator alerting and audit trails. |

```ts no-check: fragment expects createLangChainGuardMiddleware from the surrounding example
createLangChainGuardMiddleware({
  interceptor,
  toContractCall,
  onMappingError: ({ adapter, tool, errorClass, error }) => {
    // Tool arguments are deliberately absent by default: they may contain
    // secrets and this sink is often a remote webhook.
    reportIntegrationBug({ adapter, tool, errorClass, message: error.message });
  },
  includeMappingErrorRequest: true, // opt in only for a trusted local sink
});
```

The hook is isolated exactly like `onBlocked`: a synchronous throw or a rejected
promise is swallowed (and reported to `blockedHookLogger` when supplied) and can
never resume the halted action.

```ts no-check: fragment expects createLangChainGuardMiddleware from the surrounding example
createLangChainGuardMiddleware({
  interceptor,
  toContractCall: (request) => {
    if (!request.toolCall.name.startsWith("stellar_")) return null; // not fund-moving
    return toContractCall(request.toolCall.args); // must be valid or throw
  },
  onBlocked: (info) => {
    // info.kind is "blocked" for a refusal and "undetermined" for a
    // mapping failure or a failed enforcement run.
    alert(info.explanation);
  },
});
```

## Observer hooks: never awaited, never unhandled

`onDecision`, `onBatchDecision`, and `onBlocked` are advisory. The adapters call them with a
try/catch **and** attach a rejection handler when the callback returns a
thenable, so an `async` sink is safe:

- a synchronous throw or a rejected promise is swallowed (and reported to
  `blockedHookLogger` when supplied);
- the hook is not awaited, so a slow sink cannot delay the guard or the handler;
- an observer failure can never turn a halt into an executed action, nor a pass
  into a refusal.

```ts no-check: fragment expects createLangChainGuardMiddleware from the surrounding example
createLangChainGuardMiddleware({
  interceptor,
  toContractCall,
  onBlocked: async (info) => {
    await fetch(WEBHOOK_URL, { method: "POST", body: JSON.stringify(info) });
  }, // a rejection here is isolated; it cannot un-block the action
  blockedHookLogger: logger, // optional: where the swallowed failure is reported
});
```

Without `blockedHookLogger` the SDK stays silent, exactly as before issue #314.

### Batch decisions: onBatchDecision summary hook

When using `toContractCalls` to check an ordered batch, `onDecision` fires once per call. For operators or telemetry pipelines requiring one single summary per action, supply optional `onBatchDecision`:

```ts no-check: fragment expects createLangChainGuardMiddleware from the surrounding example
createLangChainGuardMiddleware({
  interceptor,
  toContractCalls: (request) => mapBatch(request),
  onBatchDecision: ({ adapter, kind, verdicts, calls, correlationId }) => {
    // kind is "admissible" | "blocked" | "undetermined"
    console.log(`Action on ${adapter} overall outcome: ${kind} (${calls.length} call(s))`);
  },
});
```

`onBatchDecision` fires once after the entire batch is checked, before the handler runs or the refusal is returned. A single-call mapping (`toContractCall` or a 1-element array) does not fire it. Callback errors are isolated and never awaited.

## Cancellation and timeouts

Every adapter forwards `signal` and `timeoutMs` to the interceptor's
`check()`/`checkBatch()`, with no framework dependency:

```ts no-check: fragment expects createGuardValidator from the surrounding example
const controller = new AbortController();
const validate = createGuardValidator({
  interceptor,
  toContractCall,
  signal: controller.signal, // abort when the agent run is cancelled
  timeoutMs: 2_000, // bound each RPC call the check makes (0 disables)
});
```

`timeoutMs` defaults to the exported `DEFAULT_ADAPTER_TIMEOUT_MS`, which aliases
the pre-flight pipeline's `DEFAULT_RPC_TIMEOUT_MS` (30 000 ms per RPC call), so
wrappers and documentation can reference the same number instead of hard-coding
it. `timeoutMs: 0` is an explicit opt-out: the timeout is disabled and
cancellation is left to `signal`.

Where the host hook exposes an invocation signal, it is combined with the
adapter-level one rather than replacing it: `guardMcpToolHandler` forwards
`extra.signal` from the MCP SDK, and the LangChain middleware merges a `signal`
on the tool-call request (or on `request.runtime`) **and** a
`RunnableConfig.signal` passed to `wrapToolCall`. The merge uses
`AbortSignal.any()` where available and a small linked `AbortController`
otherwise; cancelling any one of them aborts the pre-flight check, so an
already-cancelled chain can never issue an RPC. ElizaOS's `validate` hook exposes
no invocation signal, so use the option-level `signal` there. A pre-aborted
signal or a fired timeout produces an `undetermined` verdict, which every adapter
fails closed on — it never becomes a silent pass. The forwarding itself is pinned
by `tests/unit/adapter-conformance.test.ts`.

## Vercel AI SDK

The AI SDK's language-model middleware sees tool calls only after the model has
already emitted them, so this adapter guards at the earliest pre-execution point
the SDK owns: the tool's own `execute` function (`ai` ≥ 4.1 / 5.x document
exactly this "wrap the tool function" pattern; tested against that structural
`Tool` shape).

```ts no-check: fragment expects interceptor from the surrounding example
import { createVercelAIGuard } from "stellar-agent-guard-sdk";

const guard = createVercelAIGuard({
  interceptor,
  toContractCall: ({ toolName, input }) =>
    toolName === "send_payment" ? toTransferCall(input) : null,
});

const sendPayment = guard("send_payment", {
  description: "Send SAC tokens from the guarded account",
  execute: async (input) => /* submit and return a result */ { ... },
});

// Pass `sendPayment` to generateText / streamText tools, or wrap it inside
// wrapLanguageModel's tool-wrapping hook — the guard verdict is decided before
// execute ever runs, in both placements.
```

Verdict → halt semantics, shared across all three adapters:

| Verdict | LangChain | ElizaOS | Vercel AI SDK |
|---|---|---|---|
| `admissible` | tool runs | validate returns `true` | tool `execute` runs |
| `blocked` | error `ToolMessage`, tool never entered | validate returns `false` | throws `GuardBlockedError` before `execute` |
| `undetermined` | error `ToolMessage`, tool never entered | validate returns `false` (fails closed) | throws `PreFlightUndeterminedError` before `execute` |
| mapping failure (throws/malformed) | error `ToolMessage` naming the mapping failure | validate returns `false` | throws `PreFlightUndeterminedError` with the `AdapterMappingError` cause |

Throwing on refusal is deliberate here: the AI SDK renders a thrown tool error
into its error stream, and a blocked call must not produce a tool *result* the
model could read as success. Because the refusal error is thrown before entering
the wrapped function body, `execute` never runs on a refusal — preventing unauthorized
operations, unexpected side-effects, or un-policy-checked spend. `ai` is an optional peer
capability — the adapter is written structurally, so the SDK takes no dependency on
the `ai` package.

### Streaming tool results

Streaming support level (issue #661): the guard gates **before the first chunk**.
An admissible tool `execute` may return an `AsyncIterable`; the wrapper returns
that stream untouched, does not buffer or inspect chunks, and does not read ahead
of the consumer. A blocked, undetermined, mapping-error or timed-out call throws
before `execute` is entered, so the stream never starts. Errors or an abort raised
mid-stream (for example when the tool's own `abortSignal` fires after the first
chunk) propagate to the consumer unchanged. The adapter's `signal` and `timeoutMs`
bound the pre-flight check only; they do not cancel an active stream.

See the [full runnable Vercel AI SDK example](../../examples/vercelai.ts) ([`examples/vercelai.ts`](../../examples/vercelai.ts)) for an end-to-end demonstration with both allowed and blocked tool invocations.

## Timeout and abort parity

Every adapter fails closed on a fired bound: an aborted signal or a timed-out
RPC yields an `undetermined` verdict, which the adapter turns into its
documented refusal (LangChain: error `ToolMessage`; ElizaOS: `false`; MCP:
`isError: true`; Vercel AI: `PreFlightUndeterminedError`). No adapter can turn
a bound into an `admissible` result.

| Adapter | Aborted signal | Fired timeout | RPC calls issued when pre-aborted |
|---|---|---|---|
| LangChain | error `ToolMessage` | error `ToolMessage` | 0 |
| ElizaOS | `false` | `false` | 0 |
| MCP | `isError: true` result | `isError: true` result | 0 |
| Vercel AI | throws `PreFlightUndeterminedError` | throws `PreFlightUndeterminedError` | 0 |

The forwarding is pinned by `tests/unit/adapter-conformance.test.ts`. Tests use
an injected clock (`FakeClock`) and a fake transport (a stubbed `rpc.Server`)
so no network is required; see the [adapter author guide](../adapter-author-guide.md).

## Migration from manual middleware

Teams that wrapped the interceptor by hand in a framework middleware can move to
the maintained adapters. The mapping, refusal shape and hook timing change; the
fail-closed defaults and the "no network on mapping failure" guarantee do not.

### LangChain

Before (manual):

```ts no-check: fragment expects createLangChainGuardMiddleware from the surrounding example
const middleware = {
  async wrapToolCall(request, handler) {
    const call = toContractCall(request);
    if (!call) return handler(request);
    const decision = await interceptor.check(call);
    if (!decision.allowed) {
      return { content: String(decision.detail), name: "guard", tool_call_id: request.toolCall.id ?? "", status: "error" };
    }
    return handler(request);
  },
};
```

After (maintained adapter):

```ts no-check: fragment expects createLangChainGuardMiddleware from the surrounding example
const middleware = createLangChainGuardMiddleware({
  interceptor,
  toContractCall,
  onBlocked: (info) => alert(info),
});
```

### ElizaOS

Before (manual):

```ts no-check: fragment expects createGuardValidator from the surrounding example
const validate = async (runtime, message, state) => {
  const call = toContractCall(message, state);
  if (!call) return true;
  const decision = await interceptor.check(call);
  return decision.allowed;
};
```

After (maintained adapter):

```ts no-check: fragment expects createGuardValidator from the surrounding example
const validate = createGuardValidator({
  interceptor,
  toContractCall,
  onBlocked: (info) => alert(info),
});
```

### MCP

Before (manual):

```ts no-check: fragment expects guardMcpToolHandler from the surrounding example
const guarded = async (args, extra) => {
  const call = toContractCall({ name: toolName, arguments: args });
  if (call) {
    const decision = await interceptor.check(call);
    if (!decision.allowed) {
      return { content: [{ type: "text", text: decision.detail }], isError: true };
    }
  }
  return handler(args, extra);
};
```

After (maintained adapter):

```ts no-check: fragment expects guardMcpToolHandler from the surrounding example
const guarded = guardMcpToolHandler(toolName, handler, {
  interceptor,
  toContractCall,
  onBlocked: (info) => alert(info),
});
```

### Vercel AI

Before (manual):

```ts no-check: fragment expects wrapToolWithGuard from the surrounding example
const wrapped = async (input, options) => {
  const call = toContractCall({ toolName, input });
  if (call) {
    const decision = await interceptor.check(call);
    if (!decision.allowed) throw new Error(decision.detail);
  }
  return execute(input, options);
};
```

After (maintained adapter):

```ts no-check: fragment expects createVercelAIGuard from the surrounding example
const guard = createVercelAIGuard({ interceptor, toContractCall });
const tool = guard(toolName, { execute });
```

### Behaviour changes

- Error class: manual glue often threw a plain `Error`; the adapters throw or
  return typed errors (`GuardBlockedError`, `GuardUndeterminedError`,
  `AdapterMappingError`) whose class is stable for `instanceof` checks.
- Blocked payload: the adapters freeze the `onBlocked` payload and, for
  LangChain, return an error `ToolMessage` carrying the contract reason and
  explanation. Manual glue may have returned a different shape.
- Hook timing: `onDecision` fires after the check resolves but before the
  handler runs; `onBlocked` fires after the halt is decided; `onMappingError`
  fires only for mapper failures, immediately before the halt. Hooks are never
  awaited and cannot resume a halted action.
- Mapping failures fail closed as `undetermined` with `AdapterMappingError` as
  the cause, instead of being swallowed or treated as "not fund-moving".

### What must not change

- Fail-closed defaults: `undetermined` never becomes a pass, in any adapter.
- No network on mapping failure: a mapper that throws or returns a malformed
  call halts before any RPC is issued.
- `null` / empty batch still means "not fund-moving" and passes through
  untouched, with no invented verdict.

## Batch decisions: worked example

A tool that performs several guarded calls can use `toContractCalls`. The
summary hook `onBatchDecision` reports one record per action, while per-call
verdicts remain authoritative.

```ts no-check: fragment expects createLangChainGuardMiddleware from the surrounding example
const middleware = createLangChainGuardMiddleware({
  interceptor,
  toContractCalls: (request) => [
    { contract: TOKEN, fn: "transfer", args: [/* approve 10 */] },
    { contract: TOKEN, fn: "transfer", args: [/* transfer 1000, blocked by cap */] },
  ],
  onDecision: (_request, verdict) => {
    // fires twice, once per call, in order
    console.log("per-call:", verdict.kind);
  },
  onBatchDecision: ({ adapter, kind, verdicts, calls }) => {
    // fires once, after all calls are checked
    const blocked = verdicts.filter((v) => !v.allowed).length;
    console.log(`${adapter}: ${kind} (${calls.length} calls, ${blocked} blocked)`);
  },
});
```

For the batch above the per-call output is `admissible` then `blocked`, and the
summary reports `blocked (2 calls, 1 blocked)`. The tool body never runs, because
the batch is all-or-nothing: a single refusal refuses the whole action.

The summary is **advisory**. Per-call decisions (and the first non-admissible
verdict) are authoritative for the halt; `onBatchDecision` exists for
telemetry and dashboards and cannot change the verdict. See the
[batch pre-flight docs](./interceptor.md) for staging semantics.

## Adapter author guide

See [docs/adapter-author-guide.md](../adapter-author-guide.md) for how to write
a new framework adapter, including the injected transport helper used to keep
adapter tests offline.
