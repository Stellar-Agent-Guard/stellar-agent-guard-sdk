/**
 * Public error-hierarchy contract.
 *
 * These imports deliberately come from the package root: the package exposes
 * only `.`, so a class that exists in a source file but is not re-exported is
 * not part of the SDK's usable API.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { xdr } from "@stellar/stellar-sdk";
import {
  AdapterConfigError,
  AdapterMappingError,
  AuthRefreshError,
  BroadcastError,
  ConcurrentTelemetryStreamError,
  ContractResponseError,
  FeeCapExceededError,
  GUARD_ERROR_DOCS_BASE_URL,
  GUARD_ERROR_CODES,
  GuardBlockedError,
  GuardError,
  GUARD_REASON_CODES,
  GuardUndeterminedError,
  HeartbeatBlockedError,
  HeartbeatDryRunError,
  HeartbeatIntervalError,
  HeartbeatStateStoreError,
  InvalidFeeCeilingError,
  InvalidInputError,
  InvokeRetryError,
  isGuardError,
  isRetryable,
  PolicyDecodeError,
  PolicyEncodeError,
  PolicyFileReadError,
  PolicyFileTooLargeError,
  PolicyValidationError,
  PreFlightUndeterminedError,
  RateLimitedError,
  RpcTimeoutError,
  SignerTimeoutError,
  SigningError,
  SimulationError,
  decodeCheckResult,
  decodePolicy,
  guardErrorDocsAnchor,
  guardErrorDocsUrl,
  toUserMessage,
  type GuardReason,
} from "../../src/index.ts";
import { anchorsOf } from "../../scripts/check-doc-links.ts";
import * as sdk from "../../src/index.ts";
import { guardErrorToJSON, parseRetryAfterMs } from "../../src/errors.ts";

describe("typed guard errors", () => {
  it("puts every public SDK error under one GuardError base", () => {
    const errors: GuardError[] = [
      new SimulationError("simulation", { stage: "probe" }),
      new SignerTimeoutError({ timeoutMs: 10, address: "GABC" }),
      new SigningError("signing"),
      new BroadcastError("broadcast"),
      new ContractResponseError("response", { field: "result" }),
      new PolicyDecodeError("policy", { path: "assets[0]" }),
      new GuardBlockedError({ reason: "paused", stage: "preflight" }),
      new GuardUndeterminedError("no verdict"),
      new PreFlightUndeterminedError("no verdict"),
    ];

    for (const error of errors) {
      assert.ok(error instanceof GuardError);
      assert.ok(error instanceof Error);
      assert.equal(error.name, error.constructor.name);
    }
  });

  it("preserves the published GuardBlockedError shape while adding the base class", () => {
    const error = new GuardBlockedError({
      reason: "per_tx_cap_exceeded",
      stage: "preflight",
      detail: "1001 > 1000",
      charged: false,
    });
    assert.ok(error instanceof GuardError);
    assert.equal(error.name, "GuardBlockedError");
    assert.equal(error.reason, "per_tx_cap_exceeded");
    assert.equal(error.code, 22);
    assert.equal(error.stage, "preflight");
    assert.equal(error.charged, false);
    assert.match(error.message, /per_tx_cap_exceeded/);
    assert.match(error.message, /1001 > 1000/);
  });

  it("models an undetermined preflight as a typed undetermined failure", () => {
    const cause = new Error("RPC unavailable");
    const error = new GuardUndeterminedError("could not classify", { cause });
    assert.ok(error instanceof GuardUndeterminedError);
    assert.ok(error instanceof GuardError);
    assert.equal(error.stage, "preflight");
    assert.equal(error.detail, "could not classify");
    assert.equal(error.cause, cause);
  });

  it("retains PreFlightUndeterminedError compatibility as an alias to GuardUndeterminedError", () => {
    const cause = new Error("RPC unavailable");
    const error = new PreFlightUndeterminedError("could not classify", { cause });
    assert.ok(error instanceof GuardUndeterminedError);
    assert.ok(error instanceof PreFlightUndeterminedError);
    assert.ok(error instanceof GuardError);
    assert.equal(error.stage, "preflight");
    assert.equal(error.detail, "could not classify");
    assert.equal(error.cause, cause);
  });

  it("keeps a signer timeout inside the SigningError hierarchy with its own code", () => {
    const error = new SignerTimeoutError({ timeoutMs: 25, address: "GABC" });
    assert.ok(error instanceof SigningError);
    assert.ok(error instanceof GuardError);
    assert.equal(error.name, "SignerTimeoutError");
    assert.equal(error.code, "signer_timeout");
    assert.equal(error.timeoutMs, 25);
    assert.equal(error.address, "GABC");
    assert.match(error.message, /25ms/);
  });

  it("preserves the original cause for programmatic classification", () => {
    const cause = new RangeError("bad key");
    const signing = new SigningError("sign failed", { address: "GABC", cause });
    assert.equal(signing.cause, cause);
    assert.equal(signing.address, "GABC");

    const hash = "a".repeat(64);
    const broadcast = new BroadcastError("send failed", { transactionHash: hash, cause });
    assert.equal(broadcast.transactionHash, hash);
    assert.equal(broadcast.cause, cause);
  });

  it("fails closed instead of throwing for an unexpected CheckResult", () => {
    // The decoder is total by design: a hostile or future payload must resolve
    // to the typed `undetermined` fallback, never an exception in the verdict path.
    assert.deepEqual(decodeCheckResult({ SomethingElse: true }), { kind: "undetermined" });
  });

  it("throws PolicyDecodeError with the failing field path", () => {
    assert.throws(
      () => decodePolicy(xdr.ScVal.scvVoid()),
      (error: unknown) => {
        assert.ok(error instanceof PolicyDecodeError);
        assert.equal(error.path, "policy");
        return true;
      },
    );
  });
});

/* -------------------------------------------------------------------------- */
/*                    JSON serialization for every guard error                */
/* -------------------------------------------------------------------------- */

