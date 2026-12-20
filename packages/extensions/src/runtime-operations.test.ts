import { describe, expect, test } from "bun:test";
import {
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
