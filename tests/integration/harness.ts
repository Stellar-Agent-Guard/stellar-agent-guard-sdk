/**
 * Shared harness for the live-testnet integration suite.
 *
 * These tests run against the real Phase 2 instance, not a mock: every
 * assertion is about a transaction the network either accepted or refused. The
 * harness exists so each test can get a *deterministic* starting point without
 * pretending state is clean when it is not.
 *
 * Two facts about the contract shape the design:
 *
 *  - `set_policy` resets the rolling window to empty and re-arms the heartbeat
 *    (`src/lib.rs`: `save_ledger(&env, &Ledger::empty(&env))`). Re-installing the
 *    same policy is therefore the documented way to obtain a clean window, which
 *    is what makes a rolling-window test repeatable instead of dependent on how
 *    recently the previous run spent.
 *  - The live policy is read, not assumed, and the tests skip with an explicit
 *    reason if the deployed instance does not match the shape they need.
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { invoke, type InvokeOutcome } from "../../src/invoke.ts";
import {
  policyToScVal,
  unsafeContractAddress,
  unsafeAccountAddress,
  type PolicyConfig,
} from "../../src/policy.ts";
import { readPersistentEntry } from "../../scripts/inspect-deployment.ts";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

export interface Phase2Keys {
  admin: Keypair;
  agent: Keypair;
  recipient: Keypair;
  outsider: Keypair;
}

export interface Phase2Config {
  rpcUrl: string;
  guard: string;
  token: string;
  keys: Phase2Keys;
  /** The policy the instance is expected to run for these tests. */
  policy: PolicyConfig;
}

/**
 * Parses simple KEY=VALUE lines from an env file string, ignoring comments and whitespace.
 */
export function parseEnvContent(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index > 0) out[trimmed.slice(0, index)] = trimmed.slice(index + 1);
  }
  return out;
}

/** The gitignored env file the live suite reads. Template: `ENV_EXAMPLE_FILE`. */
export const ENV_FILE = ".env.phase2";

/** Safe-to-commit template listing every key, with no values. */
export const ENV_EXAMPLE_FILE = ".env.phase2.example";

/** Ephemeral env file generated per isolated live run. */
export const EPHEMERAL_ENV_FILE = ".env.phase2.ephemeral";

/** Ephemeral fixture file generated per isolated live run. */
export const EPHEMERAL_FIXTURE_PATH = ".env.phase2.ephemeral.json";

/** Environment variable opting in to shared-instance mode. */
export const GUARD_FIXTURE_ENV_VAR = "GUARD_FIXTURE";

/** What produces a populated `.env.phase2`, including the keys the suite does not read. */
export const DEPLOY_COMMAND = "npm run deploy:phase2";

/**
 * Default timeout (ms) for single-RPC integration helpers (`readContract`,
 * `readWindowTotal`, `guardTokenBalance`, `readPolicy`, `readStatus`, `assertPreconditions`).
 */
export const DEFAULT_HELPER_RPC_TIMEOUT_MS = 30_000;

/**
 * Default timeout (ms) for full transaction or deployment integration helpers
 * (`installPolicy`, `transfer`, `loadPhase2Config`).
 */
export const DEFAULT_HELPER_TX_TIMEOUT_MS = 90_000;

/**
 * Workflow timeout in `.github/workflows/live-suite.yml` (30 minutes), kept in ms
 * so unit tests can assert helper timeouts remain well inside the workflow budget.
 */
export const LIVE_SUITE_WORKFLOW_TIMEOUT_MS = 30 * 60_000;

export interface HelperTimeoutOptions {
  /** Override the helper's timeout in milliseconds (must be finite and > 0). */
  timeoutMs?: number;
}

/**
 * Bound an async integration helper stage so a stalled testnet RPC fails
 * promptly with the helper name and stage rather than hanging CI.
 */