/**
 * One package-root error class plus the arguments needed to construct it.
 *
 * The coverage test compares this list with the exported classes, so a new
 * exported error type must add itself here — and its `toJSON()` contract is
 * exercised in the same run.
 */
const ERROR_CASES: Array<[string, () => Error]> = [
  ["GuardError", () => new GuardError("boom")],
  [
    "GuardUndeterminedError",
    () => new GuardUndeterminedError("could not classify", { cause: new Error("root") }),
  ],
  ["InvalidInputError", () => new InvalidInputError("field", "rule", "detail")],
  ["InvalidFeeCeilingError", () => new InvalidFeeCeilingError("maxFeeCap", -1n)],
  [
    "SimulationError",
    () =>
      new SimulationError("simulation failed", {
        stage: "probe",
        diagnosticEvents: [xdr.ScVal.scvVoid()],
        cause: new Error("root"),
      }),
  ],
  [
    "RateLimitedError",
    () => new RateLimitedError({ stage: "simulate", retryAfterMs: 1000, attempts: 2 }),
  ],
  [
    "SigningError",
    () => new SigningError("sign failed", { address: "GABC", cause: new Error("root") }),
  ],
  [
    "AuthRefreshError",
    () =>
      new AuthRefreshError("auth entry expired before the enforced simulation", {
        address: "GABC",
        expirationLedger: 1003,
        currentLedger: 1000,
        marginLedgers: 5,
      }),
  ],
  [
    "BroadcastError",
    () =>
      new BroadcastError({
        attempts: 2,
        lastFee: 100n,
        failure: {
          resultXdr: "AAAA-TAMPERED-SIGNATURE",
          resultCode: "tx_insufficient_fee",
          message: "fee too low",
          diagnosticEvents: [xdr.ScVal.scvVoid()],
        },
      }),
  ],
  [
    "FeeCapExceededError",
    () =>
      new FeeCapExceededError({
        maxFeeCap: 100n,
        resourceFeeStroops: 50n,
        inclusionFeeStroops: 60n,
        attempt: 0,
      }),
  ],
  [
    "ContractResponseError",
    () => new ContractResponseError("bad response", { field: "result", stage: "simulate" }),
  ],
  ["PolicyDecodeError", () => new PolicyDecodeError("bad policy", { path: "assets[0]" })],
  [
    "PolicyEncodeError",
    () =>
      new PolicyEncodeError([
        { path: "per_tx_cap", rule: "invalid_type", message: "expected integer" },
      ]),
  ],
  [
    "PolicyFileReadError",
    () => new PolicyFileReadError("read failed", { path: "/tmp/p.json", code: "ENOENT" }),
  ],
  [
    "PolicyFileTooLargeError",
    () => new PolicyFileTooLargeError({ path: "/tmp/p.json", size: 20, maxBytes: 10 }),
  ],
  [
    "PolicyValidationError",
    () =>
      new PolicyValidationError("invalid policy", {
        path: "p.json",
        failures: [
          {
            path: "window_cap",
            rule: "window_requires_secs",
            message: "needs window",
            remediation:
              "Set window_secs to a positive value while window_cap carries a positive cap.",
          },
        ],
      }),
  ],
  [
    "AdapterMappingError",
    () => new AdapterMappingError("mapping failed", { field: "toContractCall" }),
  ],
  [
    "AdapterConfigError",
    () =>
      new AdapterConfigError("bad config", {
        field: "toContractCall",
        expected: "a function",
        adapter: "langchain",
      }),
  ],
  ["GuardBlockedError", () => new GuardBlockedError({ reason: "paused", stage: "preflight" })],
  [
    "HeartbeatBlockedError",
    () => new HeartbeatBlockedError({ reason: "paused", detail: "detail" }),
  ],
  [
    "HeartbeatDryRunError",
    () => new HeartbeatDryRunError({ verdict: "blocked", reason: "paused", detail: null }),
  ],
  ["HeartbeatIntervalError", () => new HeartbeatIntervalError(10, 10n, 2000)],
  [
    "HeartbeatStateStoreError",
    () =>
      new HeartbeatStateStoreError("heartbeat state store is corrupt", {
        path: "/tmp/heartbeat-state.json",
        code: "EHEARTBEATSTATE",
      }),
  ],
  [
    "RpcTimeoutError",
    () => new RpcTimeoutError({ stage: "pre-flight", aborted: false, timeoutMs: 1000 }),
  ],
  [
    "InvokeRetryError",
    () =>
      new InvokeRetryError({
        attempts: 2,
        lastOutcome: {
          kind: "error",
          detail: "budget exhausted",
          error: new SigningError("sign failed"),
          diagnosticEvents: [xdr.ScVal.scvVoid()],
          transactionHash: "abc123",
        } as never,
      }),
  ],
  ["ConcurrentTelemetryStreamError", () => new ConcurrentTelemetryStreamError("watch")],
  ["SignerTimeoutError", () => new SignerTimeoutError({ timeoutMs: 25, address: "GABC" })],
];

