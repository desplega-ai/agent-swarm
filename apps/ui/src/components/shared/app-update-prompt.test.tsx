import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

// Bun does not read the app tsconfig's `@/` alias.
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/app-version", () => require("../../lib/app-version"));
mock.module("@/lib/deployment-config", () => require("../../lib/deployment-config"));
mock.module("@/components/ui/button", () => require("../ui/button"));
mock.module("@/components/ui/card", () => require("../ui/card"));

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// React DOM and Sonner must detect the browser after the DOM exists.
const { createRoot } = await import("react-dom/client");
const { Toaster, toast } = await import("sonner");
const { AppUpdateWatcher, reportStaleChunk } = await import("./app-update-prompt");

const realFetch = globalThis.fetch;
let versionFetches = 0;
let toasterRoot: ReturnType<typeof createRoot> | undefined;

const promptShown = () => document.body.textContent?.includes("New version available") ?? false;

async function renderWatcher(enabled: boolean) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<AppUpdateWatcher enabled={enabled} />));
  return root;
}

beforeAll(async () => {
  // The watcher only polls when index.html carries a build id, as production builds do.
  const meta = document.createElement("meta");
  meta.name = "app-build-id";
  meta.content = "build-running";
  document.head.appendChild(meta);
  globalThis.fetch = (async () => {
    versionFetches += 1;
    return new Response(JSON.stringify({ buildId: "build-deployed" }));
  }) as unknown as typeof fetch;
  const toasterHost = document.createElement("div");
  document.body.appendChild(toasterHost);
  toasterRoot = createRoot(toasterHost);
  await act(async () => toasterRoot?.render(<Toaster />));
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await act(async () => toasterRoot?.unmount());
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  await GlobalRegistrator.unregister();
});

beforeEach(async () => {
  versionFetches = 0;
  await act(async () => toast.dismiss());
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
});

// Order matters: the enabled case runs last because a check starts a 30 s throttle window.
describe("app update prompt gate", () => {
  test("a build without the flag never polls version.json or shows the toast", async () => {
    const root = await renderWatcher(false);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("vite:preloadError"));
    });
    expect(versionFetches).toBe(0);
    expect(promptShown()).toBe(false);
    await act(async () => root.unmount());
  });

  test("a stale chunk shows no toast without the flag", async () => {
    await act(async () => reportStaleChunk(false));
    expect(versionFetches).toBe(0);
    expect(promptShown()).toBe(false);
  });

  test("the hosted build polls on focus and offers a reload for a newer deploy", async () => {
    const root = await renderWatcher(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(versionFetches).toBe(1);
    expect(promptShown()).toBe(true);
    await act(async () => root.unmount());
  });
});
