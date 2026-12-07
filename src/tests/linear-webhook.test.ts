import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { unlink } from "node:fs/promises";
import { closeDb, createTaskExtended, getDbClient, getTaskById, initDb } from "../be/db";
import { createTrackerSync, getTrackerSyncByExternalId } from "../be/db-queries/tracker";
import { SWARM_READY_LABEL, shouldCreateTaskFromLinearEvent } from "../linear/gate";
import {
  buildSessionRequestSection,
  ensureRequestSection,
  handleAgentSessionEvent,
  handleIssueDelete,
  handleIssueUpdate,
  mapLinearStatusToSwarm,
} from "../linear/sync";
import {
  _clearRecentDeliveries,
  handleLinearWebhook,
  verifyLinearWebhook,
} from "../linear/webhook";
import { getTemplateDefinition } from "../prompts/registry";
import { linearContextKey } from "../tasks/context-key";

const TEST_DB_PATH = "./test-linear-webhook.sqlite";
const TEST_SECRET = "example-test-webhook-secret-123";

function signPayload(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

beforeAll(() => {
  initDb(TEST_DB_PATH);
  process.env.LINEAR_SIGNING_SECRET = TEST_SECRET;
});

afterAll(async () => {
  delete process.env.LINEAR_SIGNING_SECRET;
  closeDb();
  await unlink(TEST_DB_PATH).catch(() => {});
  await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
  await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
});

beforeEach(async () => {
  _clearRecentDeliveries();
  // Re-register Linear templates if cleared by parallel test files
  if (!getTemplateDefinition("linear.issue.assigned")) {
    await import(`../linear/templates?t=${Date.now()}`);
  }
});

// ─── verifyLinearWebhook ─────────────────────────────────────────────────────

describe("verifyLinearWebhook", () => {
  test("returns true for valid signature", () => {
    const body = '{"type":"Issue","action":"update"}';
    const sig = signPayload(body, TEST_SECRET);
    expect(verifyLinearWebhook(body, sig, TEST_SECRET)).toBe(true);
  });

  test("returns false for tampered body", () => {
    const body = '{"type":"Issue","action":"update"}';
    const sig = signPayload(body, TEST_SECRET);
    expect(verifyLinearWebhook(`${body}x`, sig, TEST_SECRET)).toBe(false);
  });

  test("returns false for mismatched length signature", () => {
    const body = '{"type":"Issue","action":"update"}';
    expect(verifyLinearWebhook(body, "short", TEST_SECRET)).toBe(false);
  });
});

// ─── handleLinearWebhook ─────────────────────────────────────────────────────

describe("handleLinearWebhook", () => {
  test("returns 503 when LINEAR_SIGNING_SECRET is not set", async () => {
    const saved = process.env.LINEAR_SIGNING_SECRET;
    delete process.env.LINEAR_SIGNING_SECRET;

    const result = await handleLinearWebhook("{}", {});
    expect(result.status).toBe(503);

    process.env.LINEAR_SIGNING_SECRET = saved;
  });

  test("returns 401 with missing signature", async () => {
    const body = '{"type":"Issue","action":"update"}';
    const result = await handleLinearWebhook(body, {});
    expect(result.status).toBe(401);
  });

  test("returns 401 with invalid signature", async () => {
    const body = '{"type":"Issue","action":"update"}';
    const result = await handleLinearWebhook(body, {
      "linear-signature": "bad-signature-value-that-is-long-enough-for-hmac-compare-64ch",
    });
    expect(result.status).toBe(401);
  });

  test("returns 200 with valid signature", async () => {
    const body = '{"type":"Issue","action":"update","data":{}}';
    const sig = signPayload(body, TEST_SECRET);

    const result = await handleLinearWebhook(body, { "linear-signature": sig });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ status: "accepted" });
  });

  test("deduplicates by linear-delivery header", async () => {
    const body = '{"type":"Issue","action":"update","data":{}}';
    const sig = signPayload(body, TEST_SECRET);
    const deliveryId = "dedup-test-delivery-001";

    const first = await handleLinearWebhook(body, {
      "linear-signature": sig,
      "linear-delivery": deliveryId,
    });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ status: "accepted" });

    const second = await handleLinearWebhook(body, {
      "linear-signature": sig,
      "linear-delivery": deliveryId,
    });
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ status: "duplicate" });
  });

  test("allows different delivery IDs through", async () => {
    const body = '{"type":"Issue","action":"update","data":{}}';
    const sig = signPayload(body, TEST_SECRET);

    const first = await handleLinearWebhook(body, {
      "linear-signature": sig,
      "linear-delivery": "delivery-a",
    });
    expect(first.body).toEqual({ status: "accepted" });

    const second = await handleLinearWebhook(body, {
      "linear-signature": sig,
      "linear-delivery": "delivery-b",
    });
    expect(second.body).toEqual({ status: "accepted" });
  });
});