export async function withHelperTimeout<T>(
  helper: string,
  stage: string,
  timeoutMs: number,
  run: () => Promise<T>,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `Integration helper '${helper}' requires a positive finite timeoutMs during stage '${stage}', got ${String(timeoutMs)}`,
    );
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new Error(
          `Integration helper '${helper}' timed out after ${timeoutMs}ms during stage '${stage}'`,
        ),
      );
    }, timeoutMs);
    run().then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

let sharedFixtureWarned = false;

/**
 * Returns true when explicitly opting in to the shared testnet instance via GUARD_FIXTURE.
 * Accepts any non-empty value (e.g. GUARD_FIXTURE=shared, GUARD_FIXTURE=1,
 * or a specific fixture path like tests/fixtures/phase2-instance.json).
 */
export function isSharedFixtureMode(): boolean {
  const val = process.env[GUARD_FIXTURE_ENV_VAR]?.trim();
  return Boolean(val && val.length > 0);
}

/**
 * Returns true when running in the default isolated (ephemeral) instance mode.
 */
export function isEphemeralMode(): boolean {
  return !isSharedFixtureMode();
}

/**
 * Resolves the fixture JSON path:
 * - In shared mode: returns custom path if GUARD_FIXTURE points to a file, else FIXTURE_PATH.
 * - In ephemeral mode: returns GUARD_EPHEMERAL_FIXTURE or EPHEMERAL_FIXTURE_PATH if it exists,
 *   falling back to FIXTURE_PATH.
 */
export function resolveFixturePath(): string {
  if (isSharedFixtureMode()) {
    const val = process.env[GUARD_FIXTURE_ENV_VAR]?.trim();
    if (val && !["shared", "1", "true", "default"].includes(val.toLowerCase())) {
      return val;
    }
    return FIXTURE_PATH;
  }
  if (process.env["GUARD_EPHEMERAL_FIXTURE"]) {
    return process.env["GUARD_EPHEMERAL_FIXTURE"];
  }
  try {
    if (readFileSync(EPHEMERAL_FIXTURE_PATH)) return EPHEMERAL_FIXTURE_PATH;
  } catch {
    // Falls back to FIXTURE_PATH
  }
  return FIXTURE_PATH;
}

/**
 * Resolves the environment file path:
 * - If GUARD_EPHEMERAL_ENV_FILE is set, returns that path.
 * - If in ephemeral mode and EPHEMERAL_ENV_FILE exists, returns that path.
 * - Otherwise returns ENV_FILE (".env.phase2").
 */
export function resolveEnvFile(): string {
  if (process.env["GUARD_EPHEMERAL_ENV_FILE"]) {
    return process.env["GUARD_EPHEMERAL_ENV_FILE"];
  }
  if (isEphemeralMode()) {
    try {
      if (readFileSync(EPHEMERAL_ENV_FILE)) return EPHEMERAL_ENV_FILE;
    } catch {
      // Falls back to ENV_FILE
    }
  }
  return process.env["PHASE2_ENV_FILE_PATH"] ?? ENV_FILE;
}

/**
 * Actionable warning message printed when running in shared-instance mode.
 */
export function sharedFixtureWarningMessage(fixturePath = resolveFixturePath()): string {
  return (
    `[GUARD_FIXTURE] WARNING: Running against shared testnet fixture (${fixturePath}).\n` +
    `  Concurrent test runs may interleave sequence numbers and rolling window spend.\n` +
    `  For isolated parallel-safe execution, unset ${GUARD_FIXTURE_ENV_VAR} to use default ephemeral mode.`
  );
}

/**
 * Warns once to stderr when shared fixture mode is active.
 */
export function warnIfSharedFixture(): void {
  if (!sharedFixtureWarned && isSharedFixtureMode()) {
    sharedFixtureWarned = true;
    console.warn(sharedFixtureWarningMessage());
  }
}

/**
 * Reset warning state (used in unit testing).
 */
export function resetSharedFixtureWarning(): void {
  sharedFixtureWarned = false;
}

/**
 * Synchronous reader for the env file, used for up-front entry checks before test runners launch.
 */
export function readEnvFileSync(path = resolveEnvFile()): Record<string, string> | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return parseEnvContent(raw);
}

