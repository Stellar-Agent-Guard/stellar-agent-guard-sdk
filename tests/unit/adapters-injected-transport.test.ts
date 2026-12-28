import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import { createLangChainGuardMiddleware } from "../../src/adapters/langchain.ts";
import { createGuardValidator } from "../../src/adapters/elizaos.ts";
import { guardMcpToolHandler } from "../../src/adapters/mcp.ts";
import { wrapToolWithGuard } from "../../src/adapters/vercelai.ts";
import { PreFlightInterceptor, unsafeContractAddress } from "../../src/index.ts";
import type { ContractCall } from "../../src/tx.ts";

const GUARD = unsafeContractAddress("CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44");
const TOKEN = unsafeContractAddress("CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB");

function makeTransport(): { server: rpc.Server; calls: string[] } {
  const calls: string[] = [];
  const server = {
    getAccount: async () => ({ sequenceNumber: () => "1" }),
    getLatestLedger: async () => {
      calls.push("getLatestLedger");
      return { sequence: 1 };
    },
    simulateTransaction: async () => {
      calls.push("simulateTransaction");
      return {
        minResourceFee: "100",
        result: { auth: [] },
        transactionData: { getReadOnly: () => [], getReadWrite: () => [] },
      };
    },
  } as unknown as rpc.Server;
  return { server, calls };
}

function transferCall(): ContractCall {
  return { contract: TOKEN, fn: "balance", args: [] };
}

describe("adapters with an injected transport (no network)", () => {
  it("LangChain runs through the injected transport and counts RPC calls", async () => {
    const { server, calls } = makeTransport();
    const interceptor = new PreFlightInterceptor({
      server,
      networkPassphrase: "Test SDF Network ; September 2015",
      guard: GUARD,
      agent: Keypair.random(),
      source: Keypair.random(),
    });
    const middleware = createLangChainGuardMiddleware({
      interceptor,
      toContractCall: () => transferCall(),
    });
    let ran = false;
    await middleware.wrapToolCall({ toolCall: { name: "t", id: "1", args: {} } }, async () => {
      ran = true;
      return { content: "ok" };
    });
    assert.equal(ran, true);
    assert.ok(calls.length > 0, "expected at least one RPC call");
  });

  it("ElizaOS runs through the injected transport", async () => {
    const { server, calls } = makeTransport();
    const interceptor = new PreFlightInterceptor({
      server,
      networkPassphrase: "Test SDF Network ; September 2015",
      guard: GUARD,
      agent: Keypair.random(),
      source: Keypair.random(),
    });
    const validate = createGuardValidator({
      interceptor,
      toContractCall: () => transferCall(),
    });
    const allowed = await validate({}, {}, {});
    assert.equal(allowed, true);
    assert.ok(calls.length > 0);
  });

  it("MCP runs through the injected transport", async () => {
    const { server, calls } = makeTransport();
    const interceptor = new PreFlightInterceptor({
      server,
      networkPassphrase: "Test SDF Network ; September 2015",
      guard: GUARD,
      agent: Keypair.random(),
      source: Keypair.random(),
    });
    const guarded = guardMcpToolHandler(
      "t",
      async () => ({ content: [{ type: "text", text: "ok" }] }),
      {
        interceptor,
        toContractCall: () => transferCall(),
      },
    );
    const result = await guarded({});
    assert.equal(result.content[0]!.text, "ok");
    assert.ok(calls.length > 0);
  });

  it("Vercel AI runs through the injected transport", async () => {
    const { server, calls } = makeTransport();
    const interceptor = new PreFlightInterceptor({
      server,
      networkPassphrase: "Test SDF Network ; September 2015",
      guard: GUARD,
      agent: Keypair.random(),
      source: Keypair.random(),
    });
    const tool = wrapToolWithGuard(
      { execute: async () => "ok" },
      { interceptor, toContractCall: () => transferCall() },
      { toolName: "t", input: undefined },
    );
    const out = await (tool.execute as (i: unknown, o: unknown) => Promise<unknown>)(
      null,
      undefined,
    );
    assert.equal(out, "ok");
    assert.ok(calls.length > 0);
  });
});
