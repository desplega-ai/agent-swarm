import { afterAll, afterEach, describe, expect, jest, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import type { AgentTask, ScheduledTask } from "../../api/types";

// A chip alone on the page: the only reads are the chip's own. Every `@/`
// specifier maps to its real file (bun does not resolve vite's alias); the
// stubs below spread over it.
const SCHEDULE = "sched-1";
const RUN = "run-1";
const TASK = "task-1";
/** What the server holds now; a test edits it between polls. */
const server = { enabled: true, runStatus: "failed" };
const reads: string[] = [];
const served: Record<string, (id: string) => Promise<unknown>> = {
  fetchSchedule: async (id) => {
    reads.push(`schedule:${id}`);
    return { id, name: "Nightly digest", enabled: server.enabled };
  },
  fetchWorkflowRunSlim: async (id) => {
    reads.push(`run:${id}`);
    return { id, status: server.runStatus, steps: [] };
  },
};
// Any other read (a task, a script run) is recorded, so cache-only chips prove they made none.
const api = new Proxy(served, {
  get: (target, name: string) =>
    target[name] ??
    (async (id: string) => {
      reads.push(`${name}:${id}`);
      return null;
    }),
});
const STUBS: Record<string, Record<string, unknown>> = {
  "@/api/client": { api },
  "@/contexts/agent-fs-context": { useOptionalAgentFs: () => null },
  "@/app/status-context": { useOptionalStatusContext: () => null },
  "@/components/ui/hover-card": {
    HoverCard: ({ children }: { children: ReactNode }) => children,
    HoverCardTrigger: ({ children }: { children: ReactNode }) => children,
    HoverCardContent: () => null,
  },
  "@/components/shared/link-hover-card": { LinkHoverBody: () => null },
};
const SRC = join(import.meta.dir, "../..");
for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(SRC)) {
  if (/\.test\.tsx?$/.test(file)) continue;
  const specifier = `@/${file.replace(/\.tsx?$/, "").replace(/\/index$/, "")}`;
  mock.module(specifier, async () => ({ ...(await import(join(SRC, file))), ...STUBS[specifier] }));
}
const realClient = await import("../../api/client");
mock.module("../../api/client", () => ({ ...realClient, api }));

GlobalRegistrator.register({ url: "https://swarm.test/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { environmentManager, QueryClient, QueryClientProvider } = await import(
  "@tanstack/react-query"
);
// query-core decides "server, no timers" when it is first imported; another test
// file in the same process may have imported it before any DOM existed.
const wasServer = environmentManager.isServer();
environmentManager.setIsServer(() => false);
const { LIVE_STATUS_POLL_MS, SwarmLinkView } = await import("./markdown-link-chip");
const { parseSwarmLink } = await import("../../lib/swarm-links");

afterAll(() => {
  environmentManager.setIsServer(() => wasServer);
  GlobalRegistrator.unregister();
});

let unmount = async () => {};
afterEach(async () => {
  await unmount();
  reads.length = 0;
  server.enabled = true;
  server.runStatus = "failed";
  jest.useRealTimers();
});

/** Runs `ms` of fake time, then lets the fetches and React Query's batched renders land. */
async function elapse(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      for (let j = 0; j < 10; j++) await Promise.resolve();
      jest.advanceTimersByTime(0);
    });
  }
}

/** Mounts one chip for `path` with `seed` already in the cache, as a page that showed it would leave it. */
async function mountChip(path: string, seed: [readonly unknown[], unknown]) {
  jest.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(seed[0], seed[1]);
  const link = parseSwarmLink(`https://swarm.test${path}`, {
    dashboard: "https://swarm.test",
    configuredDashboard: null,
    agentFsLive: null,
    agentFsApi: null,
  });
  if (!link) throw new Error(`not a swarm link: ${path}`);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
    client.clear();
  };
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SwarmLinkView link={link} label="the link" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await elapse(0);
  return host;
}

const mark = (host: HTMLElement) =>
  host.querySelector<SVGElement>(
    "[data-slot=task-status-icon], [data-slot=wait-event-icon], svg.lucide",
  );
const count = (read: string) => reads.filter((r) => r === read).length;
const POLL_WINDOW = 2 * LIVE_STATUS_POLL_MS;

