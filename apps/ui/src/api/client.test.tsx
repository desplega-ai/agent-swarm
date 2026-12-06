import { afterEach, describe, expect, mock, test } from "bun:test";

const TEST_CONNECTION = { id: "test", apiUrl: "https://api.example.test", apiKey: "" };
// The client sends no request before a connection exists. A test sets this to null.
let activeConnection: typeof TEST_CONNECTION | null = TEST_CONNECTION;
// A test that needs a saved key sets one.
let config = { apiUrl: "https://api.example.test", apiKey: "" };

mock.module("@/lib/config", () => ({
  getConfig: () => config,
  getActiveConnection: () => activeConnection,
}));

const { dehydrate, QueryClient } = await import("@tanstack/react-query");
const { shouldPersistQuery } = await import("../app/query-persistence");
const { ALL_WORKFLOW_RUNS_CONCURRENCY, api } = await import("./client");
const { accessId, subscribeAdmissionRefusal, subscribeKeyRejection } = await import(
  "./access-rejection"
);

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  activeConnection = TEST_CONNECTION;
  config = { apiUrl: "https://api.example.test", apiKey: "" };
});

describe("a 401 from the API", () => {
  const KEY = "aswt_token-1234";
  const unauthorized = async () =>
    new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });

  /** Run `call`, return the access ids reported as rejected meanwhile. */
  async function rejections(call: () => Promise<unknown>): Promise<string[]> {
    const seen: string[] = [];
    const stop = subscribeKeyRejection((id) => seen.push(id));
    try {
      await call().catch(() => undefined);
    } finally {
      stop();
    }
    return seen;
  }

  test("reports the saved key as rejected", async () => {
    config = { apiUrl: "https://api.example.test", apiKey: KEY };
    globalThis.fetch = unauthorized as unknown as typeof fetch;
    expect(await rejections(() => api.whoami())).toEqual([accessId(config)]);
  });

  test("other statuses report nothing", async () => {
    config = { apiUrl: "https://api.example.test", apiKey: KEY };
    for (const status of [403, 404, 500]) {
      globalThis.fetch = (async () => new Response("{}", { status })) as unknown as typeof fetch;
      expect(await rejections(() => api.whoami())).toEqual([]);
    }
  });

  test("checkAccess reads 401 as rejected, without reporting itself", async () => {
    config = { apiUrl: "https://api.example.test", apiKey: KEY };
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return unauthorized();
    }) as unknown as typeof fetch;
    let result: string | undefined;
    const seen = await rejections(async () => {
      result = await api.checkAccess(config);
    });
    expect(result).toBe("rejected");
    expect(seen).toEqual([]);
    expect(urls).toEqual(["https://api.example.test/api/whoami"]);
  });
});

describe("a 403 from the API", () => {
  const KEY = "aswt_token-1234";

  /** Run `call`, return the access ids reported as admission refusals meanwhile. */
  async function refusals(body: unknown): Promise<string[]> {
    config = { apiUrl: "https://api.example.test", apiKey: KEY };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), { status: 403 })) as unknown as typeof fetch;
    const seen: string[] = [];
    const stop = subscribeAdmissionRefusal((id) => seen.push(id));
    try {
      await api.createTask({ task: "x" }).catch(() => undefined);
      // The body is read from a copy, after the caller got the response.
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      stop();
    }
    return seen;
  }

  test("an admission refusal is reported, so the shell refetches whoami", async () => {
    const admission = { error: "Forbidden: admission: missing permission 'task.create.own'" };
    expect(await refusals(admission)).toEqual([accessId(config)]);
  });

  test("a refusal of whoami itself is not: a refetch would loop", async () => {
    config = { apiUrl: "https://api.example.test", apiKey: KEY };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Forbidden: admission: missing permission 'x'" }), {
        status: 403,
      })) as unknown as typeof fetch;
    const seen: string[] = [];
    const stop = subscribeAdmissionRefusal((id) => seen.push(id));
    try {
      await api.whoami().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      stop();
    }
    expect(seen).toEqual([]);
  });

  test("names the connection that sent the request, even after a switch", async () => {
    const sender = { apiUrl: "https://api.example.test", apiKey: KEY };
    config = sender;
    globalThis.fetch = (async () => {
      // The tab switches connections while the request runs.
      config = { apiUrl: "https://api.example.test", apiKey: "aswt_other-9999" };
      return new Response(
        JSON.stringify({ error: "Forbidden: admission: missing permission 'task.create.own'" }),
        { status: 403 },
      );
    }) as unknown as typeof fetch;
    const seen: string[] = [];
    const stop = subscribeAdmissionRefusal((id) => seen.push(id));
    try {
      await api.createTask({ task: "x" }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      stop();
    }
    expect(seen).toEqual([accessId(sender)]);
  });
});

describe("whoami", () => {
  test("asks with the connection it is given, not the stored one", async () => {
    config = { apiUrl: "https://api.example.test", apiKey: "aswt_stored-1111" };
    let request: { url: string; auth: string | null } | undefined;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      request = { url, auth: new Headers(init?.headers).get("authorization") };
      return Response.json({ kind: "user", user: null });
    }) as unknown as typeof fetch;
    await api.whoami({ apiUrl: "https://other.example.test", apiKey: "aswt_pending-2222" });
    expect(request).toEqual({
      url: "https://other.example.test/api/whoami",
      auth: "Bearer aswt_pending-2222",
    });
  });
});

