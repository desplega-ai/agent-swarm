import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode, useLayoutEffect } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const agentsModule = await import("../../api/hooks/use-agents");
const reposModule = await import("../../api/hooks/use-repos");
const tasksModule = await import("../../api/hooks/use-tasks");
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
mock.module("@/lib/config", () => require("../../lib/config"));
mock.module("@/api/hooks/use-agents", () => ({
  ...agentsModule,
  useAgents: () => ({
    data: [
      { id: "worker", name: "Synthetic OpenCode worker", provider: "opencode" },
      { id: "other", name: "Other worker", provider: "claude" },
    ],
  }),
}));
mock.module("@/api/hooks/use-repos", () => ({ ...reposModule, useRepos: () => ({ data: [] }) }));
mock.module("@/api/hooks/use-tasks", () => ({
  ...tasksModule,
  useTasks: () => ({ data: { tasks: [] } }),
}));
mock.module("./task-effort-field", () => ({ TaskEffortField: () => null }));
mock.module("@/components/sessions/mention-menu", () => ({
  MentionPrefetch: () => null,
  MentionMenu: () => null,
  getMentionSuggestions: () => [],
}));
mock.module("@/components/shared/animated-reveal", () => ({
  AnimatedReveal: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? children : null,
}));
const { CreateTaskDialog } = await import("./create-task-dialog");
const { TooltipProvider } = await import("../../components/ui/tooltip");
const { default: userEvent } = await import("@testing-library/user-event");
const { api } = await import("../../api/client");
const { taskCreateInput } = await import("./task-create-input");
const { setEmbedConnection, clearEmbedConnection } = await import("../../lib/config");
afterAll(async () => GlobalRegistrator.unregister());

test("OpenCode create-task form forwards the optional native ID", async () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const submitted: Array<{ opencodeAgent: string }> = [];
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <TooltipProvider>
            <CreateTaskDialog
              open
              onOpenChange={() => {}}
              isPending={false}
              initialValues={{
                task: "Synthetic review",
                agentId: "worker",
                opencodeAgent: "",
              }}
              onSubmit={async (value) => {
                submitted.push(value);
              }}
            />
          </TooltipProvider>
        </MemoryRouter>,
      ),
    );
    const advanced = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Advanced settings"),
    );
    await act(async () => advanced?.click());
    const input = document.querySelector<HTMLInputElement>(
      'input[placeholder="Default (swarm), e.g. project-reviewer"]',
    );
    expect(input?.value).toBe("");
    // Flush each controlled-input update before the next key. One outer act
    // batches the whole userEvent sequence in happy-dom, unlike browser events.
    for (const key of "team/reviewer") {
      await act(async () => {
        await userEvent.type(input!, key);
      });
    }
    expect(input?.value).toBe("team/reviewer");
    const submit = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Create task"),
    );
    await act(async () => submit?.click());
    expect(submitted[0]?.opencodeAgent).toBe("team/reviewer");
    const assignee = document.querySelector<HTMLButtonElement>('[aria-label="Assign to agent"]');
    await act(async () => assignee?.click());
    const other = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) =>
      option.textContent?.includes("Other worker"),
    );
    await act(async () => other?.click());
    expect(
      document.querySelector('input[placeholder="Default (swarm), e.g. project-reviewer"]'),
    ).toBeNull();
    await act(async () => submit?.click());
    expect(submitted.at(-1)?.opencodeAgent).toBe("");
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});

test("Tasks page input mapping and actual API client preserve selector and omit blank", async () => {
  setEmbedConnection({ name: "Synthetic", apiUrl: "http://127.0.0.1:9", apiKey: "synthetic" });
  const requests: Array<Record<string, unknown>> = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "synthetic-task" });
  }) as typeof fetch;
  const form = {
    task: "Synthetic review",
    agentId: "worker",
    opencodeAgent: "team/reviewer",
    taskType: "",
    tags: "",
    priority: 50,
    dependsOn: [],
    modelTier: "",
    effort: "",
    vcsRepo: "",
  };
  try {
    await api.createTask(taskCreateInput(form));
    await api.createTask(taskCreateInput({ ...form, opencodeAgent: "" }));
    expect(requests[0]?.opencodeAgent).toBe("team/reviewer");
    expect(requests[1]).not.toHaveProperty("opencodeAgent");
  } finally {
    globalThis.fetch = previous;
    clearEmbedConnection();
  }
});

test("server denial stays visible in the create dialog", async () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <TooltipProvider>
            <CreateTaskDialog
              open
              isPending={false}
              onOpenChange={() => {}}
              initialValues={{ task: "Synthetic", agentId: "worker" }}
              onSubmit={async () => {
                throw new Error("Native OpenCode agent is not permitted");
              }}
            />
          </TooltipProvider>
        </MemoryRouter>,
      ),
    );
    const submit = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Create task"),
    );
    await act(async () => submit?.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("not permitted");
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});