async function readEnvFile(path = resolveEnvFile()): Promise<Record<string, string> | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return parseEnvContent(raw);
}

/**
 * Every key the live suite reads from `.env.phase2`.
 *
 * Kept in one list so the failure path can name *all* missing keys in a single
 * message. Failing one key per run — fix, re-run, discover the next — turns a
 * five-minute setup into five round trips, and the fix is one array.
 */
export const REQUIRED_PHASE2_KEYS = [
  "PHASE2_GUARD",
  "PHASE2_TOKEN",
  "PHASE2_ADMIN_SECRET",
  "PHASE2_AGENT_SECRET",
  "PHASE2_RECIPIENT_SECRET",
  "PHASE2_OUTSIDER_SECRET",
] as const;

/**
 * The fail-fast message for an incomplete `.env.phase2`: every missing key at
 * once, plus the two ways to produce a complete file. Exported so it can be
 * asserted verbatim rather than pattern-matched loosely.
 */
export function missingPhase2KeysMessage(missing: readonly string[], file = ENV_FILE): string {
  return [
    `${file} is incomplete: ${missing.length} required key(s) are missing:`,
    ...missing.map((key) => `  - ${key}`),
    "",
    `Copy the documented template and fill it in:  cp ${ENV_EXAMPLE_FILE} ${file}`,
    `Or provision a fresh instance (writes the file, including PHASE2_ISSUER_SECRET):  ${DEPLOY_COMMAND}`,
  ].join("\n");
}

/**
 * The fail-fast message for a missing `.env.phase2`: the same two ways to
 * produce it that `missingPhase2KeysMessage` points at, stated as a not-found
 * rather than a not-incomplete file, so a first run is not misreported.
 *
 * Before this, a missing file surfaced as a raw `ENOENT` from `readFile` — the
 * exact case the README's quick start hits first — with no `cp`/deploy pointer;
 * only a file that existed *and* was incomplete got the actionable message.
 */
export function missingEnvFileMessage(file = ENV_FILE): string {
  return [
    `${file} was not found in the working directory.`,
    "",
    `Copy the documented template and fill it in:  cp ${ENV_EXAMPLE_FILE} ${file}`,
    `Or provision a fresh instance (writes the file, including PHASE2_ISSUER_SECRET):  ${DEPLOY_COMMAND}`,
  ].join("\n");
}

export interface Phase2EnvValidationResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly missingKeys?: readonly string[];
}

/**
 * Validates the Phase 2 live testnet environment up front before executing test runners.
 * Returns { ok: true } when all required keys are present, or { ok: false, message }
 * with the single actionable failure message listing all missing keys and the template copy pointer.
 */
export function validatePhase2Env(
  env: Record<string, string> | null = readEnvFileSync(),
): Phase2EnvValidationResult {
  if (env === null) {
    return { ok: false, message: missingEnvFileMessage() };
  }
  const missing = REQUIRED_PHASE2_KEYS.filter((key) => !env[key]);
  if (missing.length > 0) {
    return {
      ok: false,
      missingKeys: [...missing],
      message: missingPhase2KeysMessage(missing),
    };
  }
  return { ok: true };
}

export interface LoadPhase2ConfigOptions extends HelperTimeoutOptions {
  /** Optional override for ephemeral deployment (used to test timeout behavior offline). */
  deploy?: (options: {
    ephemeral: boolean;
    envPath: string;
    fixturesPath: string;
    quiet: boolean;
  }) => Promise<{ envPath: string; fixturesPath: string }>;
}