describe("guard error JSON serialization (#477)", () => {
  it("covers every exported error class", () => {
    const exported = Object.entries(sdk)
      .filter(([, value]) => {
        if (typeof value !== "function") return false;
        if (value === GuardError || value === InvalidInputError) return true;
        // Exported error classes outside both roots (they extend Error and
        // implement the same `toJSON()` contract).
        if (value === HeartbeatIntervalError || value === InvokeRetryError) return true;
        const prototype = (value as { prototype?: unknown }).prototype;
        return (
          prototype !== undefined &&
          (prototype instanceof GuardError || prototype instanceof InvalidInputError)
        );
      })
      // Alias for GuardUndeterminedError, not a separate class.
      .map(([name]) => name)
      .filter((name) => name !== "PreFlightUndeterminedError")
      .sort();

    assert.deepEqual(exported, ERROR_CASES.map(([name]) => name).sort());
  });

  for (const [name, create] of ERROR_CASES) {
    it(`${name} serializes useful fields without a replacer`, () => {
      const error = create();
      // Throws on a raw bigint, so this also proves every bigint field is safe.
      const json = JSON.parse(JSON.stringify(error)) as Record<string, unknown>;

      assert.equal(json["name"], error.name);
      assert.equal(json["message"], error.message);
      assert.equal(typeof json["message"], "string");
      assert.ok((json["message"] as string).length > 0);
      assert.equal(json["docsUrl"], guardErrorDocsUrl(error.name));
      assert.ok(
        (json["docsUrl"] as string).startsWith(`${GUARD_ERROR_DOCS_BASE_URL}#`),
        "docsUrl must be built from the one documented base",
      );
    });
  }

  it("maps every exported error class to a reachable docs/errors.md anchor", () => {
    const anchors = anchorsOf(readFileSync(resolve(process.cwd(), "docs/errors.md"), "utf8"));
    const missing = ERROR_CASES.filter(([name]) => !anchors.has(guardErrorDocsAnchor(name))).map(
      ([name]) => `${name} -> ${guardErrorDocsUrl(name)}`,
    );
    assert.deepEqual(
      missing,
      [],
      `error classes without a docs/errors.md anchor:\n${missing.join("\n")}`,
    );
    assert.equal(guardErrorDocsAnchor("GuardError"), "guarderror");
    assert.equal(
      guardErrorDocsUrl("SignerTimeoutError"),
      `${GUARD_ERROR_DOCS_BASE_URL}#signertimeouterror`,
    );
    assert.equal(
      anchors.has(guardErrorDocsAnchor("UndocumentedFutureError")),
      false,
      "a new error class without a documented section must fail the anchor check",
    );
  });

  it("stringifies bigint fee fields instead of throwing", () => {
    const json = JSON.parse(
      JSON.stringify(
        new FeeCapExceededError({
          maxFeeCap: 100n,
          resourceFeeStroops: 50n,
          inclusionFeeStroops: 60n,
          attempt: 1,
        }),
      ),
    ) as Record<string, unknown>;

    assert.equal(json["maxFeeCap"], "100");
    assert.equal(json["totalFeeStroops"], "110");
    assert.equal(json["attempt"], 1);
  });

  it("omits XDR, signatures and diagnostic events, including nested payloads", () => {
    const broadcast = new BroadcastError({
      attempts: 2,
      lastFee: 100n,
      failure: {
        resultXdr: "AAAA-TAMPERED-SIGNATURE",
        resultCode: "tx_insufficient_fee",
        message: "fee too low",
        diagnosticEvents: [xdr.ScVal.scvVoid()],
      },
    });
    const text = JSON.stringify(broadcast);

    assert.equal(text.includes("TAMPERED"), false);
    assert.equal(text.includes("diagnosticEvents"), false);
    const json = JSON.parse(text) as { failure: Record<string, unknown>; transactionHash: unknown };
    assert.equal(json.failure["resultCode"], "tx_insufficient_fee");
    assert.equal(json.failure["message"], "fee too low");
    assert.equal("resultXdr" in json.failure, false);

    const simulation = JSON.parse(
      JSON.stringify(
        new SimulationError("simulation failed", {
          stage: "probe",
          diagnosticEvents: [xdr.ScVal.scvVoid()],
        }),
      ),
    ) as Record<string, unknown>;
    assert.equal("diagnosticEvents" in simulation, false);
    assert.equal(simulation["stage"], "probe");
  });

  it("summarizes a cause instead of stringifying it blindly", () => {
    const cause = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    const json = JSON.parse(
      JSON.stringify(new GuardUndeterminedError("could not classify", { cause })),
    ) as { cause: Record<string, unknown> };

    assert.deepEqual(json.cause, {
      name: "Error",
      message: "connection reset",
      code: "ECONNRESET",
    });
    assert.equal("stack" in json.cause, false);
    assert.equal(
      JSON.stringify(new GuardUndeterminedError("x", { cause: { request: "secret" } })),
      JSON.stringify(new GuardUndeterminedError("x", { cause: { request: "secret" } })),
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(new GuardUndeterminedError("x", { cause: { request: "secret" } })))
        .cause,
      { type: "Object" },
    );
  });

  it("keeps class-specific fields on the derived classes", () => {
    const policy = JSON.parse(
      JSON.stringify(
        new PolicyValidationError("invalid policy", {
          path: "p.json",
          failures: [
            {
              path: "window_cap",
              rule: "window_requires_secs",
              message: "needs window",
              remediation:
                "Set window_secs to a positive value while window_cap carries a positive cap.",
            },
          ],
        }),
      ),
    ) as Record<string, unknown>;

    assert.equal(policy["path"], "p.json");
    assert.deepEqual(policy["failures"], [
      {
        path: "window_cap",
        rule: "window_requires_secs",
        message: "needs window",
        remediation: "Set window_secs to a positive value while window_cap carries a positive cap.",
      },
    ]);

    const encode = JSON.parse(
      JSON.stringify(
        new PolicyEncodeError([{ path: "assets[0]", rule: "invalid_address", message: "bad" }]),
      ),
    ) as Record<string, unknown>;
    assert.equal(encode["path"], "assets[0]");
    assert.equal(encode["rule"], "invalid_address");
    assert.ok(Array.isArray(encode["failures"]));
  });

  it("preserves GuardBlockedError's published toJSON shape", () => {
    const json = new GuardBlockedError({
      reason: "recipient_not_allowed",
      stage: "preflight",
    }).toJSON();

    assert.equal(json["name"], "GuardBlockedError");
    assert.equal(json["docsUrl"], guardErrorDocsUrl("GuardBlockedError"));
    assert.equal(json["reason"], "recipient_not_allowed");
    assert.equal(json["code"], 21);
    assert.equal(json["stage"], "preflight");
  });
});

