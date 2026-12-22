#!/usr/bin/env node
/**
 * Clean-consumer check for the packed SDK (issue #329).
 *
 * The consumer is created outside the repository, has no workspace links and
 * installs the tarball with production dependencies only. It then checks the
 * root ESM surface, a framework adapter export, and a TypeScript invocation
 * path against the declarations shipped in that tarball.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runNpm } from "./npm-cli.ts";

const ROOT = process.cwd();

class PackedInstallFailure extends Error {}

function fail(message: string): never {
  throw new PackedInstallFailure(message);
}

function npm(args: string[], cwd: string): string {
  return runNpm(args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function run(): void {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    exports?: Record<string, string | { import?: string; types?: string }>;
    files?: string[];
  };
  const schemaExport = manifest.exports?.["./schema"];
  const schemaTarget =
    typeof schemaExport === "string" ? schemaExport : (schemaExport?.import ?? schemaExport?.types);
  if (!schemaTarget || !schemaTarget.endsWith(".json")) {
    fail(
      'package.json exports["./schema"] must be a JSON file target so a packed consumer can import the policy schema',
    );
  }
  const schemaPath = schemaTarget.replace(/^\.\//, "");
  const files = manifest.files ?? [];
  const schemaInFiles = files.some((entry) => {
    const normalized = entry.replace(/^\.\//, "").replace(/\/$/, "");
    return normalized === schemaPath || schemaPath.startsWith(`${normalized}/`);
  });
  if (!schemaInFiles) {
    fail(
      `package.json "files" does not include the schema export target (${schemaPath}); add "schema" or the explicit path so the tarball ships it`,
    );
  }

  const workDir = mkdtempSync(join(tmpdir(), "stellar-agent-guard-packed-install-"));
  try {
    const packDir = join(workDir, "pack");
    const consumerDir = join(workDir, "consumer");
    mkdirSync(packDir);
    mkdirSync(consumerDir);

    const packed = JSON.parse(
      npm(["pack", "--ignore-scripts", "--json", "--pack-destination", packDir], ROOT),
    ) as
      | Array<{ filename?: string; files?: Array<{ path: string }> }>
      | Record<string, { filename?: string; files?: Array<{ path: string }> }>;
    const result = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
    const filename = result?.filename;
    if (!filename) fail("npm pack produced no tarball");
    const packedPaths = new Set((result?.files ?? []).map((file) => file.path));
    if (!packedPaths.has(schemaPath)) {
      fail(`the packed tarball does not contain ${schemaPath}`);
    }
    const tarball = join(packDir, filename);

    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify(
        { name: "stellar-agent-guard-clean-consumer", private: true, type: "module" },
        null,
        2,
      ),
    );
    npm(
      ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", tarball],
      consumerDir,
    );

    const validPolicy = {
      per_tx_cap: "100",
      window_secs: "3600",
      window_cap: "500",
      assets: ["CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB"],
      protocols: [],
      recipients: ["GAOBCRXTCO4ZCBNHALJUMJJ5JDXNOUZ7U6VZJX4UBTXAHQEO66IPU6PH"],
      allow_any_recipient: false,
      active_from: "0",
      active_until: "0",
      paused: false,
      dms_grace_secs: "604800",
    };
    const runtimeCheck = [
      `const sdk = await import(${JSON.stringify("stellar-agent-guard-sdk")});`,
      'for (const name of ["invoke", "createLangChainGuardMiddleware", "policyToJson", "decodePolicyJson"]) {',
      '  if (typeof sdk[name] !== "function") throw new Error("missing packed export: " + name);',
      "}",
      'console.log("packed root ESM and adapter exports resolved");',
      "",
      'const schemaModule = await import("stellar-agent-guard-sdk/schema", { with: { type: "json" } });',
      "const schema = schemaModule.default;",
      'if (!schema || typeof schema !== "object" || schema.title !== "PolicyConfig") {',
      '  throw new Error("packed ./schema export did not resolve to the PolicyConfig schema");',
      "}",
      // Minimal validator: enough of the dialect to prove the shipped file is a
      // usable JSON Schema without importing this repository's interpreter.
      'const typeOf = (value) => Array.isArray(value) ? "array" : value === null ? "null" : typeof value;',
      "function matchesType(value, expected) {",
      '  if (expected === "integer") {',
      '    if (typeof value === "string") return /^-?[0-9]+$/.test(value);',
      "    return Number.isSafeInteger(value);",
      "  }",
      '  if (expected === "null") return value === null;',
      '  if (expected === "object") return typeOf(value) === "object";',
      "  return typeOf(value) === expected;",
      "}",
      'function validate(value, node, path = "policy") {',
      "  const failures = [];",
      '  if (!node || typeof node !== "object") return failures;',
      "  if (node.type !== undefined) {",
      "    const types = Array.isArray(node.type) ? node.type : [node.type];",
      "    if (!types.some((type) => matchesType(value, type))) {",
      '      failures.push(path + ": expected " + types.join("|"));',
      "      return failures;",
      "    }",
      "  }",
      "  if (Array.isArray(node.enum) && !node.enum.some((item) => item === value)) {",
      '    failures.push(path + ": not in enum");',
      "  }",
      "  if (node.minimum !== undefined && !(Number(value) >= node.minimum)) {",
      '    failures.push(path + ": below minimum");',
      "  }",
      '  if (typeof value === "string" && node.minLength !== undefined && value.length < node.minLength) {',
      '    failures.push(path + ": too short");',
      "  }",
      "  if (Array.isArray(value)) {",
      '    if (node.items) value.forEach((item, index) => failures.push(...validate(item, node.items, path + "[" + index + "]")));',
      "    if (node.contains && !value.some((item) => validate(item, node.contains, path).length === 0)) {",
      '      failures.push(path + ": contains");',
      "    }",
      "  }",
      '  if (value !== null && typeof value === "object" && !Array.isArray(value)) {',
      "    if (Array.isArray(node.required)) {",
      "      for (const key of node.required) {",
      '        if (!(key in value) || value[key] === undefined) failures.push(path + "." + key + ": required");',
      "      }",
      "    }",
      "    if (node.properties) {",
      "      for (const [key, child] of Object.entries(node.properties)) {",
      '        if (key in value) failures.push(...validate(value[key], child, path + "." + key));',
      "      }",
      "    }",
      "    if (node.additionalProperties === false) {",
      "      const known = new Set(Object.keys(node.properties ?? {}));",
      '      for (const key of Object.keys(value)) if (!known.has(key)) failures.push(path + "." + key + ": additional");',
      "    }",
      "  }",
      "  if (Array.isArray(node.allOf)) {",
      "    for (const child of node.allOf) failures.push(...validate(value, child, path));",
      "  }",
      "  if (node.if) {",
      "    if (validate(value, node.if, path).length === 0) {",
      "      if (node.then) failures.push(...validate(value, node.then, path));",
      "    } else if (node.else) {",
      "      failures.push(...validate(value, node.else, path));",
      "    }",
      "  }",
      "  return failures;",
      "}",
      `const validPolicy = ${JSON.stringify(validPolicy)};`,
      "const validFailures = validate(validPolicy, schema);",
      "if (validFailures.length !== 0) {",
      '  throw new Error("shipped schema rejected a valid policy: " + validFailures.join("; "));',
      "}",
      'const invalidPolicy = { ...validPolicy, per_tx_cap: "-1" };',
      "const invalidFailures = validate(invalidPolicy, schema);",
      'if (!invalidFailures.some((failure) => failure.includes("per_tx_cap"))) {',
      '  throw new Error("shipped schema accepted an invalid policy (negative per_tx_cap)");',
      "}",
      'console.log("packed schema export validated one valid and one invalid policy");',
    ].join("\n");
    writeFileSync(join(consumerDir, "runtime-check.mjs"), runtimeCheck);
    execFileSync(process.execPath, ["runtime-check.mjs"], { cwd: consumerDir, stdio: "inherit" });

    writeFileSync(
      join(consumerDir, "typed-invocation.ts"),
      [
        'import { invoke, unsafeContractAddress } from "stellar-agent-guard-sdk";',
        'import type { ContractCall, InvokeParams } from "stellar-agent-guard-sdk";',
        "const call: ContractCall = {",
        '  contract: unsafeContractAddress("CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44"),',
        '  fn: "transfer",',
        "  args: [],",
        "};",
        'const typed: Pick<InvokeParams, "call" | "networkPassphrase"> = { call, networkPassphrase: "test" };',
        "const typedInvoke: typeof invoke = invoke;",
        "void typed;",
        "void typedInvoke;",
      ].join("\n") + "\n",
    );
    const tsc = resolve(ROOT, "node_modules/typescript/bin/tsc");
    if (!existsSync(tsc)) fail(`TypeScript compiler not found at ${tsc}; run npm ci first`);
    execFileSync(
      process.execPath,
      [
        tsc,
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--target",
        "ES2023",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        "typed-invocation.ts",
      ],
      { cwd: consumerDir, stdio: "inherit" },
    );
    console.log(
      "packed install check OK: production-only consumer imported and typechecked the SDK tarball, including the ./schema export",
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

try {
  run();
} catch (error) {
  if (error instanceof PackedInstallFailure) {
    console.error(`packed install check FAILED: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
