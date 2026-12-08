import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode, useLayoutEffect } from "react";
import { MemoryRouter } from "react-router-dom";

// Register a DOM for Radix Dialog/Tabs rendering; cleaned up in afterAll.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));

let mockThreads: Array<Record<string, unknown>> = [];
let mockDismissed = new Set<string>();
const bulkCalls: Array<{ ids: string[]; resolved: boolean }> = [];
const sentPayloads: Array<Record<string, unknown>> = [];

mock.module("@/contexts/agent-fs-context", () => ({
  useAgentFs: () => ({ features: new Set(["comment-path-prefix"]) }),
}));
mock.module("@/components/comb/use-author-label", () => ({
  useAuthorLabel: () => (id: string) => id,
}));
mock.module("@/components/comb/use-comb-service-user", () => ({
  useCombServiceUserId: () => "afs-bot",
}));
mock.module("./use-thread-swarm-states", () => ({
  useThreadSwarmStates: () => new Map(),
}));
mock.module("./swarm-state", () => ({
  SwarmStateTag: () => null,
}));
mock.module("@/components/comb/use-dismissed-sends", () => ({
  useDismissedSends: () => ({
    ids: mockDismissed,
    dismiss: (ids: readonly string[]) => {
      mockDismissed = new Set([...mockDismissed, ...ids]);
    },
    restore: (ids: readonly string[]) => {
      const next = new Set(mockDismissed);
      for (const id of ids) next.delete(id);
      mockDismissed = next;
    },
  }),
}));
mock.module("@/components/comb/comment-thread", () => ({
  SwarmMarkedText: ({ text }: { text: string }) => <>{text}</>,
}));
mock.module("@/components/comb/swarm-state", () => ({
  SwarmStateTag: () => null,
}));
mock.module("@/api/hooks/use-agent-fs", () => ({
  isAccessDenied: () => false,
  useAgentFsAccess: () => ({ userId: "afs-taras" }),
  useFolderThreads: () => ({ data: { threads: mockThreads, truncated: false } }),
  useBulkResolve: () => ({
    progress: null,
    run: async (ids: string[], resolved: boolean) => {
      bulkCalls.push({ ids, resolved });
      return { done: ids, failed: [], skipped: [] };
    },
  }),
  useSendCombReviewBatch: (
    _drive: unknown,
    callbacks?: { onSuccess?: (res: unknown) => void },
  ) => ({
    isPending: false,
    mutate: (
      input: Record<string, unknown>,
      opts?: { onSuccess?: (res: { sent: string[]; taskId: string }) => void },
    ) => {
      sentPayloads.push(input);
      const res = {
        taskId: "task-12345678",
        sent: (input.commentIds as string[]) ?? [],
        skipped: [],
        repaired: [],
        lead: "online",
      };
      callbacks?.onSuccess?.(res);
      opts?.onSuccess?.(res);
    },
  }),
}));
mock.module("@/api/client", () => ({
  CombSendError: class CombSendError extends Error {
    status = 400;
    skipped: unknown[] = [];
  },
}));
mock.module("sonner", () => ({
  toast: {
    success: () => 0,
    warning: () => 0,
    error: () => 0,
  },
}));
mock.module("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));

// Resolve real local UI primitives and comb pure helpers for root `bun test`.
for (const [alias, rel] of [
  ["@/lib/utils", "../../lib/utils"],
  ["@/lib/comb/batch", "../../lib/comb/batch"],
  ["@/lib/comb/bulk", "../../lib/comb/bulk"],
  ["@/lib/comb/comments", "../../lib/comb/comments"],
  ["@/lib/comb/markers", "../../lib/comb/markers"],
  ["@/lib/comb/paths", "../../lib/comb/paths"],
  ["@/components/comb/folder-comments", "./folder-comments"],
  ["@/components/comb/send-to-swarm", "./send-to-swarm"],
  ["@/components/ui/button", "../ui/button"],
  ["@/components/ui/checkbox", "../ui/checkbox"],
  ["@/components/ui/dialog", "../ui/dialog"],
  ["@/components/ui/popover", "../ui/popover"],
  ["@/components/ui/select", "../ui/select"],
  ["@/components/ui/spinner", "../ui/spinner"],
  ["@/components/ui/tabs", "../ui/tabs"],
  ["@/components/ui/textarea", "../ui/textarea"],
] as const) {
  mock.module(alias, () => require(rel));
}

const { createRoot } = await import("react-dom/client");
const { DriveCommentsButton, DriveCommentsModal } = await import("./drive-comments-modal");
const { SendBatchDialog } = await import("./send-to-swarm");
type CommentListEntry = import("../../lib/agent-fs/types").CommentListEntry;

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const LOCATION = { orgId: "org-1", driveId: "drive-1", path: "/", isFolder: true };
const LONG_PATH =
  "architecture/2026-12-review/implementation-proposals/comb-comments-modal-and-send-batch-overflow-remediation-spec.md";

function makeThread(overrides: Partial<CommentListEntry> & { id: string }): CommentListEntry {
  return {
    driveId: "drive-1",
    path: "docs/notes.md",
    parentId: null,
    author: "afs-taras",
    authorDisplayName: "Taras",
    body: "Sample comment",
    lineStart: 4,
    lineEnd: 6,
    resolved: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    replies: [],
    ...overrides,
  };
}

async function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter>{node}</MemoryRouter>);
  });
  return {
    container,
    rerender: async (next: ReactNode) => {
      await act(async () => {
        root.render(<MemoryRouter>{next}</MemoryRouter>);
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

beforeEach(() => {
  document.body.innerHTML = "";
  mockDismissed = new Set();
  bulkCalls.length = 0;
  sentPayloads.length = 0;
  mockThreads = [
    makeThread({ id: "c1", path: "docs/roadmap.md", body: "Move open comments into modal" }),
    makeThread({ id: "c2", path: LONG_PATH, body: "Fix horizontal overflow when dismissed" }),
    makeThread({
      id: "c3",
      path: "docs/other.md",
      author: "afs-alex",
      authorDisplayName: "Alex",
      body: "Teammate comment",
    }),
  ];
});

describe("DriveCommentsButton and DriveCommentsModal", () => {
  test("renders top-right Comments button with open count and opens unified modal", async () => {
    const view = await mount(<DriveCommentsButton location={LOCATION} />);
    const trigger = view.container.querySelector("button");
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("Comments");
    expect(trigger?.textContent).toContain("3");
    expect(trigger?.getAttribute("aria-label")).toBe("Comments (3 open, 2 unsent)");

    await act(async () => {
      trigger?.click();
    });

    const dialog = document.body.querySelector('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();
    // Flex + max-h + overflow-hidden replaces CSS grid to prevent horizontal blowout.
    expect(dialog?.className).toContain("flex");
    expect(dialog?.className).toContain("max-h-[85dvh]");
    expect(dialog?.className).toContain("overflow-hidden");

    const tabs = [...document.body.querySelectorAll('[role="tab"]')].map((el) => el.textContent);
    expect(tabs[0]).toContain("Open comments");
    expect(tabs[0]).toContain("3");
    expect(tabs[1]).toContain("Send to swarm");
    expect(tabs[1]).toContain("2");

    // Clicking a comment link navigates to ?comment=<id> and closes the modal.
    const commentLink = document.body.querySelector('a[href*="?comment=c1"]') as HTMLAnchorElement;
    expect(commentLink).not.toBeNull();
    await act(async () => {
      commentLink.click();
    });
    expect(document.body.querySelector('[data-slot="dialog-content"]')).toBeNull();
    await view.unmount();
  });

  test("selecting comments in Open comments hands off to Send to swarm tab without nested dialogs", async () => {
    const onClose = mock(() => {});
    const threads = mockThreads as unknown as CommentListEntry[];
    const mine = threads.filter((t) => t.author === "afs-taras");
    const view = await mount(
      <DriveCommentsModal
        location={LOCATION}
        threads={threads}
        mine={mine}
        activeCount={mine.length}
        dismissal={{ ids: new Set(), dismiss: () => {}, restore: () => {} }}
        onClose={onClose}
      />,
    );

    const alexBox = document.body.querySelector(
      'button[role="checkbox"][aria-label="Select the comment by Alex"]',
    ) as HTMLButtonElement;
    expect(alexBox).not.toBeNull();
    await act(async () => {
      alexBox.click();
    });

    const sendSelectedBtn = document.body.querySelector(
      'button[aria-label="Send selected to swarm"]',
    ) as HTMLButtonElement;
    expect(sendSelectedBtn).not.toBeNull();
    await act(async () => {
      sendSelectedBtn.click();
    });

    // Only one dialog exists (no nested modal), now showing the Send tab with the picked comment.
    expect(document.body.querySelectorAll('[data-slot="dialog-content"]').length).toBe(1);
    expect(document.body.textContent).toContain("Sending 1 comment picked from Open comments.");

    const sendBtn = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Send 1",
    );
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn?.click();
    });
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.commentIds).toEqual(["c3"]);
    expect(onClose).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  test("Send to swarm tab expands dismissed long-path comments with truncation and restores cleanly", async () => {
    const threads = mockThreads as unknown as CommentListEntry[];
    const mine = threads.filter((t) => t.author === "afs-taras");
    let dismissed = new Set(["c2"]);
    const onClose = mock(() => {});

    const makeModal = () => (
      <DriveCommentsModal
        location={LOCATION}
        threads={threads}
        mine={mine}
        activeCount={mine.filter((t) => !dismissed.has(t.id)).length}
        dismissal={{
          ids: dismissed,
          dismiss: (ids) => {
            dismissed = new Set([...dismissed, ...ids]);
          },
          restore: (ids) => {
            const next = new Set(dismissed);
            for (const id of ids) next.delete(id);
            dismissed = next;
          },
        }}
        initialTab="send"
        onClose={onClose}
      />
    );

    const view = await mount(makeModal());
    const showBtn = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Show",
    );
    expect(showBtn).toBeDefined();
    await act(async () => {
      showBtn?.click();
    });

    const dismissedList = document.body.querySelector('ul[aria-label="Dismissed comments"]');
    expect(dismissedList).not.toBeNull();
    expect(dismissedList?.className).toContain("min-w-0");
    expect(dismissedList?.className).toContain("overflow-hidden");

    const pathSpan = dismissedList?.querySelector(`[title="/${LONG_PATH}"]`);
    expect(pathSpan).not.toBeNull();
    expect(pathSpan?.className).toContain("truncate");
    expect(pathSpan?.className).toContain("min-w-0");

    const restoreBtn = [...(dismissedList?.querySelectorAll("button") ?? [])].find((btn) =>
      btn.textContent?.includes("Restore"),
    );
    expect(restoreBtn).toBeDefined();
    await act(async () => {
      restoreBtn?.click();
    });
    await view.rerender(makeModal());
    expect(dismissed.size).toBe(0);
    expect(document.body.querySelector('ul[aria-label="Dismissed comments"]')).toBeNull();
    await view.unmount();
  });

  test("Open comments resolves checked comments in bulk", async () => {
    const threads = mockThreads as unknown as CommentListEntry[];
    const mine = threads.filter((t) => t.author === "afs-taras");
    const view = await mount(
      <DriveCommentsModal
        location={LOCATION}
        threads={threads}
        mine={mine}
        activeCount={mine.length}
        dismissal={{ ids: new Set(), dismiss: () => {}, restore: () => {} }}
        onClose={() => {}}
      />,
    );

    const selectAll = document.body.querySelector(
      'button[role="checkbox"][aria-label="Select all shown comments"]',
    ) as HTMLButtonElement;
    expect(selectAll).not.toBeNull();
    await act(async () => {
      selectAll.click();
    });
    expect(document.body.textContent).toContain("3 selected");

    const resolveBtn = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Resolve",
    );
    expect(resolveBtn).toBeDefined();
    await act(async () => {
      resolveBtn?.click();
    });
    expect(bulkCalls).toEqual([{ ids: ["c1", "c2", "c3"], resolved: true }]);
    await view.unmount();
  });

  test("standalone SendBatchDialog keeps overflow-safe flex dialog layout", async () => {
    const threads = mockThreads as unknown as CommentListEntry[];
    const view = await mount(
      <SendBatchDialog
        drive={LOCATION}
        scopePath="/docs/notes.md"
        threads={[threads[1] as CommentListEntry]}
        showPaths
        onClose={() => {}}
      />,
    );
    const dialog = document.body.querySelector('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.className).toContain("flex");
    expect(dialog?.className).toContain("max-h-[85dvh]");
    expect(dialog?.className).toContain("overflow-hidden");
    await view.unmount();
  });
});
