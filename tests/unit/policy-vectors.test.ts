/**
 * Encode parity for `policyToScVal` against the **contracts repo's** canonical
 * ScVal XDR vectors (SDK issue #260; contracts issue #31, PR #277).
 *
 * The vector file lives in `stellar-agent-guard-contracts` and is consumed
 * here through the SDK's vendoring mechanism — provenance-pinned, digest-
 * checked, no second copy and no network at test time (issue #133's rule: no
 * test that decides pass/fail may fetch). Each vector pins the exact ScVal XDR
 * bytes the contract's own encoder produces for one policy; this suite
 * converts the JSON policy to a `PolicyConfig`, runs the SDK's encoder, and
 * compares the bytes.
 *
 * The vectors cover defaults, all lists populated, zero caps, boundary
 * timestamps, and `allow_any_recipient: true`. The captured on-chain
 * Phase-1 fixture (`tests/fixtures/phase1-policy-scval.json`) is a *read* of a
 * deployed contract and stays distinct from this encode-side parity fixture.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { xdr, StrKey } from "@stellar/stellar-sdk";
import {
  decodePolicy,
  policyToScVal,
  unsafeAccountAddress,
  unsafeContractAddress,
  validateGuardPolicy,
  type AccountAddress,
  type ContractAddress,
  type PolicyConfig,
  type ProtocolRule,
  type RecipientWindowCap,
} from "../../src/policy.ts";
import { policyHash, policyToJson } from "../../src/policy-json.ts";
import { mulberry32, randomUint } from "./seeded-random.ts";

/** One policy as the contracts repo publishes it; integers are decimal strings. */
interface VectorPolicyJson {
  per_tx_cap: string;
  window_secs: string;
  window_cap: string;
  assets: string[];
  protocols: Array<{ contract: string; fns: string[] | null; paused: boolean }>;
  recipients: string[];
  recipient_window_caps: Array<{ recipient: string; cap: string }>;
  blocked_recipients: string[];
  allow_any_recipient: boolean;
  active_from: string;
  active_until: string;
  paused: boolean;
  dms_grace_secs: string;
  protocol_calls_per_window: string;
}

interface PolicyVector {
  name: string;
  policy: VectorPolicyJson;
  expected_scval_xdr_hex: string;
}

interface VendoredVectors {
  _provenance: {
    sourceRepo: string;
    sourceCommit: string;
    sourcePath: string;
    digest: string;
    refreshCommand: string;
    upstreamLanded: boolean;
  };
  policyVectors: {
    format: string;
    description: string;
    vectors: PolicyVector[];
  };
}

function loadVendoredVectors(): VendoredVectors {
  const path = resolve(process.cwd(), "tests/fixtures/vendor/policy-vectors.json");
  return JSON.parse(readFileSync(path, "utf8")) as VendoredVectors;
}

/** Convert one vector's JSON policy into the SDK's `PolicyConfig`, losslessly. */
function vectorToPolicyConfig(policy: VectorPolicyJson): PolicyConfig {
  const protocols: ProtocolRule[] = policy.protocols.map((rule) => ({
    contract: unsafeContractAddress(rule.contract),
    fns: rule.fns === null ? null : [...rule.fns],
    ...(rule.paused ? { paused: true } : {}),
  }));
  const recipientWindowCaps: RecipientWindowCap[] | undefined =
    policy.recipient_window_caps.length > 0
      ? policy.recipient_window_caps.map((cap) => ({
          recipient: unsafeAccountAddress(cap.recipient),
          cap: BigInt(cap.cap),
        }))
      : undefined;
  const blockedRecipients: AccountAddress[] | undefined =
    policy.blocked_recipients.length > 0
      ? policy.blocked_recipients.map((address) => unsafeAccountAddress(address))
      : undefined;
  return {
    per_tx_cap: BigInt(policy.per_tx_cap),
    window_secs: BigInt(policy.window_secs),
    window_cap: BigInt(policy.window_cap),
    assets: policy.assets.map((address) => unsafeContractAddress(address) as ContractAddress),
    protocols,
    recipients: policy.recipients.map((address) => unsafeAccountAddress(address)),
    allow_any_recipient: policy.allow_any_recipient,
    active_from: BigInt(policy.active_from),
    active_until: BigInt(policy.active_until),
    paused: policy.paused,
    dms_grace_secs: BigInt(policy.dms_grace_secs),
    protocol_calls_per_window: Number(policy.protocol_calls_per_window),
    ...(recipientWindowCaps ? { recipient_window_caps: recipientWindowCaps } : {}),
    ...(blockedRecipients ? { blocked_recipients: blockedRecipients } : {}),
  };
}

