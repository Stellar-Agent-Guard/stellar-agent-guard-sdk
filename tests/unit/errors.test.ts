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
  GuardBlockedError,
  GuardError,
  GuardUndeterminedError,
  HeartbeatBlockedError,
  HeartbeatDryRunError,
  HeartbeatIntervalError,
  InvalidFeeCeilingError,
  InvalidInputError,
  InvokeRetryError,
  PolicyDecodeError,
  PolicyEncodeError,
  PolicyFileReadError,
  PolicyValidationError,
  PreFlightUndeterminedError,
  RateLimitedError,
  RpcTimeoutError,
  SignerTimeoutError,
  SigningError,
  SimulationError,
  decodeCheckResult,
  decodePolicy,
} from "../../src/index.ts";
import * as sdk from "../../src/index.ts";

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

  it("matches error snapshots for public error classes", () => {
    const cases = [
      { ctor: AdapterConfigError, args: ["config"] },
      { ctor: AdapterMappingError, args: ["mapping"] },
      { ctor: AuthRefreshError, args: ["auth"] },
      { ctor: BroadcastError, args: ["broadcast"] },
      { ctor: ConcurrentTelemetryStreamError, args: ["stream"] },
      { ctor: ContractResponseError, args: ["response", { field: "result" }] },
      { ctor: FeeCapExceededError, args: ["100 > 50"] },
      { ctor: GuardBlockedError, args: [{ reason: "paused", stage: "preflight" }] },
      { ctor: GuardError, args: ["base"] },
      { ctor: GuardUndeterminedError, args: ["undetermined"] },
      { ctor: HeartbeatBlockedError, args: ["blocked"] },
      { ctor: HeartbeatDryRunError, args: ["dryrun"] },
      { ctor: HeartbeatIntervalError, args: ["interval"] },
      { ctor: InvalidFeeCeilingError, args: ["invalid"] },
      { ctor: InvalidInputError, args: ["field", "reason", "detail"] },
      { ctor: InvokeRetryError, args: ["retry"] },
      { ctor: PolicyDecodeError, args: ["policy"] },
      { ctor: PolicyEncodeError, args: ["policy"] },
      { ctor: PolicyFileReadError, args: ["path"] },
      { ctor: PolicyValidationError, args: ["path", "rule"] },
      { ctor: RateLimitedError, args: ["rate"] },
      { ctor: RpcTimeoutError, args: ["timeout"] },
      { ctor: SignerTimeoutError, args: [{ timeoutMs: 10, address: "GABC" }] },
      { ctor: SigningError, args: ["signing"] },
      { ctor: SimulationError, args: ["sim", { stage: "probe" }] },
    ];

    for (const { ctor, args } of cases) {
      const err = new (ctor as new (...a: unknown[]) => Error)(...args);
      const snapshot = JSON.parse(JSON.stringify(err));
      
      assert.equal(snapshot.name, err.name);
      assert.ok(typeof snapshot.message === "string");
      if ("code" in err) assert.ok("code" in snapshot);
      if ("rule" in err) assert.ok("rule" in snapshot);
      if ("path" in err) assert.ok("path" in snapshot);
      if ("stage" in err) assert.ok("stage" in snapshot);
    }

    assert.throws(() => {
      throw new GuardError("runtime test");
    }, (err: unknown) => {
      const snapshot = JSON.parse(JSON.stringify(err));
      assert.equal(snapshot.message, "runtime test");
      return true;
    });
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
    });
  }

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
    assert.equal(json["reason"], "recipient_not_allowed");
    assert.equal(json["code"], 21);
    assert.equal(json["stage"], "preflight");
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
