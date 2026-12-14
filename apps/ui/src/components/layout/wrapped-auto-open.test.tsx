import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Query focus tracking and React DOM must detect the browser after the DOM exists.
const { QueryClient, QueryClientProvider, focusManager } = await import("@tanstack/react-query");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router-dom");
afterAll(async () => {
  setSystemTime();
  await GlobalRegistrator.unregister();
});

const API = "https://api.example.test";
/** `MIN("createdAt")` over agent_tasks: null while the swarm has no task. */
let firstTaskAt: string | null = null;
const dbQuery = mock(async (sql: string) => ({
  rows: [[sql.includes("MIN") ? firstTaskAt : 1]],
  dialect: "sqlite",
}));
mock.module("@/api/client", () => ({ api: { dbQuery } }));
mock.module("@/api/hooks/use-db-query", () => ({
  useDbDialect: () => ({ data: "sqlite", isError: false }),
}));
mock.module("@/lib/use-can", () => ({ useCanRequest: () => true, useIsAdmin: () => true }));
mock.module("@/lib/deployment-config", () => require("../../lib/deployment-config"));
mock.module("@/api/hooks/use-onboarding", () => ({ useOnboardingOwnsFirstRun: () => false }));
mock.module("@/contexts/current-user-context", () => ({
  useCurrentUser: () => ({ state: "ready", userId: "user-1" }),
}));
mock.module("../../hooks/use-config", () => ({ useConfig: () => ({ config: { apiUrl: API } }) }));
mock.module("@/hooks/use-config", () => require("../../hooks/use-config"));
mock.module("@/hooks/use-dismissible-card", () => require("../../hooks/use-dismissible-card"));
mock.module("@/pages/wrapped/data/access", () => require("../../pages/wrapped/data/access"));
const { WrappedAutoOpen } = await import("./wrapped-auto-open");

const DAY = 24 * 60 * 60 * 1000;
const FIRST_TASK = new Date(2026, 11, 2, 9, 0, 0);
const openedKey = `swarm:v1:${API}:wrapped-auto-open:2026:user-1`;
/** Past SETTLE_MS, so a scheduled auto-open has fired. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 1400)));

let search = "";
function Search() {
  search = useLocation().search;
  return null;
}

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: InstanceType<typeof QueryClient>;
async function mount(url: string) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[url]}>
          <WrappedAutoOpen />
          <Search />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
}
async function refocus() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

beforeEach(() => {
  localStorage.clear();
  firstTaskAt = null;
  search = "";
  setSystemTime(new Date(2026, 11, 3, 12, 0, 0));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    client.clear();
  });
  host.remove();
});

describe("WrappedAutoOpen on a fresh swarm", () => {
  test("an empty swarm that reaches day seven opens Wrapped after a refocus", async () => {
    await mount("/");
    await settle();
    expect(search).toBe("");

    // The first task arrives, then a week passes in the same dashboard session.
    firstTaskAt = FIRST_TASK.toISOString();
    setSystemTime(new Date(FIRST_TASK.getTime() + 7 * DAY + 60_000));
    await refocus();
    await settle();

    expect(search).toBe("?wrapped=2026");
    expect(localStorage.getItem(openedKey)).toBe("1");
  });

  test("a shared link opened before day seven counts as the first time", async () => {
    firstTaskAt = FIRST_TASK.toISOString();
    await mount("/?wrapped=2026");
    await settle();
    expect(localStorage.getItem(openedKey)).toBe("1");

    // Day seven: a new dashboard load does not open it again.
    await act(async () => root.unmount());
    root = createRoot(host);
    client.clear();
    setSystemTime(new Date(FIRST_TASK.getTime() + 8 * DAY));
    await mount("/");
    await settle();
    expect(search).toBe("");
  });
});
