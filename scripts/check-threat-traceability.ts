#!/usr/bin/env node
/**
 * Offline documentation coverage gate, not a proof of security.
 * Usage: node scripts/check-threat-traceability.ts [markdown-path]
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const HEADER = [
  "Asset",
  "Threat",
  "SDK mitigation",
  "Residual risk",
  "On-chain backstop",
  "Evidence",
];

function cells(line: string): string[] {
  return line
    .trim()
    .slice(1, -1)
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

function check(markdown: string): number {
  const section = /^## Threat table\s*$/m.exec(markdown);
  if (!section) throw new Error("missing Threat table section");
  const body = markdown.slice(section.index + section[0].length).split(/^## /m)[0] ?? "";
  const rows = body.split(/\r?\n/).filter((line) => line.trimStart().startsWith("|"));
  const [header, separator, ...threats] = rows;
  if (
    !header ||
    !separator ||
    !header.trimEnd().endsWith("|") ||
    !separator.trimEnd().endsWith("|") ||
    cells(header).join("|") !== HEADER.join("|") ||
    cells(separator).length !== HEADER.length ||
    !cells(separator).every((cell) => /^:?-{3,}:?$/.test(cell)) ||
    threats.length < 6
  ) {
    throw new Error("unrecognized threat table: expected six columns and at least six threat rows");
  }

  for (const line of threats) {
    const row = cells(line);
    const threat = row[1] ?? "unnamed threat";
    const evidence = row[5] ?? "";
    if (!line.trimEnd().endsWith("|") || row.length !== HEADER.length || !evidence) {
      throw new Error(`missing or malformed evidence cell for ${threat}`);
    }

    // Require typed, traceable evidence. A limitation alone is not a test.
    const entries = [
      ...evidence.matchAll(
        /\*\*(Automated|Live suite|Manual|SDK limitation):\*\*\s*([^]*?)(?=\*\*(?:Automated|Live suite|Manual|SDK limitation):\*\*|$)/g,
      ),
    ];
    let supported = false;
    for (const entry of entries) {
      const [, kind, text] = entry;
      if (!text?.trim()) throw new Error(`empty ${kind} evidence for ${threat}`);
      if (kind === "Manual") {
        supported = true;
      } else if (kind === "Automated" || kind === "Live suite") {
        const tier = kind === "Automated" ? "unit" : "integration";
        const paths = [
          ...text.matchAll(/\(\.\.\/(tests\/(?:unit|integration)\/[a-zA-Z0-9_.-]+\.test\.ts)\)/g),
        ].map((match) => match[1]!);
        if (
          paths.length === 0 ||
          paths.some((path) => !path.startsWith(`tests/${tier}/`) || !existsSync(resolve(path)))
        ) {
          throw new Error(`missing or invalid ${kind} test reference for ${threat}`);
        }
        supported = true;
      }
    }
    if (!supported) throw new Error(`no automated, live-suite, or manual evidence for ${threat}`);
  }
  return threats.length;
}

try {
  const file = process.argv[2] ?? "docs/threat-model.md";
  const count = check(readFileSync(file, "utf8"));
  console.log(`threat traceability check: ok (${count} threat rows)`);
} catch (error) {
  console.error(
    `threat traceability check: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
