import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(async () => GlobalRegistrator.unregister());

// Excalidraw and AG Grid are mocked; React, the views and useObject are real.
type Props = Record<string, any>;
let excalProps: Props | null = null;
let gridProps: Props | null = null;
const EXPORTED = ["viewBackgroundColor", "gridSize", "gridStep", "gridModeEnabled"];
const pick = (s: Props) => Object.fromEntries(EXPORTED.filter((k) => k in s).map((k) => [k, s[k]]));
mock.module("@excalidraw/excalidraw", () => ({
  Excalidraw: (p: Props) => {
    excalProps = p;
    return null;
  },
  CaptureUpdateAction: { NEVER: "NEVER" },
  hashElementsVersion: (e: unknown[]) => JSON.stringify(e),
  restoreElements: (e: unknown[]) => e,
  restoreAppState: (a: Props) => ({
    viewBackgroundColor: "#fff",
    gridSize: 20,
    gridStep: 5,
    gridModeEnabled: false,
    ...a,
  }),
  // Like the real "local" export: only the exported appState fields.
  serializeAsJSON: (elements: unknown[], appState: Props, files: unknown) =>
    JSON.stringify({ elements, appState: pick(appState), files }),
}));
mock.module("@excalidraw/excalidraw/index.css", () => ({}));
mock.module("@/components/ui/button", () => ({
  Button: ({ size: _s, variant: _v, ...p }: Props) => <button type="button" {...p} />,
}));
// ObjectEmbed's chrome; the alias resolves only through mocks here.
mock.module("@/components/shared/copy-value-button", () => ({ CopyValueButton: () => null }));
mock.module("@/components/ui/alert-callout", () => ({ AlertCallout: () => null }));
mock.module("@/components/ui/skeleton", () => ({ Skeleton: () => null }));
mock.module("@/components/shared/data-grid", () => ({
  DataGrid: (p: Props) => {
    gridProps = p;
    return null;
  },
}));

const { default: BoardView, AUTOSAVE_MS } = await import("./board-view");
const { ObjectEmbed } = await import("./object-embed");
const { default: SheetView } = await import("./sheet-view");
const { useObject } = await import("./use-object");
const { createRoot } = await import("react-dom/client");

type Root = ReturnType<typeof createRoot>;
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => {
    for (const r of roots.splice(0)) r.unmount();
  });
  document.body.innerHTML = "";
  excalProps = null;
  gridProps = null;
});

async function mount(element: ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(element));
  return { root, host };
}

const object = { id: "obj", kind: "sheet", title: null, fileVersion: 1, link: null };

// ---------- SheetView: a range that names a tab pins it ----------

type Write = { op: string; range: string; values: unknown[][] };
function sheetHarness() {
  const writes: Write[] = [];
  const fetchFn = async (_path: string, init?: RequestInit) => {
    writes.push(JSON.parse(String(init?.body)));
    return Response.json({});
  };
  return { writes, fetchFn, refetch: async () => null };
}
const workbook = (version: number, ...names: string[]) => ({
  object,
  version,
  content: { tabs: names.map((name) => ({ name, cells: { B2: { v: `${name}-B2` } } })) },
});
/** Edit the first data cell (column B of the window's first row) through the grid's setter. */
async function editFirstCell(props: Props | null, value: string) {
  if (!props) throw new Error("no grid rendered");
  const setter = props.columnDefs[1].valueSetter;
  const data = props.rowData[0];
  await act(async () => setter({ data: { ...data }, newValue: value }));
}

test("a range pinned to a missing tab renders no grid and writes nothing", async () => {
  const h = sheetHarness();
  const { host } = await mount(
    <SheetView {...h} snapshot={workbook(1, "Other")} range="Missing!B2:D10" />,
  );
  expect(gridProps).toBeNull();
  expect(host.textContent).toContain("no tab “Missing”");
  expect(h.writes).toEqual([]);
});