export async function loadPhase2Config(
  options: LoadPhase2ConfigOptions = {},
): Promise<Phase2Config> {
  if (isSharedFixtureMode()) {
    warnIfSharedFixture();
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_HELPER_TX_TIMEOUT_MS;
  const envPath = resolveEnvFile();
  let env = await readEnvFile(envPath);

  if ((env === null || !validatePhase2Env(env).ok) && isEphemeralMode()) {
    // Auto-deploy fresh isolated instance if running directly without run-tests.ts pre-deployment
    const deploy =
      options.deploy ??
      (await import("../../scripts/deploy-phase2-instance.ts")).deployPhase2Instance;
    const ephemeral = await withHelperTimeout(
      "loadPhase2Config",
      "deployPhase2Instance",
      timeoutMs,
      () =>
        deploy({
          ephemeral: true,
          envPath: EPHEMERAL_ENV_FILE,
          fixturesPath: EPHEMERAL_FIXTURE_PATH,
          quiet: true,
        }),
    );
    process.env["GUARD_EPHEMERAL_ENV_FILE"] = ephemeral.envPath;
    process.env["GUARD_EPHEMERAL_FIXTURE"] = ephemeral.fixturesPath;
    env = await readEnvFile(ephemeral.envPath);
  }

  const validation = validatePhase2Env(env);
  if (!validation.ok || env === null) {
    throw new Error(validation.message);
  }
  const need = (key: (typeof REQUIRED_PHASE2_KEYS)[number]): string => env[key]!;

  const guard = need("PHASE2_GUARD");
  const token = need("PHASE2_TOKEN");
  const keys: Phase2Keys = {
    admin: Keypair.fromSecret(need("PHASE2_ADMIN_SECRET")),
    agent: Keypair.fromSecret(need("PHASE2_AGENT_SECRET")),
    recipient: Keypair.fromSecret(need("PHASE2_RECIPIENT_SECRET")),
    outsider: Keypair.fromSecret(need("PHASE2_OUTSIDER_SECRET")),
  };

  // Bounds the suite depends on. Chosen so the rolling-window scenario can be
  // proven with two individually-admissible transfers (each below `window_cap`)
  // whose sum exceeds it — a single oversized transfer would only prove a cap,
  // not the accumulation.
  const policy: PolicyConfig = {
    per_tx_cap: 1000n,
    window_secs: 60n,
    window_cap: 150n,
    assets: [unsafeContractAddress(token)],
    protocols: [],
    recipients: [unsafeAccountAddress(keys.recipient.publicKey())],
    allow_any_recipient: false,
    active_from: 0n,
    active_until: 0n,
    paused: false,
    dms_grace_secs: 0n,
  };

  return {
    rpcUrl: env["PHASE2_RPC_URL"] ?? "https://soroban-testnet.stellar.org",
    guard,
    token,
    keys,
    policy,
  };
}

export interface ReadContractOptions extends HelperTimeoutOptions {
  /** Helper name used in timeout diagnostics (defaults to `"readContract"`). */
  helperName?: string;
}

/** Read a contract view function, mutating nothing. */
export async function readContract(
  server: rpc.Server,
  contract: string,
  fn: string,
  args: xdr.ScVal[],
  sourceAddress: string,
  options: ReadContractOptions = {},
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HELPER_RPC_TIMEOUT_MS;
  const helper = options.helperName ?? "readContract";
  const account = await withHelperTimeout(helper, "getAccount", timeoutMs, () =>
    server.getAccount(sourceAddress),
  );
  const tx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: TESTNET_PASSPHRASE,
  })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(30)
    .build();
  const sim = await withHelperTimeout(helper, "simulateTransaction", timeoutMs, () =>
    server.simulateTransaction(tx),
  );
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`read ${fn} failed: ${sim.error}`);
  }
  const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  return retval === undefined ? null : (scValToNative(retval) as unknown);
}

/**
 * Install the suite's policy via the admin, which also clears the rolling window
 * and re-arms the dead-man switch. Every window-sensitive test starts here so its
 * result does not depend on how much a previous run spent.
 */
export async function installPolicy(
  server: rpc.Server,
  config: Phase2Config,
  policy: PolicyConfig = config.policy,
  options: HelperTimeoutOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HELPER_TX_TIMEOUT_MS;
  const outcome = await withHelperTimeout("installPolicy", "invoke", timeoutMs, () =>
    invoke({
      server,
      source: config.keys.admin,
      call: {
        contract: unsafeContractAddress(config.guard),
        fn: "set_policy",
        args: [policyToScVal(policy)],
      },
      networkPassphrase: TESTNET_PASSPHRASE,
      accountSigners: [config.keys.admin],
    }),
  );
  if (outcome.kind !== "allowed") {
    throw new Error(`set_policy did not succeed: ${JSON.stringify(outcome)}`);
  }
}

