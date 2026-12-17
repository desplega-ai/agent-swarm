import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import type {
  AgentLog,
  AgentTask,
  SessionDetailResponse,
  SessionShares,
  SteeringMessage,
  TaskAttachment,
} from "../../api/types";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const calls = {
  task: 0,
  logs: 0,
  steering: 0,
  files: 0,
  shares: 0,
};
let serverFiles: TaskAttachment[] = [];
let serverSteering: SteeringMessage[] = [];
let serverShares: SessionShares = { everyone: "none", users: [] };
let lastTranscriptSteering: SteeringMessage[] | undefined;
let lastTranscriptLogs: AgentLog[] | undefined;
const cachedTaskLog: AgentLog = {
  id: "log-1",
  eventType: "task_progress",
  newValue: "working on step 1",
  createdAt: "2026-12-17T10:00:05.000Z",
} as AgentLog;

const mockApi = {
  fetchTask: async (id: string) => {
    calls.task++;
    return {
      id,
      status: "in_progress",
      task: "run",
      source: "ui",
      tags: [],
      priority: 50,
      dependsOn: [],
      createdAt: "2026-12-17T10:00:00.000Z",
      lastUpdatedAt: "2026-12-17T10:00:00.000Z",
      acceptedAt: "2026-12-17T10:00:01.000Z",
      logs: [cachedTaskLog],
    };
  },
  fetchTaskSessionLogs: async () => {
    calls.logs++;
    return [];
  },
  fetchTaskSteeringMessages: async () => {
    calls.steering++;
    return serverSteering;
  },
  getSessionShares: async () => {
    calls.shares++;
    return serverShares;
  },
  fetchApi: async (path: string) => {
    if (path.includes("/files")) {
      calls.files++;
      return new Response(JSON.stringify({ attachments: serverFiles }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200 });
  },
};
mock.module("@/api/client", () => ({ api: mockApi }));
mock.module("../../api/client", () => ({ api: mockApi }));
mock.module("@/lib/config", () => ({
  ...require("../../lib/config"),
  getConfig: () => ({ apiUrl: "http://localhost:3013", apiKey: "test-key" }),
}));
mock.module("@/api/hooks/live-poll", () => ({ LIVE_POLL_MS: 5000 }));
mock.module("@/lib/task-activity", () => require("../../lib/task-activity"));
mock.module("@/api/hooks/use-feature-gate", () => ({
  useFeatureGate: () => ({ supported: true }),
}));
mock.module("@/api/hooks/use-stats", () => ({
  useSteeringEnabled: () => ({ data: true }),
}));
mock.module("@/api/hooks/use-tasks", () => require("../../api/hooks/use-tasks"));
mock.module("@/api/fs", () => require("../../api/fs"));
mock.module("@/api/hooks/use-sessions", () => ({
  useSessionShares: (rootTaskId: string | undefined, enabled = true) =>
    useQuery({
      queryKey: ["session-shares", rootTaskId],
      queryFn: async () => {
        calls.shares++;
        return serverShares;
      },
      enabled: !!rootTaskId && enabled,
    }),
}));
mock.module("@/api/hooks/use-agents", () => ({ useAgents: () => ({ data: [] }) }));
mock.module("@/api/hooks/use-users", () => ({
  useUsers: () => ({
    data: [
      { id: "owner-1", name: "Owner" },
      { id: "alice", name: "Alice" },
      { id: "bob", name: "Bob" },
    ],
  }),
}));
mock.module("@/contexts/current-user-context", () => ({
  useCurrentUser: () => ({ userId: "owner-1" }),
}));
mock.module("@/components/sessions/session-presence", () => ({
  useSessionPresenceContext: () => ({ viewers: [], setTyping: () => {} }),
}));
mock.module("@/components/sessions/person-row", () => ({ PersonRow: () => null }));
mock.module("@/components/sessions/share-session-dialog", () => ({
  EVERYONE_ICON: { none: () => null, read: () => null, write: () => null },
}));
mock.module("@/components/shared/agent-avatar", () => ({ AgentAvatar: () => null }));
mock.module("@/components/shared/responsive-overlay", () => ({ useOverlayKind: () => "dialog" }));
mock.module("@/components/shared/user-avatar", () => ({ UserAvatar: () => null }));
mock.module("@/components/ui/button", () => ({ Button: () => null }));
mock.module("@/components/ui/separator", () => ({ Separator: () => null }));
mock.module("@/lib/comb/presence", () => ({ peerColorVar: () => "var(--p)" }));
mock.module("@/lib/sessions-v2", () => ({
  plural: (n: number, s: string) => `${n} ${s}`,
  userName: (users: Array<{ id: string; name: string }> | undefined, id: string) =>
    users?.find((u) => u.id === id)?.name ?? id,
}));
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/relative-time", () => ({ formatRelative: () => "now" }));
mock.module("@/logs-parser", () => ({ parseSessionLogs: () => [] }));
mock.module("@/components/shared/relative-time", () => ({
  RelativeTime: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
mock.module("@/components/shared/transcript/transcript", () => ({
  resumeLabel: () => "Resumed",
  Transcript: ({
    fold,
  }: {
    fold?: { label: string; open: boolean; onOpenChange: (open: boolean) => void } | null;
  }) => (
    <div data-testid="transcript">
      <span>{fold?.label ?? ""}</span>
      {fold ? (
        <button
          type="button"
          data-testid="toggle-fold"
          onClick={() => fold.onOpenChange(!fold.open)}
        >
          toggle
        </button>
      ) : null}
    </div>
  ),
}));
mock.module("@/components/shared/session-log-viewer", () => ({
  classifyTool: () => ({ kind: "other", name: "tool", title: "tool", detail: "" }),
}));
mock.module("@/lib/auto-review", () => ({ isAutoReview: () => false }));
const realTranscriptRows = require("../shared/transcript/transcript-rows");
mock.module("@/components/shared/transcript/transcript-rows", () => ({
  buildTranscriptRows: ({
    steering,
    logs,
  }: {
    steering?: SteeringMessage[];
    logs?: AgentLog[];
  }) => {
    lastTranscriptSteering = steering;
    lastTranscriptLogs = logs;
    return [];
  },
  workedForLabel: realTranscriptRows.workedForLabel,
  workedForTotalLabel: realTranscriptRows.workedForTotalLabel,
}));
mock.module("@/contexts/agent-fs-context", () => ({ useOptionalAgentFs: () => null }));
mock.module("@/components/link-preview/link-preview-state", () => ({
  useLinkPreviewClick: () => undefined,
}));
mock.module("@/components/shared/markdown-link-chip", () => ({
  useSwarmLinkOrigins: () => ({
    dashboard: "https://swarm.test",
    configuredDashboard: null,
    agentFsLive: null,
    agentFsApi: null,
  }),
  SwarmLinkView: () => null,
}));
mock.module("@/components/kibo-ui/spinner", () => require("../kibo-ui/spinner"));
mock.module("@/components/ui/spinner", () => require("../ui/spinner"));
mock.module("@/components/shared/animated-reveal", () => require("../shared/animated-reveal"));
mock.module("@/components/shared/collapsible-section", () =>
  require("../shared/collapsible-section"),
);
mock.module("@/components/shared/copy-value-button", () => require("../shared/copy-value-button"));
mock.module("@/hooks/use-copy-to-clipboard", () => require("../../hooks/use-copy-to-clipboard"));
mock.module("@/components/ui/alert-dialog", () => require("../ui/alert-dialog"));
mock.module("@/components/shared/in-app-or-external-link", () =>
  require("../shared/in-app-or-external-link"),
);
mock.module("@/components/shared/task-attachment-link", () =>
  require("../shared/task-attachment-link"),
);
mock.module("@/components/ui/badge", () => require("../ui/badge"));
mock.module("@/components/ui/dialog", () => require("../ui/dialog"));
mock.module("@/components/ui/middle-truncation", () => ({
  MiddleTruncation: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
mock.module("@/lib/format-bytes", () => require("../../lib/format-bytes"));
mock.module("@/lib/scrub-secrets", () => require("../../lib/scrub-secrets"));
mock.module("@/lib/swarm-links", () => require("../../lib/swarm-links"));

const { createRoot } = await import("react-dom/client");
const { SessionPaneActiveProvider } = await import("./session-pane-active");
const { ChainOfThought } = await import("./chain-of-thought");
const { TaskPromptAttachments } = await import("../shared/task-attachments-section");
const { useSessionPeople } = await import("../sessions-v2/pane/people-popover");

function attachment(id: string, name: string): TaskAttachment {
  return {
    id,
    taskId: "t-1",
    kind: "shared-fs",
    name,
    path: `/files/${name}`,
    mimeType: "text/plain",
    sizeBytes: 12,
    intent: "user-upload",
    createdAt: "2026-12-17T10:00:00.000Z",
  } as TaskAttachment;
}

function steer(id: string, status: SteeringMessage["status"]): SteeringMessage {
  return {
    id,
    taskId: "t-1",
    message: `steer ${id}`,
    mode: "steer",
    status,
    source: "ui",
    createdAt: "2026-12-17T10:00:00.000Z",
  } as SteeringMessage;
}

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "t-1",
    task: "Run work",
    status: "in_progress",
    source: "ui",
    tags: [],
    priority: 50,
    dependsOn: [],
    createdAt: "2026-12-17T10:00:00.000Z",
    lastUpdatedAt: "2026-12-17T10:00:00.000Z",
    acceptedAt: "2026-12-17T10:00:01.000Z",
    ...overrides,
  } as AgentTask;
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Bun.sleep(5);
    });
  }
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

beforeEach(() => {
  calls.task = 0;
  calls.logs = 0;
  calls.steering = 0;
  calls.files = 0;
  calls.shares = 0;
  serverFiles = [];
  serverSteering = [];
  serverShares = { everyone: "none", users: [] };
  lastTranscriptSteering = undefined;
  lastTranscriptLogs = undefined;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  queryClient.clear();
  host.remove();
});

describe("retained-pane polling and batched data precedence", () => {
  test("B1: hidden kept-alive pane disables per-task polling for task, logs, steering, and files", async () => {
    const running = makeTask({ id: "t-live", status: "in_progress" });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SessionPaneActiveProvider active={true}>
            <ChainOfThought taskId="t-live" status="in_progress" task={running} />
            <TaskPromptAttachments taskId="t-live" status="in_progress" attachments={[]} />
          </SessionPaneActiveProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(calls.task).toBeGreaterThan(0);
    expect(calls.logs).toBeGreaterThan(0);
    expect(calls.steering).toBeGreaterThan(0);
    expect(calls.files).toBeGreaterThan(0);

    // Switch away: pane stays mounted with active=false.
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SessionPaneActiveProvider active={false}>
            <ChainOfThought taskId="t-live" status="in_progress" task={running} />
            <TaskPromptAttachments taskId="t-live" status="in_progress" attachments={[]} />
          </SessionPaneActiveProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Every per-task query observer must now be disabled with refetchInterval disabled.
    for (const key of [
      ["task", "t-live"],
      ["task", "t-live", "session-logs"],
      ["task", "t-live", "steering-messages"],
      ["task", "t-live", "attachments"],
    ]) {
      const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      expect(query).toBeDefined();
      for (const observer of query!.observers) {
        expect(observer.options.enabled).toBe(false);
        const interval = observer.options.refetchInterval;
        const resolved = typeof interval === "function" ? interval(query as never) : interval;
        expect(resolved).toBe(false);
      }
    }

    const before = { ...calls };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["task", "t-live"] });
    });
    await flush();
    // Invalidations do not refetch disabled observers of hidden tabs.
    expect(calls).toEqual(before);
  });

  test("B3: TaskPromptAttachments prefers batched terminal files (including additions and empty removal) over stale disabled query cache", async () => {
    const file1 = attachment("a1", "first.txt");
    const file2 = attachment("a2", "second.txt");
    serverFiles = [file1];

    // 1. Watch task while running so ["task", "t-1", "attachments"] caches [file1].
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TaskPromptAttachments taskId="t-1" status="in_progress" attachments={[]} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(host.textContent).toContain("first.txt");

    // 2. Task completes; final GET /files landed with [file1] in query cache.
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TaskPromptAttachments taskId="t-1" status="completed" attachments={[file1]} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(host.textContent).toContain("first.txt");

    // 3. Another client adds file2; reopened tab receives fresh batched [file1, file2].
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TaskPromptAttachments taskId="t-1" status="completed" attachments={[file1, file2]} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(host.textContent).toContain("first.txt");
    expect(host.textContent).toContain("second.txt");

    // 4. All files removed elsewhere; fresh batched [] must clear the stale cached list.
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TaskPromptAttachments taskId="t-1" status="completed" attachments={[]} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(host.textContent).not.toContain("first.txt");
    expect(host.textContent).not.toContain("second.txt");
  });

  test("B3/B6: ChainOfThought prefers completed metadata and batched steering over stale disabled task cache while keeping logs", async () => {
    const pendingMsg = steer("s1", "pending");
    const handledMsg = steer("s1", "handled");
    const extraMsg = steer("s2", "handled");
    serverSteering = [pendingMsg];

    const liveTask = makeTask({ id: "t-1", status: "in_progress", steeringMessages: [pendingMsg] });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ChainOfThought taskId="t-1" status="in_progress" task={liveTask} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(lastTranscriptSteering).toEqual([pendingMsg]);
    expect(lastTranscriptLogs).toEqual([cachedTaskLog]);

    // Task finishes and session detail brings finishedAt + updated batched steeringMessages
    // before the disabled ["task", "t-1"] observer refetches.
    const doneUpdated = makeTask({
      id: "t-1",
      status: "completed",
      finishedAt: "2026-12-17T10:01:01.000Z",
      lastUpdatedAt: "2026-12-17T10:01:01.000Z",
      steeringMessages: [handledMsg, extraMsg],
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ChainOfThought taskId="t-1" status="completed" task={doneUpdated} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(host.textContent).toContain("Worked for 1m");
    expect(host.textContent).not.toContain("Activity");
    expect(lastTranscriptSteering).toEqual([handledMsg, extraMsg]);
    expect(lastTranscriptLogs).toEqual([cachedTaskLog]);
    // Stale running snapshot in ["task", "t-1"] must not keep live polling intervals on.
    for (const key of [
      ["task", "t-1", "session-logs"],
      ["task", "t-1", "steering-messages"],
    ]) {
      const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      for (const observer of query?.observers ?? []) {
        const interval = observer.options.refetchInterval;
        const resolved = typeof interval === "function" ? interval(query as never) : interval;
        expect(resolved).toBe(false);
      }
    }

    // Empty batched steering list also beats the stale disabled cache, and earlier tries keep total duration.
    const earlierTry = makeTask({
      id: "t-0",
      status: "failed",
      acceptedAt: "2026-12-17T09:59:00.000Z",
      finishedAt: "2026-12-17T09:59:30.000Z",
      lastUpdatedAt: "2026-12-17T09:59:30.000Z",
    });
    const doneEmpty = makeTask({
      id: "t-1",
      status: "completed",
      finishedAt: "2026-12-17T10:01:01.000Z",
      lastUpdatedAt: "2026-12-17T10:01:01.000Z",
      steeringMessages: [],
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ChainOfThought taskId="t-1" status="completed" task={doneEmpty} earlier={[earlierTry]} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(lastTranscriptSteering).toEqual([]);
    expect(lastTranscriptLogs).toEqual([cachedTaskLog]);
    expect(host.textContent).toContain("Worked for 1m 30s");

    // Expanding the fold while cached ["task", "t-1"] is still stale in_progress must keep
    // the completed duration label and never restart 4s/5s live polling.
    const toggle = host.querySelector('[data-testid="toggle-fold"]') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle?.click();
    });
    await flush();
    expect(host.textContent).toContain("Worked for 1m 30s");
    expect(host.textContent).not.toContain("Activity");
    expect(lastTranscriptLogs).toEqual([cachedTaskLog]);
    for (const key of [
      ["task", "t-1"],
      ["task", "t-1", "session-logs"],
      ["task", "t-1", "steering-messages"],
    ]) {
      const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      for (const observer of query?.observers ?? []) {
        const interval = observer.options.refetchInterval;
        const resolved = typeof interval === "function" ? interval(query as never) : interval;
        expect(resolved).toBe(false);
      }
    }
  });

  test("B3: useSessionPeople prefers fresh batched detail.shares over stale disabled /shares cache", async () => {
    const staleShares: SessionShares = {
      everyone: "none",
      users: [{ userId: "alice", access: "read", createdAt: "2026-12-17T10:00:00.000Z" }],
    };
    // Seed a stale cached response from an earlier Share dialog open.
    queryClient.setQueryData(["session-shares", "root-1"], staleShares);

    let peopleIds: string[] = [];
    function PeopleProbe({ detail }: { detail: SessionDetailResponse }) {
      const result = useSessionPeople(detail);
      peopleIds = result.people.map((p) => p.id);
      return null;
    }

    const freshAdded: SessionDetailResponse = {
      root: makeTask({ id: "root-1", requestedByUserId: "owner-1" }),
      chain: [],
      owner: { id: "owner-1", name: "Owner" },
      access: "owner",
      shares: {
        everyone: "none",
        users: [{ userId: "bob", access: "write", createdAt: "2026-12-17T10:05:00.000Z" }],
      },
    } as unknown as SessionDetailResponse;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PeopleProbe detail={freshAdded} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(peopleIds).toContain("bob");
    expect(peopleIds).not.toContain("alice");

    // Empty shares list also wins over stale cached alice.
    const freshCleared: SessionDetailResponse = {
      ...freshAdded,
      shares: { everyone: "none", users: [] },
    };
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PeopleProbe detail={freshCleared} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(peopleIds).not.toContain("alice");
    expect(peopleIds).not.toContain("bob");
  });
});
