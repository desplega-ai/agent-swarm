import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

// AppSurface pulls in most of the `@/` tree and bun does not resolve vite's
// `@/` alias: map every `@/<path>` under src/ to its file (as table-phone-card.test.tsx does).
const SRC = join(import.meta.dir, "../..");
for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(SRC)) {
  if (/\.test\.tsx?$/.test(file)) continue;
  const specifier = `@/${file.replace(/\.tsx?$/, "").replace(/\/index$/, "")}`;
  mock.module(specifier, async () => await import(join(SRC, file)));
}

// The SessionThread case needs a server new enough for sessions; nothing else here gates.
mock.module("@/api/hooks/use-feature-gate", () => ({
  useFeatureGate: () => ({ supported: true, requiredVersion: "0.0.0", currentVersion: "9.9.9" }),
}));

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const realFetch = globalThis.fetch;
// Queries never settle: the surface renders its loading state, no network.
globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { ConfigContext } = await import("@/hooks/use-config");
const { CurrentUserProvider } = await import("@/contexts/current-user-context");
const { AppSurface } = await import("./app-surface");
const { shellNavItems } = await import("./app-shell");

const config = { apiUrl: "http://swarm.test", apiKey: "test" };
const configValue = { config, activeConnection: null, connections: [] } as never;

const roots: { unmount(): void }[] = [];

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await GlobalRegistrator.unregister();
});

async function mountApp(
  definition: Record<string, unknown>,
  { mode, pageName }: { mode?: "default" | "full" | "chromeless"; pageName?: string } = {},
) {
  const app = {
    id: "app-1",
    name: "Factory",
    description: "Test app",
    definition,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ConfigContext.Provider value={configValue}>
          <CurrentUserProvider>
            <MemoryRouter>
              <TooltipProvider>
                <AppSurface app={app as never} mode={mode} pageName={pageName} />
              </TooltipProvider>
            </MemoryRouter>
          </CurrentUserProvider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    ),
  );
  return host;
}

test("layout: sidebar gives page components the app scope (a SessionThread can chat)", async () => {
  const definition = {
    layout: "sidebar",
    defaultPage: "chat",
    pages: {
      chat: {
        title: "Chat",
        root: "thread",
        elements: { thread: { type: "SessionThread", props: { id: "chat", sessionKey: "main" } } },
      },
      other: { title: "Other", root: "t", elements: { t: { type: "Text", props: { text: "x" } } } },
    },
  };
  const host = await mountApp(definition);
  expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
  const thread = host.querySelector('[data-testid="json-render-session-thread"]');
  expect(thread).not.toBeNull();
  expect(thread?.textContent).not.toContain("This chat only works on an app page.");
});

test("shellNavItems lists the default page first, then definition order", () => {
  const page = (title: string, extra: Record<string, unknown> = {}) =>
    ({ title, root: "root", elements: {}, ...extra }) as never;
  const pages = {
    skills: page("Skills"),
    efforts: page("Efforts"),
    overview: page("Overview"),
    detail: page("Detail", { params: { id: { kind: "string", required: true } } }),
    workflows: page("Workflows"),
  };
  const href = (name: string) => `/p/${name}`;
  expect(shellNavItems(pages, href, "overview").map((item) => item.name)).toEqual([
    "overview",
    "skills",
    "efforts",
    "workflows",
  ]);
  // Without a default page the order is the definition order.
  expect(shellNavItems(pages, href).map((item) => item.name)).toEqual([
    "skills",
    "efforts",
    "overview",
    "workflows",
  ]);
});

test("layout: sidebar names the app, pins the page's sidebarFooter, keeps a nav item lit on a detail page", async () => {
  const text = (content: string) => ({ type: "Text", props: { content } });
  const definition = {
    layout: "sidebar",
    defaultPage: "home",
    pages: {
      home: {
        title: "Home",
        root: "t",
        sidebarFooter: "foot",
        elements: { t: text("home body"), foot: text("Footer text") },
      },
      detail: { title: "Detail", nav: false, root: "t", elements: { t: text("detail body") } },
    },
  };
  const home = await mountApp(definition);
  const sidebar = home.querySelector('[data-testid="app-shell-sidebar"]');
  expect(sidebar?.querySelector('[data-testid="app-shell-app"]')?.textContent).toContain("Factory");
  expect(sidebar?.querySelector('[data-testid="app-shell-sidebar-footer"]')?.textContent).toContain(
    "Footer text",
  );

  const detail = await mountApp(definition, { pageName: "detail" });
  // The detail page is not listed, so the default page stays highlighted...
  expect(detail.querySelector('[data-testid="app-shell-sidebar"] a.bg-accent')?.textContent).toBe(
    "Home",
  );
  // ...and the header shows "Home › Detail" crumbs instead of a second "Detail" title.
  const header = detail.querySelector('[data-testid="app-shell-header"]');
  expect(header?.querySelector('[data-testid="app-page-crumbs"]')?.textContent).toContain("Detail");
  expect(header?.querySelector("h2")).toBeNull();
});