// ─── mapLinearStatusToSwarm ──────────────────────────────────────────────────

describe("mapLinearStatusToSwarm", () => {
  test("maps known statuses", () => {
    expect(mapLinearStatusToSwarm("Backlog")).toBe("skip");
    expect(mapLinearStatusToSwarm("Todo")).toBe("unassigned");
    expect(mapLinearStatusToSwarm("In Progress")).toBe("in_progress");
    expect(mapLinearStatusToSwarm("Done")).toBe("completed");
    expect(mapLinearStatusToSwarm("Canceled")).toBe("cancelled");
    expect(mapLinearStatusToSwarm("Cancelled")).toBe("cancelled");
  });
});

// ─── handleAgentSessionEvent (sync) ──────────────────────────────────────────

describe("handleAgentSessionEvent", () => {
  test("creates a task and tracker_sync for new issue", async () => {
    const event = {
      type: "AgentSession",
      action: "create",
      data: {
        issue: {
          id: "issue-agent-session-001",
          identifier: "ENG-100",
          title: "Fix login bug",
          url: "https://linear.app/team/issue/ENG-100",
          description: "Users cannot log in with SSO",
        },
      },
    };

    await handleAgentSessionEvent(event);

    const sync = await getTrackerSyncByExternalId("linear", "task", "issue-agent-session-001");
    expect(sync).not.toBeNull();
    expect(sync!.externalIdentifier).toBe("ENG-100");
    expect(sync!.externalUrl).toBe("https://linear.app/team/issue/ENG-100");
    expect(sync!.lastSyncOrigin).toBe("external");
    expect(sync!.syncDirection).toBe("inbound");

    const task = await getTaskById(sync!.swarmId);
    expect(task).not.toBeNull();
    expect(task!.source).toBe("linear");
    expect(task!.taskType).toBe("linear-issue");
    expect(task!.task).toContain("[Linear ENG-100]");
    expect(task!.task).toContain("Fix login bug");
  });

  test("created event: task body carries the comment that opened the session", async () => {
    const event = {
      type: "AgentSessionEvent",
      action: "created",
      agentSession: {
        id: "session-comment-001",
        issue: {
          id: "issue-agent-session-comment-001",
          identifier: "ENG-130",
          title: "Write the newsletter",
          url: "https://linear.app/team/issue/ENG-130",
          description: "Weekly newsletter draft",
        },
        creator: { id: "user-001", name: "Jane Doe" },
        comment: {
          id: "comment-001",
          body: "@agentswarm what are the hot topics worth looking over?",
          userId: "user-001",
        },
      },
    };

    await handleAgentSessionEvent(event);

    const sync = await getTrackerSyncByExternalId(
      "linear",
      "task",
      "issue-agent-session-comment-001",
    );
    const task = await getTaskById(sync!.swarmId);
    expect(task!.task).toContain(
      "Request (comment that opened this session) from Jane Doe:\n@agentswarm what are the hot topics worth looking over?\n",
    );
    expect(task!.task).toContain("Description:\nWeekly newsletter draft");
    expect(task!.task.indexOf("Request (comment")).toBeLessThan(task!.task.indexOf("Description:"));
  });

  test("ensureRequestSection inserts the request into a customized body that lacks it", () => {
    const section = "\nRequest (comment that opened this session):\nPlease look\n";
    const overridden = "[Linear ENG-1] Title\n\nCustom body\nDescription:\nx\n";
    expect(ensureRequestSection(overridden, section)).toBe(
      "[Linear ENG-1] Title\n\nRequest (comment that opened this session):\nPlease look\n\nCustom body\nDescription:\nx\n",
    );
    // Already present (default template) → unchanged; empty section → unchanged.
    const withSection = `[Linear ENG-1] Title\n\nBody${section}`;
    expect(ensureRequestSection(withSection, section)).toBe(withSection);
    expect(ensureRequestSection(overridden, "")).toBe(overridden);
  });

  test("buildSessionRequestSection: top-level mention, reply mention, no comment", () => {
    const comment = { body: "  root comment  " };
    expect(buildSessionRequestSection({ agentSession: { comment } }, "Jane")).toBe(
      "\nRequest (comment that opened this session) from Jane:\nroot comment\n",
    );
    expect(buildSessionRequestSection({ agentSession: { comment } }, "")).toBe(
      "\nRequest (comment that opened this session):\nroot comment\n",
    );
    // Reply mention: agentSession.comment is the thread root, so use the
    // thread block from promptContext, which includes the triggering reply.
    const replyEvent = {
      agentSession: { comment },
      previousComments: [{ body: "root comment" }],
      promptContext:
        '<issue identifier="ENG-1"><title>T</title></issue>\n<primary-directive-thread comment-id="c1"><comment author="Jane">root comment</comment><comment author="Jane">@agentswarm please summarize</comment></primary-directive-thread>',
    };
    expect(buildSessionRequestSection(replyEvent, "Jane")).toBe(
      '\nRequest (comment thread that opened this session) from Jane:\n<comment author="Jane">root comment</comment><comment author="Jane">@agentswarm please summarize</comment>\n',
    );
    expect(buildSessionRequestSection({ ...replyEvent, promptContext: undefined }, "Jane")).toBe(
      "\nRequest (comment thread that opened this session) from Jane:\nroot comment\n",
    );
    expect(buildSessionRequestSection({ agentSession: { comment: { body: "  " } } }, "J")).toBe("");
    expect(buildSessionRequestSection({ agentSession: { comment: null } }, "J")).toBe("");
    expect(buildSessionRequestSection({}, "J")).toBe("");
  });

  test("skips when already-tracked issue has an active task", async () => {
    const event = {
      type: "AgentSession",
      action: "create",
      data: {
        issue: {
          id: "issue-agent-session-001",
          identifier: "ENG-100",
          title: "Fix login bug",
          url: "https://linear.app/team/issue/ENG-100",
        },
      },
    };

    // The task from the previous test is still pending (active)
    const syncBefore = await getTrackerSyncByExternalId(
      "linear",
      "task",
      "issue-agent-session-001",
    );
    expect(syncBefore).not.toBeNull();
    const originalSwarmId = syncBefore!.swarmId;

    await handleAgentSessionEvent(event);

    // Sync should still point to the same task (no follow-up created)
    const syncAfter = await getTrackerSyncByExternalId("linear", "task", "issue-agent-session-001");
    expect(syncAfter).not.toBeNull();
    expect(syncAfter!.swarmId).toBe(originalSwarmId);
  });

  test("reuses active Linear contextKey task when AgentSession races before tracker_sync exists", async () => {
    const key = linearContextKey({ issueIdentifier: "ENG-125" });
    const originalTask = await createTaskExtended("Manual dispatch already running", {
      source: "mcp",
      taskType: "feature",
      contextKey: key,
    });

    const event = {
      type: "AgentSession",
      action: "create",
      data: {
        issue: {
          id: "issue-agent-session-race-001",
          identifier: "ENG-125",
          title: "Race should dedup",
          url: "https://linear.app/team/issue/ENG-125",
        },
      },
    };

    await handleAgentSessionEvent(event);

    const sync = await getTrackerSyncByExternalId("linear", "task", "issue-agent-session-race-001");
    expect(sync).not.toBeNull();
    expect(sync!.swarmId).toBe(originalTask.id);
    const count = (await getDbClient().get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM agent_tasks WHERE contextKey = ?",
      [key],
    )) as { count: number };
    expect(count.count).toBe(1);
  });

  test("creates follow-up task when already-tracked issue has a completed task", async () => {
    // Create a task and tracker_sync, then mark the task as completed
    const originalTask = await createTaskExtended("Original linear task", {
      source: "linear",
      taskType: "linear-issue",
    });
    await getDbClient().run("UPDATE agent_tasks SET status = 'completed' WHERE id = ?", [
      originalTask.id,
    ]);

    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      providerEntityType: "Issue",
      swarmId: originalTask.id,
      externalId: "issue-followup-completed-001",
      externalIdentifier: "ENG-150",
      externalUrl: "https://linear.app/team/issue/ENG-150",
      lastSyncOrigin: "external",
      syncDirection: "inbound",
    });

    const event = {
      type: "AgentSession",
      action: "create",
      data: {
        issue: {
          id: "issue-followup-completed-001",
          identifier: "ENG-150",
          title: "Fix login bug again",
          url: "https://linear.app/team/issue/ENG-150",
          description: "Still broken",
        },
      },
    };

    await handleAgentSessionEvent(event);

    // tracker_sync should now point to a NEW task
    const sync = await getTrackerSyncByExternalId("linear", "task", "issue-followup-completed-001");
    expect(sync).not.toBeNull();
    expect(sync!.swarmId).not.toBe(originalTask.id);

    // New task should exist and use the reassigned template
    const followupTask = await getTaskById(sync!.swarmId);
    expect(followupTask).not.toBeNull();
    expect(followupTask!.source).toBe("linear");
    expect(followupTask!.taskType).toBe("linear-issue");
    expect(followupTask!.task).toContain("[Linear ENG-150]");
    expect(followupTask!.task).toContain("Re-assigned");
  });
});

