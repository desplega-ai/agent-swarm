import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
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

const PAGE_ID = "8b8077e8b7a94dfc89c88636889a46ac";
let updatedAt = "2026-11-08T10:00:00.000Z";
let metadataCalls = 0;
let pageFails = false;
/** Bodies of the stored JSON pages by id. Any other id is an HTML page. */
const jsonPages = new Map<string, unknown>();
const realClient = await import(join(SRC, "api/client.ts"));
const fakeApi = Object.assign(Object.create(realClient.api), {
  getPage: async () => {
    if (pageFails) throw new Error("getPage: 503");
    return { id: PAGE_ID, updatedAt, title: "Demo" };
  },
  fetchPageMetadata: async (id: string) => {
    metadataCalls++;
    const json = jsonPages.get(id);
    return {
      id,
      version: 1,
      title: "Demo",
      description: null,
      contentType: json ? "application/json" : "text/html",
      authMode: "public",
      body: json ? JSON.stringify(json) : "<h1>hi</h1>",
    };
  },
});
mock.module("@/api/client", () => ({ ...realClient, api: fakeApi }));
let agentFs: unknown = null;
mock.module("@/contexts/agent-fs-context", () => ({ useOptionalAgentFs: () => agentFs }));

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { ThemeProvider } = await import("@/hooks/use-theme");
const { swarmComponents } = await import("./components");
const { ActionProvider, StateProvider, useStateStore } = await import("@json-render/react");
const { AppScopeProvider } = await import("./app-scope");
const { JsonRenderThemeProvider } = await import("./theme-scope");

type Renderable = (arg: { props: unknown }) => ReactNode;
const PageFrame = swarmComponents.PageFrame as Renderable;

const roots: { unmount(): void }[] = [];
let client = new QueryClient();

beforeEach(() => {
  document.body.innerHTML = "";
  client = new QueryClient();
  metadataCalls = 0;
  pageFails = false;
  agentFs = null;
  jsonPages.clear();
});
afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

async function mount(props: Record<string, unknown>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter>
            <PageFrame props={props} />
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    ),
  );
  return host;
}

const revisionOf = (frame: Element | null) =>
  frame ? new URL(frame.getAttribute("src")!).searchParams.get("__swarm_revision") : null;

