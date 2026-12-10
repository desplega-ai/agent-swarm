/**
 * Linear Workbench / Agent Sessions: plan, elicitation, guidance, externalUrls, follow-ups
 * on a finished session, and rate limits. The real inbound (`linear/sync`) and outbound
 * (`linear/outbound`) code runs against a fake Linear GraphQL endpoint, so each test reads
 * the exact mutations Linear would receive.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { RatelimitedLinearError } from "@linear/sdk";
import {
  closeDb,
  completeTask,
  createApprovalRequest,
  createTaskExtended,
  getApprovalRequestById,
  getTaskById,
  initDb,
} from "../be/db";
import { storeOAuthTokens, upsertOAuthApp } from "../be/db-queries/oauth";
import { createTrackerSync, getTrackerSyncByExternalId } from "../be/db-queries/tracker";
import { findOrCreateUserByEmail, linkIdentity } from "../be/users";
import {
  extractSessionLinks,
  initLinearOutboundSync,
  teardownLinearOutboundSync,
} from "../linear/outbound";
import {
  _setLinearRetrySleep,
  fetchLinear,
  PROGRESS_ACTIVITIES_PER_MINUTE,
  retryAfterMs,
  takeProgressActivitySlot,
  withLinearRetry,
} from "../linear/rate-limit";
import {
  buildGuidanceSection,
  handleAgentSessionEvent,
  handleAgentSessionPrompted,
  linearReplyChoice,
  sessionElicitations,
  taskSessionMap,
} from "../linear/sync";
import { getTemplateDefinition } from "../prompts/registry";
import { linearContextKey } from "../tasks/context-key";
import { workflowEventBus } from "../workflows/event-bus";
import { waitUntil } from "./workflow-wait";

const TEST_DB_PATH = "./test-linear-workbench.sqlite";
const LINEAR_GRAPHQL = "https://api.linear.app/graphql";
const realFetch = globalThis.fetch;

type GraphqlCall = { query: string; variables: Record<string, unknown> };
let calls: GraphqlCall[] = [];

function activities(sessionId: string) {
  return calls
    .filter((c) => c.query.includes("agentActivityCreate"))
    .map((c) => c.variables.input as Record<string, unknown>)
    .filter((input) => input.agentSessionId === sessionId);
}

function sessionUpdates(sessionId: string) {
  return calls
    .filter((c) => c.query.includes("agentSessionUpdate") && c.variables.id === sessionId)
    .map((c) => c.variables.input as Record<string, unknown>);
}

beforeAll(async () => {
  initDb(TEST_DB_PATH);
  await upsertOAuthApp("linear", {
    clientId: "c",
    clientSecret: "s",
    authorizeUrl: "https://linear.app/oauth/authorize",
    tokenUrl: "https://api.linear.app/oauth/token",
    redirectUri: "https://swarm.example/cb",
    scopes: "read,write",
  });
  await storeOAuthTokens("linear", {
    accessToken: "example-linear-access",
    expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== LINEAR_GRAPHQL) return realFetch(input, init);
    calls.push(JSON.parse(String(init?.body)) as GraphqlCall);
    return Response.json({ data: { ok: { success: true } } });
  }) as typeof fetch;
  _setLinearRetrySleep(async () => {});
  initLinearOutboundSync();
});

afterAll(async () => {
  teardownLinearOutboundSync();
  globalThis.fetch = realFetch;
  _setLinearRetrySleep((ms) => Bun.sleep(ms));
  closeDb();
  await unlink(TEST_DB_PATH).catch(() => {});
  await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
  await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
});

beforeEach(async () => {
  calls = [];
  if (!getTemplateDefinition("linear.issue.assigned")) {
    await import(`../linear/templates?t=${Date.now()}`);
  }
});

async function trackedSessionTask(name: string) {
  const task = await createTaskExtended(`linear task ${name}`, { source: "linear" });
  const issueId = `issue-${name}-${crypto.randomUUID()}`;
  await createTrackerSync({
    provider: "linear",
    entityType: "task",
    providerEntityType: "Issue",
    swarmId: task.id,
    externalId: issueId,
    syncDirection: "inbound",
  });
  const sessionId = `session-${name}-${crypto.randomUUID()}`;
  taskSessionMap.set(task.id, sessionId);
  return { task, issueId, sessionId };
}

describe("session plan and externalUrls (items 1 and 4)", () => {
  test("progress builds the plan, links the PR, and completion finishes the plan before the response", async () => {
    const { task, sessionId } = await trackedSessionTask("plan");

    workflowEventBus.emit("task.progress", { taskId: task.id, progress: "Reading the issue" });
    await waitUntil(
      () => sessionUpdates(sessionId).length === 1,
      () => "first plan update",
    );
    workflowEventBus.emit("task.progress", {
      taskId: task.id,
      progress: "Opened https://github.com/acme/app/pull/42, waiting on CI",
    });
    await waitUntil(
      () => sessionUpdates(sessionId).length === 3,
      () => "second plan update and the PR link",
    );
    await completeTask(task.id, "Done. Preview: https://pr-42.preview.acme.dev/ ready.");
    await waitUntil(
      () => activities(sessionId).some((a) => (a.content as { type: string }).type === "response"),
      () => "response activity",
    );

    const updates = sessionUpdates(sessionId);
    expect(updates[0]).toEqual({ plan: [{ content: "Reading the issue", status: "inProgress" }] });
    const prStep = "Opened https://github.com/acme/app/pull/42, waiting on CI";
    expect(updates).toContainEqual({
      plan: [
        { content: "Reading the issue", status: "completed" },
        { content: prStep, status: "inProgress" },
      ],
    });
    expect(updates).toContainEqual({
      addedExternalUrls: [{ label: "acme/app#42", url: "https://github.com/acme/app/pull/42" }],
    });
    const finalPlan = {
      plan: [
        { content: "Reading the issue", status: "completed" },
        { content: prStep, status: "completed" },
      ],
    };
    expect(updates).toContainEqual(finalPlan);
    expect(updates).toContainEqual({
      addedExternalUrls: [{ label: "Preview", url: "https://pr-42.preview.acme.dev/" }],
    });
    // The final plan lands before the response that completes the session.
    const finalAt = calls.findIndex(
      (c) => JSON.stringify(c.variables.input) === JSON.stringify(finalPlan),
    );
    const responseAt = calls.findIndex(
      (c) =>
        c.query.includes("agentActivityCreate") &&
        (c.variables.input as { content: { type: string } }).content.type === "response",
    );
    expect(finalAt).toBeGreaterThan(-1);
    expect(finalAt).toBeLessThan(responseAt);
  });

  test("a failed task ends its plan with the last step canceled", async () => {
    const { task, sessionId } = await trackedSessionTask("plan-fail");
    workflowEventBus.emit("task.progress", { taskId: task.id, progress: "Running tests" });
    await waitUntil(
      () => sessionUpdates(sessionId).length === 1,
      () => "plan update",
    );
    workflowEventBus.emit("task.failed", { taskId: task.id, failureReason: "tsc failed" });
    await waitUntil(
      () => activities(sessionId).some((a) => (a.content as { type: string }).type === "error"),
      () => "error activity",
    );
    expect(sessionUpdates(sessionId)).toContainEqual({
      plan: [{ content: "Running tests", status: "canceled" }],
    });
  });

  test("extractSessionLinks finds GitHub PRs, GitLab MRs and preview URLs, once each", () => {
    expect(
      extractSessionLinks(
        "PR https://github.com/acme/app/pull/7. MR https://gitlab.com/g/proj/-/merge_requests/3 " +
          "preview: https://app-git-x.vercel.app, again https://github.com/acme/app/pull/7",
      ),
    ).toEqual([
      { label: "acme/app#7", url: "https://github.com/acme/app/pull/7" },
      { label: "g/proj#3", url: "https://gitlab.com/g/proj/-/merge_requests/3" },
      { label: "Preview", url: "https://app-git-x.vercel.app" },
    ]);
    expect(extractSessionLinks("no links here, https://github.com/acme/app/issues/1")).toEqual([]);
  });
});

describe("elicitation (item 2)", () => {
  test("a human-input request becomes an elicitation, and the Linear reply answers it and continues the session", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("elicit");
    const request = await createApprovalRequest({
      id: crypto.randomUUID(),
      title: "Ship it?",
      questions: [{ id: "q1", type: "approval", label: "Ship it?" }],
      approvers: { policy: "any" },
      sourceTaskId: task.id,
    });
    workflowEventBus.emit("approval.created", {
      requestId: request.id,
      sourceTaskId: task.id,
      title: request.title,
      questions: request.questions,
    });
    const elicitations = () =>
      activities(sessionId).filter((a) => (a.content as { type: string }).type === "elicitation");
    await waitUntil(
      () => elicitations().length === 1,
      () => "elicitation activity",
    );
    const [elicitation] = elicitations();
    expect(elicitation!.content).toMatchObject({ type: "elicitation" });
    expect((elicitation!.content as { body: string }).body).toContain(
      `/approval-requests/${request.id}`,
    );
    expect(elicitation!.signal).toBe("select");
    expect(elicitation!.signalMetadata).toEqual({
      options: [
        { label: "Approve", value: "Approve" },
        { label: "Deny", value: "Deny" },
      ],
    });

    const { user } = await findOrCreateUserByEmail(
      `linear-approver-${crypto.randomUUID()}@example.com`,
      { name: "Approver" },
      { kind: "system", id: "test" },
    );
    const linearUserId = `lin-approver-${crypto.randomUUID()}`;
    await linkIdentity(user.id, "linear", linearUserId, { kind: "system", id: "test" });

    await handleAgentSessionPrompted({
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: { id: sessionId, issue: { id: issueId, identifier: "ENG-1", title: "t" } },
      agentActivity: { content: { type: "prompt", body: "Approve" }, user: { id: linearUserId } },
    });

    const answered = await getApprovalRequestById(request.id);
    expect(answered?.status).toBe("approved");
    // The approval's follow-up task takes over the session and the issue's tracker row.
    let followUpId: string | undefined;
    await waitUntil(
      () => {
        followUpId = [...taskSessionMap].find(([, s]) => s === sessionId)?.[0];
        return followUpId && followUpId !== task.id;
      },
      () => "session never moved to the follow-up task",
    );
    expect((await getTaskById(followUpId!))?.parentTaskId).toBe(task.id);
    expect((await getTrackerSyncByExternalId("linear", "task", issueId))?.swarmId).toBe(followUpId);
    expect(sessionElicitations.has(sessionId)).toBe(false);
  });

  test("linearReplyChoice maps picks and free text to inline choices", () => {
    const approval = {
      id: "q",
      type: "approval" as const,
      label: "",
      options: [],
      allowOther: false,
    };
    expect(linearReplyChoice(approval, "Approve")).toEqual({ choice: "y" });
    expect(linearReplyChoice(approval, "no")).toEqual({ choice: "n" });
    expect(linearReplyChoice(approval, "maybe later")).toBeNull();
    const select = {
      ...approval,
      type: "single-select" as const,
      options: [
        { value: "fe", label: "Frontend" },
        { value: "be", label: "Backend" },
      ],
    };
    expect(linearReplyChoice(select, "backend")).toEqual({ choice: "1" });
    expect(linearReplyChoice(select, "fe")).toEqual({ choice: "0" });
    expect(linearReplyChoice(select, "infra")).toBeNull();
    expect(linearReplyChoice({ ...select, allowOther: true }, "infra")).toEqual({
      choice: "o",
      text: "infra",
    });
    expect(linearReplyChoice({ ...approval, type: "text" }, " use v2 ")).toEqual({
      choice: "t",
      text: "use v2",
    });
  });
});

describe("guidance (item 3)", () => {
  const guidance = [
    { body: "Always open a draft PR.", origin: { type: "Team", team: { name: "Engineering" } } },
    { body: "Write in English.", origin: { type: "Organization" } },
  ];

  test("workspace guidance comes first and team guidance last, labelled as the winner", () => {
    const section = buildGuidanceSection({ guidance });
    expect(section).toContain("team guidance overrides workspace guidance");
    expect(section.indexOf("Workspace guidance:\nWrite in English.")).toBeGreaterThan(-1);
    expect(
      section.indexOf("Team guidance (Engineering):\nAlways open a draft PR."),
    ).toBeGreaterThan(section.indexOf("Workspace guidance:"));
    expect(buildGuidanceSection({})).toBe("");
    expect(buildGuidanceSection({ guidance: [{ body: "  ", origin: { type: "Team" } }] })).toBe("");
  });

  test("a created session puts the guidance in the task prompt", async () => {
    const issueId = `issue-guidance-${crypto.randomUUID()}`;
    await handleAgentSessionEvent({
      type: "AgentSessionEvent",
      action: "created",
      guidance,
      agentSession: {
        id: `session-guidance-${crypto.randomUUID()}`,
        issue: {
          id: issueId,
          identifier: `GUI-${Date.now()}`,
          title: "Guided",
          url: "https://linear.app/acme/issue/GUI",
          state: { type: "unstarted" },
          labels: [],
        },
      },
    });
    const sync = await getTrackerSyncByExternalId("linear", "task", issueId);
    const text = (await getTaskById(sync!.swarmId))!.task;
    expect(text).toContain("Workspace guidance:\nWrite in English.");
    expect(text).toContain("Team guidance (Engineering):\nAlways open a draft PR.");
  });
});

describe("follow-up on a completed session (item 5)", () => {
  test("a prompt on a finished task whose lineage opened a PR continues it as a child task", async () => {
    const identifier = `FUP-${Date.now()}`;
    const contextKey = linearContextKey({ issueIdentifier: identifier });
    const issueId = `issue-followup-${crypto.randomUUID()}`;
    const first = await createTaskExtended("first pass", { source: "linear", contextKey });
    await completeTask(first.id, "Opened a PR.");
    // The PR the first pass opened: a finished task in its lineage with VCS PR metadata.
    // Before the fix this counted as "existing work" and the human's message was refused.
    const prTask = await createTaskExtended("open the PR", {
      contextKey,
      parentTaskId: first.id,
      vcsProvider: "github",
      vcsRepo: "acme/app",
      vcsNumber: 42,
      vcsUrl: "https://github.com/acme/app/pull/42",
      bypassTrackerContextDedup: true,
    });
    await completeTask(prTask.id, "PR open.");
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      providerEntityType: "Issue",
      swarmId: first.id,
      externalId: issueId,
      syncDirection: "inbound",
    });
    const sessionId = `session-followup-${crypto.randomUUID()}`;

    await handleAgentSessionPrompted({
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: { id: sessionId, issue: { id: issueId, identifier, title: "Follow" } },
      agentActivity: { body: "Also handle the empty state." },
    });

    const sync = await getTrackerSyncByExternalId("linear", "task", issueId);
    expect(sync?.swarmId).not.toBe(first.id);
    const followUp = await getTaskById(sync!.swarmId);
    expect(followUp?.parentTaskId).toBe(first.id);
    expect(followUp?.task).toContain("Also handle the empty state.");
    expect(taskSessionMap.get(followUp!.id)).toBe(sessionId);
  });

  test("live work elsewhere on the issue still refuses the duplicate", async () => {
    const identifier = `FUP-LIVE-${Date.now()}`;
    const contextKey = linearContextKey({ issueIdentifier: identifier });
    const issueId = `issue-followup-live-${crypto.randomUUID()}`;
    const first = await createTaskExtended("first pass", { source: "linear", contextKey });
    await completeTask(first.id, "done");
    const other = await createTaskExtended("someone else's live task", {
      contextKey,
      bypassTrackerContextDedup: true,
    });
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      providerEntityType: "Issue",
      swarmId: first.id,
      externalId: issueId,
      syncDirection: "inbound",
    });

    await handleAgentSessionPrompted({
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: { id: "session-live", issue: { id: issueId, identifier, title: "Live" } },
      agentActivity: { content: { body: "One more thing" } },
    });

    expect((await getTrackerSyncByExternalId("linear", "task", issueId))?.swarmId).toBe(first.id);
    expect(taskSessionMap.get(other.id)).toBe("session-live");
  });
});

describe("rate limits (item 6)", () => {
  test("fetchLinear retries a 429 after Retry-After, and gives up on a long wait", async () => {
    const waits: number[] = [];
    _setLinearRetrySleep(async (ms) => {
      waits.push(ms);
    });
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      return attempts === 1
        ? new Response("{}", { status: 429, headers: { "Retry-After": "2" } })
        : Response.json({ data: {} });
    }) as unknown as typeof fetch;
    try {
      const ok = await fetchLinear(LINEAR_GRAPHQL, { method: "POST", body: "{}" });
      expect(ok.status).toBe(200);
      expect(attempts).toBe(2);
      expect(waits).toEqual([2000]);

      attempts = 0;
      globalThis.fetch = (async () => {
        attempts++;
        return new Response("{}", { status: 429, headers: { "Retry-After": "3600" } });
      }) as unknown as typeof fetch;
      const limited = await fetchLinear(LINEAR_GRAPHQL, { method: "POST", body: "{}" });
      expect(limited.status).toBe(429);
      expect(attempts).toBe(1);
    } finally {
      _setLinearRetrySleep(async () => {});
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) !== LINEAR_GRAPHQL) return realFetch(input, init);
        calls.push(JSON.parse(String(init?.body)) as GraphqlCall);
        return Response.json({ data: { ok: { success: true } } });
      }) as typeof fetch;
    }
  });

  test("withLinearRetry retries an SDK rate-limit error and rethrows anything else", async () => {
    let attempts = 0;
    const result = await withLinearRetry(async () => {
      attempts++;
      if (attempts === 1) {
        const error = new RatelimitedLinearError();
        error.retryAfter = 0;
        throw error;
      }
      return "ok";
    });
    expect(result).toBe("ok");
    expect(attempts).toBe(2);
    await expect(
      withLinearRetry(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });

  test("retryAfterMs reads seconds and HTTP dates", () => {
    expect(retryAfterMs("5")).toBe(5000);
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs("soon")).toBeNull();
    const inTenSeconds = new Date(Date.now() + 10_000).toUTCString();
    expect(retryAfterMs(inTenSeconds)).toBeGreaterThan(8000);
  });

  test("progress activities stop at the per-minute budget and resume after the window", () => {
    const sessionId = `session-throttle-${crypto.randomUUID()}`;
    const now = 1_000_000;
    for (let i = 0; i < PROGRESS_ACTIVITIES_PER_MINUTE; i++) {
      expect(takeProgressActivitySlot(sessionId, now)).toBe(true);
    }
    expect(takeProgressActivitySlot(sessionId, now + 1)).toBe(false);
    expect(takeProgressActivitySlot(sessionId, now + 60_001)).toBe(true);
    expect(PROGRESS_ACTIVITIES_PER_MINUTE).toBeLessThan(200);
  });
});
