import { afterAll, expect, jest, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { environmentManager, QueryClient, QueryClientProvider } = await import(
  "@tanstack/react-query"
);
// query-core decides "server, no timers" when it is first imported; another test file in the
// same process may have imported it before any DOM existed.
const wasServer = environmentManager.isServer();
environmentManager.setIsServer(() => false);

/** What the server holds now; a test edits it between polls. */
const server = { revision: 1, consecutiveFailures: 0 };
const reads: string[] = [];
const api = {
  fetchWorkflow: async (id: string) => {
    reads.push(`workflow:${id}`);
    return { id, revision: server.revision };
  },
  fetchRuntimePools: async () => {
    reads.push("pools");
    return [{ id: "p1", consecutiveFailures: server.consecutiveFailures }];
  },
  fetchRuntimePool: async (id: string) => {
    reads.push(`pool:${id}`);
    return { id, consecutiveFailures: server.consecutiveFailures };
  },
};
mock.module("../client", () => ({ api, RuntimePoolApiError: class extends Error {} }));
mock.module("sonner", () => ({ toast: { error: () => {}, success: () => {} } }));
const { LIVE_POLL_MS } = await import("./live-poll");
const { useWorkflow } = await import("./use-workflows");
const { useRuntimePool, useRuntimePools } = await import("./use-runtime-pools");

afterAll(() => {
  environmentManager.setIsServer(() => wasServer);
  GlobalRegistrator.unregister();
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

test("the workflow page and both pool health views pick up a server change within one poll; name readers stay unpolled", async () => {
  jest.useFakeTimers();
  // The production defaults: no app-wide poll.
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 2000, retry: false } },
  });
  const seen: Record<string, unknown> = {};
  function Views() {
    seen.page = (
      useWorkflow("wf", { refetchInterval: LIVE_POLL_MS }).data as { revision?: number }
    )?.revision;
    seen.list = useRuntimePools(true, {
      refetchInterval: LIVE_POLL_MS,
    }).data?.[0]?.consecutiveFailures;
    seen.detail = useRuntimePool("p1").data?.consecutiveFailures;
    // A breadcrumb or favorite: the name of another workflow, read once.
    useWorkflow("named");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Views />
        </QueryClientProvider>,
      );
    });
    await elapse(0);
    expect(seen).toEqual({ page: 1, list: 0, detail: 0 });

    server.revision = 2;
    server.consecutiveFailures = 3;
    await elapse(LIVE_POLL_MS);
    expect(seen).toEqual({ page: 2, list: 3, detail: 3 });
    expect(reads.filter((read) => read === "workflow:named")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    jest.useRealTimers();
  }
});
