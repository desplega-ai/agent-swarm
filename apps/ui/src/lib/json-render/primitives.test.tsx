import { afterAll, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

// Every `@/` specifier maps to its real file (bun does not resolve vite's alias).
const SRC = join(import.meta.dir, "../..");
for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(SRC)) {
  if (/\.test\.tsx?$/.test(file)) continue;
  const specifier = `@/${file.replace(/\.tsx?$/, "").replace(/\/index$/, "")}`;
  mock.module(specifier, async () => await import(join(SRC, file)));
}

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { createStateStore } = await import("@json-render/react");
const { evaluateExpression } = await import("./expressions");
const { createFocusRegistry, createUiActionHandlers, isLocalStatePath } = await import(
  "./ui-actions"
);

afterAll(() => {
  GlobalRegistrator.unregister();
});

test("expressions: arithmetic, min/max, split/join/length", () => {
  expect(evaluateExpression("$add", [1, 2, "3"])).toBe(6);
  expect(evaluateExpression("$sub", [10, 4])).toBe(6);
  expect(evaluateExpression("$mul", [2, 3, 4])).toBe(24);
  expect(evaluateExpression("$div", [9, 3])).toBe(3);
  expect(evaluateExpression("$div", [1, 0])).toBeUndefined();
  expect(evaluateExpression("$min", [4, 2, 8])).toBe(2);
  expect(evaluateExpression("$max", [4, 2, 8])).toBe(8);
  expect(evaluateExpression("$add", [1, "x"])).toBeUndefined();
  expect(evaluateExpression("$split", ["123456", "", 3])).toEqual(["1", "2", "3"]);
  expect(evaluateExpression("$join", [["a", null, "b"], "-"])).toBe("a--b");
  expect(evaluateExpression("$length", ["abc"])).toBe(3);
  expect(evaluateExpression("$length", [null])).toBe(0);
  expect(evaluateExpression("$eq", ["running", "running"])).toBe(true);
  expect(evaluateExpression("$eq", ["5", 5])).toBe(true);
  expect(evaluateExpression("$eq", ["a", "b"])).toBe(false);
  expect(evaluateExpression("$eq", [null, 0])).toBe(false);
  expect(evaluateExpression("$neq", ["abc", "def"])).toBe(true);
  expect(evaluateExpression("$not", [0])).toBe(true);
  expect(evaluateExpression("$not", ["x"])).toBe(false);
  expect(evaluateExpression("$if", [true, "yes", "no"])).toBe("yes");
  expect(evaluateExpression("$if", [false, "yes"])).toBeUndefined();
});

test("ui.set writes only /local paths; ui.when halts on a mismatch", async () => {
  expect(isLocalStatePath("/local/otp/0")).toBe(true);
  expect(isLocalStatePath("/queries/x")).toBe(false);
  expect(isLocalStatePath("/local/__proto__/x")).toBe(false);
  const store = createStateStore({});
  const errors: string[] = [];
  const handlers = createUiActionHandlers({
    getStore: () => store,
    focus: createFocusRegistry(),
    onError: (message) => errors.push(message),
  });
  await handlers["ui.set"]({ path: "/local/code", value: "1" });
  expect(store.get("/local/code")).toBe("1");
  await expect(handlers["ui.set"]({ path: "/queries/x", value: 1 })).rejects.toThrow();
  expect(errors).toHaveLength(1);
  await expect(handlers["ui.when"]({ value: 5, eq: 6 })).rejects.toThrow();
  await handlers["ui.when"]({ value: 6, eq: 6 });
  await handlers["ui.when"]({ value: "x" });
});

test("Path refuses data that is not path commands and numbers", async () => {
  const { PathComponent } = await import("./primitives");
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <svg aria-label="paths" role="img">
        <PathComponent props={{ d: 'M0 0"/><script>' }} />
        <PathComponent props={{ d: "M0 0 L10 10 Z" }} />
      </svg>,
    );
  });
  expect(container.querySelectorAll("path")).toHaveLength(1);
  await act(async () => root.unmount());
});