/** Move SAC tokens out of the guarded account, authorized by the agent key. */
export async function transfer(
  server: rpc.Server,
  config: Phase2Config,
  amount: bigint,
  to: string,
  options: HelperTimeoutOptions = {},
): Promise<InvokeOutcome> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HELPER_TX_TIMEOUT_MS;
  return withHelperTimeout("transfer", "invoke", timeoutMs, () =>
    invoke({
      server,
      source: config.keys.agent,
      call: {
        contract: unsafeContractAddress(config.token),
        fn: "transfer",
        args: [
          new Address(config.guard).toScVal(),
          new Address(to).toScVal(),
          nativeToScVal(amount, { type: "i128" }),
        ],
      },
      networkPassphrase: TESTNET_PASSPHRASE,
      guardAuth: { guard: config.guard, agent: config.keys.agent },
    }),
  );
}

/**
 * The committed rolling-window total.
 *
 * The window is internal spend accounting with no read function, so it is read
 * from persistent storage at `DataKey::Window` — the same entry the contract
 * mutates when it commits a transfer. That makes it the only honest check that
 * a "blocked" transfer really did move nothing.
 */
export async function readWindowTotal(
  server: rpc.Server,
  config: Phase2Config,
  options: HelperTimeoutOptions = {},
): Promise<{ total: bigint; entries: unknown[] }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HELPER_RPC_TIMEOUT_MS;
  const entry = await withHelperTimeout("readWindowTotal", "getLedgerEntries", timeoutMs, () =>
    readPersistentEntry(server, config.guard, "Window"),
  );
  const value = entry?.value as { total?: bigint | number; entries?: unknown[] } | null | undefined;
  return {
    total: BigInt(value?.total ?? 0),
    entries: value?.entries ?? [],
  };
}

/** The guarded account's SAC balance, as recorded on the token contract. */
export async function guardTokenBalance(
  server: rpc.Server,
  config: Phase2Config,
  options: HelperTimeoutOptions = {},
): Promise<bigint> {
  const raw = await readContract(
    server,
    config.token,
    "balance",
    [new Address(config.guard).toScVal()],
    config.keys.admin.publicKey(),
    { ...options, helperName: "guardTokenBalance" },
  );
  return BigInt((raw as bigint | number | null) ?? 0);
}

/** Read the live policy exactly as the contract stores it. */
export async function readPolicy(
  server: rpc.Server,
  config: Phase2Config,
  options: HelperTimeoutOptions = {},
): Promise<PolicyConfig | null> {
  const raw = await readContract(
    server,
    config.guard,
    "policy",
    [],
    config.keys.admin.publicKey(),
    { ...options, helperName: "readPolicy" },
  );
  return raw === null ? null : (raw as PolicyConfig);
}

/** Read live status (has_policy / admin_frozen / heartbeat_expired). */
export async function readStatus(
  server: rpc.Server,
  config: Phase2Config,
  options: HelperTimeoutOptions = {},
): Promise<{ has_policy: boolean; admin_frozen: boolean; heartbeat_expired: boolean }> {
  const raw = await readContract(
    server,
    config.guard,
    "status",
    [],
    config.keys.admin.publicKey(),
    { ...options, helperName: "readStatus" },
  );
  return raw as { has_policy: boolean; admin_frozen: boolean; heartbeat_expired: boolean };
}

export const FIXTURE_PATH = "tests/fixtures/phase2-instance.json";
export const REDEPLOY_INSTRUCTION =
  "fixture needs redeploy — run scripts/deploy-phase2-instance.ts";

