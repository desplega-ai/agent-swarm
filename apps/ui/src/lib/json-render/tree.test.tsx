import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { StateProvider } = await import("@json-render/react");

mock.module("@/components/ui/card", () => require("../../components/ui/card"));
mock.module("@/components/ui/label", () => require("../../components/ui/label"));
mock.module("@/lib/utils", () => require("../../lib/utils"));

const { TreeComponent } = await import("./tree");
type TreeProps = Parameters<typeof TreeComponent>[0]["props"];

const nodes = {
  root: ["a", "d"],
  elements: {
    a: { type: "Stack", children: ["b", "c"] },
    b: { type: "Text" },
    c: { type: "Text" },
    d: { type: "Badge" },
  },
};

beforeEach(() => {
  document.body.innerHTML = "";
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

type Change = { path: string; value: unknown };

async function mount(props: TreeProps, initialState: Record<string, unknown> = {}) {
  const changes: Change[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (next: TreeProps) =>
    act(async () =>
      root.render(
        <StateProvider
          initialState={initialState}
          onStateChange={(batch) => changes.push(...batch)}
        >
          <TreeComponent props={next} />
        </StateProvider>,
      ),
    );
  await render(props);
  return { host, changes, rerender: render, unmount: () => act(async () => root.unmount()) };
}

function rows(host: HTMLElement): HTMLButtonElement[] {
  return [...host.querySelectorAll<HTMLButtonElement>('button[data-slot="tree-row"]')];
}

function rowKeys(host: HTMLElement): string[] {
  return rows(host).map(
    (button) => button.querySelector('[data-slot="tree-row-key"]')?.textContent ?? "",
  );
}

function selectedKeys(host: HTMLElement): string[] {
  return rows(host)
    .filter((button) => button.getAttribute("aria-current") === "true")
    .map((button) => button.querySelector('[data-slot="tree-row-key"]')?.textContent ?? "");
}

test("clicking a row writes its key to /ui/<id>/value and the row renders selected", async () => {
  const { host, changes, unmount } = await mount({ id: "nodes", nodes });
  expect(rowKeys(host)).toEqual(["a", "b", "c", "d"]);
  expect(selectedKeys(host)).toEqual([]);

  await act(async () => rows(host)[1]?.click());
  expect(changes).toEqual([{ path: "/ui/nodes/value", value: "b" }]);
  expect(selectedKeys(host)).toEqual(["b"]);
  await unmount();
});

test("a malformed nodes value renders the empty state", async () => {
  for (const bad of [undefined, null, "doc", ["a"], { root: 1 }, { root: [], elements: {} }]) {
    const { host, unmount } = await mount({ id: "nodes", nodes: bad });
    expect(rows(host)).toEqual([]);
    expect(host.textContent).toContain("No nodes to display.");
    await unmount();
  }
});