// ─── handleIssueUpdate (sync) ────────────────────────────────────────────────

describe("handleIssueUpdate", () => {
  test("updates tracker_sync metadata on tracked issue status change", async () => {
    // Create a task + tracker_sync first
    const task = await createTaskExtended("Test issue update task", { source: "linear" });
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: task.id,
      externalId: "issue-update-001",
      externalIdentifier: "ENG-200",
      syncDirection: "inbound",
    });

    const event = {
      type: "Issue",
      action: "update",
      data: {
        id: "issue-update-001",
        identifier: "ENG-200",
        state: { name: "In Progress" },
      },
      updatedFrom: { stateId: "old-state-id" },
    };

    await handleIssueUpdate(event, "delivery-update-001");

    const sync = await getTrackerSyncByExternalId("linear", "task", "issue-update-001");
    expect(sync).not.toBeNull();
    expect(sync!.lastSyncOrigin).toBe("external");
    expect(sync!.lastDeliveryId).toBe("delivery-update-001");
  });

  test("cancels task when Linear issue is cancelled", async () => {
    const task = await createTaskExtended("Test cancel task", { source: "linear" });
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: task.id,
      externalId: "issue-cancel-001",
      externalIdentifier: "ENG-201",
      syncDirection: "inbound",
    });

    const event = {
      type: "Issue",
      action: "update",
      data: {
        id: "issue-cancel-001",
        identifier: "ENG-201",
        state: { name: "Canceled" },
      },
      updatedFrom: { stateId: "old-state-id" },
    };

    await handleIssueUpdate(event);

    const updated = await getTaskById(task.id);
    expect(updated).not.toBeNull();
    expect(updated!.status).toBe("cancelled");
  });
});