describe("respondToApprovalRequest", () => {
  test("sends the picked name only as the unverified respondedBy claim", async () => {
    let body: unknown;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ approvalRequest: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await api.respondToApprovalRequest("request-id", { q1: true }, "taras@example.com");
    expect(body).toEqual({ responses: { q1: true }, respondedBy: "taras@example.com" });
  });
});

describe("cancelApprovalRequest", () => {
  test("posts the reason to the cancel route", async () => {
    let request: { url: string; method?: string; body?: unknown } | undefined;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      request = { url, method: init?.method, body: JSON.parse(String(init?.body)) };
      return new Response(
        JSON.stringify({ approvalRequest: {}, alreadyCancelled: false, runCancelled: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    await api.cancelApprovalRequest("request-id", "Discarded from the dashboard");

    expect(request).toEqual({
      url: "https://api.example.test/api/approval-requests/request-id/cancel",
      method: "POST",
      body: { reason: "Discarded from the dashboard" },
    });
  });
});

describe("updateAgentRuntime", () => {
  test("treats a missing runtime route as an unsupported capability", async () => {
    globalThis.fetch = async () => new Response("Not found", { status: 404 });

    await expect(api.fetchAgentRuntime("agent-old-api")).resolves.toBeNull();
  });

  test("sends a Claude transport override with repository context", async () => {
    globalThis.fetch = async (url, init) => {
      expect(url).toBe("https://api.example.test/api/agents/agent-claude/runtime?repoId=repo-1");
      expect(init?.method).toBe("PATCH");
      expect(JSON.parse(String(init?.body))).toEqual({
        harness_provider: "claude",
        model: "claude-opus-4-8",
        allow_custom_model: false,
        claude: { transport: "sdk" },
      });
      return Response.json({ id: "agent-claude" });
    };

    await api.updateAgentRuntime({
      id: "agent-claude",
      repoId: "repo-1",
      harnessProvider: "claude",
      model: "claude-opus-4-8",
      claude: { transport: "sdk" },
    });
  });

  test("sends a model profile without the model, custom flag or effort", async () => {
    globalThis.fetch = async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        harness_provider: "claude",
        profile: "claude-smart",
      });
      return Response.json({ id: "agent-claude" });
    };

    await api.updateAgentRuntime({
      id: "agent-claude",
      harnessProvider: "claude",
      model: "claude-haiku-4-5",
      allowCustomModel: true,
      reasoningEffort: "high",
      profile: "claude-smart",
    });
  });

  test("sends ACP target configuration with its model knob", async () => {
    globalThis.fetch = async (url, init) => {
      expect(url).toBe("https://api.example.test/api/agents/agent-acp/runtime");
      expect(init?.method).toBe("PATCH");
      expect(JSON.parse(String(init?.body))).toEqual({
        harness_provider: "acp",
        model: "custom/model",
        allow_custom_model: false,
        reasoning_effort: null,
        acp: {
          target: "custom",
          command: "custom-agent",
          args: ["--acp"],
          envKeys: ["CUSTOM_API_KEY"],
          modelEnvKey: "CUSTOM_MODEL",
        },
      });
      return Response.json({ id: "agent-acp" });
    };

    await api.updateAgentRuntime({
      id: "agent-acp",
      harnessProvider: "acp",
      model: "custom/model",
      reasoningEffort: null,
      acp: {
        target: "custom",
        command: "custom-agent",
        args: ["--acp"],
        envKeys: ["CUSTOM_API_KEY"],
        modelEnvKey: "CUSTOM_MODEL",
      },
    });
  });
});

describe("submitFeedback", () => {
  const input = {
    submission_id: "attempt-stable-across-retries",
    user_id: "user-1",
    install_id: null,
    installed_at: null,
    org_name: "Acme",
    swarm_version: "1.138.0",
    newsletter_consent: false,
    submitted_at: "2026-09-04T12:00:00.000Z",
  };

  test("falls back to a simple opaque request when the readable request rejects", async () => {
    let call = 0;
    globalThis.fetch = async (url, init) => {
      expect(url).toBe("https://proxy.example.test/v1/feedback");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual(input);

      call += 1;
      if (call === 1) {
        expect(init?.mode).toBeUndefined();
        expect(init?.headers).toEqual({ "Content-Type": "application/json" });
        throw new TypeError("Failed to fetch");
      }

      expect(init?.mode).toBe("no-cors");
      expect(init?.headers).toEqual({ "Content-Type": "text/plain;charset=UTF-8" });
      return new Response(null, { status: 202 });
    };

    await expect(
      api.submitFeedback("https://proxy.example.test/v1/feedback", input),
    ).resolves.toBeUndefined();
    expect(call).toBe(2);
  });

  test("rejects unsafe feedback endpoints before fetching", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(null, { status: 202 });
    };

    for (const endpoint of ["http://evil.example/v1/feedback", "not a URL"]) {
      await expect(api.submitFeedback(endpoint, input)).rejects.toThrow(
        "Invalid feedback endpoint",
      );
    }
    expect(calls).toBe(0);
  });

  test("rejects feedback endpoints that include credentials before fetching", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(null, { status: 202 });
    };

    for (const endpoint of [
      "https://user:password@proxy.example.test/v1/feedback",
      "https://user@proxy.example.test/v1/feedback",
      "https://:password@proxy.example.test/v1/feedback",
    ]) {
      await expect(api.submitFeedback(endpoint, input)).rejects.toThrow(
        "Invalid feedback endpoint",
      );
    }
    expect(calls).toBe(0);
  });
});

