import { describe, expect, test } from "bun:test";
import {
  createCallLimiter,
  createConcurrencyGate,
  EXTENSION_CREATE_CALLS_PER_MINUTE,
  EXTENSION_DENIED_OPERATIONS,
  EXTENSION_RUNTIME_OPERATIONS,
  EXTENSION_STATE_OPERATIONS,
  extensionStateNamespace,
  isDeniedRuntimeOperation,
  isGrantableRuntimeOperation,
} from "./runtime-operations";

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
    expect(isGrantableRuntimeOperation(`kv-namespace:${extensionStateNamespace("abc")}`)).toBe(
      false,
    );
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
  test("refuses a run past the limit and admits one again after a release", () => {
    const gate = createConcurrencyGate(2);
    const first = gate.enter("a");
    const second = gate.enter("a");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(gate.enter("a")).toBeNull();
    // Another installation has its own count.
    expect(gate.enter("b")).not.toBeNull();
    first?.();
    // A second release of the same run frees nothing more.
    first?.();
    expect(gate.enter("a")).not.toBeNull();
    expect(gate.enter("a")).toBeNull();
  });
});