// ─── handleIssueDelete (sync) ────────────────────────────────────────────────

describe("handleIssueDelete", () => {
  test("cancels task when tracked issue is deleted", async () => {
    const task = await createTaskExtended("Test delete task", { source: "linear" });
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: task.id,
      externalId: "issue-delete-001",
      externalIdentifier: "ENG-400",
      syncDirection: "inbound",
    });

    const event = {
      type: "Issue",
      action: "remove",
      data: { id: "issue-delete-001" },
    };

    await handleIssueDelete(event);

    const updated = await getTaskById(task.id);
    expect(updated).not.toBeNull();
    expect(updated!.status).toBe("cancelled");
  });

  test("ignores delete for already-completed task", async () => {
    const task = await createTaskExtended("Test completed delete task", {
      source: "linear",
    });
    // Manually complete the task to test guard
    await getDbClient().run("UPDATE agent_tasks SET status = 'completed' WHERE id = ?", [task.id]);

    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: task.id,
      externalId: "issue-delete-completed-001",
      externalIdentifier: "ENG-401",
      syncDirection: "inbound",
    });

    await handleIssueDelete({
      type: "Issue",
      action: "remove",
      data: { id: "issue-delete-completed-001" },
    });

    // Should still be completed, not cancelled
    const updated = await getTaskById(task.id);
    expect(updated!.status).toBe("completed");
  });
});

