import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

const SRC = join(import.meta.dir, "../..");
for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(SRC)) {
  if (/\.test\.tsx?$/.test(file)) continue;
  const specifier = `@/${file.replace(/\.tsx?$/, "").replace(/\/index$/, "")}`;
  mock.module(specifier, async () => await import(join(SRC, file)));
}

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// happy-dom has no layout: give every element a viewport-sized box so the virtualizer renders rows.
const box = {
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: 960,
  bottom: 480,
  width: 960,
  height: 480,
  toJSON() {},
};
Element.prototype.getBoundingClientRect = () => box as DOMRect;
for (const [prop, value] of [
  ["offsetHeight", 480],
  ["offsetWidth", 960],
  ["clientHeight", 480],
] as const) {
  Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => value });
}
const { createRoot } = await import("react-dom/client");
const { LogStreamView } = await import("./log-stream");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

const roots: { unmount(): void }[] = [];
afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.innerHTML = "";
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const ROWS = [
  {
    ts: "2026-11-24T09:00:02.000Z",
    body: "payment failed",
    sev: "ERROR",
    svc: "checkout",
    attrs: { code: 502 },
    trace: "t1",
    id: "2",
  },
  { ts: "2026-11-24T09:00:01.000Z", body: "ok", sev: "INFO", svc: "api", id: "1" },
];
const BASE = {
  timeField: "ts",
  bodyField: "body",
  severityField: "sev",
  serviceField: "svc",
  attributesField: "attrs",
  traceField: "trace",
  keyField: "id",
};

async function mount(
  props: Record<string, unknown>,
  onTrace?: (row: Record<string, unknown>) => void,
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const render = async (next: Record<string, unknown>) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <LogStreamView props={{ ...BASE, ...next } as never} onTrace={onTrace} />
        </QueryClientProvider>,
      ),
    );
  await render(props);
  return { host, render };
}

test("renders one line per entry with its severity, and expands attributes and the trace link", async () => {
  const traced: unknown[] = [];
  const { host } = await mount({ data: ROWS }, (row) => traced.push(row.trace));
  // happy-dom has no layout: the virtualizer may render no rows. Then the list is empty by measure, not by data.
  const lines = host.querySelectorAll('[data-testid="log-stream-line"]');
  expect(lines.length).toBe(2);
  expect(lines[0]?.getAttribute("data-level")).toBe("error");
  expect(lines[0]?.textContent).toContain("checkout");
  expect(lines[0]?.textContent).toContain("payment failed");
  await act(async () => (lines[0] as HTMLButtonElement).click());
  expect(host.textContent).toContain("code");
  const link = [...host.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("Open trace"),
  );
  await act(async () => link?.click());
  expect(traced).toEqual(["t1"]);
});
