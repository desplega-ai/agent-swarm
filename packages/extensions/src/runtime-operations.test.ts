import { describe, expect, test } from "bun:test";
import {
  createCallLimiter,
  createConcurrencyGate,
  EXTENSION_CREATE_CALLS_PER_MINUTE,
  EXTENSION_DENIED_OPERATIONS,
  EXTENSION_MEMORY_WRITE_OPERATIONS,
  EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS,
  EXTENSION_RUNTIME_OPERATIONS,
  EXTENSION_SCOPE_OPERATIONS,
  EXTENSION_SCRIPT_RUN_WAIT_MS,
  EXTENSION_STATE_OPERATIONS,
  extensionMemoryOwner,
  extensionScriptRunWaitMs,
  extensionStateNamespace,
  isDeniedRuntimeOperation,
  isGrantableRuntimeOperation,
  reachesLessThanLegacy,
  scriptTimeLeftMs,
  TASK_CONTENT_READ_OPERATION,
  TooManyScriptRunsError,
  withReachReason,
} from "./runtime-operations";

test("only a listed operation or an exact ext: namespace has equal reach", () => {
  const less = EXTENSION_RUNTIME_OPERATIONS.filter((op) => withReachReason(op) !== op);
  expect(EXTENSION_RUNTIME_OPERATIONS.filter((op) => !less.includes(op))).toEqual([
    "db-query",
    "get-config",
    "slack-post",
    "system-one-decide",
    "task-content-read",
  ]);
  expect(reachesLessThanLegacy("kv-namespace:ext:gate")).toBe(false);
  // No grant allows it, so it has no reach to compare.
  expect(withReachReason("cancel-task")).toBe("cancel-task");
});

describe("isGrantableRuntimeOperation", () => {
  test("accepts every named operation", () => {
    for (const operation of EXTENSION_RUNTIME_OPERATIONS) {
      expect(isGrantableRuntimeOperation(operation)).toBe(true);
    }
  });

  test("accepts one exact shared ext: namespace", () => {
    expect(isGrantableRuntimeOperation("kv-namespace:ext:comms-gate")).toBe(true);
    expect(isGrantableRuntimeOperation("kv-namespace:ext:a.b_c:d-1")).toBe(true);
    // `ext:` and the name stay within 512 characters.
    expect(isGrantableRuntimeOperation(`kv-namespace:ext:${"a".repeat(508)}`)).toBe(true);
  });

  test("refuses unknown operations, wildcards and other namespaces", () => {
    for (const operation of [
      "",
      "kv-set",
      "DB-QUERY",
      "db-query ",
      "lead",
      "kv-namespace:",
      "kv-namespace:ext:",
      "kv-namespace:ext:*",
      "kv-namespace:ext:-leading-dash",
      "kv-namespace:ext:a/b",
      "kv-namespace:extension:abc",
      "kv-namespace:task:agent:abc",
      `kv-namespace:ext:${"a".repeat(509)}`,
    ]) {
      expect(isGrantableRuntimeOperation(operation)).toBe(false);
    }
  });
});

describe("extension state", () => {
  test("state operations are never grantable and the private namespace is not either", () => {
    for (const operation of EXTENSION_STATE_OPERATIONS) {
      expect(isGrantableRuntimeOperation(operation)).toBe(false);
    }
    expect(extensionStateNamespace("abc")).toBe("extension:abc");
    expect(extensionMemoryOwner("abc")).toBe("extension:abc");
    expect(isGrantableRuntimeOperation(`kv-namespace:${extensionStateNamespace("abc")}`)).toBe(
      false,
    );
    for (const op of EXTENSION_SCOPE_OPERATIONS) {
      expect((EXTENSION_RUNTIME_OPERATIONS as readonly string[]).includes(op)).toBe(true);
      expect(isGrantableRuntimeOperation(op)).toBe(true);
    }
    expect(EXTENSION_SCOPE_OPERATIONS).toContain(TASK_CONTENT_READ_OPERATION);
    expect(EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS[TASK_CONTENT_READ_OPERATION]).toBe(
      "Read the full text, output, and metadata of every task in task hooks (does not cover pre.task.create or tool-call hooks)",
    );
    for (const op of EXTENSION_MEMORY_WRITE_OPERATIONS) {
      expect((EXTENSION_RUNTIME_OPERATIONS as readonly string[]).includes(op)).toBe(true);
    }
    expect(isGrantableRuntimeOperation("memory_rate")).toBe(false);
  });
});

