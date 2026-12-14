import { afterAll, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";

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
const { ActionProvider, createStateStore, StateProvider } = await import("@json-render/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { swarmComponents } = await import("./components");

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

type Renderable = (arg: { props: unknown; emit?: (event: string) => void }) => ReactNode;

function mountRoot() {
  const host = document.createElement("div");
  document.body.append(host);
  return createRoot(host);
}

test("OnEnter emits on mount and again only when deps change by value", async () => {
  const OnEnter = swarmComponents.OnEnter as Renderable;
  const events: string[] = [];
  const emit = (event: string) => events.push(event);
  const root = mountRoot();
  const render = (deps: unknown) =>
    act(async () => root.render(<OnEnter props={{ deps }} emit={emit} />));
  await render({ page: "trace", params: { id: "a" } });
  expect(events).toEqual(["enter"]);
  // A new object with the same content (a poll re-render) does not re-run it.
  await render({ page: "trace", params: { id: "a" } });
  expect(events).toEqual(["enter"]);
  await render({ page: "trace", params: { id: "b" } });
  expect(events).toEqual(["enter", "enter"]);
  await act(async () => root.unmount());
});

test("Form.initialValues prefills its fields and re-seeds when the bound row changes", async () => {
  const Form = swarmComponents.Form as Renderable;
  const store = createStateStore({});
  const root = mountRoot();
  const fields = [
    { name: "name", label: "Name" },
    { name: "threshold", label: "Threshold", kind: "number" },
  ];
  const render = (initialValues: Record<string, unknown>, resetKey = "a") =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <StateProvider store={store}>
            <ActionProvider handlers={{}}>
              <Form props={{ id: "edit", fields, initialValues, resetKey, onSubmit: [] }} />
            </ActionProvider>
          </StateProvider>
        </QueryClientProvider>,
      ),
    );
  await render({ name: "p95 latency", threshold: 500, ignored: true });
  expect(store.get("/forms/edit/name")).toBe("p95 latency");
  expect(store.get("/forms/edit/threshold")).toBe(500);
  expect(store.get("/forms/edit/ignored")).toBeUndefined();
  // Typing is kept across re-renders with the same prefill.
  await act(async () => store.set("/forms/edit/name", "typed"));
  await render({ name: "p95 latency", threshold: 500, ignored: true });
  expect(store.get("/forms/edit/name")).toBe("typed");
  // Another row re-seeds.
  await render({ name: "error rate", threshold: 5 }, "b");
  expect(store.get("/forms/edit/name")).toBe("error rate");
  await act(async () => root.unmount());
});

