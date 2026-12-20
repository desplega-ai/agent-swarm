import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import { chunkContent } from "../be/chunking";
import {
  closeDb,
  createAgent,
  createApprovalRequest,
  createTaskExtended,
  createWorkflow,
  createWorkflowRun,
  createWorkflowRunStep,
  failTask,
  getDbClient,
  getKv,
  initDb,
  releaseTask,
  skipTask,
  updateWorkflowRun,
  updateWorkflowRunStep,
} from "../be/db";
import { reopenTask } from "../be/db/tasks/reopen";
import { installExtension, setExtensionState } from "../be/extensions/db";
import { indexMemoryContent } from "../be/memory/index-content";
import { StorageMemoryStore } from "../be/memory/providers/storage-store";
import { applyRating, ExplicitSelfDuplicateError } from "../be/memory/raters/store";
import { getStorage } from "../be/storage";
import type { MemoryPurgedEvent, SwarmEventMap } from "../extensions/contract";
import { listRegistered, registerLoaded, unregister } from "../extensions/dispatcher";
import { ensureExtensionAgent } from "../extensions/identity";
import { cleanExtensionTmpRoot, loadExtension } from "../extensions/loader";
import {
  initExtensionPostBridge,
  isExtensionBridgedEvent,
  teardownExtensionPostBridge,
} from "../extensions/post-bridge";
import { handleApprovalRequests } from "../http/approval-requests";
import { handleMemory } from "../http/memory";
import { jiraWorkflowEvents } from "../jira/workflow-events";
import { InProcessBus } from "../realtime/bus";
import { InProcessEventBus, workflowEventBus } from "../workflows/event-bus";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { setupWorkflowResumeListener } from "../workflows/resume";
import { loadBundleFixture, markLegacyInstallation } from "./fixtures/extensions/load";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-extensions-post-bridge.sqlite";

const NEW_EVENTS = [
  "post.approval.resolved",
  "post.task.budgetRefused",
  "post.email.received",
  "post.kapso.message",
  "post.chat.message",
  "post.vcs.event",
  "post.task.skipped",
  "post.task.reopened",
  "post.task.unassigned",
  "post.workflow.run.finished",
  "post.jira.issue",
  "post.memory.changed",
  "post.memory.rated",
  "post.schedule.fired",
] as const satisfies readonly (keyof SwarmEventMap)[];

type Received = { extension: string; event: string; payload: unknown };
const received: Received[] = [];

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await Bun.file(TEST_DB_PATH + suffix)
      .delete()
      .catch(() => {});
  }
}

/**
 * Install and load a fixture bundle under `name`, with its own hooks; not yet registered. It is
 * a legacy installation (from before migration 463), which acts through its `ext:` agent.
 */
async function loadFixture(fixture: string, name = fixture) {
  const bundle = await loadBundleFixture(fixture);
  bundle.manifest = { ...bundle.manifest, name };
  const installed = await installExtension({ ...bundle, priority: 100 });
  await markLegacyInstallation(installed.extension.id);
  const record = await setExtensionState(installed.extension.id, {
    agentId: await ensureExtensionAgent(installed.extension.name),
  });
  return loadExtension({ record: record!, ...bundle });
}

/** Register an in-process extension whose handlers record every new event they receive. */
async function registerCapture(name: string) {
  const loaded = await loadFixture("minimal", name);
  loaded.handlers = NEW_EVENTS.map((event) => ({
    event,
    priority: 100,
    handler: (payload: never) => {
      received.push({ extension: name, event, payload });
    },
  }));
  registerLoaded(loaded);
  return loaded;
}