/* -------------------------------------------------------------------------- */
/*                 frozen public error-code tuple (issue #668)                 */
/* -------------------------------------------------------------------------- */

describe("GUARD_ERROR_CODES tuple (#668)", () => {
  it("is frozen and exported from the package root", () => {
    assert.ok(Array.isArray(GUARD_ERROR_CODES));
    assert.ok(Object.isFrozen(GUARD_ERROR_CODES));
    assert.ok(GUARD_ERROR_CODES.length > 0);
  });

  it("contains every fixed code and kind used by an exported error class", () => {
    const seen = new Set<string>();
    for (const [name, create] of ERROR_CASES) {
      const instance = create() as unknown as { code?: unknown; kind?: unknown };
      const code = instance.code;
      const kind = instance.kind;
      const isPlatformErrno = instance instanceof PolicyFileReadError;
      // PolicyFileReadError classes carry platform errno strings, not SDK codes.
      if (!isPlatformErrno && typeof code === "string") seen.add(code);
      if (typeof kind === "string") seen.add(kind);
      if (name === "PolicyFileTooLargeError") assert.equal(code, "EFBIG");
    }
    assert.deepEqual(
      [...seen].sort(),
      [...GUARD_ERROR_CODES].sort(),
      "update GUARD_ERROR_CODES (or the class literal) so both lists match",
    );
  });

  it("matches the docs/errors.md error-code table", () => {
    const doc = readFileSync(resolve(process.cwd(), "docs/errors.md"), "utf8");
    const start = doc.indexOf("\n## Error codes\n");
    assert.notEqual(start, -1, 'docs/errors.md must contain an "## Error codes" section');
    const section = doc.slice(start).split(/\n## /)[1] ?? "";
    const documented = [...section.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]!);
    assert.deepEqual([...documented].sort(), [...GUARD_ERROR_CODES].sort());
  });
});