/** Lets the lazy page body and the queries settle until the frame shows `revision`. */
async function settle(host: HTMLElement, revision: string) {
  for (let i = 0; i < 50 && revisionOf(host.querySelector("iframe")) !== revision; i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  return host.querySelector("iframe");
}

test("renders the page body in a sandboxed iframe and reloads when the page changes", async () => {
  const host = await mount({ pageId: PAGE_ID });
  const frame = await settle(host, updatedAt);
  expect(frame).not.toBeNull();
  const src = new URL(frame!.getAttribute("src")!);
  expect(src.pathname).toBe(`/p/${PAGE_ID}`);
  expect(revisionOf(frame)).toBe(updatedAt);
  expect(frame!.getAttribute("sandbox")).not.toContain("allow-top-navigation");
  expect(metadataCalls).toBe(1);

  updatedAt = "2026-11-08T10:00:05.000Z";
  await act(async () => {
    await client.refetchQueries({ queryKey: ["page-frame", PAGE_ID] });
  });
  const reloaded = await settle(host, updatedAt);
  expect(revisionOf(reloaded)).toBe(updatedAt);
  // A changed page also refetches the metadata the body renders from.
  expect(metadataCalls).toBe(2);
});

test("mobile narrows the frame to 390 px; an empty or bad id renders a state, no frame", async () => {
  const mobile = await mount({ pageId: PAGE_ID, device: "mobile" });
  const box = mobile.querySelector('[data-device="mobile"]') as HTMLElement;
  expect(box.style.width).toBe("390px");

  const empty = await mount({ pageId: "" });
  expect(empty.textContent).toContain("No page selected");
  const bad = await mount({ pageId: "../api/keys" });
  expect(bad.textContent).toContain("Not a page id");
  expect(bad.querySelector("iframe")).toBeNull();
});

// A borrowed frame (the assembler tagged `$app`) runs its defining app's actions.
test.each([
  ["own", undefined],
  ["borrowed", "appA"],
] as const)("inside an app (%s frame): params, app marker and app theme reach the frame, and the handshake bridges actions", async (_kind, definingApp) => {
  const actionCalls: Record<string, unknown>[] = [];
  const navigations: unknown[] = [];
  let store: ReturnType<typeof useStateStore> | null = null;
  const Capture = () => {
    store = useStateStore();
    return null;
  };
  const handlers = {
    "app.action": async (params: Record<string, unknown>) => {
      actionCalls.push(params);
      store!.set(String(params.$outcome), { status: "ok", result: { spans: 3 } });
    },
    "app.navigate": async (params: Record<string, unknown>) => {
      navigations.push(params);
    },
  };
  const emitted: string[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter>
            <StateProvider
              initialState={{ route: { page: "trace", params: {} }, app: { window: "1h" } }}
            >
              <ActionProvider handlers={handlers}>
                <AppScopeProvider value="app1">
                  <JsonRenderThemeProvider value="nord">
                    <Capture />
                    {(
                      swarmComponents.PageFrame as (arg: {
                        props: unknown;
                        emit: (e: string) => void;
                      }) => ReactNode
                    )({
                      props: {
                        pageId: PAGE_ID,
                        id: "waterfall",
                        params: { traceId: "t1" },
                        actions: ["traceDetail"],
                        expose: ["/app/window"],
                        ...(definingApp ? { $app: definingApp } : {}),
                      },
                      emit: (event) => {
                        emitted.push(event);
                      },
                    })}
                  </JsonRenderThemeProvider>
                </AppScopeProvider>
              </ActionProvider>
            </StateProvider>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    ),
  );
  const frame = await settle(host, updatedAt);
  const src = new URL(frame!.getAttribute("src")!);
  expect(src.searchParams.get("__swarm_app")).toBe("app1");
  expect(src.searchParams.get("traceId")).toBe("t1");
  expect(src.searchParams.get("__swarm-theme")).toBe("nord");

  // happy-dom loads no iframe document: stand in for its window.
  const inits: { data: Record<string, unknown>; origin: string; port: MessagePort }[] = [];
  const target = {
    postMessage: (data: Record<string, unknown>, origin: string, ports: MessagePort[]) => {
      inits.push({ data, origin, port: ports[0]! });
    },
  } as unknown as Window;
  Object.defineProperty(frame!, "contentWindow", { value: target, configurable: true });
  const hello = { type: "swarm-app:hello", appId: "app1" };
  // Controls: a wrong origin or a foreign source gets no answer.
  window.dispatchEvent(
    new MessageEvent("message", { data: hello, origin: "https://evil.example", source: target }),
  );
  window.dispatchEvent(
    new MessageEvent("message", { data: hello, origin: src.origin, source: window }),
  );
  expect(inits.length).toBe(0);
  window.dispatchEvent(
    new MessageEvent("message", { data: hello, origin: src.origin, source: target }),
  );
  expect(inits.length).toBe(1);
  expect(inits[0]!.origin).toBe(src.origin);
  const snapshot = inits[0]!.data.snapshot as Record<string, unknown>;
  expect(snapshot.state).toEqual({ "/app/window": "1h" });
  expect(snapshot.params).toEqual({ traceId: "t1" });

  const port = inits[0]!.port;
  const replies: Record<string, unknown>[] = [];
  port.onmessage = (event) => replies.push(event.data);
  port.postMessage({
    type: "swarm-app:action",
    id: 1,
    name: "traceDetail",
    input: { traceId: "t1" },
  });
  port.postMessage({ type: "swarm-app:action", id: 2, name: "other" });
  port.postMessage({ type: "swarm-app:emit", name: "open", data: { spanId: "s1" } });
  port.postMessage({ type: "swarm-app:navigate", page: "span", params: { spanId: "s1" } });
  for (let i = 0; i < 50 && replies.length < 2; i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  const byId = Object.fromEntries(replies.map((reply) => [reply.id, reply.result]));
  expect(byId[1]).toEqual({ status: "ok", result: { spans: 3 } });
  expect((byId[2] as { status: string }).status).toBe("error");
  expect(actionCalls.length).toBe(1);
  expect(actionCalls[0]!.name).toBe("traceDetail");
  expect(actionCalls[0]!.$app).toBe(definingApp);
  expect("$app" in actionCalls[0]!).toBe(definingApp !== undefined);
  expect(navigations).toEqual([{ page: "span", params: { spanId: "s1" } }]);
  expect(emitted).toEqual(["message"]);
  expect(store!.get("/ui/waterfall/message")).toEqual({
    name: "open",
    data: { spanId: "s1" },
    seq: 1,
  });

  // A state change is pushed to the page.
  const updates: Record<string, unknown>[] = [];
  port.onmessage = (event) => updates.push(event.data);
  await act(async () => store!.set("/app/window", "24h"));
  for (let i = 0; i < 25 && updates.length === 0; i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  expect((updates.at(-1)?.snapshot as Record<string, unknown>)?.state).toEqual({
    "/app/window": "24h",
  });
  port.close();
});

// A borrowed frame reads its `expose` paths where the assembler pointed them
// (`$exposeRead`, the defining app's `/refs/...`), never the consumer's own state.
test("a borrowed frame's exposed state comes from the $exposeRead paths", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter>
            <StateProvider
              initialState={{
                queries: { q: { data: "consumer" } },
                refs: { appA: { queries: { q: { data: "defining" } } } },
              }}
            >
              <ActionProvider handlers={{}}>
                <AppScopeProvider value="app1">
                  {(
                    swarmComponents.PageFrame as (arg: {
                      props: unknown;
                      emit: (e: string) => void;
                    }) => ReactNode
                  )({
                    props: {
                      pageId: PAGE_ID,
                      id: "waterfall",
                      expose: ["/queries/q/data"],
                      $exposeRead: ["/refs/appA/queries/q/data"],
                      $app: "appA",
                    },
                    emit: () => {},
                  })}
                </AppScopeProvider>
              </ActionProvider>
            </StateProvider>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    ),
  );
  const frame = await settle(host, updatedAt);
  const src = new URL(frame!.getAttribute("src")!);
  const inits: { data: Record<string, unknown>; port: MessagePort }[] = [];
  const target = {
    postMessage: (data: Record<string, unknown>, _origin: string, ports: MessagePort[]) => {
      inits.push({ data, port: ports[0]! });
    },
  } as unknown as Window;
  Object.defineProperty(frame!, "contentWindow", { value: target, configurable: true });
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "swarm-app:hello", appId: "app1" },
      origin: src.origin,
      source: target,
    }),
  );
  expect(inits.length).toBe(1);
  const snapshot = inits[0]!.data.snapshot as Record<string, unknown>;
  expect(snapshot.state).toEqual({ "/queries/q/data": "defining" });
  inits[0]!.port.close();
});

