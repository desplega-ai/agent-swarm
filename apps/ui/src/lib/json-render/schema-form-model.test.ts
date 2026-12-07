import { describe, expect, test } from "bun:test";
import {
  applyPending,
  buildDraft,
  commitValue,
  createCommitQueue,
  type Doc,
  deriveControls,
  dropConfirmed,
  mergeSeed,
  type PendingProps,
  resolveMode,
  valuesEqual,
} from "./schema-form-model";

const schema = {
  properties: {
    title: { type: "string", description: "Heading" },
    count: { type: "number", default: 3 },
    on: { type: "boolean" },
    size: { enum: ["s", "m", 7] },
  },
};

function doc(): Doc {
  return {
    root: "a",
    elements: {
      a: { type: "Text", props: { title: "A", extra: 1 } },
      b: { type: "Text", props: { title: "B" } },
    },
  };
}

function props(value: unknown, key: string): unknown {
  return ((value as Doc).elements[key] as { props: unknown }).props;
}

describe("deriveControls", () => {
  test("derives one control per schema property with the right kind", () => {
    const { controls, truncated } = deriveControls(schema);
    expect(truncated).toBe(false);
    expect(controls.map((c) => [c.key, c.kind])).toEqual([
      ["title", "text"],
      ["count", "number"],
      ["on", "switch"],
      ["size", "select"],
    ]);
    expect(controls[0]?.description).toBe("Heading");
    expect(controls[3]?.options).toEqual(["s", "m"]);
  });
});

describe("buildDraft", () => {
  const { controls } = deriveControls(schema);

  test("seeds from the value, falling back to the default", () => {
    expect(buildDraft(controls, { title: "Hi" })).toEqual({
      title: "Hi",
      count: 3,
      on: undefined,
      size: undefined,
    });
  });
});

describe("resolveMode", () => {
  test("a doc with an own nodeKey is merge mode", () => {
    const base = doc();
    expect(resolveMode(base, "a")).toEqual({ kind: "merge", doc: base, nodeKey: "a" });
  });
});

describe("commitValue", () => {
  test("flat mode writes the draft", () => {
    const draft = { title: "x" };
    expect(commitValue({ kind: "flat" }, new Map(), draft)).toBe(draft);
  });

  test("merge mode writes the merged doc and leaves the base untouched", () => {
    const base = doc();
    const mode = resolveMode(base, "a");
    const pending: PendingProps = new Map();
    const out = commitValue(mode, pending, { title: "A2" }) as Doc;
    // Props the schema does not list survive; the draft wins on the rest.
    expect(props(out, "a")).toEqual({ title: "A2", extra: 1 });
    expect(out.root).toBe("a");
    expect(props(out, "b")).toEqual({ title: "B" });
    expect(props(base, "a")).toEqual({ title: "A", extra: 1 });
  });

  test("two quick commits on different nodes both survive a stale baseDoc", () => {
    const base = doc();
    const pending: PendingProps = new Map();
    commitValue(resolveMode(base, "a"), pending, { title: "A2" });
    const out = commitValue(resolveMode(base, "b"), pending, { title: "B2" }) as Doc;
    expect(props(out, "a")).toEqual({ title: "A2", extra: 1 });
    expect(props(out, "b")).toEqual({ title: "B2" });
  });

  test("the draft seeds from the overlay until the doc catches up", () => {
    const base = doc();
    const pending: PendingProps = new Map();
    const mode = resolveMode(base, "a");
    if (mode.kind !== "merge") throw new Error("expected merge mode");
    expect(mergeSeed(mode, pending)).toEqual({ title: "A", extra: 1 });
    commitValue(mode, pending, { title: "A2" });
    expect(mergeSeed(mode, pending)).toEqual({ title: "A2", extra: 1 });
  });
});

describe("dropConfirmed", () => {
  test("drops the overlay once baseDoc catches up, keeps it before", () => {
    const base = doc();
    const pending: PendingProps = new Map();
    commitValue(resolveMode(base, "a"), pending, { title: "A2" });

    dropConfirmed(pending, base);
    expect(pending.size).toBe(1);

    dropConfirmed(pending, applyPending(base, pending));
    expect(pending.size).toBe(0);
  });

  test("an overlay does not leak into a different document with the same node keys", () => {
    const pending: PendingProps = new Map();
    commitValue(resolveMode(doc(), "a"), pending, { title: "A2" });
    const other: Doc = { root: "a", elements: { a: { type: "Text", props: { title: "Z" } } } };
    dropConfirmed(pending, other);
    expect(pending.size).toBe(0);
    expect(props(applyPending(other, pending), "a")).toEqual({ title: "Z" });
  });

  test("drops the overlay of a node the doc no longer has, so a recreated node is not resurrected", () => {
    const base = doc();
    const pending: PendingProps = new Map();
    commitValue(resolveMode(base, "a"), pending, { title: "A2" });
    dropConfirmed(pending, { root: "b", elements: { b: base.elements.b } });
    expect(pending.size).toBe(0);
    dropConfirmed(pending, base);
    expect(props(applyPending(base, pending), "a")).toEqual({ title: "A", extra: 1 });
  });
});

describe("applyPending", () => {
  test("never writes a prototype key, even when the doc has an own __proto__ element", () => {
    const own = JSON.parse('{"elements":{"__proto__":{"type":"Text","props":{"t":1}},"a":{}}}');
    const pending: PendingProps = new Map([["__proto__", { props: { polluted: true }, seen: [] }]]);
    const out = applyPending(own, pending);
    expect(Object.getPrototypeOf(out.elements)).toBe(Object.prototype);
    expect((out.elements as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(out.elements, "__proto__")?.value).toEqual(
      Object.getOwnPropertyDescriptor(own.elements, "__proto__")?.value,
    );
  });
});

describe("createCommitQueue", () => {
  test("a failing task is reported and does not block the next one", async () => {
    const errors: unknown[] = [];
    const enqueue = createCommitQueue((error) => errors.push(error));
    const order: string[] = [];
    const first = enqueue(async () => {
      order.push("first");
      throw new Error("boom");
    });
    const second = enqueue(async () => {
      order.push("second");
    });
    await expect(first).resolves.toBeUndefined();
    await second;
    expect(order).toEqual(["first", "second"]);
    expect(errors).toHaveLength(1);
  });

  test("tasks run one at a time, in order", async () => {
    const enqueue = createCommitQueue(() => undefined);
    const order: string[] = [];
    const slow = enqueue(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("slow");
    });
    const fast = enqueue(async () => {
      order.push("fast");
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["slow", "fast"]);
  });
});

describe("bounded value walks", () => {
  test("valuesEqual compares plain values", () => {
    expect(valuesEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(valuesEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(valuesEqual({ a: 1 }, { b: 1 })).toBe(false);
    expect(valuesEqual([1], { 0: 1 })).toBe(false);
  });
});

describe("review regressions", () => {
  test("keystroke previews never consume seen versions, so a delayed early response still matches", () => {
    const base = doc();
    const pending: PendingProps = new Map();
    const mode = resolveMode(base, "a");
    commitValue(mode, pending, { title: "v1" }); // dispatched
    for (let i = 0; i < 40; i++) commitValue(mode, pending, { title: `typing-${i}` }, false);
    commitValue(mode, pending, { title: "v2" }); // dispatched
    // The server answers the FIRST commit late: the doc shows v1.
    const stale = {
      ...base,
      elements: { ...base.elements, a: { type: "Text", props: { title: "v1", extra: 1 } } },
    };
    dropConfirmed(pending, stale);
    expect(pending.get("a")?.props.title).toBe("v2");
  });
});