describe("policyToScVal encode parity (contracts vectors, issue #260)", () => {
  it("vendors the contracts vector file with its provenance and an intact digest", () => {
    const doc = loadVendoredVectors();
    const provenance = doc._provenance;

    assert.equal(provenance.sourceRepo, "Stellar-Agent-Guard/stellar-agent-guard-contracts");
    assert.match(provenance.sourceCommit, /^[0-9a-f]{40}$/, "source commit must be a pinned SHA");
    assert.equal(provenance.sourcePath, "tests/fixtures/policy-vectors.json");
    assert.equal(provenance.refreshCommand, "npm run vendor:refresh");
    assert.equal(provenance.upstreamLanded, true);

    // The digest is recomputed from the vendored file alone, so a hand-edit or
    // a truncated download fails here instead of silently becoming the truth.
    const canonical = `${JSON.stringify(doc.policyVectors, null, 2)}\n`;
    const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
    assert.equal(
      provenance.digest,
      `sha256:${digest}`,
      "the vendored vectors were modified without refreshing their digest — run npm run vendor:refresh and commit both together",
    );
  });

  it("covers the five vector classes the contracts issue pins", () => {
    const { policyVectors } = loadVendoredVectors();
    assert.equal(policyVectors.format, "soroban-policy-scval-xdr-v1");
    const names = policyVectors.vectors.map((vector) => vector.name);
    for (const required of [
      "defaults",
      "all-lists-populated",
      "zero-caps",
      "boundary-timestamps",
      "allow-any-recipient",
    ]) {
      assert.ok(names.includes(required), `missing required vector: ${required}`);
    }
  });

  it("encodes every vector to the exact contract-produced XDR bytes", () => {
    const { policyVectors } = loadVendoredVectors();
    assert.ok(policyVectors.vectors.length >= 5, "the fixture must carry the full vector set");

    for (const vector of policyVectors.vectors) {
      const policy = vectorToPolicyConfig(vector.policy);
      const encoded = policyToScVal(policy).toXDR("hex");
      assert.equal(
        encoded,
        vector.expected_scval_xdr_hex,
        `vector '${vector.name}' diverges from the contract's canonical encoding`,
      );
    }
  });

  it("re-encodes each decoded vector to the same bytes (decode side agrees too)", () => {
    const { policyVectors } = loadVendoredVectors();
    for (const vector of policyVectors.vectors) {
      const scVal = xdr.ScVal.fromXDR(vector.expected_scval_xdr_hex, "hex");
      const decoded = decodePolicy(scVal);
      assert.equal(
        policyToScVal(decoded).toXDR("hex"),
        vector.expected_scval_xdr_hex,
        `vector '${vector.name}' does not survive the decode/encode round trip`,
      );
    }
  });

  it("decodes the boundary vector's u32 and i128 extremes without loss", () => {
    const { policyVectors } = loadVendoredVectors();
    const boundary = policyVectors.vectors.find((vector) => vector.name === "boundary-timestamps");
    assert.ok(boundary, "the boundary-timestamps vector must exist");
    const decoded = decodePolicy(xdr.ScVal.fromXDR(boundary.expected_scval_xdr_hex, "hex"));

    assert.equal(decoded.protocol_calls_per_window, 4_294_967_295, "u32::MAX");
    assert.equal(decoded.window_secs, 2n ** 64n - 1n, "u64::MAX");
    assert.equal(decoded.active_until, 2n ** 64n - 1n);
    assert.equal(decoded.dms_grace_secs, 2n ** 64n - 1n);
    assert.equal(decoded.paused, true);
    assert.equal(decoded.per_tx_cap, 1n);
    assert.equal(decoded.window_cap, 1n);
  });

  it("keeps the captured Phase-1 read fixture distinct from the parity vectors", () => {
    const fixture = JSON.parse(
      readFileSync(new URL("../fixtures/phase1-policy-scval.json", import.meta.url), "utf8"),
    ) as { scvalBase64: string };
    const phase1Hex = Buffer.from(fixture.scvalBase64, "base64").toString("hex");
    const { policyVectors } = loadVendoredVectors();
    for (const vector of policyVectors.vectors) {
      assert.notEqual(
        vector.expected_scval_xdr_hex,
        phase1Hex,
        "the shared parity fixture must not be replaced by the on-chain Phase-1 capture",
      );
    }
  });
});

