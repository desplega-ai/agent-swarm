import { afterEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");

mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/components/ui/button", () => require("./button"));
mock.module("@/components/ui/input", () => require("./input"));
mock.module("@/components/ui/separator", () => require("./separator"));
mock.module("@/components/ui/sheet", () => require("./sheet"));
mock.module("@/components/ui/skeleton", () => require("./skeleton"));
mock.module("@/components/ui/tooltip", () => require("./tooltip"));
// The narrow layout: under 768px the sidebar renders as a sheet.
mock.module("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));

const { Sidebar, SidebarProvider, SidebarTrigger } = await import("./sidebar");

let root: ReturnType<typeof createRoot> | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

async function render() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <SidebarProvider>
        <Sidebar>nav</Sidebar>
        <SidebarTrigger />
      </SidebarProvider>,
    ),
  );
}

const ctrlB = () =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
  });
const panel = () => document.querySelector('[data-slot="sidebar"][data-mobile="true"]');
const backdrop = () => document.querySelector('[data-slot="sheet-overlay"]');

test("Ctrl+B opens the narrow-layout sheet with no slide and no backdrop fade", async () => {
  // Regression: the keyboard toggle only reached the desktop rail, so at
  // 740px Ctrl+B still slid the sheet in for 280ms.
  await render();
  await ctrlB();
  expect(panel()?.getAttribute("data-sheet-instant")).toBe("true");
  expect(backdrop()?.getAttribute("data-sheet-instant")).toBe("true");
});

test("a tap on the trigger still slides the sheet, even after a keyboard toggle", async () => {
  await render();
  await ctrlB();
  await ctrlB();
  const trigger = document.querySelector<HTMLButtonElement>('[data-sidebar="trigger"]');
  await act(async () => trigger?.click());
  expect(panel()).not.toBeNull();
  expect(panel()?.hasAttribute("data-sheet-instant")).toBe(false);
  expect(backdrop()?.hasAttribute("data-sheet-instant")).toBe(false);
});
