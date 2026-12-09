import { describe, expect, test } from "bun:test";
import { deepInterpolate, interpolate } from "../workflows/template";

// ─── interpolate() ──────────────────────────────────────────

describe("interpolate", () => {
  describe("happy paths", () => {
    test("simple top-level path", () => {
      const { result, unresolved } = interpolate("Hello {{name}}", { name: "World" });
      expect(result).toBe("Hello World");
      expect(unresolved).toEqual([]);
    });

    test("nested path", () => {
      const { result, unresolved } = interpolate("Hello {{user.name}}", {
        user: { name: "Taras" },
      });
      expect(result).toBe("Hello Taras");
      expect(unresolved).toEqual([]);
    });

    test("object value is JSON-stringified", () => {
      const { result, unresolved } = interpolate("Data: {{obj}}", {
        obj: { key: "value" },
      });
      expect(result).toBe('Data: {"key":"value"}');
      expect(unresolved).toEqual([]);
    });

    test("multiple tokens in one template", () => {
      const { result, unresolved } = interpolate("{{first}} and {{second}}", {
        first: "A",
        second: "B",
      });
      expect(result).toBe("A and B");
      expect(unresolved).toEqual([]);
    });
  });

  describe("unresolved tracking", () => {
    test("missing top-level key", () => {
      const { result, unresolved } = interpolate("Hello {{missing}}", {});
      expect(result).toBe("Hello ");
      expect(unresolved).toEqual(["missing"]);
    });

    test("null midway through path", () => {
      const { result, unresolved } = interpolate("Val: {{a.b.c}}", {
        a: { b: null },
      });
      expect(result).toBe("Val: ");
      expect(unresolved).toEqual(["a.b.c"]);
    });

    test("final value is null", () => {
      const { result, unresolved } = interpolate("Val: {{key}}", { key: null });
      expect(result).toBe("Val: ");
      expect(unresolved).toEqual(["key"]);
    });
  });

  describe("circular references", () => {
    test("object with circular ref produces [Circular] instead of crash", () => {
      const obj: Record<string, unknown> = { name: "test" };
      obj.self = obj;
      const { result, unresolved } = interpolate("Data: {{data}}", { data: obj });
      expect(result).toBe("Data: [Circular]");
      expect(unresolved).toEqual([]);
    });
  });

  describe("edge cases", () => {
    test("whitespace in path is trimmed", () => {
      const { result, unresolved } = interpolate("{{ foo.bar }}", {
        foo: { bar: "baz" },
      });
      expect(result).toBe("baz");
      expect(unresolved).toEqual([]);
    });

    test("empty string value resolves to empty string (not unresolved)", () => {
      const { result, unresolved } = interpolate("Val: {{key}}", { key: "" });
      expect(result).toBe("Val: ");
      expect(unresolved).toEqual([]);
    });

    test("zero value resolves to '0' (not unresolved)", () => {
      const { result, unresolved } = interpolate("Val: {{key}}", { key: 0 });
      expect(result).toBe("Val: 0");
      expect(unresolved).toEqual([]);
    });
  });
});

// ─── deepInterpolate() ─────────────────────────────────────

describe("deepInterpolate", () => {
  test("interpolates nested object with templates", () => {
    const { value, unresolved } = deepInterpolate(
      { greeting: "Hello {{name}}", count: 42 },
      { name: "World" },
    );
    expect(value).toEqual({ greeting: "Hello World", count: 42 });
    expect(unresolved).toEqual([]);
  });

  test("exact object token is stringified by default", () => {
    const { value, unresolved } = deepInterpolate("{{body}}", { body: { message: "hello" } });
    expect(value).toBe('{"message":"hello"}');
    expect(unresolved).toEqual([]);
  });

  test("exact object token preserves raw value when requested", () => {
    const body = { message: "hello" };
    const { value, unresolved } = deepInterpolate(
      "{{body}}",
      { body },
      { preserveRawTokens: true },
    );
    expect(value).toBe(body);
    expect(unresolved).toEqual([]);
  });

  test("deeply nested structure (3+ levels)", () => {
    const input = {
      level1: {
        level2: {
          level3: "{{deep}}",
        },
        arr: ["{{item}}"],
      },
    };
    const { value, unresolved } = deepInterpolate(input, { deep: "found", item: "val" });
    expect(value).toEqual({
      level1: {
        level2: {
          level3: "found",
        },
        arr: ["val"],
      },
    });
    expect(unresolved).toEqual([]);
  });

  test("collects unresolved from nested structures", () => {
    const input = {
      a: "{{found}}",
      b: ["{{missing1}}"],
      c: { d: "{{missing2}}" },
    };
    const { value, unresolved } = deepInterpolate(input, { found: "ok" });
    expect(value).toEqual({
      a: "ok",
      b: [""],
      c: { d: "" },
    });
    expect(unresolved).toEqual(["missing1", "missing2"]);
  });

  test("non-string primitive passes through unchanged", () => {
    const { value, unresolved } = deepInterpolate(42, {});
    expect(value).toBe(42);
    expect(unresolved).toEqual([]);
  });
});