describe("policy encoding injectivity property tests (issue #726)", () => {
  const SEED = 0x51a7_0726;
  const POLICY_COUNT = 200;

  function deterministicBytes(rand: () => number): Buffer {
    const buf = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) {
      buf[i] = Math.floor(rand() * 256);
    }
    return buf;
  }

  function makeContractPool(rand: () => number, count: number): ContractAddress[] {
    const pool = new Set<string>();
    while (pool.size < count) {
      pool.add(StrKey.encodeContract(deterministicBytes(rand)));
    }
    return [...pool].map((addr) => unsafeContractAddress(addr));
  }

  function makeAccountPool(rand: () => number, count: number): AccountAddress[] {
    const pool = new Set<string>();
    while (pool.size < count) {
      pool.add(StrKey.encodeEd25519PublicKey(deterministicBytes(rand)));
    }
    return [...pool].map((addr) => unsafeAccountAddress(addr));
  }

  function pickSubset<T>(rand: () => number, items: readonly T[], min: number, max: number): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = tmp;
    }
    const count = min + Math.floor(rand() * (max - min + 1));
    return copy.slice(0, Math.min(count, copy.length));
  }

  function generateValidPolicy(
    rand: () => number,
    contracts: readonly ContractAddress[],
    accounts: readonly AccountAddress[],
  ): PolicyConfig {
    const per_tx_cap = randomUint(rand, 64);
    const window_cap = randomUint(rand, 64);
    const rawWindowSecs = randomUint(rand, 32);

    const assets = pickSubset(rand, contracts.slice(0, 6), 1, 3);
    const protocolContracts = pickSubset(rand, contracts.slice(6), 0, 3);
    const fnPool = ["swap", "deposit", "withdraw", "claim", "stake", "unstake"];
    const protocols: ProtocolRule[] = protocolContracts.map((contract) => {
      const allowAllFns = rand() < 0.3;
      const rule: ProtocolRule = {
        contract,
        fns: allowAllFns ? null : pickSubset(rand, fnPool, 1, 3),
      };
      if (rand() < 0.5) {
        rule.paused = rand() < 0.5;
      }
      return rule;
    });

    const allow_any_recipient = rand() < 0.35;
    const recipients = pickSubset(rand, accounts.slice(0, 8), allow_any_recipient ? 0 : 1, 4);
    const recipientSet = new Set<string>(recipients);
    const nonRecipients = accounts.filter((a) => !recipientSet.has(a));
    const blockedCandidates = pickSubset(rand, nonRecipients, 0, 3);
    const capCandidates = pickSubset(rand, accounts, 0, 3);

    const recipient_window_caps: RecipientWindowCap[] | undefined =
      rand() < 0.25
        ? undefined
        : capCandidates.map((recipient) => ({
            recipient,
            cap: randomUint(rand, 48),
          }));

    const hasPositiveCap =
      window_cap > 0n || (recipient_window_caps?.some((entry) => entry.cap > 0n) ?? false);
    const window_secs = hasPositiveCap && rawWindowSecs === 0n ? 1n : rawWindowSecs;

    const active_from = randomUint(rand, 32);
    const active_until = rand() < 0.3 ? 0n : active_from + randomUint(rand, 24);

    const policy: PolicyConfig = {
      per_tx_cap,
      window_secs,
      window_cap,
      assets,
      protocols,
      recipients,
      allow_any_recipient,
      active_from,
      active_until,
      paused: rand() < 0.5,
      dms_grace_secs: randomUint(rand, 32),
    };

    if (rand() >= 0.25) {
      policy.blocked_recipients = blockedCandidates;
    }
    if (recipient_window_caps !== undefined) {
      policy.recipient_window_caps = recipient_window_caps;
    }
    if (rand() >= 0.25) {
      policy.protocol_calls_per_window = Math.floor(rand() * 1_000_000);
    }

    return policy;
  }

  /** Canonical semantic identity so omitted-vs-default fields are not treated as distinct. */
  function semanticKey(policy: PolicyConfig): string {
    const normalized = {
      per_tx_cap: policy.per_tx_cap.toString(),
      window_secs: policy.window_secs.toString(),
      window_cap: policy.window_cap.toString(),
      assets: [...policy.assets],
      protocols: policy.protocols.map((r) => ({
        contract: r.contract,
        fns: r.fns === null ? null : [...r.fns],
        paused: r.paused ?? false,
      })),
      recipients: [...policy.recipients],
      recipient_window_caps: (policy.recipient_window_caps ?? []).map((c) => ({
        recipient: c.recipient,
        cap: c.cap.toString(),
      })),
      blocked_recipients: [...(policy.blocked_recipients ?? [])],
      allow_any_recipient: policy.allow_any_recipient,
      active_from: policy.active_from.toString(),
      active_until: policy.active_until.toString(),
      paused: policy.paused,
      dms_grace_secs: policy.dms_grace_secs.toString(),
      protocol_calls_per_window: policy.protocol_calls_per_window ?? 0,
    };
    return JSON.stringify(normalized);
  }

  function formatPolicy(policy: PolicyConfig): string {
    return JSON.stringify(
      policy,
      (_key, value) => (typeof value === "bigint" ? value.toString() : value),
      2,
    );
  }

  function shuffleObjectKeys<T extends Record<string, unknown>>(obj: T, rand: () => number): T {
    const entries = Object.entries(obj);
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = entries[i]!;
      entries[i] = entries[j]!;
      entries[j] = tmp;
    }
    return Object.fromEntries(entries) as T;
  }

  function shufflePolicyKeys(policy: PolicyConfig, rand: () => number): PolicyConfig {
    const cloned: PolicyConfig = {
      ...policy,
      assets: [...policy.assets],
      protocols: policy.protocols.map(
        (rule) =>
          shuffleObjectKeys(
            {
              ...rule,
              fns: rule.fns === null ? null : [...rule.fns],
            } as unknown as Record<string, unknown>,
            rand,
          ) as unknown as ProtocolRule,
      ),
      recipients: [...policy.recipients],
      ...(policy.recipient_window_caps !== undefined
        ? {
            recipient_window_caps: policy.recipient_window_caps.map(
              (cap) =>
                shuffleObjectKeys(
                  { ...cap } as unknown as Record<string, unknown>,
                  rand,
                ) as unknown as RecipientWindowCap,
            ),
          }
        : {}),
      ...(policy.blocked_recipients !== undefined
        ? { blocked_recipients: [...policy.blocked_recipients] }
        : {}),
    };
    return shuffleObjectKeys(
      cloned as unknown as Record<string, unknown>,
      rand,
    ) as unknown as PolicyConfig;
  }

  it("produces distinct canonical ScVal XDR and JSON bytes for distinct valid policies", () => {
    const rand = mulberry32(SEED);
    const contracts = makeContractPool(rand, 12);
    const accounts = makeAccountPool(rand, 14);

    const seenSemantics = new Set<string>();
    const seenScVal = new Map<string, { index: number; policy: PolicyConfig }>();
    const seenJson = new Map<string, { index: number; policy: PolicyConfig }>();

    let generated = 0;
    while (generated < POLICY_COUNT) {
      const policy = generateValidPolicy(rand, contracts, accounts);
      const failures = validateGuardPolicy(policy);
      assert.deepEqual(
        failures,
        [],
        `generator produced invalid policy (seed=${SEED}): ${JSON.stringify(failures)}`,
      );

      const semKey = semanticKey(policy);
      if (seenSemantics.has(semKey)) {
        continue;
      }
      seenSemantics.add(semKey);

      const scvalHex = policyToScVal(policy).toXDR("hex");
      const existingScVal = seenScVal.get(scvalHex);
      if (existingScVal) {
        assert.fail(
          `ScVal encoding collision at seed=${SEED} between policy #${existingScVal.index} and #${generated}:\n` +
            `Policy A:\n${formatPolicy(existingScVal.policy)}\n` +
            `Policy B:\n${formatPolicy(policy)}`,
        );
      }
      seenScVal.set(scvalHex, { index: generated, policy });

      const jsonBytes = JSON.stringify(policyToJson(policy));
      const existingJson = seenJson.get(jsonBytes);
      if (existingJson) {
        assert.fail(
          `Canonical JSON encoding collision at seed=${SEED} between policy #${existingJson.index} and #${generated}:\n` +
            `Policy A:\n${formatPolicy(existingJson.policy)}\n` +
            `Policy B:\n${formatPolicy(policy)}`,
        );
      }
      seenJson.set(jsonBytes, { index: generated, policy });

      generated++;
    }

    assert.equal(seenScVal.size, POLICY_COUNT);
    assert.equal(seenJson.size, POLICY_COUNT);
  });

  it("encodes semantically equal policies with different key insertion order identically", () => {
    const rand = mulberry32(SEED ^ 0x9e37_79b9);
    const contracts = makeContractPool(rand, 12);
    const accounts = makeAccountPool(rand, 14);

    for (let i = 0; i < 50; i++) {
      const policy = generateValidPolicy(rand, contracts, accounts);
      assert.deepEqual(validateGuardPolicy(policy), []);

      const shuffled = shufflePolicyKeys(policy, rand);
      assert.equal(
        policyToScVal(shuffled).toXDR("hex"),
        policyToScVal(policy).toXDR("hex"),
        `ScVal encoding differed for key-shuffled policy #${i} (seed=${SEED})`,
      );
      assert.equal(
        JSON.stringify(policyToJson(shuffled)),
        JSON.stringify(policyToJson(policy)),
        `JSON encoding differed for key-shuffled policy #${i} (seed=${SEED})`,
      );
      assert.equal(
        policyHash(shuffled),
        policyHash(policy),
        `policyHash differed for key-shuffled policy #${i} (seed=${SEED})`,
      );
    }
  });
});
