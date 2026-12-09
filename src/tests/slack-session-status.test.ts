import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { unlink } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { webApi } from "@slack/bolt";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  getDbClient,
  initDb,
  startTask,
} from "../be/db";
import {
  _resetSlackSessionStatusForTests,
  _setSlackSessionStatusTimeoutForTests,
  beginSlackStatusTick,
  markSlackSessionProcessing,
  reconcileSlackSessionStatus,
} from "../slack/session-status";
import { slackContextKey } from "../tasks/context-key";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-slack-session-status.sqlite";

type Call = { method: string; payload: Record<string, unknown> };
const calls: Call[] = [];
let failWith: unknown;

const client = {
  apiCall: async (method: string, payload: Record<string, unknown>) => {
    calls.push({ method, payload });
    if (failWith !== undefined && method === "agents.sessions.setStatus") throw failWith;
    return { ok: true };
  },
} as unknown as Parameters<typeof reconcileSlackSessionStatus>[0]["client"];

let app: { client: typeof client } | null = { client };
mock.module("../slack/app", () => ({ getSlackApp: () => app }));

const statusCalls = () =>
  calls.filter((call) => call.method === "agents.sessions.setStatus").map((c) => c.payload.status);

let leadId: string;
let sequence = 0;

function address(prefix = "C_STATUS"): { channelId: string; threadTs: string } {
  sequence++;
  return { channelId: `${prefix}_${sequence}`, threadTs: `${1_800_000_000 + sequence}.000001` };
}

async function slackTask(
  channelId: string,
  threadTs: string,
  options?: { start?: boolean },
): Promise<string> {
  const task = await createTaskExtended("ask", {
    agentId: leadId,
    source: "slack",
    slackChannelId: channelId,
    slackThreadTs: threadTs,
    contextKey: slackContextKey({ channelId, threadTs }),
  });
  if (options?.start) await startTask(task.id);
  return task.id;
}

const reconcile = (
  a: { channelId: string; threadTs: string },
  extra?: Partial<Parameters<typeof reconcileSlackSessionStatus>[0]>,
) => reconcileSlackSessionStatus({ ...a, client, ...extra });

let warn: ReturnType<typeof spyOn>;

beforeAll(async () => {
  initDb(TEST_DB_PATH);
  leadId = (await createAgent({ name: "StatusLead", isLead: true, status: "idle" })).id;
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"])
    await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => {});
});

