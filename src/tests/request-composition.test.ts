// Request composition manifest: the worker posts prompt part sizes, the server
// adds the swarm tool-schema estimate and serves the manifests per task.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { closeDb, createAgent, createTaskExtended, initDb } from "../be/db";
import {
  createRequestComposition,
  MAX_REQUEST_COMPOSITIONS_PER_TASK,
} from "../be/db/request-composition";
import { postRequestComposition } from "../commands/runner";
import { handleCore } from "../http/core";
import { handleRequestComposition } from "../http/request-composition";
import { getPathSegments, parseQueryParams } from "../http/utils";
import type { RequestComposition } from "../types";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-request-composition.sqlite";
const API_KEY = "test-request-composition";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

let server: Server;
let port: number;
let agentId: string;
let taskId: string;
const savedEnv = {
  SWARM_ENABLED_TOOLS: process.env.SWARM_ENABLED_TOOLS,
  SCRIPTS_ONLY_MCP: process.env.SCRIPTS_ONLY_MCP,
  TASK_TOOL_MANIFESTS: process.env.TASK_TOOL_MANIFESTS,
  TASK_TOOL_PRELOAD_ENABLED: process.env.TASK_TOOL_PRELOAD_ENABLED,
};

beforeAll(async () => {
  for (const key of Object.keys(savedEnv)) delete process.env[key];
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
  agentId = (await createAgent({ name: "composition-test", isLead: false, status: "idle" })).id;
  taskId = (await createTaskExtended("composition fixture", { agentId, source: "mcp" })).id;
  server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    if (await handleCore(req, res, myAgentId, API_KEY)) return;
    const url = req.url || "";
    if (
      !(await handleRequestComposition(
        req,
        res,
        getPathSegments(url),
        parseQueryParams(url),
        myAgentId,
      ))
    ) {
      res.writeHead(404).end();
    }
  });
  port = await listenOnFreePort(server);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const headers = (withAgent = true): Record<string, string> => ({
  Authorization: `Bearer ${API_KEY}`,
  "Content-Type": "application/json",
  ...(withAgent ? { "X-Agent-ID": agentId } : {}),
});

function post(body: Record<string, unknown>, id = taskId, withAgent = true) {
  return fetch(`http://localhost:${port}/api/tasks/${id}/request-composition`, {
    method: "POST",
    headers: headers(withAgent),
    body: JSON.stringify(body),
  });
}

async function manifests(id = taskId, query = ""): Promise<RequestComposition[]> {
  const res = await fetch(`http://localhost:${port}/api/tasks/${id}/request-composition${query}`, {
    headers: headers(),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { manifests: RequestComposition[] }).manifests;
}

const workerParts = [
  { kind: "persona", id: "persona", label: "persona", chars: 400 },
  { kind: "system_section", id: "system.agent.role", label: "system.agent.role", chars: 101 },
  { kind: "task_prompt", id: "task_prompt", label: "task prompt", chars: 2000 },
];

describe("POST/GET /api/tasks/{id}/request-composition", () => {
  test("round trip: estimates tokens, adds tool schemas, bumps seq per session", async () => {
    const first = await post({
      sessionId: "sess-1",
      provider: "codex",
      model: "gpt-5",
      toolLoading: "all",
      parts: workerParts,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, seq: 0 });

    const second = await post({
      sessionId: "sess-1",
      provider: "codex",
      toolLoading: "none",
      parts: workerParts,
    });
    expect(await second.json()).toMatchObject({ ok: true, seq: 1 });

    const [m0, m1] = await manifests();
    expect(m0).toMatchObject({ taskId, agentId, sessionId: "sess-1", seq: 0, provider: "codex" });
    expect(m0!.model).toBe("gpt-5");
    expect(m0!.source).toBe("worker");
    expect(m0!.tokenRatio).toBe(1);
    expect(m0!.parts.find((part) => part.id === "system.agent.role")).toMatchObject({
      chars: 101,
      estTokens: 26,
      fidelity: "exact",
    });

    const tools = m0!.parts.find((part) => part.kind === "tool_schemas");
    expect(tools?.fidelity).toBe("estimate");
    expect(tools!.estTokens).toBeGreaterThan(0);
    expect(m0!.staticEstTokens).toBe(m0!.parts.reduce((sum, part) => sum + part.estTokens, 0));

    // toolLoading "none": no tool part (devin and other MCP-less harnesses).
    expect(m1!.parts.some((part) => part.kind === "tool_schemas")).toBe(false);
  });

  test("rejects a post for a task assigned to another agent", async () => {
    const other = await createAgent({ name: "composition-other", isLead: false, status: "idle" });
    const foreign = await createTaskExtended("foreign", { agentId: other.id, source: "mcp" });
    const body = { sessionId: "s-foreign", provider: "codex", toolLoading: "none", parts: [] };
    expect((await post(body, foreign.id)).status).toBe(403);
    expect(await manifests(foreign.id)).toEqual([]);
  });

  test("caps manifests per task and bounds the GET", async () => {
    const capped = await createTaskExtended("capped", { agentId, source: "mcp" });
    for (let i = 0; i < MAX_REQUEST_COMPOSITIONS_PER_TASK; i++) {
      const stored = await createRequestComposition({
        taskId: capped.id,
        agentId,
        sessionId: `s-cap-${i}`,
        provider: "codex",
        source: "worker",
        parts: [],
      });
      expect(stored).not.toBeNull();
    }
    const body = { sessionId: "s-cap-over", provider: "codex", toolLoading: "none", parts: [] };
    expect((await post(body, capped.id)).status).toBe(429);
    expect(await manifests(capped.id)).toHaveLength(MAX_REQUEST_COMPOSITIONS_PER_TASK);

    const firstTwo = await manifests(capped.id, "?limit=2");
    expect(firstTwo.map((m) => m.sessionId)).toEqual(["s-cap-0", "s-cap-1"]);
    const tooMany = await fetch(
      `http://localhost:${port}/api/tasks/${capped.id}/request-composition?limit=${MAX_REQUEST_COMPOSITIONS_PER_TASK + 1}`,
      { headers: headers() },
    );
    expect(tooMany.status).toBe(400);
  });
});

describe("worker side", () => {
  test("a failed post never throws into the session", async () => {
    const body = { sessionId: "s", provider: "codex", toolLoading: "all" as const, parts: [] };
    // Unreachable API: the fetch rejects inside the helper.
    expect(() =>
      postRequestComposition("http://127.0.0.1:1", API_KEY, agentId, taskId, body),
    ).not.toThrow();
    // Reachable API answering 404 for an unknown task.
    expect(() =>
      postRequestComposition(`http://localhost:${port}`, API_KEY, agentId, "missing", body),
    ).not.toThrow();
    await Bun.sleep(50);
  });
});
