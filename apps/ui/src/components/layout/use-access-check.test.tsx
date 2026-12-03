import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const CONFIG = { apiUrl: "https://swarm.acme.com", apiKey: "aswt_abcd1234" }; // gitleaks:allow (fake test key)
const OTHER = { apiUrl: "https://swarm.acme.com", apiKey: "aswt_wxyz9876" }; // gitleaks:allow (fake test key)
/** The connection `useConfig` answers with. */
let config = CONFIG;
let answer: "accepted" | "rejected" | "offline" = "rejected";
let checks = 0;

mock.module("@/hooks/use-config", () => ({ useConfig: () => ({ config }) }));
mock.module("@/api/client", () => ({
  api: {
    checkAccess: async () => {
      checks += 1;
      if (answer === "offline") throw new Error("Failed to fetch");
      return answer;
    },
  },
}));
// The real module: a root `bun test` does not resolve the `@/` alias by itself.
mock.module("@/api/access-rejection", () => require("../../api/access-rejection"));

const { REFUSAL_REFETCH_GAP_MS, useAccessCheck, useWhoamiRefetchOnRefusal } = await import(
  "./use-access-check"
);
const {
  accessId,
  allUsersWhoamiQueryKey,
  noteForbidden,
  noteUnauthorized,
  setAccessEnded,
  whoamiQueryKey,
} = await import("../../api/access-rejection");

const ID = accessId(CONFIG);
const BEARER = { Authorization: `Bearer ${CONFIG.apiKey}` };
let state: ReturnType<typeof useAccessCheck> | null = null;
let invalidations = 0;
/** The query keys of each `refetchQueries` call, with `exact`. */
let refetches: unknown[] = [];
let root: ReturnType<typeof createRoot> | null = null;

/** A whoami query of the active connection, when a test mounts one. */
let whoamiQuery: (() => Promise<unknown>) | null = null;