describe("a mounted link chip's live status", () => {
  test("an enabled schedule paused elsewhere turns paused within the window", async () => {
    const host = await mountChip(`/schedules/${SCHEDULE}`, [
      ["scheduled-task", SCHEDULE],
      { id: SCHEDULE, name: "Nightly digest", enabled: true } as ScheduledTask,
    ]);
    expect(host.querySelector("[data-slot=task-status-icon]")).toBeNull();

    server.enabled = false;
    await elapse(POLL_WINDOW);
    expect(count(`schedule:${SCHEDULE}`)).toBeGreaterThan(0);
    expect(mark(host)?.getAttribute("data-variant")).toBe("paused");
  });

  test("a paused schedule keeps polling, so a resume shows too", async () => {
    server.enabled = false;
    const host = await mountChip(`/schedules/${SCHEDULE}`, [
      ["scheduled-task", SCHEDULE],
      { id: SCHEDULE, name: "Nightly digest", enabled: false } as ScheduledTask,
    ]);
    expect(mark(host)?.getAttribute("data-variant")).toBe("paused");

    server.enabled = true;
    await elapse(POLL_WINDOW);
    expect(count(`schedule:${SCHEDULE}`)).toBeGreaterThan(0);
    expect(host.querySelector("[data-slot=task-status-icon]")).toBeNull();
  });

  test("a failed workflow run retried under the same id turns active", async () => {
    const host = await mountChip(`/workflow-runs/${RUN}`, [
      ["workflow-run", RUN, "slim"],
      { id: RUN, status: "failed", steps: [] },
    ]);
    expect(mark(host)?.getAttribute("data-variant")).toBe("failed");

    server.runStatus = "running";
    await elapse(POLL_WINDOW);
    expect(count(`run:${RUN}`)).toBeGreaterThan(0);
    expect(mark(host)?.getAttribute("data-variant")).toBe("active");
  });

  test("a completed workflow run is final: no reads", async () => {
    server.runStatus = "completed";
    const host = await mountChip(`/workflow-runs/${RUN}`, [
      ["workflow-run", RUN, "slim"],
      { id: RUN, status: "completed", steps: [] },
    ]);
    await elapse(POLL_WINDOW);
    expect(reads).toEqual([]);
    expect(mark(host)?.getAttribute("data-variant")).toBe("done");
  });

  test("task, session and script run chips read the cache only", async () => {
    const task = { id: TASK, task: "Ship it", status: "in_progress" } as AgentTask;
    for (const [path, key, data] of [
      [`/tasks/${TASK}`, ["task", TASK], task],
      [`/sessions/${TASK}`, ["task", TASK], task],
      [`/script-runs/${RUN}`, ["script-run", RUN], { run: { scriptName: "x", status: "running" } }],
    ] as const) {
      const host = await mountChip(path, [key, data]);
      await elapse(POLL_WINDOW);
      expect(mark(host)?.getAttribute("data-variant")).toBe("active");
      await unmount();
    }
    expect(reads).toEqual([]);
  });

  test("a deferred task shows its PR wait's mark, a legacy row the waiting ring", async () => {
    const pr = await mountChip(`/tasks/${TASK}`, [
      ["task", TASK],
      {
        id: TASK,
        task: "Ship it",
        status: "completed",
        statusKind: "deferred",
        deferredWait: {
          kind: "event",
          source: "github",
          event: "vcs.pr.checks_done",
          repo: "acme/widget",
          number: 7,
        },
      } as AgentTask,
    ]);
    const wait = pr.querySelector("[data-slot=wait-event-icon]");
    expect(wait?.getAttribute("data-kind")).toBe("checks");
    expect(wait?.getAttribute("aria-label")).toBe("Waiting on CI · PR #7");
    await unmount();

    const legacy = await mountChip(`/tasks/${TASK}`, [
      ["task", TASK],
      {
        id: TASK,
        task: "Ship it",
        status: "completed",
        deferredAt: "2026-12-10T17:20:04.791Z",
      } as AgentTask,
    ]);
    expect(mark(legacy)?.getAttribute("data-variant")).toBe("waiting");
    expect(mark(legacy)?.getAttribute("aria-label")).toBe("Deferred");
  });
});
