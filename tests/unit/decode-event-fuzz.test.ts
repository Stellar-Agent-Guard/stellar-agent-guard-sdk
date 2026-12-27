/**
 * Seeded fuzz test for guard event decoding (#725).
 *
 * Event XDR is parsed from untrusted network input, so the decoders must turn
 * every malformed payload into a typed rejection — never an escaped exception,
 * and never a "valid" decision for an event that is not an auth decision.
 *
 * Deterministic: the seed is fixed and printed in every failure message so a red
 * CI run replays identically with the same seed.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { xdr } from "@stellar/stellar-sdk";
import {
  GUARD_AUTH_RESULTS,
  GUARD_EVENT_TOPICS,
  decodeGuardEventXdr,
  validateGuardEventXdr,
} from "../../src/events.ts";
import type { GuardEventValidationCode } from "../../src/events.ts";
import { mulberry32 } from "./seeded-random.ts";

const FUZZ_SEED = 0x725e7e47;
const ITERATIONS = 600;

const KNOWN_CODES = new Set<GuardEventValidationCode>([
  "input.not_string",
  "input.empty",
  "xdr.unparseable",
  "topics.missing",
  "topic.undecodable",
  "decision.unknown_topic",
  "decision.invalid_result",
]);
const VALID_RESULTS = new Set<string>(Object.values(GUARD_AUTH_RESULTS));

type Rand = () => number;

function pick<T>(rand: Rand, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)] as T;
}

function contractEvent(topics: xdr.ScVal[]): xdr.ContractEvent {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: null,
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data: xdr.ScVal.scvVoid() })),
  });
}

function randomTopic(rand: Rand): xdr.ScVal {
  switch (Math.floor(rand() * 5)) {
    case 0:
      return xdr.ScVal.scvSymbol(pick(rand, Object.values(GUARD_EVENT_TOPICS)));
    case 1:
      return xdr.ScVal.scvSymbol(pick(rand, Object.values(GUARD_AUTH_RESULTS)));
    case 2:
      return xdr.ScVal.scvSymbol(`junk_${Math.floor(rand() * 1000)}`);
    case 3:
      return xdr.ScVal.scvU64(xdr.Uint64.fromString(String(Math.floor(rand() * 1e6))));
    default:
      return xdr.ScVal.scvVoid();
  }
}

function randomBytes(rand: Rand, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) bytes[i] = Math.floor(rand() * 256);
  return bytes;
}

/** Build one fuzz input from a malformed-family chosen by the generator. */
function generateInput(rand: Rand): { family: string; input: unknown } {
  const family = pick(rand, [
    "topic-count",
    "wrong-topic-types",
    "wrong-xdr-type",
    "truncated",
    "random-bytes",
    "non-string",
    "empty",
  ] as const);
  switch (family) {
    case "topic-count": {
      const count = Math.floor(rand() * 9); // 0..8 topics, most of them wrong
      const topics = Array.from({ length: count }, () => randomTopic(rand));
      return { family, input: contractEvent(topics).toXDR("base64") };
    }
    case "wrong-topic-types": {
      const topics = [randomTopic(rand), randomTopic(rand)];
      const event = contractEvent(topics);
      const wrapped = new xdr.DiagnosticEvent({ inSuccessfulContractCall: rand() < 0.5, event });
      return { family, input: rand() < 0.5 ? wrapped.toXDR("base64") : event.toXDR("base64") };
    }
    case "wrong-xdr-type": {
      const scVal = randomTopic(rand);
      return { family, input: scVal.toXDR("base64") };
    }
    case "truncated": {
      const valid = contractEvent([
        xdr.ScVal.scvSymbol(GUARD_EVENT_TOPICS.authChecked),
        xdr.ScVal.scvSymbol(GUARD_AUTH_RESULTS.allowed),
      ]).toXDR();
      const cut = Math.floor(rand() * valid.length);
      return { family, input: Buffer.from(valid.subarray(0, cut)).toString("base64") };
    }
    case "random-bytes":
      return { family, input: randomBytes(rand, Math.floor(rand() * 96)).toString("base64") };
    case "non-string":
      return {
        family,
        input: pick(rand, [null, undefined, 42, {}, [], true, Symbol("x")] as unknown[]),
      };
    default:
      return { family, input: "" };
  }
}

describe("guard event decoding fuzz (#725)", () => {
  it(`rejects malformed input with typed failures, never an exception (seed 0x${FUZZ_SEED.toString(16)}, ${ITERATIONS} cases)`, () => {
    const rand = mulberry32(FUZZ_SEED);

    for (let i = 0; i < ITERATIONS; i++) {
      const { family, input } = generateInput(rand);
      const ctx = `seed=0x${FUZZ_SEED.toString(16)} case=${i} family=${family}`;

      let decision: ReturnType<typeof decodeGuardEventXdr>;
      let report: ReturnType<typeof validateGuardEventXdr>;
      try {
        decision = decodeGuardEventXdr(input as string);
        report = validateGuardEventXdr([input]);
      } catch (error) {
        assert.fail(`decoder threw instead of rejecting (${ctx}): ${String(error)}`);
      }

      assert.equal(report.results.length, 1, ctx);
      const entry = report.results[0];
      assert.ok(entry, ctx);

      if (entry.ok) {
        // Accepted: must be a real auth decision with a known result, and the
        // resilient decoder must agree with the strict one.
        assert.ok(VALID_RESULTS.has(entry.decision.result), `unknown result accepted (${ctx})`);
        assert.deepEqual(decision, entry.decision, `strict/resilient decoders disagree (${ctx})`);
        assert.equal(report.failures.length, 0, ctx);
      } else {
        assert.equal(decision, null, `resilient decoder accepted what strict rejected (${ctx})`);
        assert.ok(KNOWN_CODES.has(entry.code), `untyped failure code ${entry.code} (${ctx})`);
        assert.equal(report.ok, false, ctx);
        assert.equal(report.events.length, 0, ctx);
      }
    }
  });

  it("never marks an event with a non-decision name topic as valid", () => {
    const rand = mulberry32(FUZZ_SEED ^ 0xffff);
    const others = Object.values(GUARD_EVENT_TOPICS).filter(
      (t) => t !== GUARD_EVENT_TOPICS.authChecked,
    );
    for (let i = 0; i < 100; i++) {
      const name = rand() < 0.5 ? pick(rand, others) : `unknown_kind_${i}`;
      const xdrBase64 = contractEvent([
        xdr.ScVal.scvSymbol(name),
        xdr.ScVal.scvSymbol(GUARD_AUTH_RESULTS.allowed),
      ]).toXDR("base64");
      const ctx = `seed=0x${(FUZZ_SEED ^ 0xffff).toString(16)} case=${i} name=${name}`;
      assert.equal(decodeGuardEventXdr(xdrBase64), null, ctx);
      const report = validateGuardEventXdr([xdrBase64]);
      assert.equal(report.ok, false, ctx);
      assert.equal(report.failures[0]?.code, "decision.unknown_topic", ctx);
    }
  });
});