/* -------------------------------------------------------------------------- */
/*                user-facing error messages (issue #669)                    */
/* -------------------------------------------------------------------------- */

const ADDRESS_PATTERN = /\b[GC][A-Z2-7]{55}\b/;
const HASH_PATTERN = /\b[0-9a-f]{64}\b/i;
const STACK_PATTERN = /\n\s+at\s+.+:\d+:\d+/;

function assertSafeUserMessage(message: { message: string; nextStep: string }): void {
  assert.ok(message.message.length > 0);
  assert.ok(message.nextStep.length > 0);
  assert.doesNotMatch(message.message, ADDRESS_PATTERN);
  assert.doesNotMatch(message.message, HASH_PATTERN);
  assert.doesNotMatch(message.message, STACK_PATTERN);
  assert.doesNotMatch(message.nextStep, ADDRESS_PATTERN);
  assert.doesNotMatch(message.nextStep, HASH_PATTERN);
  assert.doesNotMatch(message.nextStep, STACK_PATTERN);
}

describe("toUserMessage (#669)", () => {
  it("gives every exported error class a user sentence and next step", () => {
    for (const [name, create] of ERROR_CASES) {
      const error = create();
      const result = toUserMessage(error);
      assertSafeUserMessage(result);
      assert.notEqual(result.message, "Something went wrong.", `generic fallback for ${name}`);
      assert.equal(result.originalMessage, error.message);
    }
  });

  it("gives every guard reason a user sentence and one next step", () => {
    for (const reason of Object.keys(GUARD_REASON_CODES) as GuardReason[]) {
      const blocked = toUserMessage(new GuardBlockedError({ reason, stage: "preflight" }));
      assertSafeUserMessage(blocked);
      assert.notEqual(blocked.message, "The guard stopped this action.", `fallback for ${reason}`);

      const heartbeat = toUserMessage(new HeartbeatBlockedError({ reason }));
      assertSafeUserMessage(heartbeat);
      assert.notEqual(
        heartbeat.message,
        "The guard refused the heartbeat.",
        `fallback for ${reason}`,
      );
    }
  });

  it("falls back to a generic sentence that leaks no internals", () => {
    const hostile = new Error(
      "request failed for GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ " +
        "hash " +
        "a".repeat(64) +
        "\n    at doWork (/srv/app/secret.ts:10:5)",
    );
    for (const input of [hostile, null, undefined, {}, "boom", 42]) {
      const result = toUserMessage(input);
      assert.equal(result.message, "Something went wrong.");
      assert.equal(result.nextStep, "Try again. If it still fails, contact support.");
      assertSafeUserMessage(result);
      assert.ok(!JSON.stringify({ ...result, originalMessage: "" }).includes("GA7QYNF7"));
    }
  });

  it("is pure: the error is unchanged and repeated calls are equal", () => {
    const error = new GuardBlockedError({ reason: "paused", stage: "preflight" });
    const before = error.message;
    assert.deepEqual(toUserMessage(error), toUserMessage(error));
    assert.equal(error.message, before);
  });
});

/* -------------------------------------------------------------------------- */
/*                    docs/errors.md error catalog coverage                   */
/* -------------------------------------------------------------------------- */

interface ErrorCatalogEntry {
  heading: string;
  count: number;
  rowClass: string;
  meaning: string;
  remedy: string;
}

function parseErrorCatalog(markdown: string): Map<string, ErrorCatalogEntry> {
  const start = markdown.indexOf("\n## Error classes\n");
  assert.notEqual(start, -1, 'docs/errors.md must contain a "## Error classes" section');
  const section = markdown.slice(start);
  const entries = new Map<string, ErrorCatalogEntry>();

  for (const chunk of section.split(/\n### /).slice(1)) {
    const lines = chunk.split(/\r?\n/);
    const rawHeading = (lines[0] ?? "").trim();
    const heading = rawHeading.replace(/^`|`$/g, "");
    const dataLine = lines.find(
      (line) =>
        line.startsWith("|") && !line.startsWith("| Class |") && !line.startsWith("| --- |"),
    );
    const cells = dataLine
      ? dataLine
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim())
      : [];
    const existing = entries.get(heading);
    entries.set(heading, {
      heading,
      count: (existing?.count ?? 0) + 1,
      rowClass: (cells[0] ?? "").replace(/^`|`$/g, ""),
      meaning: cells[2] ?? "",
      remedy: cells[5] ?? "",
    });
  }
  return entries;
}