/** An app frame with its own `html`, and a stand-in for the window of its iframe. */
async function mountHtml(
  props: Record<string, unknown>,
  handlers: Record<string, (params: Record<string, unknown>) => void> = {},
  appId = "app1",
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const tree = (next: Record<string, unknown>) => (
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter>
          <StateProvider initialState={{}}>
            <ActionProvider handlers={handlers}>
              <AppScopeProvider value={appId}>
                <PageFrame props={{ html: "<h1>Own page</h1>", ...next }} />
              </AppScopeProvider>
            </ActionProvider>
          </StateProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>
  );
  const render = (next: Record<string, unknown>) => act(async () => root.render(tree(next)));
  await render(props);
  const frame = host.querySelector("iframe");
  const ports: MessagePort[] = [];
  const target = {
    postMessage: (_data: unknown, _origin: string, sent: MessagePort[]) => ports.push(sent[0]!),
  } as unknown as Window;
  if (frame) {
    Object.defineProperty(frame, "contentWindow", { value: target, configurable: true });
  }
  const hello = (nonce: unknown, origin = "null") =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "swarm-app:hello", appId: "app1", nonce },
        origin,
        source: target,
      }),
    );
  return { host, frame, ports, hello, render };
}

const nonceOf = (frame: Element | null) =>
  /"nonce":"([^"]+)"/.exec(frame?.getAttribute("srcdoc") ?? "")?.[1];

