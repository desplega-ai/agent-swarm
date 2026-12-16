import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");

/** Every agent read, as the route it would hit. */
const reads: string[] = [];
const api = {
  fetchAgents: async () => {
    reads.push("/api/agents");
    return { agents: [{ id: "a1", name: "Researcher" }] };
  },
  fetchAgent: async (id: string) => {
    reads.push(`/api/agents/${id}`);
    return { id, name: "Extension" };
  },
};
mock.module("../client", () => ({ api }));
mock.module("sonner", () => ({ toast: { error: () => {}, success: () => {} } }));
const { useAgentSummary } = await import("./use-agents");

afterAll(() => GlobalRegistrator.unregister());

async function namesFor(ids: string[]): Promise<(string | undefined)[]> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const names: (string | undefined)[] = [];
  function Probe({ id, index }: { id: string; index: number }) {
    names[index] = useAgentSummary(id)?.name;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          {ids.map((id, index) => (
            <Probe key={`${id}-${index}`} id={id} index={index} />
          ))}
        </QueryClientProvider>,
      );
    });
    // Wait for the reads to settle rather than sleeping a fixed time: a by-id
    // read only starts after the list read resolves, so a slow runner needs
    // more than one tick. Stop at the first render where every probe has a name.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && ids.some((_, index) => names[index] === undefined)) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    return names;
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
}

test("every avatar of a listed agent reads the one agent list, never the agent by id", async () => {
  reads.length = 0;
  expect(await namesFor(["a1", "a1", "a1"])).toEqual(["Researcher", "Researcher", "Researcher"]);
  expect(reads).toEqual(["/api/agents"]);
});

test("an agent the list leaves out is read once by id", async () => {
  reads.length = 0;
  expect(await namesFor(["ext:mail", "ext:mail"])).toEqual(["Extension", "Extension"]);
  expect(reads).toEqual(["/api/agents", "/api/agents/ext:mail"]);
});