async function waitForEvents(count: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (received.length < count) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out: expected ${count} events, got ${received.length}`);
    }
    await Bun.sleep(10);
  }
}

/** Wait until a real fixture extension's `ctx.state` counter reaches `count`. */
async function waitForState(agentId: string, key: string, count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = (await getKv(`task:agent:${agentId}`, key))?.value ?? 0;
    if (value === count) return;
    if (value > count || Date.now() >= deadline) {
      throw new Error(`State ${key}: expected ${count}, got ${JSON.stringify(value)}`);
    }
    await Bun.sleep(10);
  }
}

/** POST /api/memory/rate as `agentId`, through the real route. */
async function rateOverHttp(agentId: string, events: Record<string, unknown>[]) {
  const req = Readable.from([Buffer.from(JSON.stringify({ events }))]) as IncomingMessage;
  req.method = "POST";
  req.url = "/api/memory/rate";
  req.headers = { "x-agent-id": agentId };
  const reply = { status: 0, body: {} as Record<string, unknown> };
  const res = {
    writeHead: (status: number) => {
      reply.status = status;
      return res;
    },
    end: (chunk: string) => {
      reply.body = JSON.parse(chunk);
      return res;
    },
  } as unknown as ServerResponse;
  await handleMemory(req, res, ["api", "memory", "rate"], agentId);
  return reply;
}

/** Let any wrongly dispatched event arrive before asserting that none did. */
async function settle(): Promise<void> {
  await Bun.sleep(50);
}

describe("extension post bridge: new events", () => {
  beforeAll(async () => {
    await removeDbFiles();
    initDb(TEST_DB_PATH);
    initExtensionPostBridge();
  });

  afterAll(async () => {
    teardownExtensionPostBridge();
    for (const loaded of listRegistered()) {
      unregister(loaded.record.id);
      await loaded.dispose();
    }
    await cleanExtensionTmpRoot();
    closeDb();
    await removeDbFiles();
  });

  beforeEach(async () => {
    for (const loaded of listRegistered()) {
      unregister(loaded.record.id);
      await loaded.dispose();
    }
    await cleanExtensionTmpRoot();
    await getDbClient().run("DELETE FROM extensions");
    received.length = 0;
  });

  describe("post.approval.resolved", () => {
    describe("through the respond route", () => {
      let server: Server;
      let baseUrl = "";

      beforeAll(async () => {
        server = createHttpServer(async (req, res) => {
          const url = new URL(req.url ?? "/", "http://localhost");
          const handled = await handleApprovalRequests(
            req,
            res,
            url.pathname.split("/").filter(Boolean),
            url.searchParams,
          );
          if (!handled) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Not found" }));
          }
        });
        baseUrl = `http://127.0.0.1:${await listenOnFreePort(server)}`;
      });

      afterAll(async () => {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      });

      function respond(id: string): Promise<Response> {
        return fetch(`${baseUrl}/api/approval-requests/${id}/respond`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ responses: { q1: { approved: true } } }),
        });
      }

      const approval = (overrides: Record<string, unknown> = {}) => ({
        id: crypto.randomUUID(),
        title: "Approve deployment",
        questions: [{ id: "q1", type: "approval", label: "Approve?", required: true }],
        approvers: { policy: "any" as const },
        ...overrides,
      });

      test("a standalone approval dispatches without a run or step id, and workflow resume tolerates it", async () => {
        await registerCapture("capture");
        const task = await createTaskExtended("ask a person", { source: "api" });
        const created = await createApprovalRequest(approval({ sourceTaskId: task.id }));
        const busEvents: unknown[] = [];
        const record = (data: unknown) => busEvents.push(data);
        workflowEventBus.on("approval.resolved", record);
        // The real resume listener, attached to the same bus the route emits on.
        const teardownResume = setupWorkflowResumeListener(
          workflowEventBus,
          new ExecutorRegistry(),
        );
        const error = spyOn(console, "error").mockImplementation(() => {});
        try {
          expect((await respond(created.id)).status).toBe(200);
          await waitForEvents(1);
          await settle();

          expect(received).toEqual([
            {
              extension: "capture",
              event: "post.approval.resolved",
              payload: {
                requestId: created.id,
                status: "approved",
                responses: { q1: { approved: true } },
                sourceTaskId: task.id,
              },
            },
          ]);
          expect(busEvents).toHaveLength(1);
          expect(busEvents[0]).not.toHaveProperty("workflowRunId", expect.anything());
          expect(error).not.toHaveBeenCalled();
        } finally {
          error.mockRestore();
          teardownResume();
          workflowEventBus.off("approval.resolved", record);
        }
      });

      test("a workflow approval still carries its run and step id", async () => {
        await registerCapture("capture");
        const workflow = await createWorkflow({
          name: `post-bridge-approval-${crypto.randomUUID()}`,
          definition: { nodes: [] },
        });
        const runId = crypto.randomUUID();
        const stepId = crypto.randomUUID();
        await createWorkflowRun({ id: runId, workflowId: workflow.id });
        await createWorkflowRunStep({
          id: stepId,
          runId,
          nodeId: "approval",
          nodeType: "human-in-the-loop",
        });
        await updateWorkflowRun(runId, { status: "waiting" });
        await updateWorkflowRunStep(stepId, { status: "waiting" });
        const created = await createApprovalRequest(
          approval({ workflowRunId: runId, workflowRunStepId: stepId }),
        );

        expect((await respond(created.id)).status).toBe(200);
        await waitForEvents(1);

        expect(received[0]?.payload).toEqual({
          requestId: created.id,
          status: "approved",
          responses: { q1: { approved: true } },
          workflowRunId: runId,
          workflowRunStepId: stepId,
        });
      });
    });
  });

  describe("post.task.budgetRefused", () => {
    test("a bus emit dispatches the task and the spend fields", async () => {
      await registerCapture("capture");
      const task = await createTaskExtended("over budget", { source: "api" });
      workflowEventBus.emit("task.budget_refused", {
        taskId: task.id,
        agentId: "agent-1",
        cause: "user",
        userSpendUsd: 12.5,
        userBudgetUsd: 10,
        resetAt: "2026-10-06T00:00:00.000Z",
      });
      await waitForEvents(1);
      const [event] = received;
      expect(event?.event).toBe("post.task.budgetRefused");
      expect(event?.payload).toMatchObject({
        task: { id: task.id },
        agentId: "agent-1",
        cause: "user",
        userSpendUsd: 12.5,
        userBudgetUsd: 10,
        resetAt: "2026-10-06T00:00:00.000Z",
      });
      expect(event?.payload).not.toHaveProperty("agentSpendUsd");
    });

    test("the extension that created the refused task does not receive it", async () => {
      const creator = await registerCapture("creator");
      await registerCapture("observer");
      const task = await createTaskExtended("created by an extension", {
        source: "api",
        creatorAgentId: creator.record.agentId!,
      });
      workflowEventBus.emit("task.budget_refused", {
        taskId: task.id,
        agentId: "agent-1",
        cause: "global",
        globalSpendUsd: 100,
        globalBudgetUsd: 100,
        resetAt: "2026-10-06T00:00:00.000Z",
      });
      await waitForEvents(1);
      await settle();
      expect(received.map((entry) => entry.extension)).toEqual(["observer"]);
    });
  });

  describe("post.email.received", () => {
    test("a bus emit dispatches the typed payload", async () => {
      await registerCapture("capture");
      workflowEventBus.emit("agentmail.message.received", {
        inboxId: "inbox-1",
        from: "Ada <ada@example.com>",
        subject: "Invoice",
        body: "Please pay.",
        threadId: "thread-1",
        messageId: "message-1",
      });
      await waitForEvents(1);
      expect(received).toEqual([
        {
          extension: "capture",
          event: "post.email.received",
          payload: {
            inboxId: "inbox-1",
            from: "Ada <ada@example.com>",
            subject: "Invoice",
            body: "Please pay.",
            threadId: "thread-1",
            messageId: "message-1",
          },
        },
      ]);
    });
  });

  describe("post.chat.message", () => {
    test("chat.message.received dispatches an inbound event", async () => {
      await registerCapture("capture");
      workflowEventBus.emit("chat.message.received", {
        adapter: "telegram",
        channelId: "telegram:555001",
        threadId: "telegram:555001",
        userId: "555001",
        text: "hello swarm",
        messageId: "555001:11",
      });
      await waitForEvents(1);
      expect(received).toEqual([
        {
          extension: "capture",
          event: "post.chat.message",
          payload: {
            adapter: "telegram",
            channelId: "telegram:555001",
            threadId: "telegram:555001",
            userId: "555001",
            text: "hello swarm",
            direction: "inbound",
            messageId: "555001:11",
          },
        },
      ]);
    });

    test("chat.message.sent dispatches an outbound event", async () => {
      await registerCapture("capture");
      workflowEventBus.emit("chat.message.sent", {
        adapter: "telegram",
        channelId: "telegram:555001",
        threadId: "telegram:555001",
        text: "done",
        taskId: "task-1",
      });
      await waitForEvents(1);
      expect(received[0]?.payload).toEqual({
        adapter: "telegram",
        channelId: "telegram:555001",
        threadId: "telegram:555001",
        text: "done",
        direction: "outbound",
        taskId: "task-1",
      });
    });
  });

  describe("post.kapso.message", () => {
    test("a bus emit dispatches the typed payload", async () => {
      await registerCapture("capture");
      workflowEventBus.emit("kapso.message.received", {
        phoneNumberId: "pn-1",
        conversationId: "conv-1",
        messageId: "wamid-1",
        from: "34600000000",
        type: "text",
        text: "hola",
      });
      await waitForEvents(1);
      expect(received).toEqual([
        {
          extension: "capture",
          event: "post.kapso.message",
          payload: {
            phoneNumberId: "pn-1",
            conversationId: "conv-1",
            messageId: "wamid-1",
            from: "34600000000",
            type: "text",
            text: "hola",
          },
        },
      ]);
    });
  });

  describe("post.vcs.event and task lifecycle", () => {
    // Payloads copied from the emit sites in src/http/webhooks.ts.
    type Payload = Record<string, unknown>;
    // A case with `drive` runs a real task write path instead of a bus emit, and returns the
    // expected payload, or the payloads in order when it sends several; its event name is `event`.
    const cases: {
      name: string;
      event?: (typeof NEW_EVENTS)[number];
      drive?: () => Promise<Payload | Payload[]>;
      data?: Payload;
      expected?: Payload;
    }[] = [
      {
        name: "github.pull_request.opened",
        data: {
          repo: "acme/api",
          number: 7,
          title: "Add retries",
          body: "Retries the call.",
          action: "opened",
          merged: false,
          html_url: "https://github.com/acme/api/pull/7",
          user_login: "ada",
          changed_files: 3,
        },
        expected: {
          provider: "github",
          kind: "pull_request",
          action: "opened",
          repo: "acme/api",
          number: 7,
          title: "Add retries",
          body: "Retries the call.",
          author: "ada",
          url: "https://github.com/acme/api/pull/7",
          merged: false,
          changedFiles: 3,
        },
      },
      {
        // An action no list would have named: the prefix subscription covers it.
        name: "github.pull_request.auto_merge_enabled",
        data: { repo: "acme/api", number: 7, body: null, action: "auto_merge_enabled" },
        expected: {
          provider: "github",
          kind: "pull_request",
          action: "auto_merge_enabled",
          repo: "acme/api",
          number: 7,
          body: null,
        },
      },
      {
        name: "github.issue.labeled",
        data: { repo: "acme/api", number: 9, title: "Crash", action: "labeled" },
        expected: {
          provider: "github",
          kind: "issue",
          action: "labeled",
          repo: "acme/api",
          number: 9,
          title: "Crash",
        },
      },
      {
        name: "github.issue_comment.created",
        data: { repo: "acme/api", number: 9, action: "created" },
        expected: {
          provider: "github",
          kind: "issue_comment",
          action: "created",
          repo: "acme/api",
          number: 9,
        },
      },
      {
        name: "github.pull_request_review.submitted",
        data: { repo: "acme/api", number: 7, state: "approved", action: "submitted" },
        expected: {
          provider: "github",
          kind: "pull_request_review",
          action: "submitted",
          repo: "acme/api",
          number: 7,
          reviewState: "approved",
        },
      },
      {
        name: "gitlab.merge_request.merge",
        data: {
          repo: "acme/api",
          number: 4,
          title: "Add retries",
          body: "Retries the call.",
          action: "merge",
          merged: true,
          html_url: "https://gitlab.com/acme/api/-/merge_requests/4",
          user_login: "ada",
        },
        expected: {
          provider: "gitlab",
          kind: "merge_request",
          action: "merge",
          repo: "acme/api",
          number: 4,
          title: "Add retries",
          body: "Retries the call.",
          author: "ada",
          url: "https://gitlab.com/acme/api/-/merge_requests/4",
          merged: true,
        },
      },
      {
        name: "gitlab.issue.open",
        data: { repo: "acme/api", number: 2, title: "Crash", action: "open" },
        expected: {
          provider: "gitlab",
          kind: "issue",
          action: "open",
          repo: "acme/api",
          number: 2,
          title: "Crash",
        },
      },
      {
        name: "gitlab.note.created",
        data: { repo: "acme/api", number: 4, action: "created" },
        expected: {
          provider: "gitlab",
          kind: "note",
          action: "created",
          repo: "acme/api",
          number: 4,
        },
      },
      {
        // A pipeline outside a merge request has no number.
        name: "gitlab.pipeline.failed",
        data: { repo: "acme/api", status: "failed", action: "failed" },
        expected: { provider: "gitlab", kind: "pipeline", action: "failed", repo: "acme/api" },
      },
      {
        name: "azure-devops.pull_request.created",
        data: {
          repo: "https://dev.azure.com/acme/web/_git/api",
          number: 12,
          title: "Add retries",
          body: "Retries the call.",
          action: "created",
          user_login: "ada@acme.com",
        },
        expected: {
          provider: "azure-devops",
          kind: "pull_request",
          action: "created",
          repo: "https://dev.azure.com/acme/web/_git/api",
          number: 12,
          title: "Add retries",
          body: "Retries the call.",
          author: "ada@acme.com",
        },
      },
      {
        name: "azure-devops.pull_request.commented",
        data: {
          repo: "https://dev.azure.com/acme/web/_git/api",
          number: 12,
          action: "commented",
          user_login: "grace@acme.com",
        },
        expected: {
          provider: "azure-devops",
          kind: "pull_request",
          action: "commented",
          repo: "https://dev.azure.com/acme/web/_git/api",
          number: 12,
          author: "grace@acme.com",
        },
      },
      {
        // Payload copied from the check_run case in src/github/workflow-events.ts.
        name: "github.check_run.completed",
        data: {
          repo: "acme/api",
          name: "ci / test",
          headSha: "abc123",
          conclusion: "failure",
          pullRequests: [7, 8],
        },
        expected: {
          provider: "github",
          kind: "check_run",
          action: "completed",
          repo: "acme/api",
          title: "ci / test",
          conclusion: "failure",
          headSha: "abc123",
          pullRequests: [7, 8],
        },
      },
      {
        // A check run still in progress has a null conclusion.
        name: "github.check_run.created",
        data: {
          repo: "acme/api",
          name: "ci / test",
          headSha: "abc123",
          conclusion: null,
          pullRequests: [],
        },
        expected: {
          provider: "github",
          kind: "check_run",
          action: "created",
          repo: "acme/api",
          title: "ci / test",
          headSha: "abc123",
          pullRequests: [],
        },
      },
      {
        // Payloads copied from the emit sites in src/azure-devops/boards-sync.ts.
        name: "azure-devops.work_item.assigned",
        data: {
          work_item_id: 42,
          title: "Fix login",
          project: "web",
          action: "assigned",
          assigned_to: "Swarm Bot <bot@acme.com>",
          previous_assignee: null,
          user_login: "ada@acme.com",
        },
        expected: {
          provider: "azure-devops",
          kind: "work_item",
          action: "assigned",
          repo: "web",
          number: 42,
          title: "Fix login",
          author: "ada@acme.com",
        },
      },
      {
        name: "azure-devops.work_item.commented",
        data: {
          work_item_id: 42,
          title: "Fix login",
          project: "web",
          action: "commented",
          comment: "@Swarm Bot please look",
          user_login: "Grace <grace@acme.com>",
        },
        expected: {
          provider: "azure-devops",
          kind: "work_item",
          action: "commented",
          repo: "web",
          number: 42,
          title: "Fix login",
          body: "@Swarm Bot please look",
          author: "Grace <grace@acme.com>",
        },
      },
    ];

    const issue = {
      id: "10001",
      key: "ACME-7",
      fields: {
        summary: "Fix login",
        project: { key: "ACME" },
        labels: ["swarm"],
        // No displayName, as when the assignee's profile hides it: the account ID names them.
        assignee: { accountId: "acc-ada" },
        status: { name: "In Review" },
      },
    };
    const grace = { accountId: "acc-grace", displayName: "Grace" };
    /** What handleJiraWebhook does with an authenticated delivery. */
    const deliverJira = (body: Payload, deliveryId: string) => {
      for (const event of jiraWorkflowEvents(body, deliveryId)) {
        workflowEventBus.emit(event.name, event.payload);
      }
    };
    const jiraBase = {
      issueKey: "ACME-7",
      issueId: "10001",
      project: "ACME",
      title: "Fix login",
      labels: ["swarm"],
      status: "In Review",
      author: "Grace",
      authorAccountId: "acc-grace",
    };

    cases.push(
      {
        name: "a Jira assignment",
        event: "post.jira.issue",
        drive: async () => {
          // The issue fields still name Bob: the changelog's new assignee must win.
          const lagging = {
            ...issue,
            fields: { ...issue.fields, assignee: { accountId: "acc-bob", displayName: "Bob" } },
          };
          const assignee = { field: "assignee", from: "acc-bob", fromString: "Bob" };
          const items = [{ ...assignee, to: "acc-ada", toString: "Ada" }];
          deliverJira(
            {
              webhookEvent: "jira:issue_updated",
              user: grace,
              issue: lagging,
              changelog: { items },
            },
            "wh-1",
          );
          return {
            ...jiraBase,
            action: "assigned",
            assignee: "Ada",
            assigneeAccountId: "acc-ada",
            previousAssignee: "Bob",
            deliveryId: "wh-1",
          };
        },
      },
      {
        name: "a Jira transition",
        event: "post.jira.issue",
        drive: async () => {
          const items = [{ field: "status", fromString: "In Progress", toString: "In Review" }];
          deliverJira(
            { webhookEvent: "jira:issue_updated", user: grace, issue, changelog: { items } },
            "wh-2",
          );
          return {
            ...jiraBase,
            action: "transitioned",
            previousStatus: "In Progress",
            assignee: "acc-ada",
            assigneeAccountId: "acc-ada",
            deliveryId: "wh-2",
          };
        },
      },
      {
        name: "a new Jira comment",
        event: "post.jira.issue",
        drive: async () => {
          const paragraph = { type: "paragraph", content: [{ type: "text", text: "Ship it" }] };
          const body = { type: "doc", version: 1, content: [paragraph] };
          deliverJira(
            { webhookEvent: "comment_created", issue, comment: { id: "c-9", author: grace, body } },
            "wh-3",
          );
          return {
            ...jiraBase,
            action: "commented",
            assignee: "acc-ada",
            assigneeAccountId: "acc-ada",
            comment: "Ship it",
            commentId: "c-9",
            deliveryId: "wh-3",
          };
        },
      },
      {
        name: "one Jira update that reassigns and transitions",
        event: "post.jira.issue",
        drive: async () => {
          // The issue snapshot still says Bob/Open: both events must report the changelog's result.
          const stale = {
            ...issue,
            fields: {
              ...issue.fields,
              assignee: { accountId: "acc-bob", displayName: "Bob" },
              status: { name: "Open" },
            },
          };
          const items = [
            {
              field: "assignee",
              from: "acc-bob",
              fromString: "Bob",
              to: "acc-ada",
              toString: "Ada",
            },
            { field: "status", from: "1", fromString: "Open", to: "3", toString: "In Review" },
          ];
          deliverJira(
            { webhookEvent: "jira:issue_updated", user: grace, issue: stale, changelog: { items } },
            "wh-both",
          );
          const after = {
            ...jiraBase,
            assignee: "Ada",
            assigneeAccountId: "acc-ada",
            deliveryId: "wh-both",
          };
          return [
            { ...after, action: "assigned", previousAssignee: "Bob" },
            { ...after, action: "transitioned", previousStatus: "Open" },
          ];
        },
      },
      {
        name: "one Jira update that unassigns and transitions",
        event: "post.jira.issue",
        drive: async () => {
          // The snapshot still names Bob, but the changelog clears him: no assignee is reported.
          const stale = {
            ...issue,
            fields: {
              ...issue.fields,
              assignee: { accountId: "acc-bob", displayName: "Bob" },
              status: { name: "Open" },
            },
          };
          const items = [
            { field: "assignee", from: "acc-bob", fromString: "Bob", to: null, toString: null },
            { field: "status", from: "1", fromString: "Open", to: "3", toString: "In Review" },
          ];
          deliverJira(
            { webhookEvent: "jira:issue_updated", user: grace, issue: stale, changelog: { items } },
            "wh-clear",
          );
          return [
            { ...jiraBase, action: "transitioned", previousStatus: "Open", deliveryId: "wh-clear" },
          ];
        },
      },
      {
        name: "skipTask",
        event: "post.task.skipped",
        drive: async () => {
          const task = await createTaskExtended("skip me", { source: "api" });
          expect(await skipTask(task.id, "not for me")).not.toBeNull();
          return { task: expect.objectContaining({ id: task.id }), reason: "not for me" };
        },
      },
      {
        name: "reopenTask",
        event: "post.task.reopened",
        drive: async () => {
          const task = await createTaskExtended("reopen me", { source: "api" });
          await failTask(task.id, "crashed");
          expect((await reopenTask(task.id, { reason: "retry" })).ok).toBe(true);
          return {
            task: expect.objectContaining({ id: task.id, status: "unassigned" }),
            previousStatus: "failed",
            previousFailureReason: "crashed",
            reason: "retry",
          };
        },
      },
      {
        name: "releaseTask with runtime pools on",
        event: "post.task.unassigned",
        drive: async () => {
          const agent = await createAgent({ name: "releaser", isLead: false, status: "idle" });
          const task = await createTaskExtended("release me", { source: "api", agentId: agent.id });
          const previous = process.env.RUNTIME_POOLS_ENABLED;
          process.env.RUNTIME_POOLS_ENABLED = "true";
          try {
            expect(await releaseTask(task.id)).not.toBeNull();
          } finally {
            if (previous === undefined) delete process.env.RUNTIME_POOLS_ENABLED;
            else process.env.RUNTIME_POOLS_ENABLED = previous;
          }
          return { task: expect.objectContaining({ id: task.id, status: "unassigned" }) };
        },
      },
      {
        name: "updateWorkflowRun to waiting, then completed",
        event: "post.workflow.run.finished",
        drive: async () => {
          const workflow = await createWorkflow({
            name: `post-bridge-run-finished-${crypto.randomUUID()}`,
            definition: { nodes: [] },
          });
          const runId = crypto.randomUUID();
          await createWorkflowRun({ id: runId, workflowId: workflow.id });
          // A live status must not fire the hook; only the terminal write does.
          await updateWorkflowRun(runId, { status: "waiting" });
          await updateWorkflowRun(runId, { status: "completed" });
          return { runId, workflowId: workflow.id, status: "completed" };
        },
      },
      {
        name: "memory store, edit, move and delete",
        event: "post.memory.changed",
        drive: async () => {
          const store = new StorageMemoryStore();
          const owner = await createAgent({ name: "memory-owner", isLead: false, status: "idle" });
          const base = { agentId: owner.id, source: "manual" as const, tags: ["t"] };
          const meta = {
            automatic: false,
            actorAgentId: owner.id,
            changeId: expect.any(String),
            at: expect.any(String),
          };
          // Agent scope, two chunks: one event, and no name, key or tags.
          const chunks = await store.storeBatch(
            [0, 1].map((chunkIndex) => ({
              ...base,
              scope: "agent" as const,
              name: "private name",
              content: `secret chunk ${chunkIndex}`,
              key: "/private/doc",
              chunkIndex,
              totalChunks: 2,
            })),
            { actorAgentId: owner.id },
          );
          // A rolled-back batch and an unchanged edit announce nothing.
          await expect(
            store.storeBatch(
              [{ ...base, scope: "agent", name: "n", content: "c", key: "/private/doc" }],
              { actorAgentId: owner.id },
            ),
          ).rejects.toThrow();
          const note = (
            await store.storeBatch(
              [{ ...base, scope: "swarm", name: "note", content: "v1", key: "/shared/note" }],
              { actorAgentId: owner.id },
            )
          )[0]!;
          await store.edit({ id: note.id, mode: "replace", content: "v1", intent: "same" });
          const edited = await store.edit({
            id: note.id,
            mode: "replace",
            content: "v2",
            intent: "fix",
            changedByAgentId: owner.id,
          });
          await store.edit({
            id: note.id,
            newKey: "/shared/moved",
            mode: "replace",
            intent: "move",
            changedByAgentId: owner.id,
          });
          // The capture extension's own write does not reach it.
          const self = listRegistered()[0]!.record.agentId!;
          await store.storeBatch(
            [{ ...base, agentId: self, scope: "swarm", name: "own", content: "own" }],
            { actorAgentId: self },
          );
          await store.delete(chunks[1]!.id, owner.id);
          const swarmRef = {
            id: note.id,
            scope: "swarm",
            source: "manual",
            ownerAgentId: owner.id,
            chunks: 1,
            name: "note",
            tags: ["t"],
          };
          const privateRef = {
            id: chunks[0]!.id,
            scope: "agent",
            source: "manual",
            ownerAgentId: owner.id,
            chunks: 2,
          };
          const ids = chunks.map((chunk) => chunk.id);
          return [
            { action: "stored", memoryIds: ids, memory: privateRef, ...meta },
            {
              action: "stored",
              memoryIds: [note.id],
              memory: {
                ...swarmRef,
                version: 1,
                contentHash: note.contentHash,
                key: "/shared/note",
              },
              ...meta,
              changeId: `${note.id}:stored`,
            },
            {
              action: "edited",
              memoryIds: [note.id],
              memory: {
                ...swarmRef,
                version: 2,
                contentHash: edited.contentHash,
                key: "/shared/note",
              },
              ...meta,
              changeId: `${note.id}:v2`,
            },
            {
              action: "moved",
              memoryIds: [note.id],
              memory: {
                ...swarmRef,
                version: 3,
                contentHash: edited.contentHash,
                key: "/shared/moved",
              },
              previousKey: "/shared/note",
              ...meta,
              changeId: `${note.id}:v3`,
            },
            {
              action: "deleted",
              memoryIds: expect.arrayContaining(ids),
              memory: privateRef,
              ...meta,
              changeId: `${chunks[0]!.id}:deleted`,
            },
          ];
        },
      },
      {
        // The writer is not the owner: a lead indexing a worker's file over HTTP, then
        // re-indexing it in place, as nine chunks, and back to one. A server write names no actor.
        name: "memory writer, source-path rewrites and outer rollback",
        event: "post.memory.changed",
        drive: async () => {
          const store = new StorageMemoryStore();
          const worker = await createAgent({ name: "mem-worker", isLead: false, status: "idle" });
          const lead = await createAgent({ name: "mem-lead", isLead: true, status: "idle" });
          const sourcePath = "/workspace/notes/plan.md";
          const index = async (content: string) => {
            const body = {
              agentId: worker.id,
              content,
              name: "plan",
              scope: "agent",
              source: "file_index",
              sourcePath,
            };
            const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
            req.method = "POST";
            req.url = "/api/memory/index";
            req.headers = { "x-agent-id": lead.id };
            let reply: { memoryIds: string[] } = { memoryIds: [] };
            const res = {
              writeHead: () => res,
              end: (chunk: string) => {
                reply = JSON.parse(chunk);
                return res;
              },
            } as unknown as ServerResponse;
            await handleMemory(req, res, ["api", "memory", "index"], lead.id);
            return reply.memoryIds;
          };
          const one = (n: number) => `plan version ${n}, long enough to be one chunk of a file.`;
          const nine = Array.from(
            { length: 9 },
            (_, i) => `## Section ${i}\n\n${`line ${i} `.repeat(230)}`,
          ).join("\n\n");
          expect(chunkContent(nine)).toHaveLength(9);

          const first = await index(one(1));
          const reindexed = await index(one(2));
          const ninefold = await index(nine);
          const back = await index(one(3));
          // A server-generated batch, twice under one key: the second replaces the first.
          const server = () =>
            indexMemoryContent({
              agentId: worker.id,
              content: "Task: t\n\nOutput:\nserver-written completion memory",
              name: "Task: t",
              scope: "agent",
              source: "task_completion",
              key: "/task-completions/t",
              replaceExisting: true,
            });
          const completion = await server();
          const completionAgain = await server();
          // An outer transaction that aborts after a committed-looking batch, edit and delete
          // inside it announces none of them.
          await expect(
            getStorage().transaction(async () => {
              await store.storeBatch(
                [{ agentId: worker.id, scope: "agent", source: "manual", name: "x", content: "x" }],
                { actorAgentId: lead.id },
              );
              await store.edit({
                id: back[0]!,
                mode: "replace",
                content: "rolled back",
                intent: "abort",
                changedByAgentId: lead.id,
              });
              await store.delete(completionAgain.memoryIds[0]!, lead.id);
              throw new Error("outer abort");
            }),
          ).rejects.toThrow("outer abort");

          const ref = (id: string, chunks: number, source = "file_index") => ({
            id,
            scope: "agent",
            source,
            ownerAgentId: worker.id,
            chunks,
            ...(chunks === 1
              ? { version: expect.any(Number), contentHash: expect.any(String) }
              : {}),
          });
          const byLead = {
            actorAgentId: lead.id,
            automatic: false,
            at: expect.any(String),
          };
          expect(reindexed).toEqual(first);
          return [
            {
              action: "stored",
              memoryIds: first,
              memory: ref(first[0]!, 1),
              ...byLead,
              changeId: `${first[0]}:stored`,
            },
            {
              action: "edited",
              memoryIds: first,
              memory: ref(first[0]!, 1),
              ...byLead,
              changeId: `${first[0]}:v2`,
            },
            {
              action: "stored",
              memoryIds: ninefold,
              memory: ref(ninefold[0]!, 9),
              replaced: true,
              ...byLead,
              changeId: `${ninefold[0]}:stored`,
            },
            {
              action: "stored",
              memoryIds: back,
              memory: ref(back[0]!, 1),
              replaced: true,
              ...byLead,
              changeId: `${back[0]}:stored`,
            },
            ...[completion, completionAgain].map((written, i) => ({
              action: "stored",
              memoryIds: written.memoryIds,
              memory: ref(written.memoryIds[0]!, 1, "task_completion"),
              ...(i === 1 ? { replaced: true } : {}),
              automatic: true,
              at: expect.any(String),
              changeId: `${written.memoryIds[0]}:stored`,
            })),
          ];
        },
      },
      {
        // A real extension, the memory-event-recorder fixture, counts purges in its ctx.state.
        name: "memory purge: one event per committed batch of 500, ids only",
        event: "post.memory.changed",
        drive: async () => {
          const store = new StorageMemoryStore();
          const recorder = await loadFixture("memory-event-recorder");
          registerLoaded(recorder);
          const owner = await createAgent({ name: "mem-expired", isLead: false, status: "idle" });
          // Nothing expired: no event.
          expect(await store.purgeExpired()).toBe(0);
          const rows = await store.storeBatch(
            Array.from({ length: 501 }, (_, i) => ({
              agentId: owner.id,
              scope: "agent" as const,
              source: "manual" as const,
              name: `expired ${i}`,
              content: `expired memory ${i}`,
            })),
            { actorAgentId: owner.id },
          );
          await waitForEvents(1);
          received.length = 0;
          await getDbClient().run(
            `UPDATE agent_memory SET "expiresAt" = '2000-01-01T00:00:00.000Z' WHERE "agentId" = ?`,
            [owner.id],
          );
          // A purge inside an outer transaction that aborts announces nothing and keeps the rows.
          await expect(
            getStorage().transaction(async () => {
              await store.purgeExpired();
              throw new Error("outer abort");
            }),
          ).rejects.toThrow("outer abort");
          expect(await store.purgeExpired()).toBe(501);
          expect(await store.purgeExpired()).toBe(0);
          await waitForEvents(2);
          await waitForState(recorder.record.agentId!, "ext:memory-event-recorder:purged", 2);
          const batches = received.map((entry) => (entry.payload as MemoryPurgedEvent).memoryIds);
          expect(batches.map((ids) => ids.length)).toEqual([500, 1]);
          expect(batches.flat().sort()).toEqual(rows.map((row) => row.id).sort());
          return batches.map((ids) => ({
            action: "purged",
            memoryIds: ids,
            automatic: true,
            changeId: `purge:${ids[0]}:${ids.length}`,
            at: expect.any(String),
          }));
        },
      },
      {
        // Through the real rate route and a real extension; a throwing extension changes nothing.
        name: "memory ratings: one event per committed call, without reasons, capped at 100",
        event: "post.memory.rated",
        drive: async () => {
          const store = new StorageMemoryStore();
          const recorder = await loadFixture("memory-event-recorder");
          registerLoaded(recorder);
          const thrower = await loadFixture("minimal", "rated-thrower");
          thrower.handlers = [
            {
              event: "post.memory.rated",
              priority: 1,
              handler: () => {
                throw new Error("rated handler failure");
              },
            },
          ];
          registerLoaded(thrower);
          const rater = await createAgent({ name: "mem-rater", isLead: false, status: "idle" });
          const task = await createTaskExtended("rate me", { source: "api", agentId: rater.id });
          const [a, b] = await store.storeBatch(
            ["a", "b"].map((name) => ({
              agentId: rater.id,
              scope: "swarm" as const,
              source: "manual" as const,
              name: `rated ${name}`,
              content: `rated memory ${name}`,
              key: `/shared/rated-${name}`,
            })),
            { actorAgentId: rater.id },
          );
          await waitForEvents(1);
          received.length = 0;

          // No-op: an unknown memory applies nothing and announces nothing.
          const unknown = await rateOverHttp(rater.id, [
            { memoryId: "missing", signal: 1, weight: 1, source: "llm" },
          ]);
          expect(unknown).toMatchObject({ status: 200, body: { applied: 0 } });
          // Failures: a duplicate explicit-self rating rolls the call back, an outer transaction
          // that aborts rolls it back, and a bus that throws loses the event but not the rating.
          const self = { memoryId: a!.id, signal: 1, weight: 1, source: "explicit-self" };
          await expect(applyRating([self, self], { taskId: task.id })).rejects.toBeInstanceOf(
            ExplicitSelfDuplicateError,
          );
          await expect(
            getStorage().transaction(async () => {
              await applyRating([{ ...self, source: "llm" }], { taskId: task.id });
              throw new Error("outer abort");
            }),
          ).rejects.toThrow("outer abort");
          // Throw only on memory.rated: another emit landing in this window must not eat the mock.
          const realEmit = workflowEventBus.emit.bind(workflowEventBus);
          const busHit = Promise.withResolvers<void>();
          const busDown = spyOn(workflowEventBus, "emit").mockImplementation((name, data) => {
            if (name === "memory.rated") {
              busHit.resolve();
              throw new Error("bus down");
            }
            realEmit(name, data);
          });
          try {
            expect(await applyRating([{ ...self, source: "llm" }])).toMatchObject({ applied: 1 });
            // afterCommit hooks run later, behind the client's lock: restore only once it fired.
            await busHit.promise;
          } finally {
            busDown.mockRestore();
          }

          const rated = await rateOverHttp(rater.id, [
            {
              memoryId: a!.id,
              signal: 1,
              weight: 0.8,
              source: "llm",
              taskId: task.id,
              reasoning: "quotes the private memory",
              referencesSource: "customer:acme",
            },
            { memoryId: b!.id, signal: -0.5, weight: 1, source: "llm", taskId: task.id },
          ]);
          expect(rated).toMatchObject({ status: 200, body: { applied: 2 } });
          // The capture extension's own rating does not reach it; the recorder still hears it.
          const capture = listRegistered().find((loaded) => loaded.record.name === "capture")!;
          const own = await rateOverHttp(capture.record.agentId!, [
            { memoryId: b!.id, signal: 1, weight: 1, source: "llm" },
          ]);
          expect(own).toMatchObject({ status: 200, body: { applied: 1 } });
          // Dispatches run concurrently: settle these two so lastRated ends on the capped call.
          await waitForState(recorder.record.agentId!, "ext:memory-event-recorder:rated", 2);
          const many = Array.from({ length: 101 }, () => ({
            memoryId: b!.id,
            signal: 1,
            weight: 0.1,
            source: "implicit-citation",
          }));
          expect(await applyRating(many)).toMatchObject({ applied: 101 });

          await waitForState(recorder.record.agentId!, "ext:memory-event-recorder:rated", 3);
          const last = (
            await getKv(
              `task:agent:${recorder.record.agentId}`,
              "ext:memory-event-recorder:lastRated",
            )
          )?.value as { ratings: unknown[]; count: number };
          expect(last.ratings).toHaveLength(100);
          expect(last.count).toBe(101);
          const runs = await getDbClient().query<{ action: string }>(
            "SELECT action FROM extension_runs WHERE extensionId = ? AND event = ?",
            [thrower.record.id, "post.memory.rated"],
          );
          expect(runs.map((run) => run.action)).toEqual(["error", "error", "error"]);
          return [
            {
              taskId: task.id,
              ratings: [
                { memoryId: a!.id, signal: 1, weight: 0.8, source: "llm" },
                { memoryId: b!.id, signal: -0.5, weight: 1, source: "llm" },
              ],
              count: 2,
              actorAgentId: rater.id,
              changeId: expect.any(String),
              at: expect.any(String),
            },
            {
              ratings: many.slice(0, 100),
              count: 101,
              changeId: expect.any(String),
              at: expect.any(String),
            },
          ];
        },
      },
      {
        name: "a schedule fire, skipping the extension that owns the schedule",
        event: "post.schedule.fired",
        drive: async () => {
          const owner = await registerCapture("owner");
          const fire = {
            schedule: {
              id: "sched-1",
              name: "nightly",
              key: "shared/nightly/",
              scheduleType: "recurring",
              targetType: "script",
              cronExpression: "0 2 * * *",
              timezone: "UTC",
              scriptName: "nightly-report",
              createdByAgentId: owner.record.agentId!,
              tags: [],
            },
            trigger: "timer",
            scheduledFor: "2026-12-10T02:00:00.000Z",
            firedAt: "2026-12-10T02:00:01.000Z",
            fireId: "sched-1:2026-12-10T02:00:00.000Z",
            outcome: "dispatched",
          };
          workflowEventBus.emit("schedule.fired", fire);
          return fire;
        },
      },
    );

    for (const { name, event = "post.vcs.event", drive, data, expected } of cases) {
      test(`${name} dispatches typed ${event}`, async () => {
        await registerCapture("capture");
        let payload: Payload | Payload[] | undefined = expected;
        if (drive) payload = await drive();
        else workflowEventBus.emit(name, data);
        const payloads = Array.isArray(payload) ? payload : [payload];
        await waitForEvents(payloads.length);
        await settle();
        expect(received).toEqual(
          payloads.map((p) => ({ extension: "capture", event, payload: p })),
        );
      });
    }

    test("names outside the provider and kind lists are ignored", async () => {
      await registerCapture("capture");
      workflowEventBus.emit("github.check_suite.completed", { repo: "acme/api" });
      // A work item names its project, not a repo.
      workflowEventBus.emit("azure-devops.work_item.assigned", { repo: "web", work_item_id: 1 });
      workflowEventBus.emit("github.pull_request", { repo: "acme/api" });
      workflowEventBus.emit("githubx.pull_request.opened", { repo: "acme/api" });
      workflowEventBus.emit("github.pull_request.opened", { number: 7 });
      workflowEventBus.emit("task.created", { repo: "acme/api" });
      // A reopen without its previous status is dropped.
      const task = await createTaskExtended("malformed reopen", { source: "api" });
      workflowEventBus.emit("task.reopened", { taskId: task.id, status: "pending" });
      // A run that is still live never reaches extensions.
      workflowEventBus.emit("workflow.run.finished", {
        runId: "r",
        workflowId: "w",
        status: "running",
      });
      // A schedule fire without its schedule or fire id is dropped.
      workflowEventBus.emit("schedule.fired", { fireId: "s:t", outcome: "dispatched" });
      workflowEventBus.emit("schedule.fired", { schedule: { id: "s" }, outcome: "dispatched" });
      // Jira: the follow-up task template, an emit without a delivery id or issue key, and an
      // edited comment (which publishes nothing) never reach extensions.
      expect(isExtensionBridgedEvent("jira.issue.followup")).toBe(false);
      workflowEventBus.emit("jira.issue.followup", { issue_key: "ACME-7", delivery_id: "d" });
      workflowEventBus.emit("jira.issue.assigned", { issue_key: "ACME-7", action: "assigned" });
      workflowEventBus.emit("jira.issue.assigned", { delivery_id: "d", action: "assigned" });
      deliverJira(
        { webhookEvent: "comment_updated", issue, comment: { id: "c-9", body: "x" } },
        "wh-4",
      );
      // A purge with no ids and a rating call with no ratings are dropped.
      workflowEventBus.emit("memory.purged", { action: "purged", memoryIds: [], changeId: "p" });
      workflowEventBus.emit("memory.rated", { ratings: [], count: 0, changeId: "r" });
      // A valid event after them proves they were skipped, not still in flight.
      workflowEventBus.emit("gitlab.note.created", { repo: "acme/api", number: 4 });
      await waitForEvents(1);
      await settle();
      expect(received.map((entry) => entry.payload)).toEqual([
        { provider: "gitlab", kind: "note", action: "created", repo: "acme/api", number: 4 },
      ]);
    });

    test("teardown detaches every new subscription", async () => {
      await registerCapture("capture");
      teardownExtensionPostBridge();
      try {
        workflowEventBus.emit("github.issue.opened", { repo: "acme/api", number: 1 });
        workflowEventBus.emit("kapso.message.received", {
          phoneNumberId: "pn-1",
          messageId: "wamid-1",
          text: "hola",
        });
        await settle();
        expect(received).toEqual([]);
      } finally {
        initExtensionPostBridge();
      }
    });
  });
});

describe("workflow event bus prefix subscription", () => {
  test("delivers the full name and payload for every event under the prefix", () => {
    const bus = new InProcessEventBus(new InProcessBus());
    const seen: [string, unknown][] = [];
    bus.onPrefix("github.", (event, data) => seen.push([event, data]));
    bus.emit("github.pull_request.opened", { n: 1 });
    bus.emit("github.issue.closed", { n: 2 });
    bus.emit("gitlab.issue.closed", { n: 3 });
    bus.emit("githubx.issue.closed", { n: 4 });
    bus.emit("task.created", { n: 5 });
    expect(seen).toEqual([
      ["github.pull_request.opened", { n: 1 }],
      ["github.issue.closed", { n: 2 }],
    ]);
  });
});
