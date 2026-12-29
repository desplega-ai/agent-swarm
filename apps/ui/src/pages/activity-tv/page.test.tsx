import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode, useSyncExternalStore } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const pass = ({ children }: { children?: ReactNode }) => <>{children}</>;

// The access check as a tiny store, so a test can end access while the page is up.
let accessEnded = false;
const accessListeners = new Set<() => void>();
function endAccess() {
  accessEnded = true;
  for (const listener of accessListeners) listener();
}
mock.module("@/components/layout/use-access-check", () => ({
  useAccessCheck: () => ({
    ended: useSyncExternalStore(
      (listener) => {
        accessListeners.add(listener);
        return () => accessListeners.delete(listener);
      },
      () => accessEnded,
    ),
    checking: false,
    retry: () => {},
  }),
}));
mock.module("@/components/layout/access-ended-screen", () => ({
  AccessEndedScreen: () => <div data-access-ended>Access ended</div>,
}));
mock.module("@/hooks/use-config", () => ({
  useConfig: () => ({ isConfigured: true, config: { apiUrl: "http://api", apiKey: "k" } }),
}));
mock.module("@/app/status-context", () => ({
  StatusProvider: pass,
  useOptionalStatusContext: () => null,
}));
mock.module("@/components/layout/section-route", () => ({ SectionRoute: pass }));
mock.module("@/components/ui/tooltip", () => ({
  Tooltip: pass,
  TooltipTrigger: pass,
  TooltipContent: () => null,
}));
mock.module("@/lib/command-palette/routes-context", () => ({ useCanSeeHref: () => true }));
mock.module("@/api/client", () => ({ api: {} }));
mock.module("@/components/shared/agent-avatar", () => ({ AgentAvatar: () => null }));
mock.module("@/components/shared/empty-state", () => ({
  EmptyState: ({ title }: { title: string }) => <p>{title}</p>,
}));
mock.module("@/components/shared/task-status-icon", () => ({ TaskStatusIcon: () => null }));
mock.module("@/components/ui/popover", () => ({
  Popover: pass,
  PopoverTrigger: pass,
  PopoverContent: () => null,
}));
mock.module("@/components/kibo-ui/spinner", () => ({ Spinner: () => <span>spinner</span> }));
mock.module("@/components/ui/skeleton", () => ({ Skeleton: () => <span /> }));
let tasksLoading = false;
mock.module("@/api/hooks/use-tasks", () => ({
  useTasks: () =>
    tasksLoading
      ? { data: undefined, isLoading: true }
      : { data: { tasks: [], total: 0 }, isLoading: false },
}));
mock.module("@/api/hooks/use-agents", () => ({
  useAgents: () => ({ data: [], isLoading: false }),
}));

// The real modules: a root `bun test` does not resolve the `@/` alias by itself.
// Stubs first, then leaves before importers: a module another test file already
// loaded runs its factory at once.
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/task-title", () => require("../../lib/task-title"));
mock.module("@/lib/format-tokens", () => require("../../lib/format-tokens"));
mock.module("@/lib/format-duration-ms", () => require("../../lib/format-duration-ms"));
mock.module("@/lib/cost-format", () => require("../../lib/cost-format"));
mock.module("@/lib/status-labels", () => require("../../lib/status-labels"));
mock.module("@/lib/activity-density", () => require("../../lib/activity-density"));
mock.module("@/hooks/use-mobile", () => require("../../hooks/use-mobile"));
mock.module("@/hooks/use-minute-clock", () => require("../../hooks/use-minute-clock"));
mock.module("@/hooks/use-idle", () => require("../../hooks/use-idle"));
mock.module("@/hooks/use-url-search-state", () => require("../../hooks/use-url-search-state"));
mock.module("@/hooks/use-element-width", () => require("../../hooks/use-element-width"));
mock.module("@/components/shared/meta-items", () => require("../../components/shared/meta-items"));
mock.module("@/components/ui/button", () => require("../../components/ui/button"));
mock.module("@/components/ui/segmented-control", () =>
  require("../../components/ui/segmented-control"),
);
mock.module("@/components/home/home-widget", () => require("../../components/home/home-widget"));
mock.module("@/components/home/activity-view", () =>
  require("../../components/home/activity-view"),
);
mock.module("@/components/home/activity-density", () =>
  require("../../components/home/activity-density"),
);
mock.module("@/components/dashboard/agent-activity-timeline", () =>
  require("../../components/dashboard/agent-activity-timeline"),
);

const { default: ActivityTvPage } = await import("./page");

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  accessEnded = false;
  tasksLoading = false;
  window.localStorage.clear();
});

async function render(node: ReactNode) {
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
}

test("access ended: the cached activity leaves the screen for the access-ended screen", async () => {
  await render(<ActivityTvPage />);
  expect(container.textContent).toContain("Swarm activity");

  await act(async () => endAccess());
  expect(container.querySelector("[data-access-ended]")).not.toBeNull();
  expect(container.textContent).not.toContain("Swarm activity");
});
