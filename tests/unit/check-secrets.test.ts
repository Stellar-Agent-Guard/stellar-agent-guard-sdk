import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findSecretsInText } from "../../scripts/check-secrets.ts";

describe("secret scanner patterns", () => {
  it("detects a synthetic Stellar seed without storing a real credential", () => {
    const fakeSeed = `S${"A".repeat(55)}`;
    const matches = findSecretsInText(`fixture=${fakeSeed}`);

    assert.deepEqual(
      matches.map(({ patternName }) => patternName),
      ["Stellar Secret Seed"],
    );
  });

  it("detects common token prefixes and private-key markers", () => {
    const matches = findSecretsInText(
      [
        "ghp_" + "A".repeat(24),
        "AKIA" + "A".repeat(16),
        "-----BEGIN " + "PRIVATE KEY" + "-----",
      ].join(" "),
    );

    assert.deepEqual(
      matches.map(({ patternName }) => patternName),
      ["Private Key", "GitHub Token", "AWS Access Key"],
    );
  });

  it("does not mistake public Stellar addresses or ordinary text for secrets", () => {
    assert.deepEqual(findSecretsInText(`G${"A".repeat(55)} is public`), []);
    assert.deepEqual(findSecretsInText("the secret scanner is enabled"), []);
  });
});
