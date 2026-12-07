import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useLayoutEffect } from "react";
import type { Root } from "react-dom/client";

// A DOM for the panel; removed after this file so other files keep their
// server-render environment.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Radix picks a no-op layout effect when it first loads with no document.
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

// The test runner cannot resolve ui's `@/` alias. UI primitives, the shared
// composer dock and the new-session hook map to their real files; the API
// client, session hooks and the shared conversation are stubbed so the test
// sees exactly which task the panel creates and which components it renders.
mock.module("@/lib/utils", () => require("../../lib/utils"));
// The real grants hooks: outside a provider they answer "operator tab", so every control shows.
mock.module("@/lib/use-can", () => require("../../lib/use-can"));
mock.module("@/lib/enter-submit", () => require("../../lib/enter-submit"));
mock.module("@/lib/chat-width", () => require("../../lib/chat-width"));
mock.module("@/hooks/use-object-url", () => require("../../hooks/use-object-url"));
mock.module("@/components/ui/button", () => require("../ui/button"));
mock.module("@/components/ui/input", () => require("../ui/input"));
mock.module("@/components/ui/kbd", () => require("../ui/kbd"));
mock.module("@/components/ui/popover", () => require("../ui/popover"));
mock.module("@/hooks/use-debounced-value", () => require("../../hooks/use-debounced-value"));
mock.module("@/components/ui/textarea", () => require("../ui/textarea"));
mock.module("@/components/ui/tooltip", () => require("../ui/tooltip"));
mock.module("@/lib/composer-paste", () => require("../../lib/composer-paste"));
mock.module("@/lib/composer-drafts", () => require("../../lib/composer-drafts"));
mock.module("@/components/shared/error-boundary", () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));
// The editor chunk never loads here: the dock's textarea stand-in is the box under test.
mock.module("@/components/sessions/composer-editor", () => ({
  default: () => {
    throw new Promise(() => {});
  },
}));
mock.module("@/components/sessions/composer-dock", () => require("../sessions/composer-dock"));
mock.module("@/components/sessions/use-start-session", () =>
  require("../sessions/use-start-session"),
);
// The start invalidates the sessions v2 tree by this key.
mock.module("@/api/hooks/use-session-tree", () => ({
  SESSION_TREE_KEY: ["session-tree"],
  useSessionTree: () => ({ data: undefined, isPending: true }),
}));

type CreateTaskInput = Record<string, unknown>;
const createdTasks: CreateTaskInput[] = [];
const listCalls: Array<Record<string, unknown>> = [];
let sessions: Array<{ root: Record<string, unknown>; lastActivityAt: string }> = [];
let currentUserId: string | null = "u1";
// The "Legacy sessions" preference the panel follows (plan D15).
let sessionsView: "v2" | "legacy" = "v2";

mock.module("@/api/client", () => ({
  api: {
    createTask: async (input: CreateTaskInput) => {
      createdTasks.push(input);
      return { id: "new-root", ...input };
    },
    promoteDraftTask: async () => ({}),
  },
}));
const uploads: Array<{ taskId: string; file: File }> = [];
mock.module("@/api/fs", () => ({
  uploadTaskAttachment: async (input: { taskId: string; file: File }) => {
    uploads.push(input);
    return {};
  },
  deleteTaskAttachment: async () => {},
}));
// The DOM rasterizer: records what it was asked to capture and how.
const captures: Array<{ node: HTMLElement; filter: (n: Node) => boolean }> = [];
mock.module("modern-screenshot", () => ({
  domToBlob: async (node: HTMLElement, opts: { filter: (n: Node) => boolean }) => {
    captures.push({ node, filter: opts.filter });
    return new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
  },
}));
mock.module("@/contexts/current-user-context", () => ({
  useCurrentUser: () => ({ userId: currentUserId }),
}));
let viewPending = false;
mock.module("@/hooks/use-sessions-view", () => ({
  useStoredSessionsView: () => ({ view: sessionsView, pending: viewPending }),
}));
mock.module("@/components/ui/skeleton", () => require("../ui/skeleton"));
mock.module("@/api/hooks/use-sessions", () => ({
  useSessions: (opts: Record<string, unknown>) => {
    listCalls.push(opts);
    return {
      data:
        opts.enabled === false
          ? undefined
          : { sessions, total: sessions.length, limit: 20, offset: 0 },
      isLoading: false,
    };
  },
  useSession: (id: string | undefined) => ({
    data: id ? { root: { id, task: `session ${id}` }, chain: [] } : undefined,
  }),
}));
// Follow-up attachments land in the conversation's composer; the stub renders
// the panel's composer actions and records what they add.
const followUpFiles: File[] = [];
mock.module("@/components/sessions/session-conversation", () => ({
  SessionConversation: ({
    rootTaskId,
    renderComposerActions,
    timeline,
  }: {
    rootTaskId: string;
    renderComposerActions?: (add: (file: File) => void) => React.ReactNode;
    timeline?: string;
  }) => (
    <div data-testid="session-conversation" data-root={rootTaskId} data-timeline={timeline}>
      {renderComposerActions?.((file) => followUpFiles.push(file))}
    </div>
  ),
}));
mock.module("@/components/sessions/session-meta", () => ({
  SessionMeta: () => <div data-testid="session-meta" />,
}));

// react-dom must load after the DOM exists, or its input-event plumbing
// never attaches (static imports are hoisted above `register()`).
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { MemoryRouter } = await import("react-router-dom");
const { TooltipProvider } = await import("../ui/tooltip");
const { SessionPanel } = await import("./session-panel");

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