function WhoamiQuery({ queryFn }: { queryFn: () => Promise<unknown> }) {
  useQuery({
    queryKey: whoamiQueryKey(config.apiUrl, config.apiKey),
    queryFn,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return null;
}

function Probe() {
  state = useAccessCheck();
  useWhoamiRefetchOnRefusal();
  return whoamiQuery ? <WhoamiQuery queryFn={whoamiQuery} /> : null;
}

let client: QueryClient;

/** Mount, or render again after `config` changed. `real`: keep the client's own refetch. */
async function mount({ real = false } = {}) {
  if (root) {
    await act(async () =>
      root?.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      ),
    );
    return;
  }
  client = new QueryClient();
  const invalidate = client.invalidateQueries.bind(client);
  client.invalidateQueries = ((...args: Parameters<typeof invalidate>) => {
    invalidations += 1;
    return invalidate(...args);
  }) as typeof client.invalidateQueries;
  if (!real) {
    client.refetchQueries = (async (filters?: { queryKey?: unknown; exact?: boolean }) => {
      refetches.push([filters?.queryKey, filters?.exact]);
    }) as typeof client.refetchQueries;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
}

/** Report 401s from the API, then let the debounced check run. */
async function rejectBurst(count = 1) {
  for (let i = 0; i < count; i++) {
    noteUnauthorized(`${CONFIG.apiUrl}/api/tasks`, BEARER, CONFIG, "http://localhost:5274");
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
}

beforeEach(() => {
  answer = "rejected";
  checks = 0;
  invalidations = 0;
  refetches = [];
  config = CONFIG;
  whoamiQuery = null;
  setAccessEnded(ID, false);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  state = null;
});

describe("useAccessCheck", () => {
  test("a burst of 401s runs one check, and a rejected check ends access", async () => {
    await mount();
    expect(state?.ended).toBe(false);
    await rejectBurst(5);
    expect(checks).toBe(1);
    expect(state?.ended).toBe(true);
  });

  test("a 401 the check does not confirm leaves the shell alone", async () => {
    answer = "accepted";
    await mount();
    await rejectBurst();
    expect(checks).toBe(1);
    expect(state?.ended).toBe(false);
    expect(invalidations).toBe(0);
  });

  test("a network failure keeps the current state", async () => {
    answer = "offline";
    await mount();
    await rejectBurst();
    expect(state?.ended).toBe(false);
  });

  test("Try again brings the shell back once the key works, and refetches", async () => {
    await mount();
    await rejectBurst();
    expect(state?.ended).toBe(true);
    answer = "accepted";
    await act(async () => {
      state?.retry();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(state?.ended).toBe(false);
    expect(invalidations).toBe(1);
  });

  test("a return to the tab checks again while access is ended", async () => {
    await mount();
    await rejectBurst();
    answer = "accepted";
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(checks).toBe(2);
    expect(state?.ended).toBe(false);
  });

  test("401s of another connection are not this one's", async () => {
    await mount();
    noteUnauthorized(
      "https://other.example/api/tasks",
      { Authorization: "Bearer other-key" },
      { apiUrl: "https://other.example", apiKey: "other-key" },
      "http://localhost:5274",
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(checks).toBe(0);
  });
});

const ADMISSION = { error: "Forbidden: admission: missing permission 'task.create.own'" };
const ORIGIN = "http://localhost:5274";

/** Report an admission refusal of a task write that `connection` sent. */
function refuse(connection = CONFIG, path = "/api/tasks") {
  noteForbidden(
    `${connection.apiUrl}${path}`,
    { Authorization: `Bearer ${connection.apiKey}` },
    connection,
    ORIGIN,
    { ...ADMISSION },
  );
}

/** Freezes `Date.now`; returns a function that moves it. */
function frozenClock() {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  return {
    advance: (ms: number) => {
      now += ms;
    },
    restore: () => {
      Date.now = realNow;
    },
  };
}

describe("useWhoamiRefetchOnRefusal", () => {
  const keys = (connection: typeof CONFIG) => [
    [whoamiQueryKey(connection.apiUrl, connection.apiKey), true],
    [allUsersWhoamiQueryKey(connection), true],
  ];

  test("an admission 403 refetches both whoami queries by their keys, once per window", async () => {
    await mount();
    const clock = frozenClock();
    try {
      refuse();
      refuse();
      expect(refetches).toEqual(keys(CONFIG));
      clock.advance(REFUSAL_REFETCH_GAP_MS - 1);
      refuse();
      expect(refetches).toHaveLength(2);
      clock.advance(1);
      refuse();
      expect(refetches).toHaveLength(4);
    } finally {
      clock.restore();
    }
    // No access check: the key still works.
    expect(checks).toBe(0);
  });

  test("a switched connection starts with its own window, and ignores the old one's refusals", async () => {
    await mount();
    const clock = frozenClock();
    try {
      refuse();
      expect(refetches).toEqual(keys(CONFIG));
      config = OTHER;
      await mount();
      // A late answer of a request the old connection sent.
      refuse(CONFIG);
      expect(refetches).toHaveLength(2);
      refuse(OTHER);
      expect(refetches).toEqual([...keys(CONFIG), ...keys(OTHER)]);
    } finally {
      clock.restore();
    }
  });

  test("a switch back to an earlier connection inside the window refetches at once", async () => {
    await mount();
    const clock = frozenClock();
    try {
      refuse();
      expect(refetches).toEqual(keys(CONFIG));
      config = OTHER;
      await mount();
      config = CONFIG;
      await mount();
      // Still inside the first connection's 5 s window: its old refetch must not hold this one back.
      refuse(CONFIG);
      expect(refetches).toEqual([...keys(CONFIG), ...keys(CONFIG)]);
    } finally {
      clock.restore();
    }
  });

  test("a delayed refusal of whoami itself never starts another refetch", async () => {
    let calls = 0;
    const clock = frozenClock();
    whoamiQuery = async () => {
      calls += 1;
      if (calls === 1) return { kind: "user" };
      // The refetch answers 403 after the window: no loop, even then.
      clock.advance(REFUSAL_REFETCH_GAP_MS + 1_000);
      if (calls < 6) refuse(CONFIG, "/api/whoami");
      throw new Error("Failed to resolve whoami: 403");
    };
    try {
      await mount({ real: true });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(calls).toBe(1);
      await act(async () => {
        refuse();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(calls).toBe(2);
    } finally {
      clock.restore();
    }
  });
});
