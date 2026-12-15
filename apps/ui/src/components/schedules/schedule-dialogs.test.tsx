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

afterAll(() => GlobalRegistrator.unregister());

let unmount = async () => {};
afterEach(async () => {
  await unmount();
  unmount = async () => {};
});

/** Mounts a dialog whose save resolves only when the test calls `release`. */
async function mountDelayedSave(
  render: (onOpenChange: (open: boolean) => void, onSubmit: () => Promise<void>) => ReactNode,
) {
  const openChanges: boolean[] = [];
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
        {render(
          (open) => openChanges.push(open),
          () => saved,
        )}
      </QueryClientProvider>,
    ),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  return { container, openChanges, button, release: async () => act(async () => release()) };
}

/** Sends the save, tries every way out while it is in flight, then lets it land. */
async function expectSaveHoldsDialog(dialog: Awaited<ReturnType<typeof mountDelayedSave>>) {
  const form = dialog.container.querySelector("form");
  await act(async () => {
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(dialog.container.querySelector("fieldset")?.disabled).toBe(true);
  // Radix triggers (Model Tier, Target Agent, Model) still open in a disabled fieldset.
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
  // The page's own onSubmit closes Edit after the save; the dialog never closes itself.
  await expectSaveHoldsDialog(dialog);
  expect(dialog.openChanges).toEqual([]);
});

const managedSchedule = {
  id: "s2",
  key: "shared/s2/",
  name: "task-digest-daily",
  targetType: "script",
  scriptName: "task-digest-run",
  scriptArgs: { window: "24h" },
  cronExpression: "0 9 * * *",
  tags: ["digest"],
  priority: 50,
  enabled: true,
  timezone: "UTC",
  createdAt: "2026-12-01T00:00:00Z",
  lastUpdatedAt: "2026-12-01T00:00:00Z",
  managedBy: {
    extensionId: "ext-1",
    extensionName: "task-digest",
    operatorFields: ["enabled", "cronExpression", "intervalMs", "timezone", "params", "priority"],
  },
} as unknown as ScheduledTask;

/** Mounts Edit for a managed schedule and records what each save sends. */
async function mountManagedEdit() {
  const sent: Record<string, unknown>[] = [];
  const openChanges: boolean[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <EditScheduleDialog
          schedule={managedSchedule}
          agents={[]}
          open
          onOpenChange={(open) => openChanges.push(open)}
          onSubmit={async (data) => {
            sent.push(data);
          }}
        />
      </QueryClientProvider>,
    ),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const field = (label: string) => {
    const target = [...container.querySelectorAll("label")].find(
      (item) => item.textContent === label,
    );
    return container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `#${CSS.escape(target?.htmlFor ?? "")}`,
    );
  };
  const type = async (input: HTMLInputElement | null, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, value);
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const submit = async () =>
    act(async () => {
      container
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  return { container, sent, openChanges, field, type, submit, button };
}

test("Edit on a managed schedule shows the target read-only and sends only a changed cron", async () => {
  const dialog = await mountManagedEdit();
  expect(dialog.field("Script")?.readOnly).toBe(true);
  expect(dialog.field("Script")?.value).toBe("task-digest-run");
  expect(dialog.field("Script Args (JSON)")?.readOnly).toBe(true);
  expect(dialog.field("Name *")?.readOnly).toBe(true);
  expect(dialog.field("Description")?.readOnly).toBe(true);
  expect(dialog.button("Agent Task")).toBeUndefined();

  await dialog.type(dialog.field("Cron Expression *") as HTMLInputElement, "0 7 * * *");
  await dialog.submit();
  expect(dialog.sent).toEqual([{ cronExpression: "0 7 * * *", intervalMs: null }]);
});

test("Edit on a managed schedule sends the cron and interval pair on a switch", async () => {
  const dialog = await mountManagedEdit();
  await act(async () => dialog.button("Interval")?.click());
  await dialog.type(dialog.field("Interval (minutes)") as HTMLInputElement, "30");
  await dialog.submit();
  expect(dialog.sent).toEqual([{ intervalMs: 1_800_000, cronExpression: null }]);
});

test("Edit on a managed schedule with no change closes without a save", async () => {
  const dialog = await mountManagedEdit();
  await dialog.submit();
  expect(dialog.sent).toEqual([]);
  expect(dialog.openChanges).toEqual([false]);
});
