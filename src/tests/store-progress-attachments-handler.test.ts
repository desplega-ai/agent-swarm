/**
 * Regression coverage for the `store-progress` MCP tool handler — specifically
 * the path that inserts `task_attachments` rows.
 *
 * The Phase 1 + Phase 2a follow-up handler gated the insert behind `!isTerminal`
 * (alongside the no-op short-circuit for status writes), which meant any call
 * to `store-progress(taskId, attachments=[...])` against an already-completed
 * task silently dropped every attachment while still returning `success: true`.
 * The Lead's full smoke battery targets completed parent tasks, so the
 * regression made Phase 1 storage look broken in production.
 *
 * These tests pull the handler straight out of the SDK registry (same pattern
 * as `create-page-tool.test.ts`) and exercise:
 *   1. attachment insert on an in-progress task (smoke baseline)
 *   2. attachment insert on a COMPLETED task — the regression scenario
 *   3. agent-fs attachment resolution uses the registering agent's explicit
 *      org/drive and credentials
 *   4. missing files and wrong drives both block attachment + task writes
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { listArtifacts } from "../be/artifacts";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  getDbClient,
  getTaskAttachments,
  getTaskById,
  initDb,
  startTask,
  upsertSwarmConfig,
} from "../be/db";
import { getTaskCitations } from "../be/task-citations";
import { registerStoreProgressTool } from "../tools/store-progress";
import malformedOutput from "./fixtures/store-progress-malformed-output.json";

const TEST_DB_PATH = "./test-store-progress-attachments-handler.sqlite";
const ORIGINAL_FETCH = globalThis.fetch;

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<unknown>;
};

type StoreProgressResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent: {
    success: boolean;
    message: string;
    task?: {
      id: string;
      status: string;
      finishedAt?: string;
    };
    wasNoOp?: boolean;
    wasForcedOverwrite?: boolean;
    yourAgentId?: string;
  };
};

function buildServer() {
  const server = new McpServer({
    name: "store-progress-handler-test",
    version: "1.0.0",
  });
  registerStoreProgressTool(server);
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = registered["store-progress"];
  if (!tool) throw new Error("store-progress tool not registered");
  return tool;
}

describe("store-progress handler — attachments insert path", () => {
  let agentId: string;
  let requestedAgentFsUrls: string[] = [];

  async function configureAgentFsTransport() {
    await upsertSwarmConfig({
      scope: "global",
      key: "AGENT_FS_API_URL",
      value: "https://agent-fs.test",
    });
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: agentId,
      key: "AGENT_FS_API_KEY",
      value: "caller-agent-key",
      isSecret: true,
    });
  }

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    const agent = await createAgent({
      name: "Handler Attachments Worker",
      description: "Agent for handler-level attachment tests",
      role: "worker",
      isLead: false,
      status: "busy",
      maxTasks: 1,
      capabilities: [],
    });
    agentId = agent.id;
    await configureAgentFsTransport();
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      requestedAgentFsUrls.push(url);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer caller-agent-key");
      const missing = url.includes("genuinely-absent.md") || url.includes("/drives/wrong-drive/");
      return new Response(missing ? "File not found" : "ok", {
        status: missing ? 404 : 200,
        headers: missing ? undefined : { "content-length": "2" },
      });
    }) as typeof fetch;
  });

  afterAll(async () => {
    globalThis.fetch = ORIGINAL_FETCH;
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  function buildMeta() {
    return {
      sessionId: `session-${crypto.randomUUID()}`,
      requestInfo: { headers: { "x-agent-id": agentId } },
    };
  }

  test("salvages the literal 59811b57 output and registers both URL attachments", async () => {
    const task = await createTaskExtended("salvage leaked tool parameters", { agentId });
    await startTask(task.id);
    const result = (await buildServer().handler(
      { taskId: task.id, status: "completed", output: malformedOutput.output },
      buildMeta(),
    )) as StoreProgressResult;

    expect(result.structuredContent.success).toBe(true);
    const saved = await getTaskById(task.id);
    expect(saved?.output).toBe(malformedOutput.output.split("</output>")[0]);
    expect(saved?.output?.endsWith("reposted clean.")).toBe(true);
    const attachments = await getTaskAttachments(task.id);
    expect(attachments).toHaveLength(2);
    expect(attachments.every((a) => a.kind === "url")).toBe(true);
    expect(attachments.map((a) => a.url).sort()).toEqual([
      "https://api.desplega.agent-swarm.dev/p/556b11781dbb40bf9b1eb1b3315adae6",
      "https://x.com/desplegalabs/status/2100595056939827590",
    ]);
    expect(attachments.find((a) => a.isPrimary)?.name).toBe("X reply in the Jev thread");
  });

  test("preserves clean output byte-for-byte", async () => {
    const output = "The output is ready: 2 < 3.\n  Keep this whitespace.  ";
    const task = await createTaskExtended("clean output control", { agentId });
    await startTask(task.id);
    const result = (await buildServer().handler(
      { taskId: task.id, status: "completed", output },
      buildMeta(),
    )) as StoreProgressResult;
    expect(result.structuredContent.success).toBe(true);
    expect((await getTaskById(task.id))?.output).toBe(output);
    expect(await getTaskAttachments(task.id)).toHaveLength(0);
  });

  test.each([
    ["invalid JSON", '</output>\n<parameter name="attachments">[broken'],
    ["invalid attachment schema", '</output><parameter name="attachments">[{"kind":"url"}]'],
    ["unknown parameter", '</output><parameter name="status">"failed"'],
    ["bare opener", '<parameter name="progress">Not JSON'],
  ])("strips %s without losing the clean result", async (_name, tail) => {
    const task = await createTaskExtended("unrecoverable tail", { agentId });
    await startTask(task.id);
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = (await buildServer().handler(
        { taskId: task.id, status: "completed", output: `Clean result.${tail}` },
        buildMeta(),
      )) as StoreProgressResult;
      expect(result.structuredContent.success).toBe(true);
      expect((await getTaskById(task.id))?.output).toBe("Clean result.");
      expect((await getTaskById(task.id))?.status).toBe("completed");
      expect(await getTaskAttachments(task.id)).toHaveLength(0);
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning.mock.calls[0]?.[0]).not.toContain(tail);
    } finally {
      warning.mockRestore();
    }
  });

  test("recovered agent-fs pointers still require ordinary scope verification", async () => {
    const task = await createTaskExtended("verify recovered pointer", { agentId });
    await startTask(task.id);
    const result = (await buildServer().handler(
      {
        taskId: task.id,
        status: "completed",
        output:
          'Done.</output><parameter name="attachments">[{"kind":"agent-fs","name":"missing.md","path":"/missing.md"}]',
      },
      buildMeta(),
    )) as StoreProgressResult;
    expect(result.structuredContent.success).toBe(false);
    expect(result.structuredContent.message).toContain("both orgId and driveId must resolve");
    expect((await getTaskById(task.id))?.status).toBe("in_progress");
    expect(await getTaskAttachments(task.id)).toHaveLength(0);
  });

  test("inserts attachment row on an in-progress task (baseline)", async () => {
    const task = await createTaskExtended("handler in-progress baseline", {
      agentId,
      source: "mcp",
      priority: 50,
    });
    await startTask(task.id);

    const tool = buildServer();
    const result = (await tool.handler(
      {
        taskId: task.id,
        progress: "smoke",
        attachments: [{ kind: "url", name: "example", url: "https://example.com/baseline" }],
      },
      buildMeta(),
    )) as StoreProgressResult;

    expect(result.structuredContent.success).toBe(true);
    const rows = await getTaskAttachments(task.id);
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe("url");
    expect(rows[0].url).toBe("https://example.com/baseline");
  });

  test("inserts attachment row on an ALREADY-COMPLETED task (PR #542 regression)", async () => {
    const task = await createTaskExtended("handler post-completion attachment", {
      agentId,
      source: "mcp",
      priority: 50,
    });
    await startTask(task.id);
    const completed = await completeTask(task.id, "done");
    expect(completed?.status).toBe("completed");

    // Lead's smoke shape: just a minimal URL attachment, no status field, no
    // progress text. Pre-fix this returned `success: true` and inserted zero
    // rows. Post-fix the row is appended in place.
    const tool = buildServer();
    const result = (await tool.handler(
      {
        taskId: task.id,
        attachments: [{ kind: "url", name: "post-completion link", url: "https://example.com/x" }],
      },
      buildMeta(),
    )) as StoreProgressResult;

    expect(result.structuredContent.success).toBe(true);
    const rows = await getTaskAttachments(task.id);
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe("url");
    expect(rows[0].name).toBe("post-completion link");
  });

  test("an attachment cannot redirect the provider to an unverified path", async () => {
    const task = await createTaskExtended("Invalid pointer", { agentId, source: "mcp" });
    await startTask(task.id);
    const tool = buildServer();
    for (const attachment of [
      { kind: "agent-fs", name: "doc", path: "/doc", providerKey: "/other" },
      { kind: "shared-fs", name: "doc", path: "/doc", providerId: "local-fs" },
    ]) {
      const result = (await tool.handler(
        { taskId: task.id, attachments: [attachment] },
        buildMeta(),
      )) as StoreProgressResult;
      expect(result.structuredContent.success).toBe(false);
    }
    expect(await getTaskAttachments(task.id)).toEqual([]);
  });

  test("agent-fs attachment with optional orgId + driveId round-trips through the handler", async () => {
    requestedAgentFsUrls = [];
    const task = await createTaskExtended("handler agent-fs with org/drive", {
      agentId,
      source: "mcp",
      priority: 50,
    });
    await startTask(task.id);

    const tool = buildServer();
    const result = (await tool.handler(
      {
        taskId: task.id,
        attachments: [
          {
            kind: "agent-fs",
            name: "doc.md",
            path: "/thoughts/doc.md",
            orgId: "org-abc",
            driveId: "drive-xyz",
            intent: "linkable artifact",
          },
        ],
      },
      buildMeta(),
    )) as StoreProgressResult;

    expect(result.structuredContent.success).toBe(true);
    const rows = await getTaskAttachments(task.id);
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe("agent-fs");
    expect(rows[0].path).toBe("/thoughts/doc.md");
    expect(rows[0].orgId).toBe("org-abc");
    expect(rows[0].driveId).toBe("drive-xyz");
    const library = await listArtifacts({ session: task.id, offset: 0, limit: 30 }, "agent-fs");
    expect(library.items.map((item) => item.id)).toEqual([rows[0].id]);
    expect(requestedAgentFsUrls).toEqual([
      "https://agent-fs.test/orgs/org-abc/drives/drive-xyz/files/thoughts/doc.md/raw",
    ]);

    // An agent without its own key never verifies with a global or API key.
    const keyless = await createAgent({
      name: "Handler Attachments Keyless Worker",
      description: "Agent without an agent-scoped agent-fs key",
      role: "worker",
      isLead: false,
      status: "busy",
      maxTasks: 1,
      capabilities: [],
    });
    for (const key of ["API_AGENT_FS_API_KEY", "AGENT_FS_API_KEY"]) {
      await upsertSwarmConfig({ scope: "global", key, value: "global-key", isSecret: true });
    }
    const keylessTask = await createTaskExtended("keyless agent-fs attachment", {
      agentId: keyless.id,
    });
    await startTask(keylessTask.id);
    requestedAgentFsUrls = [];
    const refused = (await tool.handler(
      {
        taskId: keylessTask.id,
        attachments: [
          { kind: "agent-fs", name: "doc.md", path: "/doc.md", orgId: "org-abc", driveId: "d" },
        ],
      },
      {
        sessionId: `session-${crypto.randomUUID()}`,
        requestInfo: { headers: { "x-agent-id": keyless.id } },
      },
    )) as StoreProgressResult;
    expect(requestedAgentFsUrls).toEqual([]);
    expect(refused.structuredContent.success).toBe(false);
    expect(refused.structuredContent.message).toContain("AGENT_FS_API_KEY of its own");
    expect(await getTaskAttachments(keylessTask.id)).toHaveLength(0);
    await getDbClient().run(
      "DELETE FROM swarm_config WHERE scope = 'global' AND key IN ('API_AGENT_FS_API_KEY', 'AGENT_FS_API_KEY')",
    );
  });

  describe("agent-fs orgId/driveId auto-resolve from swarm config", () => {
    // Per-test cleanup so config rows from one case don't leak into the next.
    async function clearSwarmConfig() {
      await getDbClient().run("DELETE FROM swarm_config");
      await configureAgentFsTransport();
    }

    test("missing orgId/driveId fills in from global swarm config", async () => {
      await clearSwarmConfig();
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_ORG_ID",
        value: "global-org",
      });
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        value: "global-drive",
      });

      const task = await createTaskExtended("handler agent-fs auto-resolve global", {
        agentId,
        source: "mcp",
        priority: 50,
      });
      await startTask(task.id);

      const tool = buildServer();
      const result = (await tool.handler(
        {
          taskId: task.id,
          attachments: [
            {
              kind: "agent-fs",
              name: "doc.md",
              path: "/thoughts/auto.md",
            },
          ],
        },
        buildMeta(),
      )) as StoreProgressResult;

      expect(result.structuredContent.success).toBe(true);
      const rows = await getTaskAttachments(task.id);
      expect(rows.length).toBe(1);
      expect(rows[0].kind).toBe("agent-fs");
      expect(rows[0].orgId).toBe("global-org");
      expect(rows[0].driveId).toBe("global-drive");
    });

    test("agent-scoped config wins over global (scope precedence)", async () => {
      await clearSwarmConfig();
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_ORG_ID",
        value: "global-org",
      });
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        value: "global-drive",
      });
      await upsertSwarmConfig({
        scope: "agent",
        scopeId: agentId,
        key: "AGENT_FS_DEFAULT_ORG_ID",
        value: "agent-org",
      });
      await upsertSwarmConfig({
        scope: "agent",
        scopeId: agentId,
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        value: "agent-drive",
      });

      const task = await createTaskExtended("handler agent-fs auto-resolve agent-scope", {
        agentId,
        source: "mcp",
        priority: 50,
      });
      await startTask(task.id);

      const tool = buildServer();
      const result = (await tool.handler(
        {
          taskId: task.id,
          attachments: [
            {
              kind: "agent-fs",
              name: "scoped.md",
              path: "/thoughts/scoped.md",
            },
          ],
        },
        buildMeta(),
      )) as StoreProgressResult;

      expect(result.structuredContent.success).toBe(true);
      const rows = await getTaskAttachments(task.id);
      expect(rows.length).toBe(1);
      expect(rows[0].orgId).toBe("agent-org");
      expect(rows[0].driveId).toBe("agent-drive");
    });

    test("a genuinely absent file hard-fails without registering or completing the task", async () => {
      await clearSwarmConfig();
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_ORG_ID",
        value: "correct-org",
      });
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        value: "correct-drive",
      });

      const task = await createTaskExtended("handler agent-fs genuinely absent", {
        agentId,
        source: "mcp",
        priority: 50,
      });
      await startTask(task.id);

      const tool = buildServer();
      const result = (await tool.handler(
        {
          taskId: task.id,
          attachments: [
            {
              kind: "agent-fs",
              name: "genuinely-absent.md",
              path: "/thoughts/genuinely-absent.md",
            },
          ],
          status: "completed",
          output: "must not land",
        },
        buildMeta(),
      )) as StoreProgressResult;

      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toContain("driveId=correct-drive");
      expect(result.structuredContent.message).toContain("File not found");
      // The other-drive hint is for citations: an attachment has no url-link form to name.
      expect(result.structuredContent.message).not.toContain('use kind "url"');
      const rows = await getTaskAttachments(task.id);
      expect(rows).toHaveLength(0);
      expect((await getTaskById(task.id))?.status).toBe("in_progress");
    });

    test("per-row IDs always win — config defaults never overwrite explicit values", async () => {
      await clearSwarmConfig();
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_ORG_ID",
        value: "global-org",
      });
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        value: "global-drive",
      });

      const task = await createTaskExtended("handler agent-fs per-row wins", {
        agentId,
        source: "mcp",
        priority: 50,
      });
      await startTask(task.id);

      const tool = buildServer();
      const result = (await tool.handler(
        {
          taskId: task.id,
          attachments: [
            {
              kind: "agent-fs",
              name: "explicit.md",
              path: "/thoughts/explicit.md",
              orgId: "row-org",
              driveId: "row-drive",
            },
          ],
        },
        buildMeta(),
      )) as StoreProgressResult;

      expect(result.structuredContent.success).toBe(true);
      const rows = await getTaskAttachments(task.id);
      expect(rows.length).toBe(1);
      expect(rows[0].orgId).toBe("row-org");
      expect(rows[0].driveId).toBe("row-drive");
    });

    test("a partial explicit scope hard-fails instead of mixing with config defaults", async () => {
      await clearSwarmConfig();
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_ORG_ID",
        value: "global-org",
      });
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        value: "global-drive",
      });

      const task = await createTaskExtended("handler agent-fs partial fill", {
        agentId,
        source: "mcp",
        priority: 50,
      });
      await startTask(task.id);

      const tool = buildServer();
      const result = (await tool.handler(
        {
          taskId: task.id,
          attachments: [
            {
              kind: "agent-fs",
              name: "partial.md",
              path: "/thoughts/partial.md",
              orgId: "row-org",
              // driveId omitted on purpose
            },
          ],
        },
        buildMeta(),
      )) as StoreProgressResult;

      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toContain("both orgId and driveId must resolve");
      const rows = await getTaskAttachments(task.id);
      expect(rows).toHaveLength(0);
    });

    test("an existing path on the wrong explicit drive hard-fails instead of falling back", async () => {
      await clearSwarmConfig();
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_ORG_ID",
        value: "correct-org",
      });
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        value: "correct-drive",
      });

      const task = await createTaskExtended("handler agent-fs wrong drive", {
        agentId,
        source: "mcp",
        priority: 50,
      });
      await startTask(task.id);

      const tool = buildServer();
      const result = (await tool.handler(
        {
          taskId: task.id,
          attachments: [
            {
              kind: "agent-fs",
              name: "exists.md",
              path: "/thoughts/exists.md",
              orgId: "correct-org",
              driveId: "wrong-drive",
            },
          ],
        },
        buildMeta(),
      )) as StoreProgressResult;

      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toContain("driveId=wrong-drive");
      expect(result.structuredContent.message).toContain("File not found");
      expect(result.structuredContent.message).not.toContain("driveId=correct-drive");
      expect(await getTaskAttachments(task.id)).toHaveLength(0);
    });

    test("verifies every attachment with its own scope before inserting the batch", async () => {
      await clearSwarmConfig();
      requestedAgentFsUrls = [];
      const task = await createTaskExtended("handler agent-fs mixed-scope batch", {
        agentId,
        source: "mcp",
        priority: 50,
      });
      await startTask(task.id);

      const tool = buildServer();
      const result = (await tool.handler(
        {
          taskId: task.id,
          attachments: [
            {
              kind: "agent-fs",
              name: "first.md",
              path: "/thoughts/first.md",
              orgId: "correct-org",
              driveId: "correct-drive",
            },
            {
              kind: "agent-fs",
              name: "second.md",
              path: "/thoughts/second.md",
              orgId: "correct-org",
              driveId: "wrong-drive",
            },
          ],
        },
        buildMeta(),
      )) as StoreProgressResult;

      expect(result.structuredContent.success).toBe(false);
      expect(requestedAgentFsUrls).toContain(
        "https://agent-fs.test/orgs/correct-org/drives/correct-drive/files/thoughts/first.md/raw",
      );
      expect(requestedAgentFsUrls).toContain(
        "https://agent-fs.test/orgs/correct-org/drives/wrong-drive/files/thoughts/second.md/raw",
      );
      expect(await getTaskAttachments(task.id)).toHaveLength(0);
    });
  });

  describe("links people cannot open", () => {
    const envKeys = ["AGENT_FS_DEFAULT_ORG_ID", "AGENT_FS_DEFAULT_DRIVE_ID"] as const;
    const savedEnv = envKeys.map((key) => process.env[key]);

    beforeAll(async () => {
      // The citation link and the drive lookup both use the default drive.
      process.env.AGENT_FS_DEFAULT_ORG_ID = "org";
      process.env.AGENT_FS_DEFAULT_DRIVE_ID = "drive";
      await upsertSwarmConfig({ scope: "global", key: "AGENT_FS_DEFAULT_ORG_ID", value: "org" });
      await upsertSwarmConfig({
        scope: "global",
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        value: "drive",
      });
    });

    afterAll(() => {
      envKeys.forEach((key, i) => {
        if (savedEnv[i] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[i];
      });
    });

    async function completeWithCitation(ref: string) {
      const task = await createTaskExtended(`cite ${ref}`, { agentId });
      await startTask(task.id);
      const result = (await buildServer().handler(
        {
          taskId: task.id,
          status: "completed",
          output: "Results are in [citation:1].",
          citations: [{ index: 1, kind: "agent-fs", ref }],
        },
        buildMeta(),
      )) as StoreProgressResult;
      return { task, result };
    }

    test("refuses an agent-fs citation whose path is not in the drive", async () => {
      requestedAgentFsUrls = [];
      const { task, result } = await completeWithCitation("/workspace/shared/genuinely-absent.md");
      expect(requestedAgentFsUrls).toEqual([
        "https://agent-fs.test/orgs/org/drives/drive/files/workspace/shared/genuinely-absent.md/raw",
      ]);
      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toContain("citation 1 does not resolve");
      expect(result.structuredContent.message).toContain("agent-fs write <path> --file <local>");
      expect((await getTaskById(task.id))?.status).toBe("in_progress");
      expect(await getTaskCitations(task.id)).toHaveLength(0);
    });

    test("accepts an agent-fs citation whose path is in the drive", async () => {
      const { task, result } = await completeWithCitation("/reports/results.json");
      expect(result.structuredContent.success).toBe(true);
      expect((await getTaskById(task.id))?.status).toBe("completed");
      expect((await getTaskCitations(task.id)).map((c) => c.resolvedUrl)).toEqual([
        expect.stringContaining("/file/~/org/drive/reports/results.json"),
      ]);
    });

    test("keeps a shared-fs attachment and warns that people cannot open it", async () => {
      const task = await createTaskExtended("worker-volume attachment", { agentId });
      await startTask(task.id);
      const result = (await buildServer().handler(
        {
          taskId: task.id,
          attachments: [
            { kind: "shared-fs", name: "Lib.antt", path: "/workspace/shared/eval/Lib.antt" },
          ],
        },
        buildMeta(),
      )) as StoreProgressResult;
      expect(result.structuredContent.success).toBe(true);
      expect(result.content.map((c) => c.text).join("\n")).toContain(
        'Attachment "Lib.antt" is a shared-fs path on the worker volume',
      );
      const [row] = await getTaskAttachments(task.id);
      expect(row?.providerId).toBe("shared-fs");
    });
  });

  test("status='completed' on a terminal task still no-ops but attachments append", async () => {
    // Lead's other shape: re-issue completion with attachments piggy-backed.
    // The no-op short-circuit must still fire for the status write (no
    // duplicate completion / follow-up), but attachments are append-only and
    // dedup-safe so they land.
    const task = await createTaskExtended("handler retry completion with attachments", {
      agentId,
      source: "mcp",
      priority: 50,
    });
    await startTask(task.id);
    await completeTask(task.id, "first");

    const tool = buildServer();
    const result = (await tool.handler(
      {
        taskId: task.id,
        status: "completed",
        output: "second (ignored)",
        attachments: [
          { kind: "url", name: "after first completion", url: "https://example.com/retry" },
        ],
      },
      buildMeta(),
    )) as StoreProgressResult;

    expect(result.structuredContent.success).toBe(false);
    expect(result.structuredContent.message).toContain("Discarded write");
    expect(result.structuredContent.message).toContain("force: true");
    expect(result.structuredContent.wasNoOp).toBeUndefined();
    const rows = await getTaskAttachments(task.id);
    expect(rows.length).toBe(1);
    expect(rows[0].url).toBe("https://example.com/retry");
  });
});
