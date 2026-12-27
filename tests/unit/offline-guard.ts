/**
 * Offline guard for the unit suite (issue #695).
 *
 * The unit suite is documented as offline and deterministic (`tests/test.config.ts`),
 * but nothing enforced that: a stray `fetch()` or a real `rpc.Server` call would
 * quietly succeed (or flake) in CI instead of failing loudly. This module is
 * loaded with `--import` for projects that declare `offlineGuard: true`, and it
 * replaces both network paths with stubs that throw:
 *
 *   - `globalThis.fetch`; and
 *   - every method on `rpc.Server.prototype` (the SDK's RPC transport, which
 *     uses axios internally and therefore does not go through `fetch`).
 *
 * The stub throws only when the call comes from a guarded test directory, so
 * `npm run test:coverage` (which runs unit and integration in one Node process)
 * does not break the live suite. When no guarded frame is found the call is
 * allowed unless `GUARD_OFFLINE_STRICT=1`, which the runner sets for a pure unit
 * run.
 *
 * Escape hatch: `GUARD_OFFLINE_ALLOW=1` disables the guard. It is deliberately
 * an environment variable with a single greppable name, never an implicit
 * "network is probably fine" fallback. `tests/unit/spawn-file.ts` exposes it as
 * an explicit `allowNetwork: true` option for a child process that must reach
 * the network. Integration and live-suite projects never load this module.
 */
import { isIP } from "node:net";
import { rpc } from "@stellar/stellar-sdk";

/** Comma-separated test directories whose calls are blocked. */
export const OFFLINE_GUARD_DIRS_ENV = "GUARD_OFFLINE_TEST_DIRS";
/** Set to `1` to disable the guard in this process (explicit opt-out). */
export const OFFLINE_GUARD_ALLOW_ENV = "GUARD_OFFLINE_ALLOW";
/** Set to `1` when every file in the run is guarded (a pure unit run). */
export const OFFLINE_GUARD_STRICT_ENV = "GUARD_OFFLINE_STRICT";

export interface OfflineGuardOptions {
  /** Directories, relative to the repo root, whose tests are offline. */
  readonly dirs: readonly string[];
  /** Block calls whose stack has no guarded frame at all. */
  readonly strict: boolean;
  /** The real function to delegate to when a caller is allowed. */
  readonly realFetch: typeof fetch;
}

/** Normalise a path to forward slashes so Windows and POSIX stacks match. */
function normalisePath(value: string): string {
  return value.replace(/\\/gu, "/");
}

/** Whether a hostname points only at this machine (localhost, 127.0.0.0/8, ::1). */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  return isIP(host) === 4 && host.startsWith("127.");
}

/**
 * Whether a fetch input or RPC target URL is loopback-only.
 *
 * Unit tests that drive a real in-process HTTP server over 127.0.0.1 stay
 * offline and deterministic, so they are not blocked. Anything that cannot be
 * parsed is treated as non-loopback (fail closed).
 */
