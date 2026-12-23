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
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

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
