import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";

// AppSurface pulls in most of the `@/` tree and bun does not resolve vite's
// `@/` alias: map every `@/<path>` under src/ to its file (as app-shell.test.tsx does).
const SRC = join(import.meta.dir, "../..");
for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(SRC)) {
  if (/\.test\.tsx?$/.test(file)) continue;
  const specifier = `@/${file.replace(/\.tsx?$/, "").replace(/\/index$/, "")}`;
  mock.module(specifier, async () => await import(join(SRC, file)));
}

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

const configValue = {
  config: { apiUrl: "http://swarm.test", apiKey: "test" },
  activeConnection: null,
  connections: [],
} as never;

const roots: { unmount(): void }[] = [];
let changePage: (page: string) => void = () => {};

function PageSwitcher({ app, pageName }: { app: never; pageName?: string }) {
  const [current, setCurrent] = useState(pageName);
  changePage = setCurrent;
  return <AppSurface app={app} pageName={current} />;
}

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

// The dashboard store outlives a mount, so every test uses its own app id.
async function mountApp(id: string, definition: Record<string, unknown>, pageName?: string) {
  const app = {
    id,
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
                <PageSwitcher app={app as never} pageName={pageName} />
              </TooltipProvider>
            </MemoryRouter>
          </CurrentUserProvider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    ),
  );
  return host;
}

const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
async function type(input: HTMLInputElement, text: string) {
  await act(async () => {
    input.focus();
    valueSetter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const inputs = (host: HTMLElement) => [...host.querySelectorAll("input")];
const values = (host: HTMLElement) => inputs(host).map((input) => input.value);

const draftPage = (draft: string) => ({
  state: { draft },
  root: "i",
  elements: { i: { type: "Input", props: { id: "draft", value: { $bindState: "/local/draft" } } } },
});

test("pages that declare the same state name keep their own values across navigation and remount", async () => {
  const definition = {
    models: {},
    defaultPage: "first",
    pages: { first: draftPage("First page"), second: draftPage("Second page") },
  };
  const host = await mountApp("scope-draft", definition, "first");
  expect(values(host)).toEqual(["First page"]);

  await act(async () => changePage("second"));
  expect(values(host)).toEqual(["Second page"]);
  await type(inputs(host)[0]!, "Edited second");

  await act(async () => changePage("first"));
  expect(values(host)).toEqual(["First page"]);
  await act(async () => changePage("second"));
  expect(values(host)).toEqual(["Edited second"]);

  // Warm remount: the per-page slot outlives the surface.
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  const again = await mountApp("scope-draft", definition, "second");
  expect(values(again)).toEqual(["Edited second"]);
  await act(async () => changePage("first"));
  expect(values(again)).toEqual(["First page"]);
});