beforeEach(async () => {
  // Open human requests are global to the sweep, so one test's must not leak into the next.
  await getDbClient().run("DELETE FROM approval_requests");
  calls.length = 0;
  failWith = undefined;
  app = { client };
  _resetSlackSessionStatusForTests();
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

describe("lifecycle of one ask", () => {
  test("sets processing on accept in a channel thread, holds it, clears it when the ask ends", async () => {
    const thread = address("C_CHANNEL");
    const taskId = await slackTask(thread.channelId, thread.threadTs);

    await reconcile(thread);
    expect(calls[0]).toEqual({
      method: "agents.sessions.setStatus",
      payload: { channel_id: thread.channelId, thread_ts: thread.threadTs, status: "processing" },
    });

    // Every later render tick is a no-op while nothing changes.
    await reconcile(thread);
    await startTask(taskId);
    await reconcile(thread);
    expect(statusCalls()).toEqual(["processing"]);

    await completeTask(taskId, "Done");
    await reconcile(thread, { outcomeDelivered: true });
    expect(statusCalls()).toEqual(["processing", "active"]);

    // Cleared once: further ticks stay quiet, and no legacy call was needed.
    await reconcile(thread);
    expect(statusCalls()).toEqual(["processing", "active"]);
    expect(calls.some((call) => call.method === "assistant.threads.setStatus")).toBe(false);
  });
});

describe("fallbacks: the call fails, the task never does", () => {
  test("a missing scope is logged once, disables the native call, and a DM falls back to the legacy clear", async () => {
    failWith = { data: { error: "missing_scope" } };
    const dm = address("D_FALLBACK");
    const channel = address("C_FALLBACK");
    const dmTask = await slackTask(dm.channelId, dm.threadTs, { start: true });
    await slackTask(channel.channelId, channel.threadTs, { start: true });

    await expect(reconcile(dm)).resolves.toBeUndefined();
    await expect(reconcile(channel)).resolves.toBeUndefined();
    // One refused call; the second thread never tried the native method.
    expect(statusCalls()).toEqual(["processing"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("missing_scope");
    expect(String(warn.mock.calls[0]?.[0])).toContain("chat:write");

    await completeTask(dmTask, "done");
    await reconcile(dm, { outcomeDelivered: true });
    expect(
      calls.filter((call) => call.method === "assistant.threads.setStatus").map((c) => c.payload),
    ).toEqual([{ channel_id: dm.channelId, thread_ts: dm.threadTs, status: "" }]);
    // Channels have no legacy indicator to fall back to.
    await reconcile(channel, { outcomeDelivered: true });
    expect(calls.filter((call) => call.method === "assistant.threads.setStatus")).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("a transient failure backs off and then recovers", async () => {
    const thread = address();
    await slackTask(thread.channelId, thread.threadTs, { start: true });
    const realNow = Date.now();
    const now = spyOn(Date, "now");
    try {
      now.mockReturnValue(realNow);
      failWith = { data: { error: "internal_error" } };
      await reconcile(thread);
      failWith = undefined;
      now.mockReturnValue(realNow + 5_000);
      await reconcile(thread);
      expect(statusCalls()).toEqual(["processing"]);

      now.mockReturnValue(realNow + 31_000);
      await reconcile(thread);
      // Recovered: no backoff left, and the next tick is quiet again.
      await reconcile(thread);
      expect(statusCalls()).toEqual(["processing", "processing"]);
    } finally {
      now.mockRestore();
    }
  });

  test("an error with no Slack verdict never escapes", async () => {
    failWith = new Error("socket hang up");
    const thread = address();
    await slackTask(thread.channelId, thread.threadTs, { start: true });
    await expect(reconcile(thread)).resolves.toBeUndefined();
    await expect(markSlackSessionProcessing({ ...thread, client })).resolves.toBe(false);
  });
});

describe("tick sweep", () => {
  test("spends at most eight Slack calls per tick and finishes the rest on the next", async () => {
    const threads = [];
    for (let i = 0; i < 12; i++) {
      const thread = address();
      await slackTask(thread.channelId, thread.threadTs, { start: true });
      threads.push(thread);
    }
    const first = beginSlackStatusTick();
    for (const thread of threads) await first.reconcile(thread.channelId, thread.threadTs);
    expect(statusCalls()).toHaveLength(8);

    const second = beginSlackStatusTick();
    for (const thread of threads) await second.reconcile(thread.channelId, thread.threadTs);
    expect(statusCalls()).toHaveLength(12);
  });
});

async function waitFor(condition: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
}

describe("a status write that gets no answer", () => {
  describe("against a real Slack client", () => {
    let server: Server;
    let port = 0;
    let setStatusHits = 0;
    let abortedRequests = 0;
    let mode: "rate-limit" | "hang" = "rate-limit";

    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.url?.endsWith("/agents.sessions.setStatus")) {
          setStatusHits++;
          if (mode === "rate-limit") {
            res.writeHead(429, { "retry-after": "1" }).end("rate limited");
          } else {
            // Never answers: the client closing the socket is the only way out.
            res.on("close", () => abortedRequests++);
          }
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      });
      port = await listenOnFreePort(server, "127.0.0.1");
    });
    afterAll(() => {
      server.closeAllConnections();
      server.close();
    });
    beforeEach(() => {
      setStatusHits = 0;
      abortedRequests = 0;
      mode = "rate-limit";
    });

    const sharedClient = () =>
      new webApi.WebClient("xoxb-test", { slackApiUrl: `http://127.0.0.1:${port}/api/` });

    test("a rate limit is not retried and does not pause the shared client's queue", async () => {
      const shared = sharedClient();
      const thread = address();
      await slackTask(thread.channelId, thread.threadTs, { start: true });

      const started = Date.now();
      await reconcileSlackSessionStatus({ ...thread, client: shared });
      expect(Date.now() - started).toBeLessThan(800);
      expect(setStatusHits).toBe(1);

      // Delivery on the shared client keeps flowing while the status is backing off.
      const delivery = Date.now();
      await shared.apiCall("chat.postMessage", { channel: thread.channelId, text: "tree" });
      expect(Date.now() - delivery).toBeLessThan(500);
      expect(setStatusHits).toBe(1);
    });

    test("a request that never answers is aborted at the timeout", async () => {
      _setSlackSessionStatusTimeoutForTests(700);
      mode = "hang";
      const thread = address();
      await slackTask(thread.channelId, thread.threadTs, { start: true });

      await reconcileSlackSessionStatus({ ...thread, client: sharedClient() });
      await waitFor(() => abortedRequests > 0);
      expect(setStatusHits).toBe(1);
      expect(abortedRequests).toBe(1);
    });
  });
});