interface ExpectedErrorDoc {
  name: string;
  code: string | null;
  aliasOf: string | null;
}

function findMissingErrorCatalogEntries(
  markdown: string,
  expected: readonly ExpectedErrorDoc[],
): string[] {
  const entries = parseErrorCatalog(markdown);
  const problems: string[] = [];

  for (const item of expected) {
    const codeLabel = item.code ?? "none";
    const entry = entries.get(item.name);
    if (!entry) {
      problems.push(`missing docs/errors.md entry for ${item.name} (code: ${codeLabel})`);
      continue;
    }
    if (entry.count !== 1) {
      problems.push(
        `duplicate docs/errors.md entry for ${item.name} (code: ${codeLabel}, count: ${entry.count})`,
      );
    }
    if (entry.rowClass !== item.name) {
      problems.push(
        `missing code-table row for ${item.name} (code: ${codeLabel}) in docs/errors.md`,
      );
    }
    if (entry.remedy.length === 0) {
      problems.push(
        `missing First fix remedy line for ${item.name} (code: ${codeLabel}) in docs/errors.md`,
      );
    }
    if (item.code !== null && !entry.meaning.includes(item.code)) {
      problems.push(`missing code "${item.code}" in docs/errors.md row for ${item.name}`);
    }
    if (item.aliasOf !== null && !entry.meaning.includes(item.aliasOf)) {
      problems.push(
        `alias ${item.name} (code: ${codeLabel}) must point to ${item.aliasOf} in docs/errors.md`,
      );
    }
  }
  return problems;
}

describe("docs/errors.md error catalog coverage (#739)", () => {
  const errorsDoc = readFileSync(resolve(process.cwd(), "docs/errors.md"), "utf8");
  const errorsSrc = readFileSync(resolve(process.cwd(), "src/errors.ts"), "utf8");

  const staticCodeByClass = new Map<string, string>();
  for (const [name, create] of ERROR_CASES) {
    const instance = create() as unknown as { code?: unknown };
    if (typeof instance.code === "string") {
      staticCodeByClass.set(name, instance.code);
    }
  }

  const srcClasses = [...errorsSrc.matchAll(/^export class (\w+)/gm)].map((m) => m[1]!);
  const rootExports = Object.entries(sdk)
    .filter(
      ([, value]) =>
        typeof value === "function" &&
        (value as { prototype?: unknown }).prototype instanceof Error,
    )
    .map(([name]) => name);

  const canonicalByCtor = new Map<unknown, string>();
  for (const [name] of ERROR_CASES) {
    canonicalByCtor.set((sdk as Record<string, unknown>)[name], name);
  }

  const allErrorNames = [...new Set([...srcClasses, ...rootExports])].sort();
  const expectedDocs: ExpectedErrorDoc[] = allErrorNames.map((name) => {
    const ctor = (sdk as Record<string, unknown>)[name];
    const canonical = canonicalByCtor.get(ctor) ?? null;
    const aliasOf = canonical !== null && canonical !== name ? canonical : null;
    return {
      name,
      code: staticCodeByClass.get(aliasOf ?? name) ?? null,
      aliasOf,
    };
  });

  it("documents every exported error class and code with a First fix remedy line", () => {
    assert.ok(allErrorNames.length >= 25, "expected at least 25 exported error classes");
    assert.ok(staticCodeByClass.has("SignerTimeoutError"));
    assert.ok(staticCodeByClass.has("FeeCapExceededError"));
    assert.ok(staticCodeByClass.has("ConcurrentTelemetryStreamError"));

    const problems = findMissingErrorCatalogEntries(errorsDoc, expectedDocs);
    assert.deepEqual(problems, [], problems.join("\n"));
  });

  it("lists inherited aliases once with a pointer to the canonical class", () => {
    const aliases = expectedDocs.filter((doc) => doc.aliasOf !== null);
    assert.ok(aliases.length >= 1, "expected PreFlightUndeterminedError alias to be checked");

    const entries = parseErrorCatalog(errorsDoc);
    for (const alias of aliases) {
      const entry = entries.get(alias.name);
      assert.ok(entry, `alias ${alias.name} missing from docs/errors.md`);
      assert.equal(entry.count, 1, `alias ${alias.name} must appear once`);
      assert.ok(
        entry.meaning.includes(alias.aliasOf!),
        `alias ${alias.name} must point to ${alias.aliasOf}`,
      );
    }
  });

  it("fails with both class name and code when a catalog entry is missing", () => {
    const withoutSignerTimeout = errorsDoc.replace(
      /\n### `SignerTimeoutError`[\s\S]*?(?=\n### `)/,
      "",
    );
    const problems = findMissingErrorCatalogEntries(withoutSignerTimeout, expectedDocs);
    assert.ok(
      problems.some(
        (problem) => problem.includes("SignerTimeoutError") && problem.includes("signer_timeout"),
      ),
      `expected failure naming SignerTimeoutError and signer_timeout, got: ${JSON.stringify(problems)}`,
    );
  });
});