test("Form.initialValues: a same-row refresh keeps unsaved edits", async () => {
  const Form = swarmComponents.Form as Renderable;
  const store = createStateStore({});
  const root = mountRoot();
  const client = new QueryClient();
  const fields = [{ name: "name" }, { name: "threshold", kind: "number" }];
  const render = (initialValues: Record<string, unknown>, resetKey = "a") =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <StateProvider store={store}>
            <ActionProvider handlers={{}}>
              <Form props={{ id: "edit", fields, initialValues, resetKey, onSubmit: [] }} />
            </ActionProvider>
          </StateProvider>
        </QueryClientProvider>,
      ),
    );
  try {
    await render({ name: "original", threshold: 500 });
    await act(async () => store.set("/forms/edit/name", "my unsaved edit"));
    // The same row polls back with a new threshold: the edit stays, the
    // untouched threshold follows the row.
    await render({ name: "original", threshold: 501 });
    expect(store.get("/forms/edit/name")).toBe("my unsaved edit");
    expect(store.get("/forms/edit/threshold")).toBe(501);
    // An edited field that the next refresh leaves alone stays edited too.
    await act(async () => store.set("/forms/edit/threshold", 900));
    await render({ name: "original", threshold: 501, extra: 1 });
    expect(store.get("/forms/edit/threshold")).toBe(900);
    expect(store.get("/forms/edit/name")).toBe("my unsaved edit");
    // A refresh through `app.action` clears the bound result while it runs:
    // the empty pass neither blanks the fields nor turns the edit into a re-seed.
    await render({ name: undefined, threshold: undefined });
    expect(store.get("/forms/edit/name")).toBe("my unsaved edit");
    expect(store.get("/forms/edit/threshold")).toBe(900);
    await render({ name: "original", threshold: 501 });
    expect(store.get("/forms/edit/name")).toBe("my unsaved edit");
    expect(store.get("/forms/edit/threshold")).toBe(900);
    // The server changes the edited field itself: the edit still wins.
    await render({ name: "server changed name", threshold: 501 });
    expect(store.get("/forms/edit/name")).toBe("my unsaved edit");
    // Another row replaces both edits.
    await render({ name: "error rate", threshold: 5 }, "b");
    expect(store.get("/forms/edit/name")).toBe("error rate");
    expect(store.get("/forms/edit/threshold")).toBe(5);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Form.resetKey: a row switch drops the edit even when the new row shares the seeded value", async () => {
  const Form = swarmComponents.Form as Renderable;
  const store = createStateStore({});
  const root = mountRoot();
  const client = new QueryClient();
  const fields = [{ name: "name" }, { name: "threshold", kind: "number" }];
  const render = (initialValues: Record<string, unknown>, resetKey: string) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <StateProvider store={store}>
            <ActionProvider handlers={{}}>
              <Form props={{ id: "edit", fields, initialValues, resetKey, onSubmit: [] }} />
            </ActionProvider>
          </StateProvider>
        </QueryClientProvider>,
      ),
    );
  try {
    await render({ name: "original", threshold: 500 }, "a");
    await act(async () => store.set("/forms/edit/name", "my unsaved edit"));
    await render({ name: "original", threshold: 5 }, "b");
    expect(store.get("/forms/edit/name")).toBe("original");
    expect(store.get("/forms/edit/threshold")).toBe(5);
  } finally {
    await act(async () => root.unmount());
  }
});

// Each case: which pending runs settle (by start index) before the tick, and
// whether that tick may start a new run.
const tickGateCases: Array<{ name: string; settle: number[]; deps: string[]; ticks: boolean }> = [
  { name: "slow chain still pending", settle: [], deps: ["1h"], ticks: false },
  { name: "slow chain settled", settle: [0], deps: ["1h"], ticks: true },
  {
    name: "older run settles first, newer pending",
    settle: [0],
    deps: ["1h", "24h"],
    ticks: false,
  },
  {
    name: "newer run settles first, older pending",
    settle: [1],
    deps: ["1h", "24h"],
    ticks: false,
  },
  { name: "both runs settled", settle: [1, 0], deps: ["1h", "24h"], ticks: true },
];