test("a poll that removes the pinned tab drops the grid and refuses its late edits", async () => {
  const h = sheetHarness();
  const { root } = await mount(
    <SheetView {...h} snapshot={workbook(1, "Pinned", "Other")} range="Pinned!B2:C3" />,
  );
  const before = gridProps;
  await editFirstCell(before, "1");
  expect(h.writes.map((w) => w.range)).toEqual(["'Pinned'!B2"]);

  gridProps = null;
  await act(async () =>
    root.render(<SheetView {...h} snapshot={workbook(2, "Other")} range="Pinned!B2:C3" />),
  );
  expect(gridProps).toBeNull();
  // An editor from the old grid commits after the poll: nothing goes out.
  await editFirstCell(before, "2");
  expect(h.writes).toHaveLength(1);
});

test("a changed range pins the new tab, and the old grid's edits are refused", async () => {
  const h = sheetHarness();
  const { root, host } = await mount(
    <SheetView {...h} snapshot={workbook(1, "Present", "Other")} range="Present!B2:C3" />,
  );
  const presentGrid = gridProps;
  await act(async () =>
    root.render(
      <SheetView {...h} snapshot={workbook(1, "Present", "Other")} range="Other!B2:C3" />,
    ),
  );
  await editFirstCell(gridProps, "x");
  expect(h.writes.map((w) => w.range)).toEqual(["'Other'!B2"]);
  await editFirstCell(presentGrid, "late");
  expect(h.writes).toHaveLength(1);
  expect(host.textContent).toContain("no longer shown");

  gridProps = null;
  await act(async () =>
    root.render(
      <SheetView {...h} snapshot={workbook(1, "Present", "Other")} range="Missing!B2:C3" />,
    ),
  );
  expect(gridProps).toBeNull();
});

// ---------- BoardView: board settings are part of the saved scene ----------

type Put = { content: { elements: unknown[]; appState: Props }; ifMatch: number };
function boardHarness(appState: Props) {
  const state = { elements: [] as Props[], appState: { ...appState } };
  const updates: Props[] = [];
  const fits: [unknown, Props][] = [];
  const api = {
    scrollToContent: (target: unknown, opts: Props) => fits.push([target, opts]),
    getSceneElements: () => state.elements,
    getAppState: () => state.appState,
    getFiles: () => ({}),
    refresh: () => {},
    addFiles: () => {},
    updateScene: (s: Props) => {
      updates.push(s);
      state.elements = s.elements;
      if (s.appState) state.appState = { ...state.appState, ...s.appState };
    },
  };
  const puts: Put[] = [];
  let nextVersion = 2;
  let latest: Props | null = null;
  const props: {
    fetchFn: (path: string, init?: RequestInit) => Promise<Response>;
    refetch: () => Promise<never>;
    markVersion: (v: number | null) => void;
  } = {
    fetchFn: async (_path: string, init?: RequestInit) => {
      puts.push(JSON.parse(String(init?.body)));
      return Response.json({ version: nextVersion++ });
    },
    refetch: async () => latest as never,
    markVersion: () => {},
  };
  return {
    state,
    api,
    updates,
    fits,
    puts,
    props,
    setLatest: (s: Props) => {
      latest = s;
    },
  };
}
const board = (version: number, content: Props) => ({
  object: { ...object, kind: "board" },
  version,
  content,
});

/** Fire Excalidraw's onChange and return the autosave callbacks it scheduled. */
async function change(h: ReturnType<typeof boardHarness>) {
  const saves: (() => void)[] = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === AUTOSAVE_MS) saves.push(fn);
    return real(fn, ms === AUTOSAVE_MS ? 1e9 : ms, ...rest);
  }) as typeof setTimeout;
  try {
    await act(async () => excalProps?.onChange(h.state.elements, h.state.appState));
  } finally {
    globalThis.setTimeout = real;
  }
  return saves;
}
async function runSave(saves: (() => void)[]) {
  const fn = saves.at(-1);
  if (!fn) throw new Error("no autosave scheduled");
  await act(async () => {
    fn();
    await new Promise((r) => setTimeout(r, 0));
  });
}
async function mountBoard(h: ReturnType<typeof boardHarness>, snapshot: Props) {
  const view = await mount(<BoardView {...h.props} snapshot={snapshot as never} />);
  await act(async () => excalProps?.excalidrawAPI(h.api));
  await change(h); // the loaded scene: the baseline
  return view;
}

