import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import { act } from "react";

// The workflow page and the pool list page render for real, so removing either page's poll
// opt-in fails its own test. Every `@/` specifier maps to its real file (bun does not resolve
// vite's alias); the stubs below spread over it.
/** What the server holds now; a test edits it between polls. */
const server = { consecutiveFailures: 0 };
const reads: string[] = [];
const served: Record<string, (...args: string[]) => Promise<unknown>> = {
  // Not found keeps the page render to one line: the poll is what is under test.
  fetchWorkflow: async (id) => {
    reads.push(`workflow:${id}`);
    return null;
  },
  // No pools keeps the list page on its empty state.
  fetchRuntimePools: async () => {
    reads.push("pools");
    return [];
  },
  fetchRuntimePool: async (id) => {
    reads.push(`pool:${id}`);
    return { id, consecutiveFailures: server.consecutiveFailures };
  },
};
// Every other read the pages make stays pending, so it neither renders nor errors.
const api = new Proxy(served, {
  get: (target, name: string) => target[name] ?? (() => new Promise(() => {})),
});
const STUBS: Record<string, Record<string, unknown>> = {
  "@/api/client": { api },
  // The auto-reload toggle reads the server's config context.
  "@/hooks/use-local-toggle": { useLocalToggle: () => [false, () => {}] },
  "@/lib/runtime-pools": { useRuntimePoolsGate: () => ({ open: true, loading: false }) },
};
const SRC = join(import.meta.dir, "../..");
for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(SRC)) {
  if (/\.test\.tsx?$/.test(file)) continue;
  const specifier = `@/${file.replace(/\.tsx?$/, "").replace(/\/index$/, "")}`;
  mock.module(specifier, async () => ({
    ...(await import(join(SRC, file))),
    ...STUBS[specifier],
  }));
}
const realClient = await import("../client");
mock.module("../client", () => ({ ...realClient, api }));
mock.module("sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Route, Routes } = await import("react-router-dom");
const { environmentManager, QueryClient, QueryClientProvider } = await import(
  "@tanstack/react-query"
);
// query-core decides "server, no timers" when it is first imported; another test file in the
// same process may have imported it before any DOM existed.
const wasServer = environmentManager.isServer();
environmentManager.setIsServer(() => false);

const { LIVE_POLL_MS } = await import("./live-poll");
const { useWorkflow } = await import("./use-workflows");
const { useRuntimePool } = await import("./use-runtime-pools");
const { default: WorkflowDetailPage } = await import("../../pages/workflows/[id]/page");
const { default: RuntimePoolsPage } = await import("../../pages/settings/runtime-pools-page");

afterAll(() => {
  environmentManager.setIsServer(() => wasServer);
  GlobalRegistrator.unregister();
});

/** Runs `ms` of fake time, then lets the fetches and React Query's batched renders land. */
async function elapse(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      for (let j = 0; j < 10; j++) await Promise.resolve();
      jest.advanceTimersByTime(0);
    });
  }
}

let unmount = async () => {};
afterEach(async () => {
  await unmount();
  reads.length = 0;
  jest.useRealTimers();
});

/** Mounts `ui` at `path` with the production query defaults: no app-wide poll. */
async function mount(ui: ReactNode, path = "/", pattern = "/") {
  jest.useFakeTimers();
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 2000, retry: false } },
  });
  const root = createRoot(document.createElement("div"));
  unmount = async () => {
    await act(async () => root.unmount());
    client.clear();
  };
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={pattern} element={ui} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await elapse(0);
}

const count = (read: string) => reads.filter((r) => r === read).length;

test("the workflow page refetches its workflow within one poll", async () => {
  await mount(<WorkflowDetailPage />, "/workflows/wf", "/workflows/:id");
  expect(count("workflow:wf")).toBe(1);
  await elapse(LIVE_POLL_MS);
  expect(count("workflow:wf")).toBe(2);
});

test("the pool list page refetches pool health within one poll", async () => {
  await mount(<RuntimePoolsPage />);
  expect(count("pools")).toBe(1);
  await elapse(LIVE_POLL_MS);
  expect(count("pools")).toBe(2);
});

test("the pool detail view picks up a health change within one poll; name readers stay unpolled", async () => {
  const seen: Record<string, unknown> = {};
  function Views() {
    seen.detail = useRuntimePool("p1").data?.consecutiveFailures;
    // A breadcrumb or favorite: the name of another workflow, read once.
    useWorkflow("named");
    return null;
  }
  server.consecutiveFailures = 0;
  await mount(<Views />);
  expect(seen).toEqual({ detail: 0 });

  server.consecutiveFailures = 3;
  await elapse(LIVE_POLL_MS);
  expect(seen).toEqual({ detail: 3 });
  expect(count("workflow:named")).toBe(1);
});