/* -------------------------------------------------------------------------- */
/*              RateLimitedError Retry-After parsing (#670)                  */
/* -------------------------------------------------------------------------- */

describe("RateLimitedError Retry-After parsing (#670)", () => {
  // Fixed clock: results must not depend on the wall clock.
  const NOW = Date.parse("2026-12-22T12:00:00.000Z");

  it("parses numeric seconds to milliseconds", () => {
    assert.equal(parseRetryAfterMs("2", NOW), 2000);
    assert.equal(parseRetryAfterMs("1.5", NOW), 1500);
    assert.equal(parseRetryAfterMs("0", NOW), 0);
    assert.equal(parseRetryAfterMs(3, NOW), 3000);
  });

  it("parses an HTTP date relative to the fixed clock", () => {
    const future = new Date(NOW + 5000).toUTCString();
    assert.equal(parseRetryAfterMs(future, NOW), 5000);
  });

  it("clamps a past HTTP date to zero instead of a negative delay", () => {
    const past = new Date(NOW - 60_000).toUTCString();
    assert.equal(parseRetryAfterMs(past, NOW), 0);
  });

  it("ignores a malformed value and leaves the delay unspecified (null)", () => {
    assert.equal(parseRetryAfterMs("soon", NOW), null);
    assert.equal(parseRetryAfterMs("", NOW), null);
    assert.equal(parseRetryAfterMs("   ", NOW), null);
    assert.equal(parseRetryAfterMs({}, NOW), null);
    assert.equal(parseRetryAfterMs(null, NOW), null);
  });

  it("returns null when the header is absent", () => {
    assert.equal(parseRetryAfterMs(undefined, NOW), null);
  });
});

/* -------------------------------------------------------------------------- */
/*             Cause-chain preservation and cycle safety (#666)               */
/* -------------------------------------------------------------------------- */

describe("guardErrorToJSON cause chains (#666)", () => {
  interface CauseSummary {
    name?: string;
    message?: string;
    cause?: CauseSummary | string;
  }

  it("keeps three cause levels in order and states the maximum depth policy", () => {
    // Maximum depth policy: up to three nested cause levels (depths 0, 1, 2)
    // are serialized; a deeper cause is omitted.
    const level3 = new Error("level 3");
    const level2 = new Error("level 2", { cause: level3 });
    const level1 = new Error("level 1", { cause: level2 });
    const level4 = new Error("level 4");
    level3.cause = level4;

    const json = JSON.parse(
      JSON.stringify(new GuardUndeterminedError("root", { cause: level1 })),
    ) as { cause: CauseSummary };

    assert.equal(json.cause.message, "level 1");
    assert.equal((json.cause.cause as CauseSummary).message, "level 2");
    assert.equal(((json.cause.cause as CauseSummary).cause as CauseSummary).message, "level 3");
    assert.equal(
      "cause" in ((json.cause.cause as CauseSummary).cause as CauseSummary),
      false,
      "a fourth cause level is past the maximum depth and omitted",
    );
  });

  it("terminates a cyclic cause with a marker instead of recursing", () => {
    const loop = new Error("loop");
    loop.cause = loop;
    const json = JSON.parse(
      JSON.stringify(new GuardUndeterminedError("root", { cause: loop })),
    ) as { cause: CauseSummary };

    assert.equal(json.cause.message, "loop");
    assert.equal(json.cause.cause, "[circular]");
  });

  it("preserves a non-Error string cause as a string", () => {
    const json = JSON.parse(
      JSON.stringify(new GuardUndeterminedError("root", { cause: "connection reset" })),
    ) as { cause: unknown };
    assert.equal(json.cause, "connection reset");
  });
});

/* -------------------------------------------------------------------------- */
/*              Serialized retryable flag and isGuardError (#665/#667)        */
/* -------------------------------------------------------------------------- */

