/**
 * README quickstart snippet check (issue #127).
 *
 * The snippet-check tooling named in the issue does not exist in this repo yet.
 * The practical equivalent is this test: the README block must equal
 * `examples/quickstart.ts`, which `npm run typecheck` compiles as part of the
 * project. The one allowed difference is the import specifier — the example
 * imports the source tree so CI can typecheck before `dist/` exists, while the
 * README teaches the published package name.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

const README = resolve(process.cwd(), "README.md");
const EXAMPLE = resolve(process.cwd(), "examples/quickstart.ts");
const PACKAGE_JSON = resolve(process.cwd(), "package.json");

/** The fenced TypeScript block under the quickstart heading. */
function quickstartBlock(markdown: string): string {
  const heading = markdown.indexOf("### 60-second quickstart");
  assert.notEqual(heading, -1, "README is missing the 60-second quickstart heading");
  const fence = markdown.indexOf("```ts\n", heading);
  assert.notEqual(fence, -1, "README quickstart section has no ```ts block");
  const start = fence + "```ts\n".length;
  const end = markdown.indexOf("\n```", start);
  assert.notEqual(end, -1, "README quickstart TypeScript block is not closed");
  return markdown.slice(start, end);
}

describe("README quickstart matches the typechecked example (issue #127)", () => {
  it("keeps the published snippet and examples/quickstart.ts in sync", () => {
    const documented = quickstartBlock(readFileSync(README, "utf8"))
      // The example imports the source entry so typecheck works before build.
      .replace('from "stellar-agent-guard-sdk"', 'from "../src/index.ts"')
      .trim();
    const example = readFileSync(EXAMPLE, "utf8").trim();

    assert.equal(documented, example);
  });
});

describe("README package-version stamps (issue #705)", () => {
  it("keeps the published stamp and install commands in sync with package.json", () => {
    const packageText = readFileSync(PACKAGE_JSON, "utf8");
    const packageVersion = (JSON.parse(packageText) as { version: string }).version;
    const packageVersionLine =
      packageText.split("\n").findIndex((line) => /"version"\s*:/.test(line)) + 1;
    const readme = readFileSync(README, "utf8");
    const readmeLines = readme.split("\n");
    const stamps = readmeLines.flatMap((line, index) =>
      [...line.matchAll(/stellar-agent-guard-sdk@(\d+\.\d+\.\d+)/g)].map((match) => ({
        version: match[1]!,
        line: index + 1,
      })),
    );

    assert.ok(
      stamps.length >= 4,
      `Expected the package stamp plus status, quickstart and installation commands; found ${stamps.length}. package.json:${packageVersionLine} is ${packageVersion}.`,
    );
    for (const stamp of stamps) {
      assert.equal(
        stamp.version,
        packageVersion,
        `README.md:${stamp.line} has ${stamp.version}; package.json:${packageVersionLine} has ${packageVersion}.`,
      );
    }

    const quickstartHeading = readmeLines.findIndex((line) =>
      line.includes("### 60-second quickstart"),
    );
    const quickstartInstall = readmeLines.findIndex(
      (line, index) =>
        index > quickstartHeading && /^npm install stellar-agent-guard-sdk@/.test(line),
    );
    const installationHeading = readmeLines.findIndex((line) => line.trim() === "### Installation");
    const installationInstall = readmeLines.findIndex(
      (line, index) =>
        index > installationHeading && /^npm install stellar-agent-guard-sdk@/.test(line),
    );

    for (const [label, lineIndex] of [
      ["60-second quickstart install", quickstartInstall],
      ["Installation install", installationInstall],
    ] as const) {
      assert.notEqual(
        lineIndex,
        -1,
        `README.md is missing a version-pinned ${label}; package.json:${packageVersionLine} is ${packageVersion}.`,
      );
      const commandVersion = /stellar-agent-guard-sdk@(\d+\.\d+\.\d+)/.exec(
        readmeLines[lineIndex]!,
      )?.[1];
      assert.equal(
        commandVersion,
        packageVersion,
        `README.md:${lineIndex + 1} ${label} has ${commandVersion ?? "no version"}; package.json:${packageVersionLine} has ${packageVersion}.`,
      );
    }
  });
});