describe("deny-list", () => {
  test("a denied tool is never grantable, and no grantable operation is denied", () => {
    for (const operation of [
      ...EXTENSION_DENIED_OPERATIONS,
      "extension-install",
      "runtime-pool-upsert",
      "runtime-controller-list",
      "mcp-server-create",
    ]) {
      expect(isDeniedRuntimeOperation(operation)).toBe(true);
      expect(isGrantableRuntimeOperation(operation)).toBe(false);
    }
    for (const operation of EXTENSION_RUNTIME_OPERATIONS) {
      expect(isDeniedRuntimeOperation(operation)).toBe(false);
    }
  });
});

describe("createCallLimiter", () => {
  test("allows the limit per window, refuses the next call, and frees a slot as the window moves", () => {
    const limiter = createCallLimiter(3, 1_000);
    expect([0, 10, 20].map((at) => limiter.take("a", at))).toEqual([true, true, true]);
    expect(limiter.take("a", 30)).toBe(false);
    // Each installation has its own window.
    expect(limiter.take("b", 30)).toBe(true);
    // A refused call is not recorded, and the call at 0 is still in the window at 999.
    expect(limiter.take("a", 999)).toBe(false);
    expect(limiter.take("a", 1_000)).toBe(true);
    expect(limiter.take("a", 1_001)).toBe(false);
  });

  test("allows EXTENSION_CREATE_CALLS_PER_MINUTE calls per minute by default", () => {
    const limiter = createCallLimiter();
    for (let i = 0; i < EXTENSION_CREATE_CALLS_PER_MINUTE; i++) {
      expect(limiter.take("a", 1_000 + i)).toBe(true);
    }
    expect(limiter.take("a", 59_999)).toBe(false);
    expect(limiter.take("a", 61_000)).toBe(true);
  });
});

