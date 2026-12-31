#!/usr/bin/env node
/**
 * Fixture integrity check (issue #744).
 *
 * Tests read captured RPC/contract fixtures by path. A renamed or missing file
 * used to fail deep inside a test with an error that never named the path, and
 * deleted fixtures were only noticed when someone wondered why an old file was
 * still around. This check walks the `tests/` sources, resolves every literal
 * fixture path they reference, and verifies that each one exists and parses
 * (JSON where the extension says JSON, readable text otherwise).
 *
 * It is offline and deliberately small: parsing the test sources and reading a
 * couple of dozen fixture files takes only a few milliseconds. `run-tests.ts`
 * calls it before every test run, so `npm test` and CI run it automatically.
 *
 * Unreferenced fixtures are reported for review, never deleted automatically:
 * some are read through directory scans or exported constants, and removing one
 * is a human decision.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "typescript";

const FIXTURE_PREFIX = "tests/fixtures/";

const PATH_CALLEES = new Set([
  "resolve",
  "join",
  "readFileSync",
  "readFile",
  "existsSync",
  "readdirSync",
  "statSync",
  "lstatSync",
  "accessSync",
  "openSync",
]);

const PATH_DECLARATION = /(fixture|path|file)/i;

export interface FixtureReference {
  /** Repository-relative source file that mentioned the fixture. */
  file: string;
  /** 1-based line of the string literal. */
  line: number;
  /** Literal path written in the source. */
  specifier: string;
  /** Repository-relative resolved path. */
  resolved: string;
  directory: boolean;
}

export interface FixtureIntegrityReport {
  references: FixtureReference[];
  /** Fixtures no literal reference pointed at; reported, never deleted. */
  unreferenced: string[];
}

export class FixtureIntegrityError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`fixture integrity check failed:\n  ${issues.join("\n  ")}`);
    this.name = "FixtureIntegrityError";
    this.issues = issues;
  }
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function walk(dir: string, predicate: (path: string) => boolean): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walk(full, predicate));
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

