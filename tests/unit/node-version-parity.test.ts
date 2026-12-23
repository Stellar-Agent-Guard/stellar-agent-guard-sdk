/**
 * Node version parity (issue #711).
 *
 * `engines.node`, `.nvmrc` and the `node-version` of every workflow are three
 * statements about one fact. This test reads the files (no network) and fails
 * when `.nvmrc` or a workflow names a version outside the engines range.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = process.cwd();
const WORKFLOWS = join(ROOT, ".github", "workflows");

interface CiVersion {
  /** `file:line` of the declaration. */
  at: string;
  version: string;
}

/**
 * Compare a version with a `>=` range. A shorter version means the newest
 * release of that line (`24` is the latest 24.x), as `setup-node` and nvm read it.
 */
function satisfies(version: string, range: string): boolean {
  const floor = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(range.trim());
  assert.ok(floor, `engines.node is "${range}"; extend this test to parse more than ">=x[.y[.z]]"`);
  const wanted = /^v?(\d+(?:\.\d+){0,2})$/.exec(version.trim());
  if (!wanted) return false; // `lts/*`, `node`, `latest`: not a version that can be compared
  const minimum = floor[1]!.split(".").map(Number);
  const actual = wanted[1]!.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (actual[index] ?? Infinity) - (minimum[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/** Every `node-version` in a workflow: a scalar, `[a, b]`, or a block list. */
function ciVersions(file: string, yaml: string): CiVersion[] {
  const found: CiVersion[] = [];
  const lines = yaml.split("\n").map((line) => line.replace(/(^|\s)#.*$/, ""));
  lines.forEach((line, index) => {
    const match = /^(\s*)(?:-\s+)?node-version:\s*(.*)$/.exec(line);
    if (!match) return;
    const push = (raw: string, at: number) => {
      const version = raw.trim().replace(/^(["'])(.*)\1$/, "$2");
      // An expression refers to a matrix list, which this function reads itself.
      if (version !== "" && !version.startsWith("${{")) {
        found.push({ at: `${file}:${at + 1}`, version });
      }
    };
    const value = match[2]!.trim();
    if (value.startsWith("[")) {
      value
        .replace(/^\[|\]$/g, "")
        .split(",")
        .forEach((entry) => push(entry, index));
    } else if (value !== "") {
      push(value, index);
    } else {
      for (let next = index + 1; next < lines.length; next += 1) {
        const item = /^(\s*)-\s+(.+)$/.exec(lines[next]!);
        if (!item || item[1]!.length < match[1]!.length) break;
        push(item[2]!, next);
      }
    }
  });
  return found;
}

/** The failure text, or `null` when all three agree. Always prints all three. */
function parityFailure(engines: string, nvmrc: string, ci: readonly CiVersion[]): string | null {
  const outside = [{ at: ".nvmrc", version: nvmrc }, ...ci].filter(
    ({ version }) => !satisfies(version, engines),
  );
  if (outside.length === 0) return null;
  return [
    `outside engines.node: ${outside.map(({ at, version }) => `${at} (${version})`).join(", ")}`,
    `  engines.node: ${engines}`,
    `  .nvmrc: ${nvmrc}`,
    `  CI: ${ci.map(({ at, version }) => `${at} ${version}`).join(", ")}`,
  ].join("\n");
}

describe("Node version parity (issue #711)", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    engines: { node: string };
  };
  const engines = pkg.engines.node;
  const nvmrc = readFileSync(join(ROOT, ".nvmrc"), "utf8").trim();
  const workflows = readdirSync(WORKFLOWS)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => ({ name, yaml: readFileSync(join(WORKFLOWS, name), "utf8") }));
  const ci = workflows.flatMap(({ name, yaml }) => ciVersions(name, yaml));

  it("keeps .nvmrc and every workflow inside the engines range", () => {
    assert.equal(parityFailure(engines, nvmrc, ci), null);
  });

  it("finds a version for every workflow that sets up Node", () => {
    for (const { name, yaml } of workflows) {
      if (!yaml.includes("actions/setup-node@")) continue;
      assert.ok(
        ci.some(({ at }) => at.startsWith(`${name}:`)),
        `${name} uses setup-node, but no node-version was found`,
      );
    }
  });

  it("states the .nvmrc and CI versions as tested in the runtime-support doc", () => {
    const doc = readFileSync(join(ROOT, "docs", "runtime-support.md"), "utf8");
    const row = /^\| Tested \| (.*?) \|/m.exec(doc);
    assert.ok(row, "docs/runtime-support.md needs a `Tested` row");
    const documented = [...row[1]!.matchAll(/`(\d+)`/g)].map((match) => match[1]!);
    const major = (version: string) => version.replace(/^v/, "").split(".")[0]!;
    const executed = new Set([nvmrc, ...ci.map(({ version }) => version)].map(major));
    assert.deepEqual([...documented].sort(), [...executed].sort());
  });

  it("fails and prints all three values when .nvmrc is outside the range", () => {
    const failure = parityFailure(">=24", "22", [{ at: "ci.yml:3", version: "24" }]);
    assert.match(failure!, /outside engines\.node: \.nvmrc \(22\)/);
    assert.match(failure!, /engines\.node: >=24/);
    assert.match(failure!, /\.nvmrc: 22/);
    assert.match(failure!, /CI: ci\.yml:3 24/);
  });

  it("fails on an out-of-range entry in any form of matrix", () => {
    const forms = [
      "    node-version: [24, 22]",
      "    node-version:\n      - 24\n      - '22'",
      '    node-version: "22.11.0" # pinned',
      "    node-version: 22\n    other: ${{ matrix.node-version }}",
    ];
    for (const yaml of forms) {
      assert.match(parityFailure(">=24", "24", ciVersions("ci.yml", yaml))!, /ci\.yml:\d+ \(22/);
    }
    assert.deepEqual(ciVersions("ci.yml", "    # node-version: 22"), []);
    assert.deepEqual(ciVersions("ci.yml", "    node-version: ${{ matrix.node-version }}"), []);
  });

  it("compares minor and patch versions, and refuses aliases", () => {
    assert.equal(satisfies("24", ">=24.5.0"), true);
    assert.equal(satisfies("24.4.9", ">=24.5.0"), false);
    assert.equal(satisfies("24.5.0", ">=24.5.0"), true);
    assert.equal(satisfies("v26.1.0", ">=24"), true);
    assert.equal(satisfies("lts/*", ">=24"), false);
    assert.throws(() => satisfies("24", "^24 || ^26"), /extend this test/);
  });
});
