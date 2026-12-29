/**
 * Minimal HTTP service example (issue #708): one guarded action over `node:http`.
 *
 * `POST /check` with `{ "to": "G...", "amount": "100" }` runs the transfer
 * through pre-flight and answers with a structured verdict:
 *
 *   200 admissible    the guard would authorize this transfer right now
 *   400 invalid       the body is not a transfer request; no RPC was made
 *   403 blocked       the guard refused; `reason` is the contract's reason code
 *   503 undetermined  no verdict could be reached, so the service refuses
 *
 * The service only checks. It never submits, and an `admissible` answer is not a
 * reservation: the contract decides again when a transaction is broadcast.
 *
 * The policy path comes from `GUARD_POLICY_PATH` and nothing in a request can
 * change it. The file is loaded and validated once, before the server listens.
 * A single check is judged by the policy installed on chain, not by this file.
 *
 * Request bodies are never logged.
 *
 * Run it (testnet; variables as in `.env.phase2.example` and quickstart.ts):
 *   GUARD_POLICY_PATH=./policy.json STELLAR_GUARD=C... STELLAR_TOKEN=C... \
 *   PHASE2_AGENT_SECRET=... PHASE2_ADMIN_SECRET=... \
 *   node --import tsx examples/http-service.mjs
 */
import { Buffer } from "node:buffer";
import console from "node:console";
import { createServer } from "node:http";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import { loadPolicyFromFile } from "../src/fs.ts";
import {
  PreFlightInterceptor,
  buildTransferCall,
  createRedactingLogger,
  describePolicy,
  isAccountAddress,
  isContractAddress,
} from "../src/index.ts";

/** Largest request body read, in bytes. A transfer request is far smaller. */
export const MAX_BODY_BYTES = 4_096;
const I128_MAX = 2n ** 127n - 1n;

/** A request this service refuses to turn into a contract call. */
class InvalidRequestError extends Error {}

/** Read and validate configuration. Every value comes from the environment. */
export function readConfig(env) {
  const required = (name) => {
    const value = env[name];
    if (!value) throw new Error(`set ${name}`);
    return value;
  };
  const contract = (name) => {
    const value = required(name);
    if (!isContractAddress(value)) throw new Error(`${name} must be a contract (C...) address`);
    return value;
  };
  return {
    policyPath: required("GUARD_POLICY_PATH"),
    guard: contract("STELLAR_GUARD"),
    token: contract("STELLAR_TOKEN"),
    agentSecret: required("PHASE2_AGENT_SECRET"),
    sourceSecret: required("PHASE2_ADMIN_SECRET"),
    rpcUrl: env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase: env.STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015",
    port: Number(env.PORT ?? 8080),
  };
}

/** Parse a request body into transfer fields, or throw `InvalidRequestError`. */
export function parseTransfer(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new InvalidRequestError("body must be valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new InvalidRequestError("body must be a JSON object");
  }
  if (!isAccountAddress(body.to) && !isContractAddress(body.to)) {
    throw new InvalidRequestError("to must be a G... or C... address");
  }
  // A string, not a number: JSON numbers lose precision above 2^53.
  if (typeof body.amount !== "string" || !/^[1-9]\d{0,38}$/.test(body.amount)) {
    throw new InvalidRequestError("amount must be a positive integer string");
  }
  const amount = BigInt(body.amount);
  if (amount > I128_MAX) throw new InvalidRequestError("amount exceeds the i128 range");
  return { to: body.to, amount };
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  // Keep the socket open on early exit, so an oversized body still gets its 400.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new InvalidRequestError(`body must be at most ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Map a pre-flight decision to a response. Only `admissible` is a 200. */
export function responseFor(decision) {
  if (decision.kind === "admissible") return { status: 200, body: { verdict: "admissible" } };
  if (decision.kind === "blocked") {
    const { reason, explanation } = decision;
    return { status: 403, body: { verdict: "blocked", reason, explanation } };
  }
  // `detail` can quote the RPC provider, so it stays out of the response.
  return {
    status: 503,
    body: { verdict: "undetermined", error: "no verdict could be reached; the call is refused" },
  };
}

/**
 * Build the HTTP server around one long-lived interceptor.
 *
 * @param {{
 *   interceptor: Pick<PreFlightInterceptor, "check">,
 *   guard: import("../src/index.ts").ContractAddress,
 *   token: import("../src/index.ts").ContractAddress,
 *   logger?: import("../src/index.ts").GuardLoggerInput,
 *   timeoutMs?: number,
 * }} options
 */
export function createService({ interceptor, guard, token, logger = {}, timeoutMs = 10_000 }) {
  const log = createRedactingLogger(logger);

  async function handle(request) {
    if (request.url !== "/check") return { status: 404, body: { error: "not found" } };
    if (request.method !== "POST") return { status: 405, body: { error: "use POST" } };

    let call;
    try {
      const { to, amount } = parseTransfer(await readBody(request));
      call = buildTransferCall({ token, from: guard, to, amount });
    } catch (error) {
      const message =
        error instanceof InvalidRequestError ? error.message : "body is not a valid transfer";
      return { status: 400, body: { verdict: "invalid", error: message } };
    }

    try {
      return responseFor(await interceptor.check(call, { timeoutMs }));
    } catch (error) {
      // An unexpected throw is not an approval: refuse like any missing verdict.
      log.error("pre-flight check threw", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return responseFor({ kind: "undetermined" });
    }
  }

  return createServer((request, response) => {
    void handle(request).then(({ status, body }) => {
      response.writeHead(status, {
        "content-type": "application/json",
        // An oversized body is left unread, so the connection cannot be reused.
        ...(request.complete ? {} : { connection: "close" }),
      });
      response.end(JSON.stringify(body));
      // The outcome only: no body, no address, no amount.
      log.info("request handled", { status, verdict: body.verdict ?? null });
    });
  });
}

/** Load the policy, construct the interceptor once, and build the server. */
export async function createServiceFromEnv(env, logger = console) {
  const config = readConfig(env);
  // Throws on a missing, malformed or invalid file, so a bad policy never serves.
  const policy = await loadPolicyFromFile(config.policyPath, { guardAddress: config.guard });
  const interceptor = new PreFlightInterceptor({
    server: new rpc.Server(config.rpcUrl),
    networkPassphrase: config.networkPassphrase,
    guard: config.guard,
    agent: Keypair.fromSecret(config.agentSecret),
    source: Keypair.fromSecret(config.sourceSecret),
    policy,
  });
  const server = createService({
    interceptor,
    guard: config.guard,
    token: config.token,
    logger,
  });
  return { server, port: config.port, summary: describePolicy(policy) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server, port, summary } = await createServiceFromEnv(process.env);
  // Loopback only: this example has no authentication or TLS.
  server.listen(port, "127.0.0.1", () => {
    console.log(`policy file: ${summary}`);
    console.log(`listening on http://127.0.0.1:${port}/check`);
  });
}