for (const c of tickGateCases) {
  test(`OnEnter.everyMs tick gate: ${c.name}`, async () => {
    const OnEnter = swarmComponents.OnEnter as Renderable;
    const root = mountRoot();
    const resolvers: Array<() => void> = [];
    let runs = 0;
    let tick: () => void = () => {};
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((fn: () => void) => {
      tick = fn;
      return 1;
    }) as never;
    globalThis.clearInterval = (() => {}) as never;
    const emit = () => {
      runs++;
      return new Promise<void>((resolve) => resolvers.push(resolve));
    };
    try {
      for (const deps of c.deps) {
        await act(async () => root.render(<OnEnter props={{ deps, everyMs: 1000 }} emit={emit} />));
      }
      expect(runs).toBe(c.deps.length);
      for (const index of c.settle) await act(async () => resolvers[index]?.());
      await act(async () => tick());
      expect(runs).toBe(c.deps.length + (c.ticks ? 1 : 0));
    } finally {
      await act(async () => {
        for (const resolve of resolvers) resolve();
      });
      await act(async () => root.unmount());
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });
}

test("ui.set writes app-wide /app/<name> state as well as /local", async () => {
  const { isLocalStatePath } = await import("./ui-actions");
  expect(isLocalStatePath("/app/window")).toBe(true);
  expect(isLocalStatePath("/app/__proto__")).toBe(false);
  expect(isLocalStatePath("/apps/x")).toBe(false);
});

test("a collapsible row Stack left-aligns only as a phone column and keeps its align from 768px", async () => {
  const Stack = swarmComponents.Stack as (arg: {
    props: unknown;
    children?: ReactNode;
  }) => ReactNode;
  const root = mountRoot();
  const classesOf = async (props: Record<string, unknown>) => {
    await act(async () => root.render(<Stack props={props}>x</Stack>));
    return (document.body.lastElementChild?.firstElementChild as HTMLElement).className.split(" ");
  };
  const sm = await classesOf({ direction: "row", align: "center", collapseBelow: "sm" });
  expect(sm).toEqual(expect.arrayContaining(["items-center", "max-sm:items-start"]));
  const lg = await classesOf({ direction: "row", align: "center", collapseBelow: "lg" });
  expect(lg).toEqual(expect.arrayContaining(["items-center", "max-md:items-start"]));
  expect(lg).not.toContain("items-start");
  // Positive control: a plain row keeps its align at every width.
  const plain = await classesOf({ direction: "row", align: "center" });
  expect(plain).toContain("items-center");
  expect(plain.some((c) => c.endsWith(":items-start"))).toBe(false);
  await act(async () => root.unmount());
});

test("Form.submitAlign docks the button in a last text field and rows sets its floor", async () => {
  const Form = swarmComponents.Form as Renderable;
  const root = mountRoot();
  const host = document.body.lastElementChild as HTMLElement;
  const render = (props: Record<string, unknown>) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <StateProvider store={createStateStore({})}>
            <ActionProvider handlers={{}}>
              <Form props={{ id: "p", onSubmit: [], ...props }} />
            </ActionProvider>
          </StateProvider>
        </QueryClientProvider>,
      ),
    );
  const prompt = [{ name: "idea", kind: "text", rows: 5 }];
  await render({ fields: prompt, submitAlign: "inline" });
  const button = host.querySelector("button[type=submit]") as HTMLElement;
  expect(button.parentElement?.previousElementSibling?.tagName).toBe("TEXTAREA");
  const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
  // The button sits in its own strip under the text, so scrolled text never runs beneath it.
  expect(textarea.className).toContain("border-0");
  expect(textarea.style.minHeight).toBe("calc(5lh + 1rem)");
  // A last field that is not text has no box to dock in: the button sits on its own row, right.
  await render({ fields: [...prompt, { name: "title" }], submitAlign: "inline" });
  const row = (host.querySelector("button[type=submit]") as HTMLElement).parentElement;
  expect(row?.className).toBe("md:col-span-2 flex justify-end");
  expect((host.querySelector("textarea") as HTMLTextAreaElement).style.minHeight).toBe(
    "calc(5lh + 1rem + 2px)",
  );
  // Default: unchanged markup (left-aligned row, no style or padding on the textarea).
  await render({ fields: [{ name: "idea", kind: "text" }] });
  const plain = host.querySelector("textarea") as HTMLTextAreaElement;
  expect(plain.getAttribute("style")).toBeNull();
  expect(plain.className).not.toContain("border-0");
  expect((host.querySelector("button[type=submit]") as HTMLElement).parentElement?.className).toBe(
    "md:col-span-2",
  );
  await act(async () => root.unmount());
});

