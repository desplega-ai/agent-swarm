import { afterEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");

mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/components/ui/button", () => require("./button"));

const { Dialog, DialogContent, DialogTitle } = await import("./dialog");
const { Sheet, SheetContent, SheetTitle } = await import("./sheet");

let root: ReturnType<typeof createRoot> | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

async function render(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(node));
}

function classesOf(slot: string): string[] {
  const el = document.querySelector(`[data-slot="${slot}"]`);
  if (!el) throw new Error(`no ${slot}`);
  return el.className.split(/\s+/);
}

const animationClasses = (classes: string[]) => classes.filter((c) => /(^|:)animate-/.test(c));

test("an instant dialog ships no animation class on the panel or the backdrop", async () => {
  // Regression: `animate-none` next to `animate-out` survived tailwind-merge,
  // and `animate-out` won, so Cmd+K still ran a 150ms exit.
  await render(
    <Dialog open>
      <DialogContent instant>
        <DialogTitle>Palette</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  expect(animationClasses(classesOf("dialog-content"))).toEqual([]);
  expect(animationClasses(classesOf("dialog-overlay"))).toEqual([]);
});

test("a default dialog keeps its enter and exit on both elements", async () => {
  await render(
    <Dialog open>
      <DialogContent>
        <DialogTitle>Settings</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  for (const slot of ["dialog-content", "dialog-overlay"]) {
    expect(animationClasses(classesOf(slot))).toEqual([
      "data-[state=open]:animate-in",
      "data-[state=closed]:animate-out",
    ]);
  }
});

test("a sheet fades under reduced motion, where its slide is zeroed", async () => {
  await render(
    <Sheet open>
      <SheetContent>
        <SheetTitle>Sheet</SheetTitle>
      </SheetContent>
    </Sheet>,
  );
  const classes = classesOf("sheet-content");
  expect(classes).toContain("motion-reduce:fade-in-0");
  expect(classes).toContain("motion-reduce:fade-out-0");
});
