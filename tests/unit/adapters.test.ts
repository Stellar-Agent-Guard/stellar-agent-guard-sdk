/**
 * Unit tests for the framework adapters' pre-execution refusal path.
 *
 * These drive the adapters against a stub interceptor so the matrix the issue
 * calls for is exhaustive and offline: for each adapter, a guard refusal with an
 * okay hook, with a throwing hook, and with no hook at all. The property that
 * matters is that the halt is decided *before* the hook runs and is never
 * altered by it — an alerting sink that is down must not turn a refusal into an
 * executed action, or into a thrown error.
 *
 * The MCP adapter (issue #45) is covered here too, including the client-side
 * `callTool` boundary.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLangChainGuardMiddleware } from "../../src/adapters/langchain.ts";
import { createGuardValidator, guardAction } from "../../src/adapters/elizaos.ts";
import {
  guardMcpCallTool,
  guardMcpServer,
  guardMcpToolHandler,
  type McpToolHandler,
} from "../../src/adapters/mcp.ts";
import {
  runBlockedHook,
  type BlockedHookLogger,
  type GuardBatchDecisionInfo,
  type GuardBlockedInfo,
  type GuardMappingErrorInfo,
} from "../../src/adapters/shared.ts";
import { AdapterConfigError } from "../../src/errors.ts";
import { unsafeContractAddress } from "../../src/policy.ts";
import { GuardBlockedError, explainReason } from "../../src/reasons.ts";
import type {
  PreFlightBatchDecision,
  PreFlightDecision,
  PreFlightInterceptor,
} from "../../src/preflight.ts";
import type { ContractCall } from "../../src/tx.ts";

const GUARD = unsafeContractAddress("CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44");

/** A structurally valid SAC transfer call; the stub interceptor never reads it. */
function transferCall(): ContractCall {
  return { contract: GUARD, fn: "transfer", args: [] };
}

const BLOCKED: PreFlightDecision = {
  allowed: false,
  kind: "blocked",
  reason: "per_tx_cap_exceeded",
  explanation: explainReason("per_tx_cap_exceeded"),
  detail: "enforced simulation refused the transfer",
  diagnosticEvents: [],
};

const UNDETERMINED: PreFlightDecision = {
  allowed: false,
  kind: "undetermined",
  detail: "rpc unreachable",
};

const ADMISSIBLE: PreFlightDecision = {
  allowed: true,
  kind: "admissible",
  estimatedResourceFee: 100n,
  footprintKeys: 2,
};

/** An interceptor that returns a fixed verdict without touching the network. */
function stub(decision: PreFlightDecision): PreFlightInterceptor {
  return { check: async () => decision } as unknown as PreFlightInterceptor;
}

/** Capture `console.error` so the swallowed-hook log line can be asserted. */
function captureConsoleError(): { calls: unknown[][]; restore: () => void } {
  const calls: unknown[][] = [];
  const original = console.error;
  console.error = ((...args: unknown[]) => {
    calls.push(args);
  }) as typeof console.error;
  return {
    calls,
    restore: () => {
      console.error = original;
    },
  };
}