test("Stack.maxWidth caps the width and centers it; no maxWidth adds nothing", async () => {
  const Stack = swarmComponents.Stack as (arg: {
    props: unknown;
    children?: ReactNode;
  }) => ReactNode;
  const root = mountRoot();
  const el = async (props: Record<string, unknown>) => {
    await act(async () => root.render(<Stack props={props}>x</Stack>));
    return document.body.lastElementChild?.firstElementChild as HTMLElement;
  };
  const px = await el({ maxWidth: 720 });
  expect(px.style.maxWidth).toBe("720px");
  expect(px.className.split(" ")).toEqual(expect.arrayContaining(["mx-auto", "w-full"]));
  const token = await el({ maxWidth: "2xl" });
  expect(token.className.split(" ")).toEqual(
    expect.arrayContaining(["mx-auto", "w-full", "max-w-2xl"]),
  );
  expect(token.getAttribute("style")).toBeNull();
  const plain = await el({});
  expect(plain.getAttribute("style")).toBeNull();
  expect(plain.className).not.toContain("mx-auto");
  await act(async () => root.unmount());
});

test("Form.submitOnEnter submits on Enter only; maxRows caps a text field's height", async () => {
  const Form = swarmComponents.Form as Renderable;
  const root = mountRoot();
  const host = document.body.lastElementChild as HTMLElement;
  let submits = 0;
  const render = (props: Record<string, unknown>) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <StateProvider store={createStateStore({})}>
            <ActionProvider handlers={{ count: async () => void submits++ }}>
              <Form props={{ id: "p", onSubmit: [{ action: "count" }], ...props }} />
            </ActionProvider>
          </StateProvider>
        </QueryClientProvider>,
      ),
    );
  const press = (init: KeyboardEventInit) =>
    act(async () => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      host.querySelector("textarea")?.dispatchEvent(event);
      return event.defaultPrevented;
    });
  await render({
    fields: [{ name: "idea", kind: "text", rows: 2, maxRows: 8 }],
    submitOnEnter: true,
  });
  const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
  expect(textarea.style.minHeight).toBe("calc(2lh + 1rem + 2px)");
  expect(textarea.style.maxHeight).toBe("calc(8lh + 1rem + 2px)");
  // Shift+Enter and an Enter that confirms an IME composition stay newlines.
  expect(await press({ key: "Enter", shiftKey: true })).toBe(false);
  expect(await press({ key: "Enter", isComposing: true })).toBe(false);
  expect(submits).toBe(0);
  expect(await press({ key: "Enter" })).toBe(true);
  expect(submits).toBe(1);
  // Enter goes through native validation like a Send click: bad input in an
  // optional number (Chromium's `e`) blocks it instead of being dropped.
  await render({
    fields: [
      { name: "budget", kind: "number" },
      { name: "idea", kind: "text", maxRows: 1 },
    ],
    submitOnEnter: true,
  });
  const budget = host.querySelector("input") as HTMLInputElement;
  budget.setCustomValidity("bad input");
  expect(await press({ key: "Enter" })).toBe(true);
  expect(submits).toBe(1);
  budget.setCustomValidity("");
  await press({ key: "Enter" });
  expect(submits).toBe(2);
  // maxRows alone bounds the Textarea's 4rem floor, so a one-line cap holds.
  expect((host.querySelector("textarea") as HTMLTextAreaElement).style.minHeight).toBe(
    "min(4rem, calc(1lh + 1rem + 2px))",
  );
  // rows past the cap clamps to it.
  await render({ fields: [{ name: "idea", kind: "text", rows: 5, maxRows: 2 }] });
  expect((host.querySelector("textarea") as HTMLTextAreaElement).style.minHeight).toBe(
    "calc(2lh + 1rem + 2px)",
  );
  // Off by default: Enter is a plain newline and the box has no cap.
  await render({ fields: [{ name: "idea", kind: "text", rows: 2 }] });
  expect(await press({ key: "Enter" })).toBe(false);
  expect(submits).toBe(2);
  expect((host.querySelector("textarea") as HTMLTextAreaElement).style.maxHeight).toBe("");
  await act(async () => root.unmount());
});