/** Climb through parentheses and type assertions, but not into another expression. */
function unwrap(node: ts.Node): ts.Node {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * True when the literal is in a path-reading context (a resolve/read/URL call
 * or a fixture/path constant), rather than an assertion about provenance or a
 * synthetic example object that never touches the filesystem.
 */
function isReferenceContext(node: ts.Node): boolean {
  const parent = unwrap(node.parent);
  if (ts.isVariableDeclaration(parent) && parent.initializer !== undefined) {
    if (ts.isIdentifier(parent.name) && PATH_DECLARATION.test(parent.name.text)) return true;
  }
  if (ts.isNewExpression(parent)) {
    const callee = unwrap(parent.expression);
    if (ts.isIdentifier(callee) && callee.text === "URL") return true;
  }
  if (ts.isCallExpression(parent)) {
    const callee = unwrap(parent.expression);
    let name: string | null = null;
    if (ts.isIdentifier(callee)) name = callee.text;
    else if (ts.isPropertyAccessExpression(callee)) name = callee.name.text;
    if (name !== null && PATH_CALLEES.has(name)) return true;
  }
  return false;
}

function resolveFixtureLiteral(
  value: string,
  sourceFile: string,
  root: string,
): { specifier: string; absPath: string } | null {
  const normalized = toPosix(value);
  if (normalized.startsWith(FIXTURE_PREFIX) || normalized === "tests/fixtures") {
    const specifier = normalized === "tests/fixtures" ? "tests/fixtures/" : normalized;
    const absPath = resolve(root, specifier);
    const fixturesRoot = resolve(root, "tests/fixtures");
    if (absPath !== fixturesRoot && !absPath.startsWith(`${fixturesRoot}${sep}`)) return null;
    return { specifier, absPath };
  }
  if (normalized.startsWith("../fixtures/") || normalized.startsWith("./fixtures/")) {
    const absPath = resolve(dirname(sourceFile), normalized);
    const fixturesRoot = resolve(root, "tests/fixtures");
    if (!absPath.startsWith(`${fixturesRoot}${sep}`) && absPath !== fixturesRoot) return null;
    return { specifier: normalized, absPath };
  }
  return null;
}

function collectReferences(root: string): FixtureReference[] {
  const testsDir = resolve(root, "tests");
  const fixtureRoot = resolve(testsDir, "fixtures");
  const files = walk(testsDir, (path) => path.endsWith(".ts") || path.endsWith(".mjs")).filter(
    (path) => !path.startsWith(`${fixtureRoot}${sep}`),
  );
  const references: FixtureReference[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      const text = literalText(node);
      if (text !== null && isReferenceContext(node)) {
        const resolved = resolveFixtureLiteral(text, file, root);
        if (resolved !== null) {
          const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          const relPath = toPosix(relative(root, resolved.absPath)) || ".";
          const stat = (() => {
            try {
              return statSync(resolved.absPath);
            } catch {
              return null;
            }
          })();
          references.push({
            file: toPosix(relative(root, file)),
            line: pos.line + 1,
            specifier: resolved.specifier,
            resolved: relPath,
            directory: stat?.isDirectory() ?? false,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return references;
}

function checkReference(root: string, reference: FixtureReference): string | null {
  const absPath = resolve(root, reference.resolved);
  let stat;
  try {
    stat = statSync(absPath);
  } catch {
    return `${reference.file}:${reference.line}: missing fixture ${reference.specifier}`;
  }
  if (stat.isDirectory()) return null;
  if (reference.resolved.endsWith(".json")) {
    try {
      JSON.parse(readFileSync(absPath, "utf8"));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return `${reference.file}:${reference.line}: invalid JSON fixture ${reference.specifier} (${detail})`;
    }
    return null;
  }
  try {
    readFileSync(absPath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `${reference.file}:${reference.line}: unreadable fixture ${reference.specifier} (${detail})`;
  }
  return null;
}

/**
 * Check every literal fixture reference under `tests/` and report unreferenced
 * fixture files. Throws `FixtureIntegrityError` (whose message names the
 * referencing file and line) when a referenced fixture is missing or invalid.
 */
export function checkFixtureIntegrity(root: string = process.cwd()): FixtureIntegrityReport {
  const references = collectReferences(root);
  const issues = references
    .map((reference) => checkReference(root, reference))
    .filter((issue): issue is string => issue !== null);
  if (issues.length > 0) throw new FixtureIntegrityError(issues);

  const fixturesRoot = resolve(root, "tests/fixtures");
  const fixtureFiles = walk(fixturesRoot, () => true).map((file) => toPosix(relative(root, file)));
  const referenced = references.filter((reference) => !reference.directory);
  const referencedDirs = references
    .filter((reference) => reference.directory)
    .map((reference) =>
      reference.resolved.endsWith("/") ? reference.resolved : `${reference.resolved}/`,
    );
  const unreferenced = fixtureFiles.filter(
    (file) =>
      !referenced.some((reference) => reference.resolved === file) &&
      !referencedDirs.some((dir) => file.startsWith(dir)),
  );
  return { references, unreferenced };
}

/** Human-readable summary, including the review list of unreferenced fixtures. */
export function formatFixtureIntegrityReport(report: FixtureIntegrityReport): string {
  const lines = [`fixture integrity OK: ${report.references.length} reference(s) across tests/`];
  if (report.unreferenced.length > 0) {
    lines.push(
      `unreferenced fixture(s) for review (not deleted automatically): ${report.unreferenced.length}`,
    );
    for (const file of report.unreferenced) lines.push(`  - ${file}`);
  }
  return lines.join("\n");
}

function isMain(metaUrl: string): boolean {
  const argv1 = process.argv[1];
  return argv1 !== undefined && pathToFileURL(resolve(argv1)).href === metaUrl;
}

if (isMain(import.meta.url)) {
  try {
    const report = checkFixtureIntegrity(process.cwd());
    console.log(formatFixtureIntegrityReport(report));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