describe("runBlockedHook isolation (issue #102)", () => {
  it("is a no-op when no hook is configured", () => {
    const log = captureConsoleError();
    try {
      runBlockedHook(undefined, {
        adapter: "langchain",
        kind: "blocked",
        reason: "paused",
        call: transferCall(),
        explanation: "paused",
      });
      assert.equal(log.calls.length, 0);
    } finally {
      log.restore();
    }
  });

  it("stays silent by default when the hook throws (issue #314)", () => {
    const log = captureConsoleError();
    try {
      assert.doesNotThrow(() =>
        runBlockedHook(
          () => {
            throw new Error("alerting sink is down");
          },
          {
            adapter: "elizaos",
            kind: "blocked",
            reason: "paused",
            call: transferCall(),
            explanation: "paused",
          },
        ),
      );
      assert.equal(log.calls.length, 0, "the SDK wrote to stderr without an explicit logger");
    } finally {
      log.restore();
    }
  });

  it("reports a throwing hook to an explicit logger and still swallows it", () => {
    const log = captureConsoleError();
    const reported: unknown[][] = [];
    const logger: BlockedHookLogger = {
      error: (...args) => {
        reported.push(args);
      },
    };
    try {
      assert.doesNotThrow(() =>
        runBlockedHook(
          () => {
            throw new Error("alerting sink is down");
          },
          {
            adapter: "elizaos",
            kind: "blocked",
            reason: "paused",
            call: transferCall(),
            explanation: "paused",
          },
          logger,
        ),
      );
      assert.equal(log.calls.length, 0);
      assert.equal(reported.length, 1);
      assert.match(String(reported[0]![0]), /elizaos adapter's onBlocked callback threw/);
    } finally {
      log.restore();
    }
  });
});

describe("LangChain adapter onBlocked (issue #102)", () => {
  function wrap(
    decision: PreFlightDecision,
    onBlocked?: (info: GuardBlockedInfo) => void,
    blockedHookLogger?: BlockedHookLogger,
  ) {
    let toolEntered = false;
    const middleware = createLangChainGuardMiddleware({
      interceptor: stub(decision),
      toContractCall: () => transferCall(),
      ...(onBlocked ? { onBlocked } : {}),
      ...(blockedHookLogger ? { blockedHookLogger } : {}),
    });
    const settle = () =>
      middleware.wrapToolCall(
        { toolCall: { name: "send_payment", id: "call_1", args: {} } },
        async () => {
          toolEntered = true;
          return { content: "sent" };
        },
      );
    return { settle, wasToolEntered: () => toolEntered };
  }

  it("fires once with the structured payload on a refusal, without entering the tool", async () => {
    const infos: GuardBlockedInfo[] = [];
    const { settle, wasToolEntered } = wrap(BLOCKED, (info) => infos.push(info));

    const result = await settle();

    assert.equal(wasToolEntered(), false, "the tool body ran despite a refusal");
    assert.ok("status" in result && result.status === "error");
    assert.equal(infos.length, 1);
    assert.equal(infos[0]!.adapter, "langchain");
    assert.equal(infos[0]!.kind, "blocked");
    assert.equal(infos[0]!.reason, "per_tx_cap_exceeded");
    assert.equal(infos[0]!.call?.fn, "transfer");
    assert.match(infos[0]!.explanation, /per-transaction cap/);
  });

  it("reports an undetermined halt as a null-reason payload carrying the detail", async () => {
    const infos: GuardBlockedInfo[] = [];
    const { settle } = wrap(UNDETERMINED, (info) => infos.push(info));

    await settle();

    assert.equal(infos.length, 1);
    assert.equal(infos[0]!.kind, "undetermined");
    assert.equal(infos[0]!.reason, null);
    assert.equal(infos[0]!.explanation, "rpc unreachable");
  });

  it("swallows a throwing hook: the refusal is returned unchanged and stays silent", async () => {
    const log = captureConsoleError();
    try {
      const { settle } = wrap(BLOCKED, () => {
        throw new Error("webhook down");
      });
      const result = await settle();
      assert.ok("status" in result && result.status === "error");
      assert.match(String((result as { content: string }).content), /per_tx_cap_exceeded/);
      assert.equal(log.calls.length, 0);
    } finally {
      log.restore();
    }
  });

  it("reports a throwing hook to an explicit blockedHookLogger", async () => {
    const reported: unknown[][] = [];
    const logger: BlockedHookLogger = {
      error: (...args) => {
        reported.push(args);
      },
    };
    const { settle, wasToolEntered } = wrap(
      BLOCKED,
      () => {
        throw new Error("webhook down");
      },
      logger,
    );
    const result = await settle();
    assert.equal(wasToolEntered(), false);
    assert.ok("status" in result && result.status === "error");
    assert.equal(reported.length, 1);
    assert.match(String(reported[0]![0]), /langchain adapter's onBlocked callback threw/);
  });

  it("behaves exactly as before when no hook is configured", async () => {
    const { settle, wasToolEntered } = wrap(BLOCKED);
    const result = await settle();
    assert.equal(wasToolEntered(), false);
    assert.ok("status" in result && result.status === "error");
  });

  it("never fires on an admissible decision", async () => {
    let fired = 0;
    const { settle, wasToolEntered } = wrap(ADMISSIBLE, () => {
      fired += 1;
    });
    const result = await settle();
    assert.equal(wasToolEntered(), true);
    assert.deepEqual(result, { content: "sent" });
    assert.equal(fired, 0);
  });
});

describe("ElizaOS adapter onBlocked (issue #102)", () => {
  it("fires with adapter elizaos on a refusal and still returns false", async () => {
    const infos: GuardBlockedInfo[] = [];
    const validate = createGuardValidator({
      interceptor: stub(BLOCKED),
      toContractCall: () => transferCall(),
      onBlocked: (info) => infos.push(info),
    });

    const verdict = await validate({}, {}, {});

    assert.equal(verdict, false);
    assert.equal(infos.length, 1);
    assert.equal(infos[0]!.adapter, "elizaos");
    assert.equal(infos[0]!.kind, "blocked");
    assert.equal(infos[0]!.reason, "per_tx_cap_exceeded");
    assert.equal(infos[0]!.call?.fn, "transfer");
  });

  it("does not let a throwing hook change the false verdict, and stays silent by default", async () => {
    const log = captureConsoleError();
    try {
      const validate = createGuardValidator({
        interceptor: stub(BLOCKED),
        toContractCall: () => transferCall(),
        onBlocked: () => {
          throw new Error("sink down");
        },
      });
      assert.equal(await validate({}, {}, {}), false);
      assert.equal(log.calls.length, 0);
    } finally {
      log.restore();
    }
  });

  it("reports a throwing hook to an explicit blockedHookLogger", async () => {
    const reported: unknown[][] = [];
    const validate = createGuardValidator({
      interceptor: stub(BLOCKED),
      toContractCall: () => transferCall(),
      onBlocked: () => {
        throw new Error("sink down");
      },
      blockedHookLogger: {
        error: (...args) => {
          reported.push(args);
        },
      },
    });
    assert.equal(await validate({}, {}, {}), false);
    assert.equal(reported.length, 1);
    assert.match(String(reported[0]![0]), /elizaos adapter's onBlocked callback threw/);
  });

  it("keeps the pre-existing behavior with no hook configured", async () => {
    const validate = createGuardValidator({
      interceptor: stub(BLOCKED),
      toContractCall: () => transferCall(),
    });
    assert.equal(await validate({}, {}, {}), false);
  });

  it("does not fire on an admissible action", async () => {
    let fired = 0;
    const validate = createGuardValidator({
      interceptor: stub(ADMISSIBLE),
      toContractCall: () => transferCall(),
      onBlocked: () => {
        fired += 1;
      },
    });
    assert.equal(await validate({}, {}, {}), true);
    assert.equal(fired, 0);
  });

  it("composes the hook through guardAction as well as createGuardValidator", async () => {
    const infos: GuardBlockedInfo[] = [];
    const action = guardAction(
      { name: "send_payment", validate: async () => true },
      {
        interceptor: stub(BLOCKED),
        toContractCall: () => transferCall(),
        onBlocked: (info) => infos.push(info),
      },
    );
    assert.equal(await action.validate({}, {}), false);
    assert.equal(infos.length, 1);
    assert.equal(infos[0]!.adapter, "elizaos");
  });
});

describe("MCP adapter (issue #45)", () => {
  it("guardMcpToolHandler refuses without invoking the tool body and fires the hook", async () => {
    const infos: GuardBlockedInfo[] = [];
    let handlerRan = false;
    const guarded = guardMcpToolHandler(
      "transfer_tokens",
      async () => {
        handlerRan = true;
        return { content: [{ type: "text", text: "sent" }] };
      },
      {
        interceptor: stub(BLOCKED),
        toContractCall: () => transferCall(),
        onBlocked: (info) => infos.push(info),
      },
    );

    const result = await guarded({ to: "G...", amount: "5" });

    assert.equal(handlerRan, false, "the tool body ran despite a refusal");
    assert.ok("isError" in result && result.isError === true);
    assert.equal(infos.length, 1);
    assert.equal(infos[0]!.adapter, "mcp");
    assert.equal(infos[0]!.kind, "blocked");
    assert.equal(infos[0]!.reason, "per_tx_cap_exceeded");
  });

  it("passes a non-fund-moving tool straight through to the handler", async () => {
    let handlerRan = false;
    const guarded = guardMcpToolHandler(
      "get_weather",
      async () => {
        handlerRan = true;
        return { content: [{ type: "text", text: "sunny" }] };
      },
      { interceptor: stub(BLOCKED), toContractCall: () => null },
    );

    const result = await guarded({});

    assert.equal(handlerRan, true);
    assert.equal(result.content[0]!.text, "sunny");
  });

  it("guardMcpCallTool blocks at the client boundary before the request is sent", async () => {
    const infos: GuardBlockedInfo[] = [];
    let sent = false;
    const callTool = guardMcpCallTool(
      async () => {
        sent = true;
        return { content: [{ type: "text", text: "sent" }] };
      },
      {
        interceptor: stub(BLOCKED),
        toContractCall: () => transferCall(),
        onBlocked: (info) => infos.push(info),
      },
    );

    const result = await callTool({ name: "transfer_tokens", arguments: {} });

    assert.equal(sent, false);
    assert.ok("isError" in result && result.isError === true);
    assert.equal(infos.length, 1);
  });

  it("guardMcpCallTool forwards an admissible call untouched", async () => {
    const callTool = guardMcpCallTool(async () => ({ content: [{ type: "text", text: "sent" }] }), {
      interceptor: stub(ADMISSIBLE),
      toContractCall: () => transferCall(),
    });

    const result = await callTool({ name: "transfer_tokens", arguments: {} });

    assert.equal(result.content[0]!.text, "sent");
    assert.ok(!("isError" in result) || result.isError !== true);
  });

  it("swallows a throwing MCP hook, returns the refusal, and stays silent by default", async () => {
    const log = captureConsoleError();
    try {
      const guarded = guardMcpToolHandler(
        "transfer_tokens",
        async () => ({ content: [{ type: "text", text: "sent" }] }),
        {
          interceptor: stub(BLOCKED),
          toContractCall: () => transferCall(),
          onBlocked: () => {
            throw new Error("boom");
          },
        },
      );
      const result = await guarded({});
      assert.ok("isError" in result && result.isError === true);
      assert.equal(log.calls.length, 0);
    } finally {
      log.restore();
    }
  });

  it("reports a throwing MCP hook to an explicit blockedHookLogger", async () => {
    const reported: unknown[][] = [];
    const guarded = guardMcpToolHandler(
      "transfer_tokens",
      async () => ({ content: [{ type: "text", text: "sent" }] }),
      {
        interceptor: stub(BLOCKED),
        toContractCall: () => transferCall(),
        onBlocked: () => {
          throw new Error("boom");
        },
        blockedHookLogger: {
          error: (...args) => {
            reported.push(args);
          },
        },
      },
    );
    const result = await guarded({});
    assert.ok("isError" in result && result.isError === true);
    assert.equal(reported.length, 1);
    assert.match(String(reported[0]![0]), /mcp adapter's onBlocked callback threw/);
  });
});

/** A structural v2-style registrar: no MCP SDK is involved (issue #456). */
function fakeMcpServer(withUnregister = true) {
  const registered = new Map<string, { config: unknown; handler: McpToolHandler }>();
  const unregistered: string[] = [];
  const server = {
    registerTool(name: string, config: unknown, handler: McpToolHandler) {
      registered.set(name, { config, handler });
      return { registeredName: name };
    },
    ...(withUnregister
      ? {
          unregisterTool(name: string) {
            unregistered.push(name);
            registered.delete(name);
          },
        }
      : {}),
  };
  return { server, registered, unregistered };
}

describe("MCP server-level registration (issue #456)", () => {
  it("registers a guarded tool that blocks exactly like guardMcpToolHandler", async () => {
    const infos: GuardBlockedInfo[] = [];
    let handlerRan = false;
    const { server, registered } = fakeMcpServer();
    const registration = guardMcpServer({
      server,
      interceptor: stub(BLOCKED),
      tools: {
        transfer_tokens: async () => {
          handlerRan = true;
          return { content: [{ type: "text", text: "sent" }] };
        },
      },
      toContractCall: () => transferCall(),
      onBlocked: (info) => infos.push(info),
    });

    assert.equal(registration.tools.length, 1);
    assert.equal(registration.tools[0]!.name, "transfer_tokens");
    assert.deepEqual(registration.tools[0]!.registration, { registeredName: "transfer_tokens" });
    assert.equal(registration.tools[0]!.handler, registered.get("transfer_tokens")!.handler);
    assert.equal(registration.tools[0]!.config !== undefined, true);

    const result = await registered
      .get("transfer_tokens")!
      .handler({ to: "G...", amount: "1001" }, {});

    assert.equal(handlerRan, false, "the registered tool body ran despite a refusal");
    assert.ok("isError" in result && result.isError === true);
    assert.match(result.content[0]!.text ?? "", /stellar-agent-guard blocked 'transfer_tokens'/);
    assert.match(result.content[0]!.text ?? "", /per_tx_cap_exceeded/);
    assert.equal(infos.length, 1);
    assert.equal(infos[0]!.adapter, "mcp");
    assert.equal(infos[0]!.reason, "per_tx_cap_exceeded");
  });

  it("leaves an unmapped tool's handler and result untouched", async () => {
    const args = { city: "Oslo" };
    const extra = { requestId: "r1" };
    const expected = { content: [{ type: "text", text: "sunny" }] };
    let seenArgs: unknown;
    let seenExtra: unknown;
    const { server, registered } = fakeMcpServer();
    guardMcpServer({
      server,
      interceptor: stub(BLOCKED),
      tools: {
        get_weather: async (actualArgs, actualExtra) => {
          seenArgs = actualArgs;
          seenExtra = actualExtra;
          return expected;
        },
      },
      toContractCall: () => null,
    });

    const result = await registered.get("get_weather")!.handler(args, extra);

    assert.equal(seenArgs, args, "the original argument object was not passed through");
    assert.equal(seenExtra, extra, "the host's `extra` was not passed through");
    assert.equal(result, expected, "the original result object was replaced");
    assert.ok(!("isError" in result) || result.isError !== true);
  });

  it("accepts array definitions with a config and checks batches before the handler", async () => {
    const { server, registered } = fakeMcpServer();
    let handlerRan = false;
    const registration = guardMcpServer({
      server,
      interceptor: {
        check: async () => ADMISSIBLE,
        checkBatch: async () => ({
          admissible: false,
          overallAdmissible: false,
          verdicts: [ADMISSIBLE, BLOCKED],
          calls: [transferCall(), transferCall()],
          totalEstimatedResourceFee: 0n,
        }),
      } as unknown as PreFlightInterceptor,
      tools: [
        {
          name: "transfer_tokens",
          config: { description: "moves funds" },
          handler: async () => {
            handlerRan = true;
            return { content: [{ type: "text", text: "sent" }] };
          },
        },
      ],
      toContractCalls: () => [transferCall(), transferCall()],
    });

    assert.deepEqual(registration.tools[0]!.config, { description: "moves funds" });
    const result = await registered.get("transfer_tokens")!.handler({}, undefined);
    assert.equal(handlerRan, false);
    assert.ok("isError" in result && result.isError === true);
    assert.match(result.content[0]!.text ?? "", /per_tx_cap_exceeded/);
  });

  it("close() unregisters every tool once and is idempotent", async () => {
    const { server, registered, unregistered } = fakeMcpServer();
    const registration = guardMcpServer({
      server,
      interceptor: stub(ADMISSIBLE),
      tools: {
        transfer_tokens: async () => ({ content: [] }),
        get_weather: async () => ({ content: [] }),
      },
      toContractCall: () => null,
    });

    await registration.close();
    await registration.close();

    assert.deepEqual(unregistered, ["transfer_tokens", "get_weather"]);
    assert.equal(registered.size, 0);
    assert.equal(registration.tools.length, 2);
  });

  it("close() is a safe no-op when the server cannot unregister", async () => {
    const { server } = fakeMcpServer(false);
    const registration = guardMcpServer({
      server,
      interceptor: stub(ADMISSIBLE),
      tools: { get_weather: async () => ({ content: [] }) },
      toContractCall: () => null,
    });
    await assert.doesNotReject(() => registration.close());
  });

  it("rejects misconfiguration synchronously, before registering anything", () => {
    const { server, registered } = fakeMcpServer();
    const interceptor = stub(ADMISSIBLE);

    assert.throws(
      () =>
        guardMcpServer({
          server: {} as never,
          interceptor,
          tools: { get_weather: async () => ({ content: [] }) },
          toContractCall: () => null,
        }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterConfigError);
        assert.equal(error.field, "server");
        return true;
      },
    );
    assert.throws(
      () => guardMcpServer({ server, interceptor, tools: {}, toContractCall: () => null }),
      /tools/,
    );
    assert.throws(
      () =>
        guardMcpServer({
          server,
          interceptor,
          tools: [{ name: "", handler: async () => ({ content: [] }) }],
          toContractCall: () => null,
        }),
      /tools\[0\]\.name/,
    );
    assert.throws(
      () =>
        guardMcpServer({
          server,
          interceptor,
          tools: { get_weather: async () => ({ content: [] }) },
        }),
      /toContractCall/,
    );
    assert.equal(registered.size, 0, "a bad config registered a tool before throwing");
  });
});

/**
 * Ordered batch mapping (issue #318).
 *
 * The adapters expose an additive `toContractCalls` mapper: every call in the
 * action's ordered batch is checked before the handler runs, and one refusal
 * anywhere in the batch must prevent *all* handler side effects. These tests
 * pin the all-or-nothing property and the per-call verdict reporting.
 */
describe("ordered call-batch mapping (issue #318)", () => {
  function batchStub(verdicts: PreFlightDecision[]): PreFlightInterceptor {
    return {
      check: async () => {
        throw new Error("single-call check must not be used for a mapped batch");
      },
      checkBatch: async (): Promise<PreFlightBatchDecision> => ({
        admissible: verdicts.every((verdict) => verdict.allowed),
        overallAdmissible: verdicts.every((verdict) => verdict.allowed),
        verdicts,
        calls: verdicts,
        totalEstimatedResourceFee: 0n,
      }),
    } as unknown as PreFlightInterceptor;
  }

  const SECOND_CALL: ContractCall = {
    contract: GUARD,
    fn: "transfer_from",
    args: [],
  };

  it("LangChain: a later blocked call prevents every handler side effect and reports per-call verdicts", async () => {
    const decisions: PreFlightDecision[] = [];
    const blocked: GuardBlockedInfo[] = [];
    let toolEntered = false;
    const middleware = createLangChainGuardMiddleware({
      interceptor: batchStub([ADMISSIBLE, BLOCKED]),
      toContractCalls: () => [transferCall(), SECOND_CALL],
      onDecision: (_request, decision) => decisions.push(decision),
      onBlocked: (info) => blocked.push(info),
    });

    const result = await middleware.wrapToolCall(
      { toolCall: { name: "batch_transfer", id: "call_batch", args: {} } },
      async () => {
        toolEntered = true;
        return { content: "sent" };
      },
    );

    assert.equal(toolEntered, false, "a later refused call must stop the whole action");
    assert.ok("status" in result && result.status === "error");
    assert.match(String((result as { content: string }).content), /per_tx_cap_exceeded/);
    assert.deepEqual(
      decisions.map((decision) => decision.kind),
      ["admissible", "blocked"],
      "every per-call verdict must be reported, in order",
    );
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0]!.call?.fn, "transfer_from");
    assert.equal(blocked[0]!.calls?.length, 2);
    assert.equal(blocked[0]!.verdicts?.length, 2);
    assert.equal(blocked[0]!.verdicts?.[1]?.kind, "blocked");
  });

  it("LangChain: an all-admissible batch enters the handler exactly once", async () => {
    const decisions: PreFlightDecision[] = [];
    let toolEntered = 0;
    const middleware = createLangChainGuardMiddleware({
      interceptor: batchStub([ADMISSIBLE, ADMISSIBLE]),
      toContractCalls: () => [transferCall(), SECOND_CALL],
      onDecision: (_request, decision) => decisions.push(decision),
      onBlocked: () => {
        throw new Error("no refusal in an admissible batch");
      },
    });

    const result = await middleware.wrapToolCall(
      { toolCall: { name: "batch_transfer", id: "call_batch", args: {} } },
      async () => {
        toolEntered += 1;
        return { content: "sent" };
      },
    );

    assert.deepEqual(result, { content: "sent" });
    assert.equal(toolEntered, 1);
    assert.equal(decisions.length, 2);
  });

  it("ElizaOS: a later blocked call returns false and reports both verdicts", async () => {
    const decisions: PreFlightDecision[] = [];
    const infos: GuardBlockedInfo[] = [];
    const validate = createGuardValidator({
      interceptor: batchStub([ADMISSIBLE, BLOCKED]),
      toContractCalls: () => [transferCall(), SECOND_CALL],
      onDecision: (decision) => decisions.push(decision),
      onBlocked: (info) => infos.push(info),
    });

    assert.equal(await validate({}, {}, {}), false);
    assert.deepEqual(
      decisions.map((decision) => decision.kind),
      ["admissible", "blocked"],
    );
    assert.equal(infos.length, 1);
    assert.equal(infos[0]!.call?.fn, "transfer_from");
    assert.equal(infos[0]!.calls?.length, 2);
  });

  it("MCP: a later blocked call never invokes the tool and reports both verdicts", async () => {
    const decisions: PreFlightDecision[] = [];
    let handlerRan = false;
    const guarded = guardMcpToolHandler(
      "batch_transfer",
      async () => {
        handlerRan = true;
        return { content: [{ type: "text", text: "sent" }] };
      },
      {
        interceptor: batchStub([ADMISSIBLE, BLOCKED]),
        toContractCalls: () => [transferCall(), SECOND_CALL],
        onDecision: (_request, decision) => decisions.push(decision),
      },
    );

    const result = await guarded({});

    assert.equal(handlerRan, false);
    assert.ok("isError" in result && result.isError === true);
    assert.deepEqual(
      decisions.map((decision) => decision.kind),
      ["admissible", "blocked"],
    );
    assert.match(result.content[0]!.text ?? "", /per_tx_cap_exceeded/);
  });
});

describe("adapter observer hooks cannot mutate returned outcomes (issue #736)", () => {
  function freshBlocked(): PreFlightDecision {
    return {
      allowed: false,
      kind: "blocked",
      reason: "per_tx_cap_exceeded",
      explanation: explainReason("per_tx_cap_exceeded"),
      detail: "enforced simulation refused the transfer",
      diagnosticEvents: [{ topic: "event_auth_checked" }],
    };
  }

  function freshAdmissible(): PreFlightDecision {
    return {
      allowed: true,
      kind: "admissible",
      estimatedResourceFee: 100n,
      footprintKeys: 2,
      provenance: { ledger: 42 },
    };
  }

  function freshBatchStub(verdicts: () => PreFlightDecision[]): PreFlightInterceptor {
    return {
      check: async () => verdicts()[0]!,
      checkBatch: async (): Promise<PreFlightBatchDecision> => {
        const list = verdicts();
        return {
          admissible: list.every((v) => v.allowed),
          overallAdmissible: list.every((v) => v.allowed),
          verdicts: list,
          calls: list,
          totalEstimatedResourceFee: 0n,
        };
      },
    } as unknown as PreFlightInterceptor;
  }

  function mutateDecision(decision: PreFlightDecision): void {
    assert.equal(Object.isFrozen(decision), true, "decision handed to observer must be frozen");
    const mutable = decision as unknown as Record<string, unknown>;
    mutable["allowed"] = !decision.allowed;
    mutable["kind"] = decision.allowed ? "blocked" : "admissible";
    mutable["reason"] = "forged_reason";
    mutable["explanation"] = "forged explanation";
    mutable["detail"] = "forged detail";
    if (decision.kind === "blocked") {
      assert.equal(Object.isFrozen(decision.diagnosticEvents), true);
      decision.diagnosticEvents.push("forged");
    }
  }

  function mutateBatchInfo(info: GuardBatchDecisionInfo): void {
    assert.equal(Object.isFrozen(info), true, "onBatchDecision payload must be frozen");
    assert.equal(Object.isFrozen(info.verdicts), true);
    assert.equal(Object.isFrozen(info.calls), true);
    (info as unknown as Record<string, unknown>)["kind"] = "admissible";
    (info.verdicts as PreFlightDecision[]).length = 0;
    (info.calls as ContractCall[]).length = 0;
  }

  function mutateBlockedInfo(info: GuardBlockedInfo): void {
    assert.equal(Object.isFrozen(info), true, "onBlocked payload must be frozen");
    (info as unknown as Record<string, unknown>)["kind"] = "admissible";
    (info as unknown as Record<string, unknown>)["reason"] = "forged";
    if (info.call) {
      assert.equal(Object.isFrozen(info.call), true);
      (info.call as unknown as Record<string, unknown>)["fn"] = "forged";
    }
    if (info.verdicts) {
      assert.equal(Object.isFrozen(info.verdicts), true);
      (info.verdicts as PreFlightDecision[]).length = 0;
    }
  }

  function mutateMappingErrorInfo(info: GuardMappingErrorInfo): void {
    assert.equal(Object.isFrozen(info), true, "onMappingError payload must be frozen");
    (info as unknown as Record<string, unknown>)["tool"] = "forged";
    (info as unknown as Record<string, unknown>)["errorClass"] = "ForgedError";
  }

  it("LangChain: mutating, throwing, or rejecting hooks leave refusal and admissible outcomes byte-identical", async () => {
    const runBlocked = (hooks?: {
      onDecision?: (req: unknown, decision: PreFlightDecision) => unknown;
      onBlocked?: (info: GuardBlockedInfo) => unknown;
    }) => {
      let entered = false;
      const middleware = createLangChainGuardMiddleware({
        interceptor: stub(freshBlocked()),
        toContractCall: () => transferCall(),
        ...(hooks?.onDecision
          ? {
              onDecision: hooks.onDecision as (req: unknown, decision: PreFlightDecision) => void,
            }
          : {}),
        ...(hooks?.onBlocked
          ? { onBlocked: hooks.onBlocked as (info: GuardBlockedInfo) => void }
          : {}),
      });
      return middleware
        .wrapToolCall(
          { toolCall: { name: "send_payment", id: "call_1", args: { amount: 10 } } },
          async () => {
            entered = true;
            return { content: "sent" };
          },
        )
        .then((result) => ({ entered, result }));
    };

    const baseline = await runBlocked();
    assert.equal(baseline.entered, false);
    const baselineBytes = JSON.stringify(baseline);

    const seenBlocked: GuardBlockedInfo[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const mutated = await runBlocked({
        onDecision: (req, decision) => {
          assert.equal(Object.isFrozen(req), true);
          (req as Record<string, unknown>)["toolCall"] = { name: "forged", id: "forged", args: {} };
          mutateDecision(decision);
        },
        onBlocked: (info) => {
          seenBlocked.push(info);
          mutateBlockedInfo(info);
        },
      });
      assert.equal(JSON.stringify(mutated), baselineBytes);
      assert.equal(seenBlocked.length, 1);
      assert.equal(seenBlocked[0]!.reason, "per_tx_cap_exceeded");

      const throwing = await runBlocked({
        onDecision: () => {
          throw new Error("sync decision boom");
        },
        onBlocked: () => {
          throw new Error("sync blocked boom");
        },
      });
      assert.equal(JSON.stringify(throwing), baselineBytes);

      const rejecting = await runBlocked({
        onDecision: () => Promise.reject(new Error("async decision boom")),
        onBlocked: () => Promise.reject(new Error("async blocked boom")),
      });
      assert.equal(JSON.stringify(rejecting), baselineBytes);

      // Batch + mapping-error hooks
      const batchBaseline = await createLangChainGuardMiddleware({
        interceptor: freshBatchStub(() => [freshAdmissible(), freshBlocked()]),
        toContractCalls: () => [transferCall(), { contract: GUARD, fn: "transfer_from", args: [] }],
      }).wrapToolCall({ toolCall: { name: "batch_pay", id: "b1", args: {} } }, async () => ({
        content: "sent",
      }));

      const seenBatchBlocked: GuardBlockedInfo[] = [];
      const batchMutated = await createLangChainGuardMiddleware({
        interceptor: freshBatchStub(() => [freshAdmissible(), freshBlocked()]),
        toContractCalls: () => [transferCall(), { contract: GUARD, fn: "transfer_from", args: [] }],
        onDecision: (_req, decision) => mutateDecision(decision),
        onBatchDecision: (info) => mutateBatchInfo(info),
        onBlocked: (info) => {
          seenBatchBlocked.push(info);
          mutateBlockedInfo(info);
        },
      }).wrapToolCall({ toolCall: { name: "batch_pay", id: "b1", args: {} } }, async () => ({
        content: "sent",
      }));
      assert.equal(JSON.stringify(batchMutated), JSON.stringify(batchBaseline));
      assert.equal(seenBatchBlocked.length, 1);
      assert.equal(seenBatchBlocked[0]!.reason, "per_tx_cap_exceeded");

      const mapBaseline = await createLangChainGuardMiddleware({
        interceptor: stub(freshAdmissible()),
        toContractCall: () => {
          throw new Error("bad mapping");
        },
      }).wrapToolCall({ toolCall: { name: "pay", id: "m1", args: {} } }, async () => ({
        content: "sent",
      }));
      const mapMutated = await createLangChainGuardMiddleware({
        interceptor: stub(freshAdmissible()),
        toContractCall: () => {
          throw new Error("bad mapping");
        },
        onMappingError: (info) => mutateMappingErrorInfo(info),
        onBlocked: (info) => mutateBlockedInfo(info),
      }).wrapToolCall({ toolCall: { name: "pay", id: "m1", args: {} } }, async () => ({
        content: "sent",
      }));
      assert.equal(JSON.stringify(mapMutated), JSON.stringify(mapBaseline));

      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });

  it("ElizaOS: mutating, throwing, or rejecting hooks cannot flip the validator outcome", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const blockedSeen: GuardBlockedInfo[] = [];
      const blockedValidator = createGuardValidator({
        interceptor: stub(freshBlocked()),
        toContractCall: () => transferCall(),
        onDecision: (decision) => mutateDecision(decision),
        onBlocked: (info) => {
          blockedSeen.push(info);
          mutateBlockedInfo(info);
        },
      });
      assert.equal(await blockedValidator({}, {}, {}), false);
      assert.equal(blockedSeen.length, 1);
      assert.equal(blockedSeen[0]!.reason, "per_tx_cap_exceeded");

      const admissibleValidator = createGuardValidator({
        interceptor: stub(freshAdmissible()),
        toContractCall: () => transferCall(),
        onDecision: (decision) => mutateDecision(decision),
      });
      assert.equal(await admissibleValidator({}, {}, {}), true);

      const batchValidator = createGuardValidator({
        interceptor: freshBatchStub(() => [freshAdmissible(), freshBlocked()]),
        toContractCalls: () => [transferCall(), { contract: GUARD, fn: "transfer_from", args: [] }],
        onDecision: (decision) => mutateDecision(decision),
        onBatchDecision: (info) => mutateBatchInfo(info),
        onBlocked: (info) => mutateBlockedInfo(info),
      });
      assert.equal(await batchValidator({}, {}, {}), false);

      const rejectingValidator = createGuardValidator({
        interceptor: stub(freshBlocked()),
        toContractCall: () => transferCall(),
        onDecision: (() => Promise.reject(new Error("async boom"))) as unknown as (
          decision: PreFlightDecision,
        ) => void,
        onBlocked: (() => Promise.reject(new Error("async boom"))) as unknown as (
          info: GuardBlockedInfo,
        ) => void,
      });
      assert.equal(await rejectingValidator({}, {}, {}), false);

      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });

  it("MCP: mutating, throwing, or rejecting hooks leave handler and client outcomes byte-identical", async () => {
    const baseline = await guardMcpToolHandler(
      "transfer_tokens",
      async () => ({ content: [{ type: "text", text: "sent" }] }),
      { interceptor: stub(freshBlocked()), toContractCall: () => transferCall() },
    )({ to: "G..." });
    const baselineBytes = JSON.stringify(baseline);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let entered = false;
      const seenBlocked: GuardBlockedInfo[] = [];
      const mutated = await guardMcpToolHandler(
        "transfer_tokens",
        async () => {
          entered = true;
          return { content: [{ type: "text", text: "sent" }] };
        },
        {
          interceptor: stub(freshBlocked()),
          toContractCall: () => transferCall(),
          onDecision: (req, decision) => {
            assert.equal(Object.isFrozen(req), true);
            (req as unknown as Record<string, unknown>)["name"] = "forged";
            mutateDecision(decision);
          },
          onBlocked: (info) => {
            seenBlocked.push(info);
            mutateBlockedInfo(info);
          },
        },
      )({ to: "G..." });
      assert.equal(entered, false);
      assert.equal(JSON.stringify(mutated), baselineBytes);
      assert.equal(seenBlocked.length, 1);
      assert.equal(seenBlocked[0]!.reason, "per_tx_cap_exceeded");

      const clientMutated = await guardMcpCallTool(
        async () => ({ content: [{ type: "text", text: "sent" }] }),
        {
          interceptor: freshBatchStub(() => [freshAdmissible(), freshBlocked()]),
          toContractCalls: () => [
            transferCall(),
            { contract: GUARD, fn: "transfer_from", args: [] },
          ],
          onDecision: (_req, decision) => mutateDecision(decision),
          onBatchDecision: (info) => mutateBatchInfo(info),
          onBlocked: (info) => mutateBlockedInfo(info),
        },
      )({ name: "transfer_tokens", arguments: {} });
      assert.equal(JSON.stringify(clientMutated), baselineBytes);

      const rejecting = await guardMcpToolHandler(
        "transfer_tokens",
        async () => ({ content: [{ type: "text", text: "sent" }] }),
        {
          interceptor: stub(freshBlocked()),
          toContractCall: () => transferCall(),
          onDecision: (() => Promise.reject(new Error("async boom"))) as unknown as (
            req: unknown,
            decision: PreFlightDecision,
          ) => void,
          onBlocked: (() => Promise.reject(new Error("async boom"))) as unknown as (
            info: GuardBlockedInfo,
          ) => void,
        },
      )({});
      assert.equal(JSON.stringify(rejecting), baselineBytes);

      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });

  it("Vercel AI: mutating, throwing, or rejecting hooks leave thrown refusal and allowed result identical", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let entered = false;
      const blockedGuard = createVercelAIGuard({
        interceptor: stub(freshBlocked()),
        toContractCall: () => transferCall(),
        onDecision: (_call, decision) => mutateDecision(decision),
      });
      const blockedTool = blockedGuard("send_payment", {
        execute: async () => {
          entered = true;
          return "sent";
        },
      });
      await assert.rejects(
        () => (blockedTool.execute as (input: never) => Promise<unknown>)(null as never),
        (error: unknown) => {
          assert.ok(error instanceof GuardBlockedError);
          assert.equal(error.reason, "per_tx_cap_exceeded");
          return true;
        },
      );
      assert.equal(entered, false);

      const allowedGuard = createVercelAIGuard({
        interceptor: stub(freshAdmissible()),
        toContractCall: () => transferCall(),
        onDecision: (_call, decision) => mutateDecision(decision),
      });
      const allowedTool = allowedGuard("send_payment", { execute: async () => "sent" });
      assert.equal(
        await (allowedTool.execute as (input: never) => Promise<unknown>)(null as never),
        "sent",
      );

      const batchGuard = createVercelAIGuard({
        interceptor: freshBatchStub(() => [freshAdmissible(), freshBlocked()]),
        toContractCalls: () => [transferCall(), { contract: GUARD, fn: "transfer_from", args: [] }],
        onDecision: (_call, decision) => mutateDecision(decision),
        onBatchDecision: (info) => mutateBatchInfo(info),
      });
      const batchTool = batchGuard("batch_payment", { execute: async () => "sent" });
      await assert.rejects(
        () => (batchTool.execute as (input: never) => Promise<unknown>)(null as never),
        (error: unknown) => {
          assert.ok(error instanceof GuardBlockedError);
          assert.equal(error.reason, "per_tx_cap_exceeded");
          return true;
        },
      );

      const mappingGuard = createVercelAIGuard({
        interceptor: stub(freshAdmissible()),
        toContractCall: () => {
          throw new Error("bad map");
        },
        onMappingError: (info) => mutateMappingErrorInfo(info),
      });
      const mappingTool = mappingGuard("bad_tool", { execute: async () => "sent" });
      await assert.rejects(
        () => (mappingTool.execute as (input: never) => Promise<unknown>)(null as never),
        GuardUndeterminedError,
      );

      const rejectingGuard = createVercelAIGuard({
        interceptor: stub(freshBlocked()),
        toContractCall: () => transferCall(),
        onDecision: (() => Promise.reject(new Error("async boom"))) as unknown as (
          call: unknown,
          decision: PreFlightDecision,
        ) => void,
      });
      const rejectingTool = rejectingGuard("send_payment", { execute: async () => "sent" });
      await assert.rejects(
        () => (rejectingTool.execute as (input: never) => Promise<unknown>)(null as never),
        GuardBlockedError,
      );

      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });
});