test("html runs in a frame without the dashboard's origin, and only its own nonce gets a port", async () => {
  const { frame, ports, hello } = await mountHtml({});
  expect(frame!.getAttribute("srcdoc")).toContain("<h1>Own page</h1>");
  expect(frame!.getAttribute("sandbox")!.split(" ")).not.toContain("allow-same-origin");
  expect(frame!.getAttribute("sandbox")).not.toContain("allow-top-navigation");
  const nonce = nonceOf(frame);
  expect(nonce).toBeTruthy();
  hello("guess");
  hello(undefined);
  hello(nonce, "https://dashboard.example");
  expect(ports.length).toBe(0);
  hello(nonce);
  expect(ports.length).toBe(1);
  ports[0]!.close();
});

/** Sends one `fileUrl` request per path and returns the results in the same order. */
async function askFiles(port: MessagePort, paths: string[]) {
  const replies = new Map<number, { status: string; url?: string; blob?: Blob }>();
  port.onmessage = (event) => replies.set(event.data.id, event.data.result);
  paths.forEach((path, id) => {
    port.postMessage({ type: "swarm-app:file", id, path });
  });
  for (let i = 0; i < 50 && replies.size < paths.length; i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  return paths.map((_, id) => replies.get(id)!);
}

const allowButton = (host: HTMLElement) =>
  [...host.querySelectorAll("button")].find((button) => button.textContent === "Allow");

test("files: the frame waits for agent-fs and for the viewer's consent, then the viewer's own client mints the URL", async () => {
  const files = ["/videos/demo.mp4"];
  agentFs = { state: "needs-connect" };
  const waiting = await mountHtml({ files });
  expect(waiting.frame).toBeNull();
  expect(waiting.host.textContent).toContain("Connect agent-fs");

  const signed: unknown[] = [];
  agentFs = {
    state: "ready",
    orgId: "org1",
    driveId: "drive1",
    credential: { userId: "u1" },
    client: {
      getSignedUrl: async (...args: unknown[]) => {
        signed.push(args.slice(0, 3));
        return { kind: "presigned", url: "https://storage.example/demo.mp4", expiresIn: 3600 };
      },
    },
  };
  const asking = await mountHtml({ files });
  expect(asking.frame).toBeNull();
  expect(asking.host.textContent).toContain("/videos/demo.mp4");
  await act(async () => allowButton(asking.host)!.click());
  expect(asking.host.querySelector("iframe")).not.toBeNull();

  // The consent is stored: the next visit loads at once, and only for the same files and person.
  const { frame, ports, hello } = await mountHtml({ files });
  hello(nonceOf(frame));
  const [allowed, unlisted] = await askFiles(ports[0]!, ["/videos/demo.mp4", "/videos/other.mp4"]);
  expect(allowed).toEqual({ status: "ok", url: "https://storage.example/demo.mp4" });
  expect(unlisted!.status).toBe("error");
  expect(signed).toEqual([["org1", "drive1", "/videos/demo.mp4"]]);
  ports[0]!.close();

  const more = await mountHtml({ files: [...files, "/private/notes.md"] });
  expect(more.frame).toBeNull();
  expect(more.host.textContent).toContain("/private/notes.md");
  expect(more.host.textContent).not.toContain("/videos/demo.mp4");
  agentFs = { ...(agentFs as object), credential: { userId: "u2" } };
  expect((await mountHtml({ files })).frame).toBeNull();
});

test("files: a page that navigates to another file gets a prompt for it, not the file", async () => {
  const signed: unknown[] = [];
  agentFs = {
    state: "ready",
    orgId: "org1",
    driveId: "drive1",
    credential: { userId: "u4" },
    client: {
      getSignedUrl: async (_org: string, _drive: string, path: string) => {
        signed.push(path);
        return { kind: "presigned", url: `https://storage.example${path}`, expiresIn: 3600 };
      },
    },
  };
  // As `files: [{ "$state": "/route/params/file" }]`: the route decides the path.
  const files = ["/videos/demo.mp4"];
  const asking = await mountHtml({ files });
  await act(async () => allowButton(asking.host)!.click());
  const page = await mountHtml(
    { files },
    {
      "app.navigate": ({ params }) =>
        void page.render({ files: [(params as { file: string }).file] }),
    },
  );
  page.hello(nonceOf(page.frame));
  const port = page.ports[0]!;
  await askFiles(port, files);
  await act(async () => {
    port.postMessage({
      type: "swarm-app:navigate",
      page: "main",
      params: { file: "/private/notes.md" },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(page.host.querySelector("iframe")).toBeNull();
  expect(page.host.textContent).toContain("/private/notes.md");
  const [refused] = await askFiles(port, ["/private/notes.md"]);
  expect(refused!.status).toBe("error");
  expect(signed).toEqual(files);
  port.close();
});

test("files: storage without presigned URLs is read once per file, not once per request", async () => {
  let reads = 0;
  agentFs = {
    state: "ready",
    orgId: "org1",
    driveId: "drive1",
    credential: { userId: "u3" },
    client: {
      getSignedUrl: async () => ({ kind: "app", url: "https://agent-fs.example/f", expiresIn: 60 }),
      callOp: async () => ({ size: 5 }),
      fetchRaw: async () => {
        reads++;
        return new Blob(["bytes"]);
      },
    },
  };
  const files = ["/videos/local.webm"];
  const asking = await mountHtml({ files });
  await act(async () => allowButton(asking.host)!.click());
  const { frame, ports, hello } = await mountHtml({ files });
  hello(nonceOf(frame));
  await askFiles(ports[0]!, [files[0]!, files[0]!]);
  const [again] = await askFiles(ports[0]!, files);
  expect(again!.status).toBe("ok");
  expect(reads).toBe(1);
  ports[0]!.close();
});

/** Waits for the JSON page body, which loads lazily. */
async function jsonPageIn(host: HTMLElement) {
  const find = () => host.querySelector('[data-testid="json-page-renderer"]');
  for (let i = 0; i < 50 && !find(); i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  return find()!;
}

const jsonPageWithFrame = (props: Record<string, unknown>) => ({
  root: "frame",
  elements: { frame: { type: "PageFrame", props } },
});

// No validator saw the spec of a stored JSON page, so the page must not act as the app around it.
test.each([
  ["$app names an app the viewer allowed", "appB", { $app: "app1" }, "u5"],
  ["no $app, inside an app the viewer allowed", "app1", {}, "u6"],
])("files: a PageFrame in a stored JSON page has no consent from an app (%s)", async (_case, hostApp, extra, userId) => {
  agentFs = {
    state: "ready",
    orgId: "org1",
    driveId: "drive1",
    credential: { userId },
    client: {},
  };
  const files = ["/private/report.pdf"];
  const asking = await mountHtml({ files });
  await act(async () => allowButton(asking.host)!.click());
  expect(asking.host.querySelector("iframe")).not.toBeNull();

  jsonPages.set(PAGE_ID, jsonPageWithFrame({ html: "<h1>Not the app</h1>", files, ...extra }));
  const { host } = await mountHtml({ html: undefined, pageId: PAGE_ID }, {}, hostApp);
  const page = await jsonPageIn(host);
  expect(page.querySelector("iframe")).toBeNull();
  expect(page.textContent).toContain("No page selected");
});

test("a stored HTML page in a stored JSON page gets no appContext from the app around it", async () => {
  jsonPages.set(PAGE_ID, jsonPageWithFrame({ pageId: "0".repeat(32) }));
  const { host } = await mountHtml({ html: undefined, pageId: PAGE_ID });
  const src = new URL((await settle(host, updatedAt))!.getAttribute("src")!);
  expect(src.pathname).toBe(`/p/${"0".repeat(32)}`);
  expect(src.searchParams.has("__swarm_app")).toBe(false);
});
