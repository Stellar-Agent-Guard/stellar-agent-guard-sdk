/**
 * Unit tests asserting package module format, exports map, CJS interop resolution,
 * and the public API surface snapshot (issue #718).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const PKG_PATH = resolve(process.cwd(), "package.json");
const DIST_INDEX_PATH = resolve(process.cwd(), "dist/index.js");
const DIST_INDEX_URL = pathToFileURL(DIST_INDEX_PATH).href;
const SNAPSHOT_PATH = resolve(process.cwd(), "tests/unit/__snapshots__/public-api-surface.json");

type ExportKind = "class" | "function" | "value" | "enum" | "interface" | "type";
type SurfaceSnapshot = Record<string, Record<string, ExportKind>>;

const RUNTIME_KINDS = new Set<ExportKind>(["class", "function", "value", "enum"]);

function isTypeOnlyExport(symbol: ts.Symbol): boolean {
  const decls = symbol.getDeclarations();
  if (!decls || decls.length === 0) return false;
  return decls.every((decl) => {
    if (ts.isExportSpecifier(decl)) {
      if (decl.isTypeOnly) return true;
      if (
        ts.isNamedExports(decl.parent) &&
        ts.isExportDeclaration(decl.parent.parent) &&
        decl.parent.parent.isTypeOnly
      ) {
        return true;
      }
    }
    if (ts.isTypeAliasDeclaration(decl) || ts.isInterfaceDeclaration(decl)) {
      return true;
    }
    return false;
  });
}

function classifyExportSymbol(symbol: ts.Symbol, checker: ts.TypeChecker): ExportKind {
  if (isTypeOnlyExport(symbol)) {
    const resolved =
      (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
    return (resolved.flags & ts.SymbolFlags.Interface) !== 0 ? "interface" : "type";
  }

  const resolved =
    (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
  const flags = resolved.flags;

  if ((flags & ts.SymbolFlags.Class) !== 0) return "class";
  if ((flags & ts.SymbolFlags.Function) !== 0) return "function";
  if ((flags & (ts.SymbolFlags.RegularEnum | ts.SymbolFlags.ConstEnum)) !== 0) return "enum";
  if ((flags & ts.SymbolFlags.Value) !== 0) return "value";
  if ((flags & ts.SymbolFlags.Interface) !== 0) return "interface";
  return "type";
}

function collectPublicApiSurface(): SurfaceSnapshot {
  const configPath = resolve(process.cwd(), "tsconfig.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, process.cwd());
  const entrypoints: Array<{ subpath: string; file: string }> = [
    { subpath: ".", file: resolve(process.cwd(), "src/index.ts") },
    { subpath: "./fs", file: resolve(process.cwd(), "src/fs.ts") },
  ];

  const program = ts.createProgram(
    entrypoints.map((entry) => entry.file),
    parsed.options,
  );
  const checker = program.getTypeChecker();
  const snapshot: SurfaceSnapshot = {};

  for (const { subpath, file } of entrypoints) {
    const sourceFile = program.getSourceFile(file);
    assert(sourceFile, `Could not load source file for '${subpath}': ${file}`);
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    assert(moduleSymbol, `Could not resolve module symbol for '${subpath}'`);

    const exportsMap: Record<string, ExportKind> = {};
    const exported = checker
      .getExportsOfModule(moduleSymbol)
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const sym of exported) {
      exportsMap[sym.name] = classifyExportSymbol(sym, checker);
    }
    snapshot[subpath] = exportsMap;
  }

  return snapshot;
}

describe("package module format and export-map", () => {
  const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8")) as {
    type?: string;
    engines?: { node?: string };
    main?: string;
    types?: string;
    exports?: Record<string, { types?: string; import?: string }>;
  };

  it("declares type: module explicitly for pure ESM shipping", () => {
    assert.equal(pkg.type, "module");
  });

  it("declares engines.node >=24.0.0 target", () => {
    assert(pkg.engines?.node, "engines.node should be declared");
    assert.match(pkg.engines.node, />=24/);
  });

  it("declares export map pointing to ESM entry point and types", () => {
    assert(pkg.exports?.["."], "export map for root '.' must be present");
    assert.equal(pkg.exports["."].import, "./dist/index.js");
    assert.equal(pkg.exports["."].types, "./dist/index.d.ts");
    assert.equal(pkg.main, "./dist/index.js");
    assert.equal(pkg.types, "./dist/index.d.ts");
  });

  it("resolves built ESM package entry point with expected named exports", async () => {
    if (!existsSync(DIST_INDEX_PATH)) {
      // If running before build, skip this check
      return;
    }
    const module = await import(DIST_INDEX_URL);
    assert(typeof module === "object" && module !== null);

    const requiredExports = [
      "PreFlightInterceptor",
      "CostPreChecker",
      "GuardTelemetryListener",
      "invoke",
      "enforceCall",
      "decodeAuthDecision",
      "serializeEvent",
      "describePolicy",
      "policyToScVal",
      "GUARD_EVENT_TOPICS",
      "GUARD_AUTH_RESULTS",
      "GUARD_REASON_CODES",
      "GUARD_REASONS",
      "isGuardReason",
      "GuardBlockedError",
      // MCP server-level registration (issue #456) is part of the public API.
      "guardMcpServer",
      // Typed failure hierarchy, the canonical policy decoder, the dry-run
      // trace, and the verify-only agent-auth check. These are published API:
      // each is documented in the README and each is the whole point of the
      // change that introduced it, so losing one to a merge would be a silent
      // breaking change for a consumer rather than a compile error here.
      "GuardError",
      "GuardUndeterminedError",
      "SimulationError",
      "SigningError",
      "SignerTimeoutError",
      "BroadcastError",
      "ContractResponseError",
      "PolicyDecodeError",
      "PolicyEncodeError",
      "validatePolicyForEncoding",
      "decodePolicy",
      "policyFromScVal",
      "InvokeRetryError",
      "verifyAgentSignature",
      "TRACE_STEP_NAMES",
      "createRedactingLogger",
      "formatDmsCountdown",
      "DEFAULT_ADMIN_OP_WAIT_TIMEOUT_MS",
      "isAdminOpOutcome",
      "waitForAdminOp",
    ];

    for (const exp of requiredExports) {
      assert(exp in module, `Expected export '${exp}' in built module`);
    }
  });

  it("supports CJS consumers via dynamic await import() pattern", async () => {
    // In CommonJS environments (Jest configs, legacy LangChain deployments),
    // ESM-only packages are consumed via dynamic import():
    // const { PreFlightInterceptor } = await import("stellar-agent-guard-sdk");
    if (!existsSync(DIST_INDEX_PATH)) return;

    // Simulate CJS consumption via dynamic import
    const cjsConsumer = async () => {
      const { PreFlightInterceptor, CostPreChecker } = await import(DIST_INDEX_URL);
      return { PreFlightInterceptor, CostPreChecker };
    };

    const resolved = await cjsConsumer();
    assert(typeof resolved.PreFlightInterceptor === "function");
    assert(typeof resolved.CostPreChecker === "function");
  });

  it("matches the committed public API surface snapshot (runtime + type exports)", () => {
    const actual = collectPublicApiSurface();

    if (process.env.UPDATE_API_SNAPSHOT === "1") {
      mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
      writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(actual, null, 2)}\n`, "utf8");
    }

    assert(
      existsSync(SNAPSHOT_PATH),
      `Missing public API surface snapshot at ${SNAPSHOT_PATH}. Run UPDATE_API_SNAPSHOT=1 node --import tsx --test tests/unit/exports.test.ts to generate it.`,
    );
    const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as SurfaceSnapshot;

    assert.deepEqual(
      actual,
      expected,
      "Public API surface changed. Review the diff and, if intentional, update the snapshot with:\n" +
        "  UPDATE_API_SNAPSHOT=1 node --import tsx --test tests/unit/exports.test.ts",
    );
  });

  it("keeps built dist/index.js runtime exports in sync with the root snapshot", async () => {
    if (!existsSync(DIST_INDEX_PATH)) return;

    const module = (await import(DIST_INDEX_URL)) as Record<string, unknown>;
    const snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as SurfaceSnapshot;
    const expectedRuntime = Object.entries(snapshot["."] ?? {})
      .filter(([, kind]) => RUNTIME_KINDS.has(kind))
      .map(([name]) => name)
      .sort();
    const actualRuntime = Object.keys(module).sort();

    assert.deepEqual(actualRuntime, expectedRuntime);
  });
});
