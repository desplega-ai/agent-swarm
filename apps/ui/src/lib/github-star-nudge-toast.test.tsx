import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Stats } from "../api/types";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Query polling, React DOM, and Sonner must detect the browser after the DOM exists.
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createRoot } = await import("react-dom/client");
const { Toaster, toast } = await import("sonner");

const API = "https://api.example.test";
const USER = "user-1";
let apiUrl = API;
let userId: string | null = USER;
let state: "pending" | "needs-pick" | "ready" = "ready";
let statsResponse: () => Promise<Stats>;
const fetchStats = mock(() => statsResponse());
mock.module("../api/client", () => ({ api: { fetchStats } }));
mock.module("@/api/hooks/use-stats", () => require("../api/hooks/use-stats"));
mock.module("@/contexts/current-user-context", () => ({
  useCurrentUser: () => ({ state, userId }),
}));
mock.module("../hooks/use-config", () => ({ useConfig: () => ({ config: { apiUrl } }) }));
mock.module("@/hooks/use-config", () => require("../hooks/use-config"));
mock.module("@/hooks/use-dismissible-card", () => require("../hooks/use-dismissible-card"));
const { GitHubStarNudge } = await import("./github-star-nudge-toast");

function stats(total: number): Stats {
  return {
    agents: { total: 0, idle: 0, busy: 0, offline: 0 },
    tasks: { total, pending: 0, in_progress: 0, paused: 0, completed: 0, failed: 0 },
  };
}

const doneKey = (swarm = API, user = USER) => `swarm:v1:${swarm}:github-star-nudge:${user}:done`;
const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));
const starToasts = () =>
  [...document.querySelectorAll<HTMLElement>("[data-sonner-toast]")].filter(
    (el) => el.textContent?.includes("Enjoying agent-swarm?") && el.dataset.removed !== "true",
  );
async function waitForStarToasts(count: number) {
  const deadline = Date.now() + 2000;
  while (starToasts().length !== count && Date.now() < deadline) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 25)));
  }
  expect(starToasts()).toHaveLength(count);
}

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: InstanceType<typeof QueryClient>;
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <GitHubStarNudge />
        <Toaster />
      </QueryClientProvider>,
    ),
  );
  await tick();
}
async function refreshStats(total: number) {
  statsResponse = async () => stats(total);
  await act(async () => client.refetchQueries({ queryKey: ["stats"] }));
  await tick();
}

beforeEach(() => {
  localStorage.clear();
  apiUrl = API;
  userId = USER;
  state = "ready";
  statsResponse = async () => stats(5);
  fetchStats.mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    toast.dismiss();
    client.clear();
  });
  host.remove();
});
afterAll(async () => GlobalRegistrator.unregister());

describe("automatic GitHub star nudge", () => {
  test("stays hidden below five tasks and opens when polling crosses five", async () => {
    statsResponse = async () => stats(4);
    await render();
    expect(starToasts()).toHaveLength(0);
    await refreshStats(5);
    await waitForStarToasts(1);
    await refreshStats(6);
    await waitForStarToasts(1);
  });

  test("Star on GitHub opens the repo and persists dismissal", async () => {
    const opened: unknown[][] = [];
    const realOpen = window.open;
    window.open = ((...args: unknown[]) => {
      opened.push(args);
      return null;
    }) as typeof window.open;
    try {
      await render();
      await act(async () =>
        starToasts()[0]?.querySelector<HTMLButtonElement>("[data-slot=button]")?.click(),
      );
      await tick();
      expect(opened).toEqual([
        ["https://github.com/desplega-ai/agent-swarm", "_blank", "noopener,noreferrer"],
      ]);
      expect(localStorage.getItem(doneKey())).toBe("1");
      await refreshStats(10);
      expect(starToasts()).toHaveLength(0);
    } finally {
      window.open = realOpen;
    }
  });
});