const SNAPSHOT_PATH = resolve(process.cwd(), "tests/unit/__snapshots__/public-api-surface.json");
const CODE_LANGUAGES = new Set(["ts", "typescript", "js", "javascript"]);
const SDK_EXPORT_NAME_PATTERN =
  /^(?:Guard[A-Z]\w*|PreFlight[A-Z]\w*|CostPreCheck[A-Z]\w*|Heartbeat[A-Z]\w*|Policy[A-Z]\w*|create[A-Z]\w*Guard\w*|submit(?:SetPolicy|Freeze|Unfreeze|RotateAgentKey)|waitForAdminOp|previewSetPolicy|verifyGuard\w*|verifyAgentSignature|explainReason|serializeEvent|diagnosticsToEvents|guardEventsFromDiagnostics)$/;

interface ReadmeCodeBlock {
  line: number;
  code: string;
}

function extractReadmeCodeBlocks(markdown: string): ReadmeCodeBlock[] {
  const blocks: ReadmeCodeBlock[] = [];
  const lines = markdown.split("\n");
  let open: { length: number; char: string; line: number; lang: string; code: string[] } | null =
    null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (open === null) {
      const fenceMatch = /^(`{3,}|~{3,})\s*(.*)$/.exec(trimmed);
      if (!fenceMatch) continue;
      const fence = fenceMatch[1]!;
      const info = (fenceMatch[2] ?? "").trim();
      const lang = (info.split(/\s+/)[0] ?? "").toLowerCase();
      open = { length: fence.length, char: fence[0]!, line: i + 2, lang, code: [] };
    } else {
      const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (closeMatch && closeMatch[1]![0] === open.char && closeMatch[1]!.length >= open.length) {
        if (CODE_LANGUAGES.has(open.lang)) {
          blocks.push({ line: open.line, code: open.code.join("\n") });
        }
        open = null;
      } else {
        open.code.push(raw);
      }
    }
  }
  return blocks;
}

function loadCurrentPublicExports(): Record<"." | "./fs", Set<string>> {
  const configPath = resolve(process.cwd(), "tsconfig.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, process.cwd());
  const entrypoints: Array<{ subpath: "." | "./fs"; file: string }> = [
    { subpath: ".", file: resolve(process.cwd(), "src/index.ts") },
    { subpath: "./fs", file: resolve(process.cwd(), "src/fs.ts") },
  ];
  const program = ts.createProgram(
    entrypoints.map((e) => e.file),
    parsed.options,
  );
  const checker = program.getTypeChecker();

  const snapshot = existsSync(SNAPSHOT_PATH)
    ? (JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as Record<string, Record<string, string>>)
    : null;

  const result: Record<"." | "./fs", Set<string>> = {
    ".": new Set<string>(),
    "./fs": new Set<string>(),
  };

  for (const { subpath, file } of entrypoints) {
    const sf = program.getSourceFile(file);
    assert(sf, `Could not load entrypoint ${file}`);
    const modSym = checker.getSymbolAtLocation(sf);
    assert(modSym, `Could not resolve module symbol for ${file}`);

    for (const sym of checker.getExportsOfModule(modSym)) {
      let isDeprecated = false;
      let cur: ts.Symbol | undefined = sym;
      const seen = new Set<ts.Symbol>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (
          cur.getJsDocTags().some((tag) => tag.name === "deprecated") ||
          (cur.getDeclarations() ?? []).some((decl) =>
            ts.getJSDocTags(decl).some((tag) => tag.tagName.text === "deprecated"),
          )
        ) {
          isDeprecated = true;
          break;
        }
        cur =
          (cur.flags & ts.SymbolFlags.Alias) !== 0
            ? checker.getImmediateAliasedSymbol(cur)
            : undefined;
      }
      if (isDeprecated) continue;
      if (snapshot && !(sym.name in (snapshot[subpath] ?? {}))) continue;
      result[subpath].add(sym.name);
    }
  }

  return result;
}

function collectLocalDeclarations(sourceFile: ts.SourceFile): Set<string> {
  const locals = new Set<string>();
  const addBindingName = (name: ts.BindingName | undefined): void => {
    if (!name) return;
    if (ts.isIdentifier(name)) {
      locals.add(name.text);
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) addBindingName(el.name);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) addBindingName(node.name);
    else if (ts.isParameter(node)) addBindingName(node.name);
    else if (ts.isFunctionDeclaration(node) && node.name) locals.add(node.name.text);
    else if (ts.isClassDeclaration(node) && node.name) locals.add(node.name.text);
    else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      locals.add(node.name.text);
    } else if (ts.isImportClause(node)) {
      if (node.name) locals.add(node.name.text);
      if (node.namedBindings) {
        if (ts.isNamespaceImport(node.namedBindings)) {
          locals.add(node.namedBindings.name.text);
        } else if (ts.isNamedImports(node.namedBindings)) {
          for (const el of node.namedBindings.elements) {
            locals.add(el.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return locals;
}

function findReadmeApiDrift(
  blocks: ReadmeCodeBlock[],
  publicExports: Record<"." | "./fs", Set<string>>,
): string[] {
  const allPublic = new Set<string>([...publicExports["."], ...publicExports["./fs"]]);
  const issues: string[] = [];

  for (const block of blocks) {
    const sf = ts.createSourceFile("readme-snippet.ts", block.code, ts.ScriptTarget.Latest, true);
    const locals = collectLocalDeclarations(sf);

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const mod = node.moduleSpecifier.text;
        if (mod === "stellar-agent-guard-sdk" || mod === "stellar-agent-guard-sdk/fs") {
          const subpath = mod === "stellar-agent-guard-sdk" ? "." : "./fs";
          const allowed = publicExports[subpath];
          const nb = node.importClause?.namedBindings;
          if (nb && ts.isNamedImports(nb)) {
            for (const el of nb.elements) {
              const exportedName = (el.propertyName ?? el.name).text;
              if (!allowed.has(exportedName)) {
                const { line } = sf.getLineAndCharacterOfPosition(el.getStart(sf));
                issues.push(
                  `README.md:${block.line + line}: unknown or deprecated SDK export '${exportedName}' imported from '${mod}'`,
                );
              }
            }
          }
        }
        return;
      }

      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        if (SDK_EXPORT_NAME_PATTERN.test(name) && !locals.has(name) && !allPublic.has(name)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.expression.getStart(sf));
          issues.push(
            `README.md:${block.line + line}: unknown or deprecated SDK class '${name}' in snippet`,
          );
        }
      }

      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        const isPropertyOrKey =
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isMethodDeclaration(parent) && parent.name === node) ||
          (ts.isPropertySignature(parent) && parent.name === node);
        const isNewTarget = ts.isNewExpression(parent) && parent.expression === node;

        if (!isPropertyOrKey && !isNewTarget && SDK_EXPORT_NAME_PATTERN.test(node.text)) {
          if (!locals.has(node.text) && !allPublic.has(node.text)) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            issues.push(
              `README.md:${block.line + line}: unknown or deprecated SDK identifier '${node.text}' in snippet`,
            );
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  return issues;
}

describe("README code blocks use current public API names (issue #731)", () => {
  const publicExports = loadCurrentPublicExports();

  it("verifies every SDK export referenced in README.md code blocks exists in the current public surface", () => {
    const blocks = extractReadmeCodeBlocks(readFileSync(README, "utf8"));
    assert(blocks.length > 0, "Expected at least one fenced code block in README.md");
    const issues = findReadmeApiDrift(blocks, publicExports);
    assert.deepEqual(issues, [], issues.join("\n"));
  });

  it("flags unknown or deprecated SDK names with the snippet line while ignoring local and framework names", () => {
    const syntheticMarkdown = [
      "# Example",
      "",
      "```ts",
      'import { PreFlightInterceptor, OldRemovedExport } from "stellar-agent-guard-sdk";',
      'import { ChatOpenAI } from "@langchain/openai";',
      "const interceptor = new PreFlightInterceptor({ server, guard });",
      "const legacy = new GuardLegacyClient();",
      "const model = new ChatOpenAI();",
      "```",
    ].join("\n");

    const blocks = extractReadmeCodeBlocks(syntheticMarkdown);
    const issues = findReadmeApiDrift(blocks, publicExports);

    assert.equal(issues.length, 2, `Expected 2 drift errors, got: ${issues.join("; ")}`);
    assert.match(issues[0]!, /README\.md:4:.*OldRemovedExport/);
    assert.match(issues[1]!, /README\.md:7:.*GuardLegacyClient/);
  });
});
