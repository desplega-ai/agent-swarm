import { describe, expect, test } from "bun:test";
import { compileStringFilter, matchesFilter } from "../workflows/wait-filter";

// ─── (a) Object form ────────────────────────────────────────

describe("matchesFilter — object form", () => {
  test("no filter (undefined) matches anything", async () => {
    expect(await matchesFilter({ a: 1 }, undefined)).toBe(true);
    expect(await matchesFilter(null, undefined)).toBe(true);
    expect(await matchesFilter("string-payload", undefined)).toBe(true);
  });

  test("exact equality on a single key", async () => {
    expect(await matchesFilter({ a: 1 }, { a: 1 })).toBe(true);
    expect(await matchesFilter({ a: 1 }, { a: 2 })).toBe(false);
    expect(await matchesFilter({ a: "x" }, { a: "x" })).toBe(true);
    expect(await matchesFilter({ a: true }, { a: true })).toBe(true);
  });

  test("multiple keys must all match (AND semantics)", async () => {
    expect(await matchesFilter({ a: 1, b: 2 }, { a: 1, b: 2 })).toBe(true);
    expect(await matchesFilter({ a: 1, b: 2 }, { a: 1, b: 99 })).toBe(false);
    expect(await matchesFilter({ a: 1, b: 2 }, { a: 1 })).toBe(true); // extra payload keys OK
  });

  test("dot-path nested keys (pr.number style)", async () => {
    const payload = { pr: { number: 42, title: "fix" }, repo: { id: "abc" } };
    expect(await matchesFilter(payload, { "pr.number": 42 })).toBe(true);
    expect(await matchesFilter(payload, { "pr.number": 99 })).toBe(false);
    expect(await matchesFilter(payload, { "pr.title": "fix", "repo.id": "abc" })).toBe(true);
    expect(await matchesFilter(payload, { "pr.title": "wrong", "repo.id": "abc" })).toBe(false);
  });

  test("missing key on payload → no-match", async () => {
    expect(await matchesFilter({ a: 1 }, { b: 2 })).toBe(false);
    expect(await matchesFilter({ a: 1 }, { "deep.path": 2 })).toBe(false);
  });

  test("type-mismatch (string vs number) → no-match", async () => {
    expect(await matchesFilter({ a: "1" }, { a: 1 })).toBe(false);
    expect(await matchesFilter({ a: 1 }, { a: "1" })).toBe(false);
  });

  test("array deep equality", async () => {
    expect(await matchesFilter({ tags: ["a", "b"] }, { tags: ["a", "b"] })).toBe(true);
    expect(await matchesFilter({ tags: ["a", "b"] }, { tags: ["b", "a"] })).toBe(false);
    expect(await matchesFilter({ tags: ["a"] }, { tags: ["a", "b"] })).toBe(false);
  });

  test("nested object deep equality", async () => {
    expect(await matchesFilter({ meta: { x: 1, y: 2 } }, { meta: { x: 1, y: 2 } })).toBe(true);
    expect(await matchesFilter({ meta: { x: 1, y: 2 } }, { meta: { x: 1 } })).toBe(false);
  });
});

// ─── (b) String form — happy path ───────────────────────────

describe("matchesFilter — string form happy path", () => {
  test("arrow-fn returning boolean true matches", async () => {
    expect(await matchesFilter({ n: 5 }, "(p) => p.n > 3")).toBe(true);

    // Slow sandbox setup (cold, busy CI runner) must not eat the predicate's
    // 50 ms budget: the clock jumps 100 ms after the first read.
    const realNow = Date.now;
    const start = realNow();
    let calls = 0;
    Date.now = () => (calls++ === 0 ? start : start + 100);
    try {
      expect(await matchesFilter({ n: 5 }, "(p) => p.n > 3")).toBe(true);
    } finally {
      Date.now = realNow;
    }
  });

  test("arrow-fn returning boolean false does not match", async () => {
    expect(await matchesFilter({ n: 5 }, "(p) => p.n > 10")).toBe(false);
  });

  test("truthy non-boolean coerced via !!", async () => {
    expect(await matchesFilter({ name: "ok" }, "(p) => p.name")).toBe(true);
    expect(await matchesFilter({ name: "" }, "(p) => p.name")).toBe(false);
    expect(await matchesFilter({ count: 0 }, "(p) => p.count")).toBe(false);
    expect(await matchesFilter({ count: 5 }, "(p) => p.count")).toBe(true);
  });

  test("arrow-fn that throws → no-match", async () => {
    expect(await matchesFilter(null, "(p) => { throw new Error('boom'); }")).toBe(false);
  });
});

// ─── (c) String form — sandbox penetration ─────────────────

describe("matchesFilter — sandbox penetration (must all return false, never throw)", () => {
  test("direct global access: process.env", async () => {
    expect(await matchesFilter({}, "(p) => process.env.PATH")).toBe(false);
  });

  test("direct global access: require", async () => {
    expect(await matchesFilter({}, "(p) => require('fs')")).toBe(false);
  });

  test("direct global access: globalThis.fetch", async () => {
    expect(await matchesFilter({}, "(p) => globalThis.fetch")).toBe(false);
  });

  test("indirect global via constructor.constructor (Function-constructor escape)", async () => {
    // The classic VM-escape: payload.constructor is Object,
    // Object.constructor is Function, Function('return process')() returns
    // the real process. SANDBOX_KEYS shadows Function so this must fail.
    expect(
      await matchesFilter({ x: 1 }, "(p) => p.constructor.constructor('return process')()"),
    ).toBe(false);
  });

  test("eval reflection", async () => {
    expect(await matchesFilter({}, "(p) => eval('process.env')")).toBe(false);
  });

  test("async escape: async fn returns Promise → matcher returns false", async () => {
    // Async fns are blocked by contract: filters are SYNCHRONOUS predicates.
    // The matcher detects a Promise return and returns false (and silently
    // observes the rejection so it does not crash the runtime). We use a
    // benign body (`Promise.resolve(true)`-equivalent) here because Bun's
    // test runner aborts on unhandledRejection — the SAME no-match path is
    // exercised, just without a rejected promise.
    const result = await matchesFilter({}, "(p) => (async () => true)()");
    expect(result).toBe(false);
  });

  test("side-effect attempt: payload mutation does not leak", async () => {
    const original = { a: 1, b: { c: 2 } };
    const snapshot = JSON.parse(JSON.stringify(original));
    const result = await matchesFilter(
      original,
      "(p) => { p.injected = true; p.b.c = 999; return true }",
    );
    // Filter returns true (no exception inside fn).
    expect(result).toBe(true);
    // Critical: the original payload must be unchanged — structuredClone
    // gives the user fn a copy.
    expect(original).toEqual(snapshot);
  });
});

// ─── (d) Compile-time validation ───────────────────────────

describe("compileStringFilter — init-time validation", () => {
  test("invalid arrow-fn syntax throws", async () => {
    await expect(compileStringFilter("(p) => {")).rejects.toThrow(/wait filter compile error/);
    await expect(compileStringFilter("not-a-function")).rejects.toThrow();
  });

  test("filter source > 2KB rejected at compile time", async () => {
    const huge = `(p) => ${"x".repeat(2050)} === 1`;
    await expect(compileStringFilter(huge)).rejects.toThrow(/2KB/);
  });
});

// ─── (e) Scope enforcement is in resume.ts; tested in workflow-wait-event tests