test("a background-only change autosaves the new background", async () => {
  const h = boardHarness({ viewBackgroundColor: "#fff" });
  await mountBoard(h, board(1, { elements: [], appState: { viewBackgroundColor: "#fff" } }));
  h.state.appState = { ...h.state.appState, viewBackgroundColor: "#f00" };
  await runSave(await change(h));
  expect(h.puts).toHaveLength(1);
  expect(h.puts[0]?.ifMatch).toBe(1);
  expect(h.puts[0]?.content.appState.viewBackgroundColor).toBe("#f00");
});

test("generated iframe HTML is dropped on load and on a polled update", async () => {
  const frame = (v: number) => ({
    id: "f",
    type: "iframe",
    version: v,
    customData: { keep: 1, generationData: { status: "done", html: "<script>x</script>" } },
  });
  const h = boardHarness({ viewBackgroundColor: "#fff" });
  const { root } = await mountBoard(h, board(1, { elements: [frame(1)] }));
  expect(excalProps?.initialData.elements).toEqual([
    { id: "f", type: "iframe", version: 1, customData: { keep: 1 } },
  ]);
  await act(async () =>
    root.render(<BoardView {...h.props} snapshot={board(2, { elements: [frame(2)] }) as never} />),
  );
  expect(h.updates.at(-1)?.elements).toEqual([
    { id: "f", type: "iframe", version: 2, customData: { keep: 1 } },
  ]);
});

test("an unsaved local background meets a remote poll: conflict, then Take theirs applies it", async () => {
  const h = boardHarness({ viewBackgroundColor: "#fff" });
  const { root, host } = await mountBoard(
    h,
    board(1, { elements: [], appState: { viewBackgroundColor: "#fff" } }),
  );
  h.state.appState = { ...h.state.appState, viewBackgroundColor: "#f00" };
  await change(h); // save scheduled, not run yet
  const remote = board(2, { elements: [], appState: { viewBackgroundColor: "#0f0" } });
  await act(async () => root.render(<BoardView {...h.props} snapshot={remote as never} />));
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Someone else changed");
  expect(h.updates).toEqual([]);
  expect(h.state.appState.viewBackgroundColor).toBe("#f00");

  h.setLatest(remote);
  const take = [...host.querySelectorAll("button")].find((b) => b.textContent === "Take theirs");
  await act(async () => (take as HTMLButtonElement).click());
  expect(h.state.appState.viewBackgroundColor).toBe("#0f0");
  expect(host.querySelector("[role=alert]")).toBeNull();
});

// ---------- BoardView: open zoomed to fit, once ----------

/** Give the board's box a size, as layout does when its tab is shown. */
function setBoxSize(host: HTMLElement, width: number, height: number) {
  const box = host.firstElementChild as HTMLElement;
  box.getBoundingClientRect = () => ({ width, height }) as DOMRect;
}

test("a board in a hidden tab fits once Excalidraw has measured it shown, then never again", async () => {
  const h = boardHarness({ viewBackgroundColor: "#fff", width: 0, height: 0 });
  const content = { elements: [{ id: "a", version: 1 }] };
  h.state.elements = content.elements;
  const { root, host } = await mountBoard(h, board(1, content));
  expect(h.fits).toEqual([]); // hidden: 0x0

  // Shown, but Excalidraw's size still lags a render: a fit now would zoom to 0x0.
  setBoxSize(host, 800, 600);
  await change(h);
  expect(h.fits).toEqual([]);

  h.state.appState = { ...h.state.appState, width: 800, height: 600 };
  await change(h);
  expect(h.fits).toEqual([[content.elements, { fitToContent: true, maxZoom: 1 }]]);

  // A poll and the viewer's zoom keep the view; the zoom saves nothing.
  await act(async () =>
    root.render(<BoardView {...h.props} snapshot={board(2, content) as never} />),
  );
  h.state.appState = { ...h.state.appState, zoom: { value: 0.4 } };
  const saves = await change(h);
  expect(h.fits).toHaveLength(1);
  expect(saves).toEqual([]);
});