describe("fetchAllWorkflowRuns", () => {
  test("reads a few workflows at a time and keeps the newest-first order", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `wf-${i}`);
    let inFlight = 0;
    let peak = 0;
    const runUrls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      if (url.endsWith("/api/workflows")) {
        return new Response(JSON.stringify(ids.map((id) => ({ id }))));
      }
      runUrls.push(url);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      const id = url.split("/api/workflows/")[1]?.split("/")[0] ?? "";
      const n = Number(id.slice(3));
      return new Response(
        JSON.stringify({
          runs: [{ id: `run-${n}`, workflowId: id, startedAt: new Date(n * 1000).toISOString() }],
          page: { hasMore: n === 7 },
        }),
      );
    }) as unknown as typeof fetch;

    const { runs, capped } = await api.fetchAllWorkflowRuns();
    expect(runUrls).toHaveLength(ids.length);
    expect(peak).toBe(ALL_WORKFLOW_RUNS_CONCURRENCY);
    expect(runs.map((run) => run.id)).toEqual(ids.map((_, i) => `run-${19 - i}`));
    expect(capped).toBe(true);
  });

  test("a failed read starts no new reads and rejects after the reads in flight settle", async () => {
    const ids = Array.from({ length: 36 }, (_, i) => `wf-${i}`);
    const runUrls: string[] = [];
    let settledReads = 0;
    globalThis.fetch = (async (url: string) => {
      if (url.endsWith("/api/workflows")) {
        return new Response(JSON.stringify(ids.map((id) => ({ id }))));
      }
      runUrls.push(url);
      if (url.includes("/wf-0/")) return new Response("", { status: 500 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      settledReads += 1;
      return new Response(JSON.stringify({ runs: [], page: { hasMore: false } }));
    }) as unknown as typeof fetch;

    const error = await api.fetchAllWorkflowRuns().catch((err: Error) => err);
    expect((error as Error).message).toBe("Failed to fetch workflow runs: 500");
    // The five reads already in flight finished first; no worker picked up a seventh.
    expect(settledReads).toBe(ALL_WORKFLOW_RUNS_CONCURRENCY - 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runUrls).toHaveLength(ALL_WORKFLOW_RUNS_CONCURRENCY);
  });
});

describe("getPageMeta", () => {
  test("reads the meta route, without the body", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ id: "p1", title: "Plan" }));
    }) as unknown as typeof fetch;
    expect(await api.getPageMeta("p1")).toEqual({ id: "p1", title: "Plan" } as never);
    expect(urls).toEqual(["https://api.example.test/api/pages/p1/meta"]);
  });

  test("an API without the route (404) falls back to the full page, body dropped", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/meta")) return new Response("", { status: 404 });
      return new Response(JSON.stringify({ id: "p1", title: "Plan", body: "<html>" }));
    }) as unknown as typeof fetch;
    expect(await api.getPageMeta("p1")).toEqual({ id: "p1", title: "Plan" } as never);
    expect(urls).toEqual([
      "https://api.example.test/api/pages/p1/meta",
      "https://api.example.test/api/pages/p1",
    ]);
  });

  test("an older API's full page persists as the same slim meta: no body, password hash or design", async () => {
    const meta = {
      id: "p1",
      key: "plan",
      agentId: "a1",
      slug: "plan",
      title: "Plan",
      contentType: "html",
      authMode: "password",
      viewCount: 3,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
      app_url: "https://app.example.test/p/plan",
      api_url: "https://api.example.test/api/pages/p1",
    };
    const full = {
      ...meta,
      body: "<html>",
      passwordHash: "$argon2id$hash",
      theme: "dark",
      themeTokens: { accent: "#f00" },
      designVersion: 2,
    };
    globalThis.fetch = (async (url: string) =>
      url.endsWith("/meta")
        ? new Response("", { status: 404 })
        : new Response(JSON.stringify(full))) as unknown as typeof fetch;
    const client = new QueryClient();
    await client.fetchQuery({
      queryKey: ["page-meta", "p1"],
      queryFn: () => api.getPageMeta("p1"),
    });
    const persisted = dehydrate(client, { shouldDehydrateQuery: shouldPersistQuery }).queries;
    expect(persisted.map((query) => query.state.data)).toEqual([meta]);
    client.clear();
  });

  test("a page missing on both routes still fails", async () => {
    globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    await expect(api.getPageMeta("gone")).rejects.toThrow("getPage gone: 404");
  });
});
