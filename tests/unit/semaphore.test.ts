import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Semaphore } from "../../src/semaphore.ts";

const TEST_TIMEOUT = { timeout: 1_000 };

describe("Semaphore", () => {
  it("rejects a non-positive or fractional limit", TEST_TIMEOUT, () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => new Semaphore(bad), RangeError);
  });

  it("grants up to the limit, then queues first-in first-out", TEST_TIMEOUT, async () => {
    const semaphore = new Semaphore(2);
    const a = await semaphore.acquire();
    const b = await semaphore.acquire();
    assert.equal(semaphore.inFlight, 2);
    const order: string[] = [];
    const c = semaphore.acquire().then((release) => (order.push("c"), release));
    const d = semaphore.acquire().then((release) => (order.push("d"), release));
    await Promise.resolve();
    assert.equal(semaphore.queued, 2);
    a!();
    (await c)!();
    b!();
    (await d)!();
    assert.deepEqual(order, ["c", "d"]);
    assert.equal(semaphore.inFlight, 0);
  });

  it("release is idempotent", TEST_TIMEOUT, async () => {
    const semaphore = new Semaphore(1);
    const release = (await semaphore.acquire())!;
    release();
    release();
    assert.equal(semaphore.inFlight, 0);
    const first = await semaphore.acquire();
    assert.equal(semaphore.inFlight, 1);
    first!();
  });

  it("withdraws an aborted waiter without consuming a slot", TEST_TIMEOUT, async () => {
    const semaphore = new Semaphore(1);
    const held = (await semaphore.acquire())!;
    const controller = new AbortController();
    const waiting = semaphore.acquire(controller.signal);
    controller.abort();
    assert.equal(await waiting, null);
    assert.equal(semaphore.queued, 0);
    held();
    assert.equal(semaphore.inFlight, 0);
    assert.equal(await semaphore.acquire(AbortSignal.abort()), null);
  });

  it(
    "an aborted waiter releases its queue position and a later waiter is not starved",
    TEST_TIMEOUT,
    async () => {
      const semaphore = new Semaphore(1);
      const held = (await semaphore.acquire())!;
      const order: string[] = [];
      const controllerA = new AbortController();
      const controllerB = new AbortController();
      const a = semaphore.acquire(controllerA.signal).then((release) => {
        if (release) order.push("a");
        return release;
      });
      const b = semaphore.acquire(controllerB.signal).then((release) => {
        if (release) order.push("b");
        return release;
      });
      const c = semaphore.acquire().then((release) => {
        if (release) order.push("c");
        return release;
      });
      await Promise.resolve();
      assert.equal(semaphore.queued, 3);

      controllerA.abort();
      controllerB.abort();
      assert.equal(await a, null);
      assert.equal(await b, null);
      assert.equal(semaphore.queued, 1);
      assert.equal(semaphore.inFlight, 1, "the held slot is still the only one in use");

      held();
      const releaseC = await c;
      assert.ok(releaseC, "the surviving waiter receives the released slot");
      assert.deepEqual(order, ["c"]);
      assert.equal(semaphore.inFlight, 1);
      assert.equal(semaphore.queued, 0);
      releaseC();
      assert.equal(semaphore.inFlight, 0);
    },
  );

  it(
    "aborting a holder's signal does not leak capacity once it releases",
    TEST_TIMEOUT,
    async () => {
      const semaphore = new Semaphore(1);
      const controller = new AbortController();
      const held = (await semaphore.acquire(controller.signal))!;
      const waiting = semaphore.acquire();

      // The holder's work observes its cancellation and releases in cleanup.
      controller.abort();
      assert.equal(semaphore.inFlight, 1, "abort alone does not silently free a held slot");
      held();

      const next = await waiting;
      assert.equal(semaphore.inFlight, 1, "the queued waiter now holds the slot");
      assert.equal(semaphore.queued, 0);
      assert.ok(next, "the waiter was granted after the holder released");
      next();
      assert.equal(semaphore.inFlight, 0);
    },
  );

  it("acquisition order is FIFO across many waiters", TEST_TIMEOUT, async () => {
    const semaphore = new Semaphore(1);
    const held = (await semaphore.acquire())!;
    const order: number[] = [];
    const waiters = Array.from({ length: 50 }, (_, index) =>
      semaphore.acquire().then((release) => {
        assert.ok(release, `waiter ${index} receives a slot`);
        order.push(index);
        // Release on the next microtask so the next queued waiter can acquire.
        queueMicrotask(() => release());
      }),
    );

    await Promise.resolve();
    assert.equal(semaphore.queued, 50);
    held();
    await Promise.all(waiters);

    assert.deepEqual(
      order,
      Array.from({ length: 50 }, (_, index) => index),
    );
    assert.equal(semaphore.inFlight, 0);
    assert.equal(semaphore.queued, 0);
  });

  it("an error in a holder releases capacity exactly once", TEST_TIMEOUT, async () => {
    const semaphore = new Semaphore(1);
    const run = async (shouldThrow: boolean): Promise<string> => {
      const release = await semaphore.acquire();
      assert.ok(release, "slot acquired");
      try {
        await Promise.resolve();
        if (shouldThrow) throw new Error("holder failed");
        return "ok";
      } finally {
        release();
      }
    };

    await assert.rejects(run(true), /holder failed/);
    assert.equal(semaphore.inFlight, 0, "the failing holder released its slot");
    assert.equal(semaphore.queued, 0);

    // A double release cannot create extra capacity: after the next holder is
    // admitted, a second acquire must still queue.
    const held = (await semaphore.acquire())!;
    held();
    held();
    assert.equal(semaphore.inFlight, 0);
    const first = (await semaphore.acquire())!;
    assert.equal(semaphore.inFlight, 1);
    let secondGranted = false;
    const second = semaphore.acquire().then((release) => {
      secondGranted = true;
      return release;
    });
    await Promise.resolve();
    assert.equal(secondGranted, false, "only one slot is available");
    assert.equal(semaphore.queued, 1);
    first();
    const releaseSecond = await second;
    assert.ok(releaseSecond);
    releaseSecond();
    assert.equal(semaphore.inFlight, 0);
    assert.equal(semaphore.queued, 0);
  });
});