// ---------- ObjectEmbed: fill keeps height as the minimum ----------

test("fill grows the embed and keeps height as its minimum; without it the height is fixed", async () => {
  const fetchFn = async () =>
    Response.json({ object: { ...object, kind: "sheet" }, version: 1, content: { tabs: [] } });
  const { root, host } = await mount(
    <ObjectEmbed objectId="obj" fetch={fetchFn} height={300} fill />,
  );
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  let box = host.querySelector<HTMLElement>("[data-object-kind]");
  expect(box?.className).toContain("flex-1");
  expect(box?.style.minHeight).toBe("300px");
  expect(box?.style.height).toBe("");

  await act(async () => root.render(<ObjectEmbed objectId="obj" fetch={fetchFn} height={300} />));
  box = host.querySelector<HTMLElement>("[data-object-kind]");
  expect(box?.className).not.toContain("flex-1");
  expect(box?.style.height).toBe("300px");
  expect(box?.style.minHeight).toBe("");
});

// ---------- useObject: only the newest read counts ----------

type Pending = { path: string; signal?: AbortSignal; resolve: (r: Response) => void };
function deferredFetch() {
  const calls: Pending[] = [];
  const fetchFn = (path: string, init?: RequestInit) =>
    new Promise<Response>((resolve) => {
      calls.push({ path, signal: init?.signal ?? undefined, resolve });
    });
  return { calls, fetchFn };
}
const read = (id: string, version: number) =>
  Response.json({
    object: { ...object, id, kind: "board" },
    version,
    unchanged: false,
    content: { elements: [{ id: `${id}-v${version}` }] },
  });

let view: ReturnType<typeof useObject>;
function Probe({
  id,
  fetchFn,
}: {
  id: string;
  fetchFn: (p: string, i?: RequestInit) => Promise<Response>;
}) {
  view = useObject(id, fetchFn);
  return null;
}

test("a read of the previous object that lands after the switch is dropped and aborted", async () => {
  const f = deferredFetch();
  const { root } = await mount(<Probe id="A" fetchFn={f.fetchFn} />);
  await act(async () => root.render(<Probe id="B" fetchFn={f.fetchFn} />));
  const [a, b] = f.calls;
  expect(a?.path).toBe("/api/objects/A");
  expect(a?.signal?.aborted).toBe(true);
  await act(async () => b?.resolve(read("B", 1)));
  await act(async () => a?.resolve(read("A", 1)));
  expect(view.snapshot?.object.id).toBe("B");
  expect(view.error).toBeNull();
});

test("a refetch kept from the previous object reads nothing into the current one", async () => {
  const f = deferredFetch();
  const { root } = await mount(<Probe id="A" fetchFn={f.fetchFn} />);
  await act(async () => f.calls[0]?.resolve(read("A", 1)));
  const refetchA = view.refetch; // e.g. a sheet write on A that lands after the switch
  await act(async () => root.render(<Probe id="B" fetchFn={f.fetchFn} />));
  await act(async () => f.calls[1]?.resolve(read("B", 1)));
  await act(async () => void refetchA());
  await act(async () => f.calls[2]?.resolve(read("A", 2)));
  expect(view.snapshot?.object.id).toBe("B");
});

test("a read sent before this viewer's save cannot bring back the pre-save version", async () => {
  const f = deferredFetch();
  await mount(<Probe id="A" fetchFn={f.fetchFn} />);
  await act(async () => f.calls[0]?.resolve(read("A", 1)));
  await act(async () => void view.refetch());
  // This viewer saves v3 while the read is out; the read then brings v2.
  await act(async () => view.markVersion(3));
  await act(async () => f.calls[1]?.resolve(read("A", 2)));
  expect(view.snapshot?.version).toBe(1);
  expect(view.snapshot?.content).toEqual({ elements: [{ id: "A-v1" }] });
});