function reset() {
  createdTasks.length = 0;
  listCalls.length = 0;
  uploads.length = 0;
  captures.length = 0;
  followUpFiles.length = 0;
  sessions = [];
  currentUserId = "u1";
  sessionsView = "v2";
  viewPending = false;
}

function withProviders(ui: React.ReactElement): React.ReactElement {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <TooltipProvider>{ui}</TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

async function mount(ui: React.ReactElement): Promise<{ root: Root; container: HTMLElement }> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(withProviders(ui)));
  await act(async () => {}); // flush the first poll
  return { root, container };
}

async function type(container: HTMLElement, text: string) {
  const textarea = container.querySelector("textarea");
  if (!textarea) throw new Error("no composer");
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickSend(container: HTMLElement) {
  const send = container.querySelector(
    'button[aria-label="Start session"]',
  ) as HTMLButtonElement | null;
  if (!send) throw new Error("no send button");
  await act(async () => send.click());
  await act(async () => {});
}

async function clickScreenshot(container: HTMLElement) {
  const button = container.querySelector(
    'button[aria-label="Add screenshot"]',
  ) as HTMLButtonElement | null;
  if (!button) throw new Error("no screenshot button");
  await act(async () => button.click());
  await act(async () => {});
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) {
    await act(async () => new Promise((r) => setTimeout(r, 10)));
  }
}

describe("SessionPanel", () => {
  test("lists this page's ui sessions for the viewer", async () => {
    reset();
    sessions = [
      {
        root: { id: "s1", task: "chart is wrong", title: "" },
        lastActivityAt: "2026-09-28 10:00:00",
      },
    ];
    const { root, container } = await mount(
      <SessionPanel pageKey="task:ui:workflow:w1" contextLabel="workflow w1" storage={null} />,
    );
    expect(listCalls.at(-1)).toMatchObject({
      source: ["ui"],
      contextKeyPrefix: "task:ui:workflow:w1:",
      requestedByUserId: "u1",
      enabled: true,
    });
    expect(container.textContent).toContain("workflow w1");
    await act(async () => root.unmount());
    container.remove();
  });

  test("a new session is a source ui root task with no agentId, so the API assigns the Lead", async () => {
    reset();
    const storage = memoryStorage();
    const { root, container } = await mount(
      <SessionPanel
        pageKey="task:ui:workflow:w1"
        contextLabel="workflow w1"
        contextFooter={"---\nPage context (swarm UI)\n- URL: http://x/workflows/w1"}
        storage={storage}
      />,
    );

    await type(container, "add a legend");
    await clickSend(container);
    await waitFor(() => createdTasks.length > 0);

    const created = createdTasks[0];
    // Same create path as the Sessions page's new-session view.
    expect(created?.source).toBe("ui");
    expect(created?.agentId).toBeUndefined();
    expect(created?.parentTaskId).toBeUndefined();
    expect(created?.requestedByUserId).toBe("u1");
    expect(String(created?.contextKey).startsWith("task:ui:workflow:w1:")).toBe(true);
    expect(created?.task).toBe(
      "add a legend\n\n---\nPage context (swarm UI)\n- URL: http://x/workflows/w1",
    );

    // The new session opens in place, in the Sessions page's conversation.
    await waitFor(() => !!container.querySelector('[data-testid="session-conversation"]'));
    expect(
      container.querySelector('[data-testid="session-conversation"]')?.getAttribute("data-root"),
    ).toBe("new-root");
    expect(storage.data.get("session-panel:last:task:ui:workflow:w1")).toBe("new-root");

    await act(async () => root.unmount());
    container.remove();
  });

  test("without a user it lists nothing and cannot send", async () => {
    reset();
    currentUserId = null;
    const { root, container } = await mount(
      <SessionPanel pageKey="task:ui:workflow:w1" contextLabel="workflow w1" storage={null} />,
    );
    expect(listCalls.at(-1)?.enabled).toBe(false);
    expect((container.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(true);
    await act(async () => root.unmount());
    container.remove();
  });
  test("Add screenshot captures the page, previews it, can be removed, and uploads with the new session", async () => {
    reset();
    const page = document.createElement("main");
    document.body.appendChild(page);
    const { root, container } = await mount(
      <SessionPanel
        pageKey="task:ui:workflow:w1"
        contextLabel="workflow w1"
        storage={null}
        screenshotTarget={() => page}
      />,
    );

    await clickScreenshot(container);
    await waitFor(
      () => container.querySelector('button[aria-label^="Remove screenshot-"]') !== null,
    );
    expect(captures).toHaveLength(1);
    expect(captures[0]?.node).toBe(page);
    // Preview: an image thumbnail plus a remove button.
    expect(container.querySelector("form img")).not.toBeNull();

    // Removing it drops the attachment.
    const remove = container.querySelector(
      'button[aria-label^="Remove screenshot-"]',
    ) as HTMLButtonElement;
    await act(async () => remove.click());
    expect(container.querySelector('button[aria-label^="Remove screenshot-"]')).toBeNull();

    // Capture again and send: the task is created, then the PNG uploads to it.
    await clickScreenshot(container);
    await waitFor(
      () => container.querySelector('button[aria-label^="Remove screenshot-"]') !== null,
    );
    await type(container, "the legend overlaps");
    await clickSend(container);
    await waitFor(() => uploads.length > 0);

    expect(createdTasks[0]).toMatchObject({ source: "ui", draft: true });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.taskId).toBe("new-root");
    expect(uploads[0]?.file.name).toMatch(/^screenshot-.*\.png$/);
    expect(uploads[0]?.file.type).toBe("image/png");

    await act(async () => root.unmount());
    container.remove();
    page.remove();
  });
});
