import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import { act } from "react";
import type { ScheduledTask } from "@/api/types";

// The Create and Edit schedule dialogs render for real. Every `@/` specifier maps to its
// real file (bun does not resolve vite's alias); the stubs below spread over it.
// Every API read stays pending, so the dialogs render with no catalog data.
const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
const api = new Proxy({}, { get: () => () => new Promise(() => {}) });
const STUBS: Record<string, Record<string, unknown>> = {
  "@/api/client": { api },
  "@/contexts/current-user-context": { useCurrentUser: () => ({ userId: "u1" }) },
  "@/components/sessions-v2/use-my-groups": {
    useMyGroups: () => ({ targets: [], writeBlock: null }),
  },
  // Its close button stands in for Escape, the X and an outside click.
  "@/components/ui/dialog": {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children: ReactNode;
    }) =>
      open ? (
        <div role="dialog">
          {children}
          <button type="button" onClick={() => onOpenChange(false)}>
            Dismiss
          </button>
        </div>
      ) : null,
    DialogContent: Box,
    DialogDescription: Box,
    DialogFooter: Box,
    DialogHeader: Box,
    DialogTitle: Box,
  },
  // The Radix select does not open in happy-dom: a button picks None.
  "@/components/schedules/model-pick-select": {
    ModelPickSelect: ({ onChange }: { onChange: (pick: Record<string, string>) => void }) => (
      <button type="button" onClick={() => onChange({ profile: "", modelGroup: "" })}>
        Pick none
      </button>
    ),
  },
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

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { ScheduleDialog } = await import("./schedule-dialog");
const { EditScheduleDialog } = await import("../../pages/schedules/[id]/page");
const { ManagedNotice } = await import("../shared/managed-notice");
const { TooltipProvider } = await import("../ui/tooltip");
const { ManagedAssetError } = await import("../../api/client");
const { MemoryRouter } = await import("react-router-dom");

afterAll(() => GlobalRegistrator.unregister());

let unmount = async () => {};
afterEach(async () => {
  await unmount();
  unmount = async () => {};
});

