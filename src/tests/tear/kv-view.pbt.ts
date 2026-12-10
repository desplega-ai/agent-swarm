// Property tests for the pure kv-get view helpers (src/kv-view.ts).
// Run: bun test ./src/tests/tear/kv-view.pbt.ts
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  joinKvPath,
  resolveKvTarget,
  resolveKvView,
  sliceKvTarget,
  splitKvPath,
  summarizeKvShape,
} from "../../kv-view";

// Few distinct characters so dots, backslashes and surrogate pairs collide often.
const chars = gen.constantFrom("a", "b", ".", "\\", "0", "😀", "é", "\ud83d", "\ude00");
const str = gen.stringOf(chars, { maxLength: 8 });
const segment = gen.stringOf(chars, { minLength: 1, maxLength: 5 });

propTest(
  "splitKvPath(joinKvPath(segments)) round-trips non-empty segments",
  property(gen.array(segment, { minLength: 1, maxLength: 4 }), (segs) => {
    expect(splitKvPath(joinKvPath(segs))).toEqual(segs);
  }),
);

propTest(
  "paging a string with nextOffset rebuilds it exactly and terminates",
  property(str, gen.int({ min: 1, max: 4 }), (s, limit) => {
    let offset = 0;
    let out = "";
    for (let guard = 0; guard <= s.length + 1; guard++) {
      const page = sliceKvTarget(s, offset, limit)!;
      out += page.value as string;
      expect(page.returned, "page advances or ends").toBeGreaterThanOrEqual(
        page.nextOffset === null ? 0 : 1,
      );
      if (page.nextOffset === null) break;
      expect(page.nextOffset).toBe(offset + page.returned);
      const cut = page.nextOffset;
      const splitsPair = /[\ud800-\udbff]/.test(s[cut - 1]!) && /[\udc00-\udfff]/.test(s[cut]!);
      expect(splitsPair, `page boundary ${cut} splits a surrogate pair`).toBe(false);
      offset = page.nextOffset;
    }
    expect(out).toBe(s);
  }),
);

propTest(
  "paging an array or object with nextOffset visits every item once",
  property(
    gen.array(gen.int({ min: 0, max: 9 }), { maxLength: 9 }),
    gen.int({ min: 1, max: 4 }),
    gen.bool(),
    (xs, limit, asObject) => {
      const target: unknown = asObject ? Object.fromEntries(xs.map((x, i) => [`k${i}`, x])) : xs;
      const seen: unknown[] = [];
      let offset = 0;
      for (let guard = 0; guard <= xs.length + 1; guard++) {
        const page = sliceKvTarget(target, offset, limit)!;
        seen.push(
          ...(Array.isArray(page.value) ? page.value : Object.values(page.value as object)),
        );
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      }
      expect(seen).toEqual(xs);
    },
  ),
);

// A small JSON tree whose keys include dots, backslashes, empty strings and digits.
const key = gen.constantFrom("", "a", "a.b", "\\", "0", "x\\.y", "rows", "__proto__");
const leaf: ReturnType<typeof gen.constant<unknown>> = gen.oneOf<unknown>([
  gen.int({ min: 0, max: 9 }),
  gen.string({ maxLength: 40 }),
  gen.constantFrom(null, true),
]);
const tree = gen.recursive(
  leaf,
  (inner) =>
    gen.oneOf<unknown>([
      gen
        .array(gen.tuple(key, inner), { maxLength: 4 })
        .map((kvs) => JSON.parse(JSON.stringify(Object.fromEntries(kvs)))),
      gen.array(inner, { maxLength: 3 }),
    ]),
  { maxDepth: 4 },
);

propTest(
  "every summarizeKvShape path resolves with kv-get to a value of the reported type",
  property(tree, (root) => {
    const stored = JSON.stringify(root);
    for (const entry of summarizeKvShape(root)) {
      const res = resolveKvTarget(stored, entry.path);
      expect(res.ok, `path ${JSON.stringify(entry.path)} resolves`).toBe(true);
      const view = resolveKvView(stored, { path: entry.path });
      expect(view.ok && view.view.type, `type at ${JSON.stringify(entry.path)}`).toBe(entry.type);
    }
  }),
);