// ─── shouldCreateTaskFromLinearEvent (gate) ──────────────────────────────────

describe("shouldCreateTaskFromLinearEvent (default config)", () => {
  test("creates task for unstarted (Todo) state", () => {
    const decision = shouldCreateTaskFromLinearEvent({
      stateType: "unstarted",
      labelNames: [],
    });
    expect(decision).toEqual({ create: true, reason: "ready" });
  });

  test("skips task for backlog state", () => {
    const decision = shouldCreateTaskFromLinearEvent({
      stateType: "backlog",
      labelNames: [],
    });
    expect(decision).toEqual({ create: false, reason: "backlog" });
  });

  test("swarm-ready label overrides backlog gate", () => {
    const decision = shouldCreateTaskFromLinearEvent({
      stateType: "backlog",
      labelNames: [SWARM_READY_LABEL],
    });
    expect(decision).toEqual({ create: true, reason: "label-override" });
  });

  test("label match is case-insensitive", () => {
    const decision = shouldCreateTaskFromLinearEvent({
      stateType: "backlog",
      labelNames: ["Swarm-Ready"],
    });
    expect(decision.create).toBe(true);
  });

  test("null state type allows task creation (fail-open)", () => {
    // If we couldn't resolve the state for any reason, default to today's
    // behavior rather than silently swallowing assignments.
    const decision = shouldCreateTaskFromLinearEvent({
      stateType: null,
      labelNames: [],
    });
    expect(decision.create).toBe(true);
  });
});