export function isLoopbackUrl(value: unknown): boolean {
  let raw: string | null = null;
  if (typeof value === "string") raw = value;
  else if (value instanceof URL) raw = value.href;
  else if (typeof Request !== "undefined" && value instanceof Request) raw = value.url;
  if (raw === null) return false;
  try {
    return isLoopbackHostname(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/** The URL an `rpc.Server` instance targets, if it exposes one. */
function rpcServerUrl(target: unknown): unknown {
  if (typeof target !== "object" || target === null) return undefined;
  const record = target as Record<string, unknown>;
  return record["serverURL"] ?? record["serverUrl"] ?? record["url"];
}

/** The guarded directories from the current environment. */
export function guardedDirectories(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env[OFFLINE_GUARD_DIRS_ENV] ?? "")
    .split(",")
    .map((entry) => normalisePath(entry.trim()))
    .filter((entry) => entry.length > 0);
}

/** Whether this process must skip installing the guard. */
export function isOfflineGuardDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[OFFLINE_GUARD_ALLOW_ENV] === "1";
}

/**
 * Find the first stack frame that belongs to a guarded directory.
 *
 * Returns a `file:line` label for the error message, or `null` when the call
 * did not originate from a guarded test file.
 */
/** Whether a stack line belongs to `dir` (relative to the repo or absolute). */
function belongsToDirectory(line: string, dir: string): boolean {
  const clean = dir.replace(/\/+$/u, "");
  const needle = clean.startsWith("/") || /^[A-Za-z]:\//u.test(clean) ? `${clean}/` : `/${clean}/`;
  return line.includes(needle);
}

export function guardedStackFrame(
  stack: string | undefined,
  dirs: readonly string[],
): string | null {
  if (!stack || dirs.length === 0) return null;
  const normalisedDirs = dirs.map(normalisePath);
  for (const rawLine of stack.split("\n").slice(1)) {
    const line = normalisePath(rawLine);
    for (const dir of normalisedDirs) {
      if (!belongsToDirectory(line, dir)) continue;
      const match = /([^\s()]*\.(?:test|spec)\.[cm]?[jt]s(?::\d+(?::\d+)?)?)/u.exec(line);
      // The guard's own frame is in the same directory but is not a test file;
      // keep walking until a test frame turns up.
      if (!match?.[1]) continue;
      const found = match[1].replace(/^file:\/\//u, "");
      const index = found.indexOf(`/${dir}/`);
      if (index !== -1) return found.slice(index + 1);
      const base = found.slice(found.lastIndexOf("/") + 1);
      return `${dir.replace(/\/+$/u, "")}/${base}`;
    }
  }
  return null;
}

/**
 * Decide whether a call from `stack` must be blocked.
 *
 * Exported so the guard's own tests can assert the caller-scoping rule without
 * making a network call.
 */
export function shouldBlockNetworkCall(
  stack: string | undefined,
  dirs: readonly string[],
  strict: boolean,
): { block: boolean; testFile: string | null } {
  const testFile = guardedStackFrame(stack, dirs);
  if (testFile) return { block: true, testFile };
  return { block: strict, testFile: null };
}

/** The error a blocked call throws: it names the call and the test. */
export function offlineNetworkError(api: string, testFile: string | null): Error {
  const origin = testFile ?? "an unknown test file";
  const error = new Error(
    `offline network guard: ${api} was blocked in ${origin}. The unit suite must stay ` +
      `offline and deterministic. Inject a fake transport in the test, or opt out ` +
      `explicitly with ${OFFLINE_GUARD_ALLOW_ENV}=1 in a child process only.`,
  );
  error.name = "OfflineNetworkError";
  return error;
}

interface GuardState {
  fetchInstalled: boolean;
  rpcInstalled: boolean;
}

const state: GuardState = { fetchInstalled: false, rpcInstalled: false };

function callerDecision(options: OfflineGuardOptions): { block: boolean; testFile: string | null } {
  const stack = new Error().stack;
  return shouldBlockNetworkCall(stack, options.dirs, options.strict);
}

/**
 * Replace `fetch` and the Stellar RPC transport with throwing stubs.
 *
 * Idempotent: a second call does nothing, so loading this module twice (for
 * example through a loader and a test import) cannot wrap the stubs twice.
 */
export function installOfflineGuard(options: OfflineGuardOptions): void {
  if (!state.fetchInstalled) {
    const guardedFetch = function guardedFetch(
      this: unknown,
      ...args: Parameters<typeof fetch>
    ): ReturnType<typeof fetch> {
      const decision = callerDecision(options);
      if (decision.block && !isLoopbackUrl(args[0])) {
        throw offlineNetworkError("fetch()", decision.testFile);
      }
      return options.realFetch.apply(this, args);
    } as typeof fetch;
    globalThis.fetch = guardedFetch;
    state.fetchInstalled = true;
  }

  if (!state.rpcInstalled) {
    const prototype = rpc.Server.prototype as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(prototype)) {
      if (name === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
      if (!descriptor || typeof descriptor.value !== "function") continue;
      const real = descriptor.value as (...args: unknown[]) => unknown;
      const stub = function guardedRpcMethod(this: unknown, ...args: unknown[]): unknown {
        const decision = callerDecision(options);
        if (decision.block && !isLoopbackUrl(rpcServerUrl(this))) {
          throw offlineNetworkError(`rpc.Server#${name}()`, decision.testFile);
        }
        return real.apply(this, args);
      };
      Object.defineProperty(prototype, name, {
        ...descriptor,
        value: stub,
      });
    }
    state.rpcInstalled = true;
  }
}

const dirs = guardedDirectories();
if (dirs.length > 0 && !isOfflineGuardDisabled()) {
  installOfflineGuard({
    dirs,
    strict: process.env[OFFLINE_GUARD_STRICT_ENV] === "1",
    realFetch: globalThis.fetch,
  });
}