export interface FixtureEnforcementInstance {
  guard: string;
  token: string;
  tokenIssuer: string;
  wasmHashLedger: string;
  addresses: {
    admin: string;
    agent: string;
    recipient: string;
    outsider: string;
  };
  transactions: Record<string, unknown>;
  mints: unknown[];
  status: {
    admin_frozen: boolean;
    has_policy: boolean;
    heartbeat_expired: boolean;
  };
  policy: Record<string, unknown>;
  guardTokenBalance: string;
}

export interface Phase2InstanceFixture {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  phase2EnforcementInstance: FixtureEnforcementInstance;
}

/** Assert that a parsed JSON object conforms to the expected phase2-instance.json schema */
export function assertFixtureSchema(data: unknown): asserts data is Phase2InstanceFixture {
  if (!data || typeof data !== "object") {
    throw new Error(`Invalid fixture schema: expected root object. ${REDEPLOY_INSTRUCTION}`);
  }
  const root = data as Record<string, unknown>;
  for (const key of ["network", "rpcUrl", "networkPassphrase", "phase2EnforcementInstance"]) {
    if (!(key in root)) {
      throw new Error(`Invalid fixture schema: missing root key '${key}'. ${REDEPLOY_INSTRUCTION}`);
    }
  }

  const inst = root["phase2EnforcementInstance"];
  if (!inst || typeof inst !== "object") {
    throw new Error(
      `Invalid fixture schema: phase2EnforcementInstance must be an object. ${REDEPLOY_INSTRUCTION}`,
    );
  }
  const instObj = inst as Record<string, unknown>;
  for (const key of [
    "guard",
    "token",
    "tokenIssuer",
    "wasmHashLedger",
    "addresses",
    "transactions",
    "mints",
    "status",
    "policy",
    "guardTokenBalance",
  ]) {
    if (!(key in instObj)) {
      throw new Error(
        `Invalid fixture schema: phase2EnforcementInstance missing key '${key}'. ${REDEPLOY_INSTRUCTION}`,
      );
    }
  }

  const addresses = instObj["addresses"] as Record<string, unknown> | undefined;
  if (!addresses || typeof addresses !== "object") {
    throw new Error(`Invalid fixture schema: addresses must be an object. ${REDEPLOY_INSTRUCTION}`);
  }
  for (const role of ["admin", "agent", "recipient", "outsider"]) {
    if (!(role in addresses)) {
      throw new Error(
        `Invalid fixture schema: addresses missing role '${role}'. ${REDEPLOY_INSTRUCTION}`,
      );
    }
  }
}

export async function readFixtureInstance(
  path = resolveFixturePath(),
): Promise<Phase2InstanceFixture> {
  const content = await readFile(path, "utf8");
  const parsed = JSON.parse(content) as unknown;
  assertFixtureSchema(parsed);
  return parsed;
}

export interface PreconditionCheckResult {
  codeExists: boolean;
  policyInstalled: boolean;
  agentFunded: boolean;
  agentBalanceXlm: string;
  tokenFunded: boolean;
  tokenBalance: bigint;
}

export const MIN_AGENT_XLM = 10;
export const MIN_TOKEN_BALANCE = 1000n;

/**
 * Preflight precondition check for the live integration suite.
 * Evaluates >= 4 checks:
 *   1. Guard contract code exists on ledger
 *   2. Policy is installed and active (not frozen)
 *   3. Agent account exists and has native balance >= minAgentXlm (10 XLM)
 *   4. Guard token balance is >= minTokenBalance (1000)
 *
 * Throws an explicit error directing to scripts/deploy-phase2-instance.ts on any failure.
 */
