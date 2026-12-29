# Runnable examples index

Run commands from the repository root after `npm ci` (Node.js 24+).
The commands for TypeScript entry points use the repository's installed
`tsx` loader, as in the MCP server example and the unit-test runner.
Offline mock examples need neither an RPC connection nor secrets; live
testnet examples require your own credentials. See the linked files for setup.

| Example file | What it demonstrates | Network? | Secrets? | Built output? | Run from repository root |
| --- | --- | --- | --- | --- | --- |
| [`quickstart.ts`](../examples/quickstart.ts) | Testnet guard rejection without broadcast | **Yes**, Stellar testnet RPC | **Yes**, `PHASE2_AGENT_SECRET`, `PHASE2_ADMIN_SECRET` | No | `node --import tsx examples/quickstart.ts` |
| [`agent-runtime.ts`](../examples/agent-runtime.ts) | Heartbeat, guarded transfer, telemetry and DMS health helpers | **Yes** for a real configured runtime | **Yes** for live signing | No | `node --import tsx examples/agent-runtime.ts` (module example; import and configure its exported helpers) |
| [`langchain.ts`](../examples/langchain.ts) | Allowed and blocked LangChain tool calls using mock RPC | No | No | No | `node --import tsx examples/langchain.ts` |
| [`elizaos.ts`](../examples/elizaos.ts) | ElizaOS action validation using mock RPC | No | No | No | `node --import tsx examples/elizaos.ts` |
| [`mcp.ts`](../examples/mcp.ts) | MCP client/server guard wrappers using mock RPC | No | No | No | `node --import tsx examples/mcp.ts` |
| [`mcp-server.ts`](../examples/mcp-server.ts) | End-to-end in-memory MCP server, no external MCP dependency | No | No | No | `node --import tsx examples/mcp-server.ts` |
| [`vercelai.ts`](../examples/vercelai.ts) | Vercel AI SDK tool guard using mock RPC | No | No | No | `node --import tsx examples/vercelai.ts` |
| [`browser/dashboard.ts`](../examples/browser/dashboard.ts) | Read-only dashboard data loader, imported by browser entry | RPC only when used against live endpoint | No | Browser bundle | See browser build command below |
| [`browser/main.ts`](../examples/browser/main.ts) | Browser entry wiring the dashboard UI | **Yes** for live RPC data | No | **Yes**, browser bundle | See browser build command below |
| [`browser/index.html`](../examples/browser/index.html) | Browser dashboard page | **Yes** for live RPC data | No | **Yes**, browser bundle | Serve `examples/browser/` after building |
| [`browser/README.md`](../examples/browser/README.md) | Browser setup and security notes | No to read | No | No | Follow its instructions |

**Browser build and launch** (from [the browser README](../examples/browser/README.md)):

```sh
npx esbuild examples/browser/main.ts --bundle --format=esm --platform=browser --outfile=examples/browser/dist/main.js
npx http-server examples/browser
```

For mock examples, the CI-backed execution path is `npm test`, including
[`tests/unit/examples.test.ts`](../tests/unit/examples.test.ts) and
[`tests/unit/mcp-server-example.test.ts`](../tests/unit/mcp-server-example.test.ts).
A module exposing only exported helpers may exit without output when invoked
directly; import its exports in your application or run its dedicated tests.
Do not use the quickstart's real testnet credentials in a browser.