describe("serialized retryable flag (#665)", () => {
  it("agrees with isRetryable() for every error class", () => {
    for (const [name, create] of ERROR_CASES) {
      const error = create();
      const json = JSON.parse(JSON.stringify(error)) as { retryable?: unknown };
      assert.equal(typeof json.retryable, "boolean", name);
      assert.equal(json.retryable, isRetryable(error), name);
    }
  });

  it("is false for unknown errors, matching fail-closed behaviour", () => {
    assert.equal(guardErrorToJSON(new Error("unknown")).retryable, false);
    assert.equal(isRetryable(new Error("unknown")), false);
  });
});

describe("isGuardError() predicate (#667)", () => {
  it("returns true for every SDK error class", () => {
    for (const [name, create] of ERROR_CASES) {
      assert.equal(isGuardError(create()), true, name);
    }
  });

  it("rejects a plain object that copies the error fields", () => {
    const genuine = new PolicyDecodeError("bad policy", { path: "assets[0]" });
    const lookalike = { ...genuine, name: genuine.name, message: genuine.message };
    assert.equal(isGuardError(lookalike), false);
  });

  it("never throws for null, primitives, hostile getters or proxies", () => {
    const throwing = Object.defineProperty({}, "brand", {
      get(): never {
        throw new Error("getter");
      },
    });
    const proxy = new Proxy(
      {},
      {
        get(): never {
          throw new Error("proxy");
        },
      },
    );
    const inputs: unknown[] = [
      null,
      undefined,
      0,
      "error",
      true,
      Symbol("s"),
      () => {},
      {},
      throwing,
      proxy,
    ];
    for (const input of inputs) {
      assert.doesNotThrow(() => isGuardError(input));
      assert.equal(isGuardError(input), false);
    }
  });
});

describe("public error message snapshots (#491)", () => {
  // Messages may still change in a minor release, but never silently: the exact
  // strings below are the pinned default shapes, so changing one means editing
  // this table in the same pull request.
  const PINNED_MESSAGES: Array<[string, () => Error, string]> = [
    [
      "InvalidInputError",
      () => new InvalidInputError("field", "rule", "detail"),
      "Invalid input for 'field': violates rule 'rule' (detail)",
    ],
    [
      "InvalidFeeCeilingError",
      () => new InvalidFeeCeilingError("maxFeeCap", -1n),
      "Invalid input for 'maxFeeCap': violates rule 'non_negative_bigint' (expected a non-negative bigint, got -1n)",
    ],
    [
      "PolicyFileTooLargeError",
      () => new PolicyFileTooLargeError({ path: "/tmp/p.json", size: 20, maxBytes: 10 }),
      "policy file '/tmp/p.json' is 20 bytes, exceeding the maximum of 10 bytes",
    ],
    ["GuardError", () => new GuardError("base message"), "base message"],
    [
      "GuardUndeterminedError",
      () => new GuardUndeterminedError("could not classify"),
      "stellar-agent-guard could not determine this action's status\ncould not classify",
    ],
  ];

  for (const [name, create, message] of PINNED_MESSAGES) {
    it(`${name} keeps its pinned default message`, () => {
      assert.equal(create().message, message);
    });
  }

  for (const [name, create] of ERROR_CASES) {
    it(`${name} snapshot is readable and free of addresses, hashes and XDR`, () => {
      const error = create();
      const snapshot = JSON.parse(JSON.stringify(error)) as Record<string, unknown>;

      assert.equal(snapshot["name"], name);
      assert.equal(snapshot["message"], error.message);
      assert.equal(typeof snapshot["message"], "string");

      // `code`, `rule`, `path` and `stage` survive serialization wherever the
      // class carries them.
      for (const key of ["code", "rule", "path", "stage"] as const) {
        const value = (error as unknown as Record<string, unknown>)[key];
        if (Object.hasOwn(error, key) && (typeof value === "string" || typeof value === "number")) {
          assert.ok(key in snapshot, `${name}: "${key}" must be present in the snapshot`);
        }
      }

      const message = String(snapshot["message"]);
      assert.doesNotMatch(message, /\bG[A-Z2-7]{55}\b/, `${name}: message embeds an address`);
      assert.doesNotMatch(message, /\b[0-9a-fA-F]{64}\b/, `${name}: message embeds a hash`);
      assert.doesNotMatch(message, /AAAA[A-Za-z0-9+/=]{40,}/, `${name}: message embeds XDR`);
    });
  }

  it("keeps the same snapshot for a representative runtime throw", () => {
    assert.throws(
      () => {
        throw new InvalidInputError("amount", "positive", "got -5");
      },
      (error: unknown) => {
        const snapshot = JSON.parse(JSON.stringify(error)) as Record<string, unknown>;
        assert.equal(snapshot["name"], "InvalidInputError");
        assert.equal(snapshot["rule"], "positive");
        assert.equal(
          snapshot["message"],
          "Invalid input for 'amount': violates rule 'positive' (got -5)",
        );
        return true;
      },
    );
  });
});