/** Types `value` into the input labelled `label`, as React sees a user edit. */
async function typeInto(container: HTMLElement, label: string, value: string) {
  const target = [...container.querySelectorAll("label")].find((l) => l.textContent === label);
  const input = container.querySelector(`#${CSS.escape(target?.htmlFor ?? "")}`);
  if (!(input instanceof HTMLInputElement)) throw new Error(`no input labelled ${label}`);
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Mounts a dialog whose save resolves only when the test calls `release`. */
async function mountDelayedSave(
  render: (
    onOpenChange: (open: boolean) => void,
    onSubmit: (data?: Record<string, unknown>) => Promise<void>,
  ) => ReactNode,
) {
  const openChanges: boolean[] = [];
  const submitted: unknown[] = [];
  let release = () => {};
  const saved = new Promise<void>((resolve) => {
    release = resolve;
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          {render(
            (open) => openChanges.push(open),
            (data) => {
              submitted.push(data);
              return saved;
            },
          )}
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  return {
    container,
    openChanges,
    submitted,
    button,
    release: async () => act(async () => release()),
  };
}

/** Sends the save, tries every way out while it is in flight, then lets it land. */
async function expectSaveHoldsDialog(dialog: Awaited<ReturnType<typeof mountDelayedSave>>) {
  const form = dialog.container.querySelector("form");
  await act(async () => {
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(dialog.container.querySelector("fieldset")?.disabled).toBe(true);
  // Radix triggers (Model tier, Agent, Model) still open in a disabled fieldset.
  expect(dialog.container.querySelector("fieldset")?.hasAttribute("inert")).toBe(true);
  await act(async () => dialog.button("Cancel")?.click());
  await act(async () => dialog.button("Dismiss")?.click());
  // Closing now would let the reopened dialog's next draft take this save's completion.
  expect(dialog.openChanges).toEqual([]);
  await dialog.release();
  expect(dialog.container.querySelector("fieldset")?.disabled).toBe(false);
  expect(dialog.container.querySelector("fieldset")?.hasAttribute("inert")).toBe(false);
}

test("Create holds the dialog open until a delayed save lands", async () => {
  const dialog = await mountDelayedSave((onOpenChange, onSubmit) => (
    <ScheduleDialog open onOpenChange={onOpenChange} onSubmit={onSubmit} />
  ));
  await expectSaveHoldsDialog(dialog);
  expect(dialog.openChanges).toEqual([false]);
});

test("Edit holds the dialog open until a delayed save lands", async () => {
  const schedule = {
    id: "s1",
    key: "shared/s1/",
    name: "Nightly",
    targetType: "agent-task",
    taskTemplate: "Run the report",
    cronExpression: "0 2 * * *",
    tags: [],
    priority: 50,
    enabled: true,
    timezone: "UTC",
    createdAt: "2026-12-01T00:00:00Z",
    lastUpdatedAt: "2026-12-01T00:00:00Z",
  } as unknown as ScheduledTask;
  const dialog = await mountDelayedSave((onOpenChange, onSubmit) => (
    <EditScheduleDialog
      schedule={schedule}
      agents={[]}
      open
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
    />
  ));
  // A save sends only changed fields, and a form without a change closes with no request.
  await typeInto(dialog.container, "Cron expression *", "0 3 * * *");
  // The page's own onSubmit closes Edit after the save; the dialog never closes itself.
  await expectSaveHoldsDialog(dialog);
  expect(dialog.openChanges).toEqual([]);
  expect(dialog.submitted).toEqual([{ cronExpression: "0 3 * * *", intervalMs: null }]);
});

test("Edit without a change closes with no request", async () => {
  const schedule = {
    id: "s3",
    key: "shared/s3/",
    name: "Hourly",
    targetType: "agent-task",
    taskTemplate: "Check the queue",
    cronExpression: "0 * * * *",
    tags: [],
    priority: 50,
    enabled: true,
    timezone: "UTC",
    createdAt: "2026-12-01T00:00:00Z",
    lastUpdatedAt: "2026-12-01T00:00:00Z",
  } as unknown as ScheduledTask;
  const dialog = await mountDelayedSave((onOpenChange, onSubmit) => (
    <EditScheduleDialog
      schedule={schedule}
      agents={[]}
      open
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
    />
  ));
  await act(async () => {
    dialog.container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(dialog.submitted).toEqual([]);
  expect(dialog.openChanges).toEqual([false]);
});

for (const [field, saved] of [
  ["profile", "fast-claude"],
  ["modelGroup", "cheap"],
] as const) {
  test(`Edit sends an explicit null when the user clears a saved ${field}`, async () => {
    const schedule = {
      id: `s-${field}`,
      key: `shared/s-${field}/`,
      name: "Nightly",
      targetType: "agent-task",
      taskTemplate: "Run the report",
      cronExpression: "0 2 * * *",
      tags: [],
      priority: 50,
      enabled: true,
      timezone: "UTC",
      [field]: saved,
      createdAt: "2026-12-01T00:00:00Z",
      lastUpdatedAt: "2026-12-01T00:00:00Z",
    } as unknown as ScheduledTask;
    const dialog = await mountDelayedSave((onOpenChange, onSubmit) => (
      <EditScheduleDialog
        schedule={schedule}
        agents={[]}
        open
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    ));
    await act(async () => dialog.button("Pick none")?.click());
    await act(async () => {
      dialog.container
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await dialog.release();
    // The clear travels: the dialog does not close with no request.
    expect(dialog.submitted).toEqual([{ [field]: null }]);
    expect(dialog.openChanges).toEqual([]);
  });
}

test("Edit of a managed schedule sends only the changed operator field", async () => {
  const schedule = {
    id: "s2",
    key: "shared/s2/",
    name: "digest-daily",
    targetType: "script",
    scriptName: "digest-collect",
    scriptArgs: { hours: 24 },
    cronExpression: "0 2 * * *",
    tags: [],
    priority: 50,
    enabled: true,
    timezone: "UTC",
    managedBy: { extensionId: "e1", extensionName: "digest", state: "managed" },
    createdAt: "2026-12-01T00:00:00Z",
    lastUpdatedAt: "2026-12-01T00:00:00Z",
  } as unknown as ScheduledTask;
  const dialog = await mountDelayedSave((onOpenChange, onSubmit) => (
    <EditScheduleDialog
      schedule={schedule}
      agents={[]}
      open
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
    />
  ));
  const field = (label: string) => {
    const target = [...dialog.container.querySelectorAll("label")].find(
      (l) => l.textContent === label,
    );
    return dialog.container.querySelector(`#${CSS.escape(target?.htmlFor ?? "")}`) as
      | HTMLInputElement
      | HTMLTextAreaElement;
  };
  // The package fields show read-only: name, target script and its arguments.
  expect((field("Name *") as HTMLInputElement).readOnly).toBe(true);
  expect(field("Script").readOnly).toBe(true);
  expect(field("Script args (JSON)").readOnly).toBe(true);
  await typeInto(dialog.container, "Cron expression *", "15 7 * * *");
  await act(async () => {
    dialog.container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await dialog.release();
  expect(dialog.submitted).toEqual([{ cronExpression: "15 7 * * *", intervalMs: null }]);
});

test("ManagedNotice shows a refusal only on the asset that it refused", async () => {
  // The schedule page stays mounted when the user opens schedule b: a's refusal stays in state.
  const refusal = new ManagedAssetError({
    error: "managed",
    kind: "schedule",
    id: "a",
    extensionId: "e1",
    extensionName: "digest",
    fields: ["name"],
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const render = (id: string) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <ManagedNotice kind="schedule" id={id} name={id} managedBy={null} refusal={refusal} />
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    );
  await render("a");
  expect(container.querySelector('[data-testid="managed-notice"]')?.textContent).toContain(
    "Not saved",
  );
  // Unmanaged schedule b gets no owner and no Detach from a's refusal.
  await render("b");
  expect(container.innerHTML).toBe("");
});