export async function assertPreconditions(
  server: rpc.Server,
  config: Phase2Config,
  options: { minAgentXlm?: number; minTokenBalance?: bigint; timeoutMs?: number } = {},
): Promise<PreconditionCheckResult> {
  const minAgentXlm = options.minAgentXlm ?? MIN_AGENT_XLM;
  const minTokenBalance = options.minTokenBalance ?? MIN_TOKEN_BALANCE;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HELPER_RPC_TIMEOUT_MS;

  // Check 1: Code exists
  let codeExists = false;
  try {
    const instance = await withHelperTimeout(
      "assertPreconditions",
      "getContractInstance",
      timeoutMs,
      () => server.getContractInstance(config.guard),
    );
    if (instance) codeExists = true;
  } catch (err) {
    throw new Error(
      `[FIXTURE PRECONDITION FAILED] Guard contract ${config.guard} does not exist on testnet ledger.\n` +
        `Detail: ${err instanceof Error ? err.message : String(err)}\n` +
        REDEPLOY_INSTRUCTION,
      { cause: err },
    );
  }

  // Check 2: Policy installed and active
  let status: { has_policy: boolean; admin_frozen: boolean; heartbeat_expired: boolean };
  let policy: PolicyConfig | null;
  try {
    status = await withHelperTimeout("assertPreconditions", "readStatus", timeoutMs, () =>
      readStatus(server, config, { timeoutMs }),
    );
    policy = await withHelperTimeout("assertPreconditions", "readPolicy", timeoutMs, () =>
      readPolicy(server, config, { timeoutMs }),
    );
  } catch (err) {
    throw new Error(
      `[FIXTURE PRECONDITION FAILED] Failed reading status or policy from guard ${config.guard}.\n` +
        `Detail: ${err instanceof Error ? err.message : String(err)}\n` +
        REDEPLOY_INSTRUCTION,
      { cause: err },
    );
  }

  if (!status || !status.has_policy || status.admin_frozen || status.heartbeat_expired || !policy) {
    throw new Error(
      `[FIXTURE PRECONDITION FAILED] Guard policy is invalid or frozen ` +
        `(has_policy: ${status?.has_policy}, admin_frozen: ${status?.admin_frozen}, heartbeat_expired: ${status?.heartbeat_expired}).\n` +
        REDEPLOY_INSTRUCTION,
    );
  }

  // Check 3: Agent classic account balance >= N
  let agentBalanceXlm: number;
  try {
    const entry = await withHelperTimeout("assertPreconditions", "getAccountEntry", timeoutMs, () =>
      server.getAccountEntry(config.keys.agent.publicKey()),
    );
    const stroops = BigInt(entry.balance.toString());
    agentBalanceXlm = Number(stroops) / 10_000_000;
  } catch (err) {
    throw new Error(
      `[FIXTURE PRECONDITION FAILED] Agent account ${config.keys.agent.publicKey()} does not exist on testnet.\n` +
        `Detail: ${err instanceof Error ? err.message : String(err)}\n` +
        REDEPLOY_INSTRUCTION,
      { cause: err },
    );
  }

  if (agentBalanceXlm < minAgentXlm) {
    throw new Error(
      `[FIXTURE PRECONDITION FAILED] Agent account ${config.keys.agent.publicKey()} native balance ` +
        `(${agentBalanceXlm} XLM) is below minimum required (${minAgentXlm} XLM).\n` +
        REDEPLOY_INSTRUCTION,
    );
  }

  // Check 4: Token balance >= N
  let tokenBalance: bigint;
  try {
    tokenBalance = await withHelperTimeout(
      "assertPreconditions",
      "guardTokenBalance",
      timeoutMs,
      () => guardTokenBalance(server, config, { timeoutMs }),
    );
  } catch (err) {
    throw new Error(
      `[FIXTURE PRECONDITION FAILED] Failed reading guard token balance from token contract ${config.token}.\n` +
        `Detail: ${err instanceof Error ? err.message : String(err)}\n` +
        REDEPLOY_INSTRUCTION,
      { cause: err },
    );
  }

  if (tokenBalance < minTokenBalance) {
    throw new Error(
      `[FIXTURE PRECONDITION FAILED] Guard token balance (${tokenBalance}) is below minimum required (${minTokenBalance}).\n` +
        REDEPLOY_INSTRUCTION,
    );
  }

  return {
    codeExists,
    policyInstalled: true,
    agentFunded: true,
    agentBalanceXlm: agentBalanceXlm.toString(),
    tokenFunded: true,
    tokenBalance,
  };
}