describe("createConcurrencyGate", () => {
  /** A run of `gate` on `key` that stays in progress until `end` settles it. */
  function hold(
    gate: ReturnType<typeof createConcurrencyGate>,
    key: string,
    options: { waitMs?: number; signal?: AbortSignal } = {},
  ) {
    let end!: (error?: Error) => void;
    const state = { started: false, waitedMs: -1 };
    const done = gate.run(
      key,
      (waitedMs) => {
        state.started = true;
        state.waitedMs = waitedMs;
        return new Promise<void>((resolve, reject) => {
          end = (error) => (error ? reject(error) : resolve());
        });
      },
      options,
    );
    return { done, state, end: (error?: Error) => end(error) };
  }

  const tick = () => Bun.sleep(1);

  test("refuses at once without a wait, counts each installation apart, and frees the slot", async () => {
    const gate = createConcurrencyGate(2);
    const first = hold(gate, "a");
    hold(gate, "a");
    await tick();
    const refused = await gate.run("a", async () => "ran").catch((error) => error);
    expect(refused).toBeInstanceOf(TooManyScriptRunsError);
    expect(refused.code).toBe("too_many_runs");
    expect(refused.message).toContain("at most 2 script runs");
    // Another installation has its own count.
    expect(await gate.run("b", async () => "b ran")).toBe("b ran");
    first.end();
    await first.done;
    expect(await gate.run("a", async () => "ran")).toBe("ran");
  });

  test("gives a freed slot to the oldest waiter, and a new run never jumps the queue", async () => {
    const gate = createConcurrencyGate(1);
    const holder = hold(gate, "a");
    const older = hold(gate, "a", { waitMs: 5_000 });
    const newer = hold(gate, "a", { waitMs: 5_000 });
    await tick();
    expect(older.state.started).toBe(false);
    holder.end();
    await holder.done;
    // The freed slot already belongs to the oldest waiter: a new run right after is refused.
    expect(await gate.run("a", async () => 1).catch((e) => e)).toBeInstanceOf(
      TooManyScriptRunsError,
    );
    await tick();
    expect(older.state.started).toBe(true);
    expect(newer.state.started).toBe(false);
    older.end();
    await older.done;
    await tick();
    expect(newer.state.started).toBe(true);
    newer.end();
    await newer.done;
  });

  test("ends a wait past waitMs with an error that names the limit, and holds no slot", async () => {
    const gate = createConcurrencyGate(1);
    const holder = hold(gate, "a");
    const late = hold(gate, "a", { waitMs: 20 });
    const error = await late.done.catch((e) => e);
    expect(error).toBeInstanceOf(TooManyScriptRunsError);
    expect(error.message).toContain("at most 1 script runs");
    expect(error.message).toContain("No run ended within 20 ms");
    expect(late.state.started).toBe(false);
    holder.end();
    await holder.done;
    // The run that gave up took no slot.
    expect(await gate.run("a", async () => "ran")).toBe("ran");
  });

  test("frees the slot of a run that throws, for a waiter and for a later run", async () => {
    const gate = createConcurrencyGate(1);
    const holder = hold(gate, "a");
    const waiter = hold(gate, "a", { waitMs: 5_000 });
    await tick();
    holder.end(new Error("script failed"));
    expect(await holder.done.catch((e) => e.message)).toBe("script failed");
    await tick();
    expect(waiter.state.started).toBe(true);
    waiter.end(new Error("script failed too"));
    await waiter.done.catch(() => {});
    expect(await gate.run("a", async () => "ran")).toBe("ran");
  });

  test("takes a cancelled waiter out of the queue, so the slot goes to the next one", async () => {
    const gate = createConcurrencyGate(1);
    const holder = hold(gate, "a");
    const controller = new AbortController();
    const cancelled = hold(gate, "a", { waitMs: 5_000, signal: controller.signal });
    const next = hold(gate, "a", { waitMs: 5_000 });
    await tick();
    controller.abort(new Error("step timed out"));
    expect(await cancelled.done.catch((e) => e.message)).toBe("step timed out");
    holder.end();
    await holder.done;
    await tick();
    expect(cancelled.state.started).toBe(false);
    expect(next.state.started).toBe(true);
    next.end();
    await next.done;
    // A signal that is already aborted never starts the run.
    const started = await gate
      .run("a", async () => "ran", { waitMs: 5_000, signal: AbortSignal.abort(new Error("gone")) })
      .catch((e) => e.message);
    expect(started).toBe("gone");
    // Nothing leaked: the slot is free.
    expect(await gate.run("a", async () => "ran")).toBe("ran");
  });
  test("refuses at once while maxWaiting runs already wait, and queues again after one leaves", async () => {
    const gate = createConcurrencyGate(1, 2);
    const holder = hold(gate, "a");
    const first = hold(gate, "a", { waitMs: 5_000 });
    const second = hold(gate, "a", { waitMs: 5_000 });
    await tick();
    const startedAt = Date.now();
    const refused = await gate.run("a", async () => 1, { waitMs: 5_000 }).catch((e) => e);
    expect(refused).toBeInstanceOf(TooManyScriptRunsError);
    expect(refused.message).toContain("2 runs already wait for a slot");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    // Another installation has its own queue.
    expect(await gate.run("b", async () => "b ran", { waitMs: 5_000 })).toBe("b ran");
    holder.end();
    await holder.done;
    await tick();
    expect(first.state.started).toBe(true);
    const third = hold(gate, "a", { waitMs: 5_000 });
    await tick();
    expect(third.state.started).toBe(false);
    for (const run of [first, second, third]) {
      await tick();
      run.end();
      await run.done;
    }
    expect(third.state.started).toBe(true);
  });

  test("hands each run the time it waited for its slot", async () => {
    const gate = createConcurrencyGate(1);
    const holder = hold(gate, "a");
    const waiter = hold(gate, "a", { waitMs: 5_000 });
    await Bun.sleep(40);
    holder.end();
    await holder.done;
    await tick();
    expect(holder.state.waitedMs).toBe(0);
    expect(waiter.state.waitedMs).toBeGreaterThanOrEqual(35);
    waiter.end();
    await waiter.done;
  });
});

describe("extensionScriptRunWaitMs", () => {
  test("waits half the run's budget, at most EXTENSION_SCRIPT_RUN_WAIT_MS", () => {
    expect(extensionScriptRunWaitMs(30_000)).toBe(15_000);
    expect(extensionScriptRunWaitMs(300_000)).toBe(EXTENSION_SCRIPT_RUN_WAIT_MS);
  });
});

describe("scriptTimeLeftMs", () => {
  test("keeps the rest of the budget after the wait, never 0", () => {
    expect(scriptTimeLeftMs(30_000, 12_000)).toBe(18_000);
    expect(scriptTimeLeftMs(30_000, 0)).toBe(30_000);
    expect(scriptTimeLeftMs(100, 500)).toBe(1);
  });
});