describe("shouldCreateTaskFromLinearEvent (env-driven overrides)", () => {
  const envKeys = ["LINEAR_ALLOWED_STATES", "LINEAR_SWARM_READY_LABEL"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of envKeys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  // Re-snapshot only this scope's env state on cleanup.
  function restore() {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }

  test("LINEAR_ALLOWED_STATES expands the allowlist (e.g. include backlog)", () => {
    process.env.LINEAR_ALLOWED_STATES = "unstarted,started,backlog";
    const decision = shouldCreateTaskFromLinearEvent({
      stateType: "backlog",
      labelNames: [],
    });
    expect(decision).toEqual({ create: true, reason: "ready" });
    restore();
  });

  test("LINEAR_ALLOWED_STATES handles whitespace and case", () => {
    process.env.LINEAR_ALLOWED_STATES = "  Unstarted ,  STARTED  ,backlog";
    expect(shouldCreateTaskFromLinearEvent({ stateType: "backlog", labelNames: [] }).create).toBe(
      true,
    );
    expect(shouldCreateTaskFromLinearEvent({ stateType: "completed", labelNames: [] }).create).toBe(
      false,
    );
    restore();
  });

  test("empty LINEAR_ALLOWED_STATES locks down everything but label override", () => {
    process.env.LINEAR_ALLOWED_STATES = "";
    expect(shouldCreateTaskFromLinearEvent({ stateType: "started", labelNames: [] })).toEqual({
      create: false,
      reason: "started",
    });
    expect(
      shouldCreateTaskFromLinearEvent({
        stateType: "started",
        labelNames: [SWARM_READY_LABEL],
      }).create,
    ).toBe(true);
    restore();
  });

  test("LINEAR_SWARM_READY_LABEL overrides the bypass label", () => {
    process.env.LINEAR_SWARM_READY_LABEL = "go-now";
    // The default label no longer triggers.
    expect(
      shouldCreateTaskFromLinearEvent({
        stateType: "backlog",
        labelNames: [SWARM_READY_LABEL],
      }),
    ).toEqual({ create: false, reason: "backlog" });
    // The configured label does.
    expect(
      shouldCreateTaskFromLinearEvent({
        stateType: "backlog",
        labelNames: ["go-now"],
      }),
    ).toEqual({ create: true, reason: "label-override" });
    restore();
  });
});

// ─── handleAgentSessionEvent — state-gate skip path ──────────────────────────

describe("handleAgentSessionEvent — state gate", () => {
  test("skips task creation when issue.state.type is backlog", async () => {
    const event = {
      type: "AgentSession",
      action: "create",
      agentSession: {
        id: "session-gate-backlog-001",
        url: "https://linear.app/team/issue/ENG-500/agent",
        issue: {
          id: "issue-gate-backlog-001",
          identifier: "ENG-500",
          title: "Backlog ticket",
          url: "https://linear.app/team/issue/ENG-500",
          // Inline state/labels so the test doesn't need to mock GraphQL.
          state: { type: "backlog" },
          labels: [],
        },
      },
    };

    await handleAgentSessionEvent(event);

    // No tracker_sync should have been created.
    const sync = await getTrackerSyncByExternalId("linear", "task", "issue-gate-backlog-001");
    expect(sync).toBeNull();
  });

  test("creates task when issue is in backlog but has swarm-ready label", async () => {
    const event = {
      type: "AgentSession",
      action: "create",
      agentSession: {
        id: "session-gate-override-001",
        issue: {
          id: "issue-gate-override-001",
          identifier: "ENG-502",
          title: "Pre-staged backlog ticket",
          url: "https://linear.app/team/issue/ENG-502",
          state: { type: "backlog" },
          labels: { nodes: [{ name: "bug" }, { name: SWARM_READY_LABEL }] },
        },
      },
    };

    await handleAgentSessionEvent(event);

    const sync = await getTrackerSyncByExternalId("linear", "task", "issue-gate-override-001");
    expect(sync).not.toBeNull();
    expect(sync!.externalIdentifier).toBe("ENG-502");
    const task = await getTaskById(sync!.swarmId);
    expect(task).not.toBeNull();
    expect(task!.source).toBe("linear");
  });

  test("LINEAR_ALLOWED_STATES env override widens the allowlist end-to-end", async () => {
    process.env.LINEAR_ALLOWED_STATES = "unstarted,started,backlog";
    try {
      const event = {
        type: "AgentSession",
        action: "create",
        agentSession: {
          id: "session-gate-env-allow-001",
          issue: {
            id: "issue-gate-env-allow-001",
            identifier: "ENG-510",
            title: "Backlog ticket allowed via env",
            url: "https://linear.app/team/issue/ENG-510",
            state: { type: "backlog" },
            labels: [],
          },
        },
      };
      await handleAgentSessionEvent(event);
      const sync = await getTrackerSyncByExternalId("linear", "task", "issue-gate-env-allow-001");
      expect(sync).not.toBeNull();
    } finally {
      delete process.env.LINEAR_ALLOWED_STATES;
    }
  });
});
