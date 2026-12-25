/**
 * Linear Workbench / Agent Sessions: plan, elicitation, guidance, externalUrls, follow-ups
 * on a finished session, and rate limits. The real inbound (`linear/sync`) and outbound
 * (`linear/outbound`) code runs against a fake Linear GraphQL endpoint, so each test reads
 * the exact mutations Linear would receive.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { RatelimitedLinearError } from "@linear/sdk";
import { pauseTaskForQuestion } from "../be/ask-pause";
import {
  closeDb,
  completeTask,
  createApprovalRequest,
  createScheduledTask,
  createTaskExtended,
  failTask,
  getApprovalRequestById,
  getInProgressTasksByContextKey,
  getKv,
  getTaskById,
  initDb,
  startTask,
} from "../be/db";
import { storeOAuthTokens, upsertOAuthApp } from "../be/db-queries/oauth";
import {
  createTrackerSync,
  getTrackerSyncByExternalId,
  updateTrackerSync,
} from "../be/db-queries/tracker";
import { setUserRoles } from "../be/rbac-roles";
import { findOrCreateUserByEmail, linkIdentity } from "../be/users";
import { answerApprovalFromChat } from "../http/approval-chat-answer";
import {
  _hasSessionDecision,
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
  shownElicitations,
  taskSessionMap,
} from "../linear/sync";
import { getTemplateDefinition } from "../prompts/registry";
import { createStandaloneScheduleTask } from "../scheduler/schedule-task";
import { linearContextKey } from "../tasks/context-key";
import { kvWriteAuthError } from "../tools/kv/kv-write-auth";
import { workflowEventBus } from "../workflows/event-bus";
import { waitUntil } from "./workflow-wait";

const TEST_DB_PATH = "./test-linear-workbench.sqlite";
const SESSION_MEMBERS = "integration:linear:session-members";
const LINEAR_GRAPHQL = "https://api.linear.app/graphql";
const realFetch = globalThis.fetch;

type GraphqlCall = { query: string; variables: Record<string, unknown> };
let calls: GraphqlCall[] = [];
/** A test's override of Linear's answer to one call; undefined falls through to success. */
let respond: (call: GraphqlCall) => Response | Promise<Response> | undefined = () => undefined;

function installFakeLinear() {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== LINEAR_GRAPHQL) return realFetch(input, init);
    const call = JSON.parse(String(init?.body)) as GraphqlCall;
    calls.push(call);
    return (
      (await respond(call)) ??
      Response.json({
        data: { agentActivityCreate: { success: true }, agentSessionUpdate: { success: true } },
      })
    );
  }) as typeof fetch;
}

const typeOf = (input: Record<string, unknown>) => (input.content as { type: string }).type;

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
  installFakeLinear();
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
  respond = () => undefined;
  if (!getTemplateDefinition("linear.issue.assigned")) {
    await import(`../linear/templates?t=${Date.now()}`);
  }
});

// The production shape: a Linear task on its issue's tracker context key.
async function trackedSessionTask(name: string) {
  const issueIdentifier = `${name.toUpperCase()}-${crypto.randomUUID().slice(0, 8)}`;
  const task = await createTaskExtended(`linear task ${name}`, {
    source: "linear",
    contextKey: linearContextKey({ issueIdentifier }),
  });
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
  return { task, issueId, issueIdentifier, sessionId };
}

const LIVE = ["pending", "unassigned", "offered", "in_progress", "paused"] as const;
const liveTasks = (contextKey: string) => getInProgressTasksByContextKey(contextKey, [...LIVE]);
const ofType = (sessionId: string, type: string) =>
  activities(sessionId).filter((a) => typeOf(a) === type);

async function linkedLinearUser(name: string) {
  const { user } = await findOrCreateUserByEmail(
    `linear-${name}-${crypto.randomUUID()}@example.com`,
    { name },
    { kind: "system", id: "test" },
  );
  // A role that may answer approvals (RBAC_DEFAULT_ROLE is unset in CI).
  await setUserRoles(user.id, ["admin"], null);
  const linearUserId = `lin-${name}-${crypto.randomUUID()}`;
  await linkIdentity(user.id, "linear", linearUserId, { kind: "system", id: "test" });
  return { user, linearUserId };
}

async function ask(taskId: string, title: string, approvers: unknown = { policy: "any" }) {
  const request = await createApprovalRequest({
    id: crypto.randomUUID(),
    title,
    questions: [{ id: "q1", type: "approval", label: title }],
    approvers,
    sourceTaskId: taskId,
  });
  workflowEventBus.emit("approval.created", {
    requestId: request.id,
    sourceTaskId: taskId,
    title: request.title,
    questions: request.questions,
  });
  return request;
}

function reply(sessionId: string, issueId: string, body: string, linearUserId: string) {
  return handleAgentSessionPrompted({
    type: "AgentSessionEvent",
    action: "prompted",
    agentSession: { id: sessionId, issue: { id: issueId, identifier: "ENG-1", title: "t" } },
    agentActivity: { content: { type: "prompt", body }, user: { id: linearUserId } },
  });
}

async function sessionMovedFrom(sessionId: string, taskId: string): Promise<string> {
  let moved: string | undefined;
  await waitUntil(
    () => {
      moved = [...taskSessionMap].find(([t, s]) => s === sessionId && t !== taskId)?.[0];
      return moved !== undefined;
    },
    () => "session never moved to the follow-up task",
  );
  return moved!;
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

  test("a link whose write Linear did not confirm is sent again with the final update", async () => {
    const { task, sessionId } = await trackedSessionTask("link-retry");
    const prUrl = "https://github.com/acme/app/pull/77";
    let refused = false;
    respond = (call) => {
      const input = call.variables.input as Record<string, unknown>;
      if (refused || !call.query.includes("agentSessionUpdate") || !input.addedExternalUrls) return;
      refused = true;
      return Response.json({ data: { agentSessionUpdate: { success: false } } });
    };
    workflowEventBus.emit("task.progress", { taskId: task.id, progress: `Opened ${prUrl}` });
    await waitUntil(
      () => refused,
      () => "the link write",
    );
    await completeTask(task.id, "Done.");
    await waitUntil(
      () => ofType(sessionId, "response").length === 1,
      () => "response activity",
    );
    const linkWrites = sessionUpdates(sessionId).filter((u) => u.addedExternalUrls);
    expect(linkWrites).toEqual([
      { addedExternalUrls: [{ label: "acme/app#77", url: prUrl }] },
      { addedExternalUrls: [{ label: "acme/app#77", url: prUrl }] },
    ]);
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
    // A sub-page, query or anchor still names the PR; a GitLab project can sit in subgroups.
    expect(
      extractSessionLinks(
        "https://github.com/acme/api/pull/12/files https://github.com/acme/api/pull/13#issuecomment-1 " +
          "https://github.com/acme/api/pull/14?w=1 https://github.com/acme/api/pull/12 " +
          "https://gitlab.com/acme/platform/api/-/merge_requests/7/diffs",
      ),
    ).toEqual([
      { label: "acme/api#12", url: "https://github.com/acme/api/pull/12" },
      { label: "acme/api#13", url: "https://github.com/acme/api/pull/13" },
      { label: "acme/api#14", url: "https://github.com/acme/api/pull/14" },
      {
        label: "acme/platform/api#7",
        url: "https://gitlab.com/acme/platform/api/-/merge_requests/7",
      },
    ]);
    expect(
      extractSessionLinks(
        "https://github.com/acme/api/pull/123abc https://github.com/acme/api/blob/main/pull/3 " +
          "https://gitlab.com/acme/api/-/blob/main/docs/-/merge_requests/7",
      ),
    ).toEqual([]);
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
        followUpId = [...taskSessionMap].find(([t, s]) => s === sessionId && t !== task.id)?.[0];
        return followUpId !== undefined;
      },
      () => "session never moved to the follow-up task",
    );
    expect((await getTaskById(followUpId!))?.parentTaskId).toBe(task.id);
    expect((await getTrackerSyncByExternalId("linear", "task", issueId))?.swarmId).toBe(followUpId);
  });

  test("a replayed answer creates no second follow-up for the request", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("replay");
    const request = await ask(task.id, "Merge?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "elicitation activity",
    );
    const approver = await linkedLinearUser("replay");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    const followUpId = await sessionMovedFrom(sessionId, task.id);
    const again = await answerApprovalFromChat({
      requestId: request.id,
      choice: "y",
      identity: { kind: "linear", externalId: approver.linearUserId },
    });
    expect(again.kind).toBe("refused");
    const continuations = (await liveTasks(task.contextKey!)).filter(
      (t) => t.parentTaskId === task.id && t.taskType === "hitl-follow-up",
    );
    expect(continuations.map((t) => t.id)).toEqual([followUpId]);
  });

  test("an unmapped Linear user, or a mapped one the request does not allow, cannot answer", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("perm");
    const allowed = await linkedLinearUser("allowed");
    const request = await ask(task.id, "Deploy?", { policy: "any", users: [allowed.user.id] });
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "elicitation activity",
    );

    await reply(sessionId, issueId, "Approve", `lin-unmapped-${crypto.randomUUID()}`);
    expect((await getApprovalRequestById(request.id))?.status).toBe("pending");
    expect((ofType(sessionId, "thought")[0]?.content as { body: string }).body).toContain(
      "not linked to a swarm user",
    );

    const outsider = await linkedLinearUser("outsider");
    await reply(sessionId, issueId, "Approve", outsider.linearUserId);
    expect((await getApprovalRequestById(request.id))?.status).toBe("pending");
    expect(ofType(sessionId, "thought")).toHaveLength(2);

    await reply(sessionId, issueId, "Approve", allowed.linearUserId);
    expect((await getApprovalRequestById(request.id))?.status).toBe("approved");
  });

  test("a task that finishes while its question is open leaves the session to the answer's follow-up", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("hold");
    await ask(task.id, "Ship it?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "elicitation activity",
    );
    await completeTask(task.id, "Asked whether to ship; waiting.");
    const approver = await linkedLinearUser("hold");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    const followUpId = await sessionMovedFrom(sessionId, task.id);
    // Before the fix the source task's completion ended the session right after the question.
    expect(ofType(sessionId, "response")).toHaveLength(0);

    await completeTask(followUpId, "Shipped.");
    await waitUntil(
      () => ofType(sessionId, "response").length === 1,
      () => "the follow-up's response",
    );
    expect((ofType(sessionId, "response")[0]!.content as { body: string }).body).toContain(
      "Shipped.",
    );
  });

  test("a task paused on its question leaves the session to its continuation's response", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("pause");
    await startTask(task.id);
    const request = await ask(task.id, "Ship it?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "elicitation activity",
    );
    const running = (await getTaskById(task.id))!;
    expect(await pauseTaskForQuestion(running, request.id, "https://swarm.example/q")).toBe(true);
    const approver = await linkedLinearUser("pause");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    const nextId = await sessionMovedFrom(sessionId, task.id);
    await startTask(nextId);
    await completeTask(nextId, "Shipped.");
    await waitUntil(
      () => ofType(sessionId, "response").length === 1,
      () => "the continuation's response",
    );
    expect((ofType(sessionId, "response")[0]!.content as { body: string }).body).toContain(
      "Shipped.",
    );
  });

  test("overlapping questions go out one at a time and replies answer them in order, across a restart", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("overlap");
    const first = await ask(task.id, "First?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "first elicitation",
    );
    const second = await ask(task.id, "Second?");
    // The second question waits for the first: give its handler time to (not) post.
    await Bun.sleep(50);
    expect(ofType(sessionId, "elicitation")).toHaveLength(1);
    // A restart drops every in-memory map; the database still knows what was asked.
    taskSessionMap.delete(task.id);
    shownElicitations.delete(sessionId);

    const approver = await linkedLinearUser("overlap");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    expect((await getApprovalRequestById(first.id))?.status).toBe("approved");
    expect((await getApprovalRequestById(second.id))?.status).toBe("pending");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 2,
      () => "second elicitation",
    );
    expect((ofType(sessionId, "elicitation")[1]!.content as { body: string }).body).toContain(
      second.id,
    );

    await reply(sessionId, issueId, "Deny", approver.linearUserId);
    expect((await getApprovalRequestById(second.id))?.status).toBe("rejected");
  });

  test("two answers while the first continuation runs: one response carries both results, in either finish order", async () => {
    for (const secondFinishesFirst of [false, true]) {
      const { task, issueId, sessionId } = await trackedSessionTask("two-answers");
      await ask(task.id, "First?");
      await waitUntil(
        () => ofType(sessionId, "elicitation").length === 1,
        () => "first elicitation",
      );
      await ask(task.id, "Second?");
      await completeTask(task.id, "Asked twice.");
      const approver = await linkedLinearUser("two-answers");
      await reply(sessionId, issueId, "Approve", approver.linearUserId);
      const first = await sessionMovedFrom(sessionId, task.id);
      await waitUntil(
        () => ofType(sessionId, "elicitation").length === 2,
        () => "second elicitation",
      );
      // The first continuation is still running when the second question is answered.
      await reply(sessionId, issueId, "Approve", approver.linearUserId);
      let second: string | undefined;
      await waitUntil(
        async () => {
          second = (await liveTasks(task.contextKey!)).find(
            (t) => t.parentTaskId === task.id && t.taskType === "hitl-follow-up" && t.id !== first,
          )?.id;
          return second !== undefined && taskSessionMap.get(second) === sessionId;
        },
        () => "the second continuation never joined the session",
      );

      const [early, late] = secondFinishesFirst ? [second!, first] : [first, second!];
      await completeTask(early, `result of ${early}`);
      await Bun.sleep(50);
      // Before the fix the first continuation to finish closed the session alone.
      expect(ofType(sessionId, "response")).toHaveLength(0);
      await completeTask(late, `result of ${late}`);
      await waitUntil(
        () => ofType(sessionId, "response").length === 1,
        () => "the closing response",
      );
      await Bun.sleep(50);
      const responses = ofType(sessionId, "response");
      expect(responses).toHaveLength(1);
      const body = (responses[0]!.content as { body: string }).body;
      expect(body).toContain(`result of ${first}`);
      expect(body).toContain(`result of ${second}`);
    }
  });

  test("a prompt in another session on the issue leaves the shown question to its own session, across a restart", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("other-session");
    const olderSession = `session-older-${crypto.randomUUID()}`;
    const request = await createApprovalRequest({
      id: crypto.randomUUID(),
      title: "Which environment?",
      questions: [{ id: "q1", type: "text", label: "Which environment?" }],
      approvers: { policy: "any" },
      sourceTaskId: task.id,
    });
    workflowEventBus.emit("approval.created", { requestId: request.id, sourceTaskId: task.id });
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "elicitation activity",
    );
    const user = await linkedLinearUser("other-session");

    await reply(olderSession, issueId, "Please also update the docs", user.linearUserId);
    expect((await getApprovalRequestById(request.id))?.status).toBe("pending");
    // A restart drops every in-memory map.
    taskSessionMap.delete(task.id);
    shownElicitations.delete(sessionId);
    await reply(olderSession, issueId, "And the changelog", user.linearUserId);
    expect((await getApprovalRequestById(request.id))?.status).toBe("pending");

    await reply(sessionId, issueId, "staging", user.linearUserId);
    const answered = await getApprovalRequestById(request.id);
    expect(answered?.status).not.toBe("pending");
    expect(JSON.stringify(answered?.responses)).toContain("staging");
  });

  test("a repeated question or prompt delivery asks and answers once, across a restart", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("repeat");
    const first = await ask(task.id, "First?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "first elicitation",
    );
    const second = await ask(task.id, "Second?");
    const again = () =>
      workflowEventBus.emit("approval.created", { requestId: first.id, sourceTaskId: task.id });
    again();
    shownElicitations.delete(sessionId);
    again();
    await Bun.sleep(50);
    expect(ofType(sessionId, "elicitation")).toHaveLength(1);

    const approver = await linkedLinearUser("repeat");
    const delivery = {
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: { id: sessionId, issue: { id: issueId, identifier: "ENG-1", title: "t" } },
      agentActivity: {
        id: `activity-${crypto.randomUUID()}`,
        content: { type: "prompt", body: "Approve" },
        user: { id: approver.linearUserId },
      },
    };
    await handleAgentSessionPrompted(delivery);
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 2,
      () => "second elicitation",
    );
    await handleAgentSessionPrompted(delivery);
    expect((await getApprovalRequestById(first.id))?.status).toBe("approved");
    expect((await getApprovalRequestById(second.id))?.status).toBe("pending");
  });

  test("a reply to a question Linear did not confirm showing is a prompt, and the retried question answers", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("unconfirmed");
    let refused = false;
    respond = (call) => {
      const input = call.variables.input as Record<string, unknown>;
      if (refused || !call.query.includes("agentActivityCreate") || typeOf(input) !== "elicitation")
        return;
      refused = true;
      return Response.json({ data: { agentActivityCreate: { success: false } } });
    };
    const request = await ask(task.id, "Ship it?");
    await waitUntil(
      () => refused,
      () => "the elicitation post",
    );
    await Bun.sleep(20);
    const approver = await linkedLinearUser("unconfirmed");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    expect((await getApprovalRequestById(request.id))?.status).toBe("pending");

    workflowEventBus.emit("approval.created", { requestId: request.id, sourceTaskId: task.id });
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 2,
      () => "the retried elicitation",
    );
    await Bun.sleep(20);
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    expect((await getApprovalRequestById(request.id))?.status).toBe("approved");
  });

  test("a message that lands while the question's post is in flight is a prompt, even when Linear then refuses the post", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("in-flight");
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inFlight = false;
    respond = async (call) => {
      const input = call.variables.input as Record<string, unknown>;
      if (!call.query.includes("agentActivityCreate") || typeOf(input) !== "elicitation") return;
      inFlight = true;
      await settled;
      return Response.json({ data: { agentActivityCreate: { success: false } } });
    };
    const request = await createApprovalRequest({
      id: crypto.randomUUID(),
      title: "Which environment?",
      questions: [{ id: "q1", type: "text", label: "Which environment?" }],
      approvers: { policy: "any" },
      sourceTaskId: task.id,
    });
    workflowEventBus.emit("approval.created", { requestId: request.id, sourceTaskId: task.id });
    await waitUntil(
      () => inFlight,
      () => "the elicitation post",
    );
    const user = await linkedLinearUser("in-flight");
    // Before the fix the record written ahead of the post let this message answer it.
    const message = reply(sessionId, issueId, "staging", user.linearUserId);
    await Bun.sleep(20);
    release();
    await message;
    expect((await getApprovalRequestById(request.id))?.status).toBe("pending");
  });

  test("a result held across a restart reaches the closing response", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("restart-hold");
    await ask(task.id, "Ship it?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "elicitation activity",
    );
    await completeTask(task.id, "Asked whether to ship; waiting.");
    await Bun.sleep(20);
    // A restart drops every in-memory map; the source task's result is in the database.
    teardownLinearOutboundSync();
    taskSessionMap.delete(task.id);
    shownElicitations.delete(sessionId);
    await Bun.sleep(5);
    initLinearOutboundSync();
    const approver = await linkedLinearUser("restart-hold");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    const followUpId = await sessionMovedFrom(sessionId, task.id);
    await completeTask(followUpId, "Shipped.");
    // Before the fix the restored source task looked unfinished and held the session forever.
    await waitUntil(
      () => ofType(sessionId, "response").length === 1,
      () => "the closing response",
    );
    const body = (ofType(sessionId, "response")[0]!.content as { body: string }).body;
    expect(body).toContain("Asked whether to ship; waiting.");
    expect(body).toContain("Shipped.");
  });

  test("a continuation that finishes after a restart still closes its session with both results", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("restart-join");
    await ask(task.id, "Ship it?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "elicitation activity",
    );
    await completeTask(task.id, "Asked whether to ship; waiting.");
    const approver = await linkedLinearUser("restart-join");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    const followUpId = await sessionMovedFrom(sessionId, task.id);
    await Bun.sleep(20);
    // A restart drops every in-memory map; only the database knows the follow-up joined.
    teardownLinearOutboundSync();
    taskSessionMap.delete(task.id);
    taskSessionMap.delete(followUpId);
    shownElicitations.delete(sessionId);
    await Bun.sleep(5);
    initLinearOutboundSync();
    await completeTask(followUpId, "Shipped.");
    // Before the fix the follow-up had no session here and no response ever reached Linear.
    await waitUntil(
      () => ofType(sessionId, "response").length === 1,
      () => "the closing response",
    );
    const body = (ofType(sessionId, "response")[0]!.content as { body: string }).body;
    expect(body).toContain("Asked whether to ship; waiting.");
    expect(body).toContain("Shipped.");
  });

  test("a continuation's question after a restart still reaches Linear", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("restart-ask");
    await ask(task.id, "Ship it?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "first elicitation",
    );
    await completeTask(task.id, "Asked whether to ship; waiting.");
    const approver = await linkedLinearUser("restart-ask");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    const followUpId = await sessionMovedFrom(sessionId, task.id);
    await Bun.sleep(20);
    // A restart drops every in-memory map; only the database knows the follow-up joined.
    teardownLinearOutboundSync();
    taskSessionMap.delete(task.id);
    taskSessionMap.delete(followUpId);
    shownElicitations.delete(sessionId);
    await Bun.sleep(5);
    initLinearOutboundSync();
    await ask(followUpId, "Deploy too?");
    // Before the fix the approval handler read only memory and the question never went out.
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 2,
      () => "the continuation's question",
    );
  });

  test("a created session's first task asks after a restart, and the closed session leaves no record", async () => {
    const issueId = `issue-restart-created-${crypto.randomUUID()}`;
    const sessionId = `session-restart-created-${crypto.randomUUID()}`;
    await handleAgentSessionEvent({
      type: "AgentSessionEvent",
      action: "created",
      agentSession: {
        id: sessionId,
        issue: {
          id: issueId,
          identifier: `RSC-${crypto.randomUUID().slice(0, 8)}`,
          title: "Restart",
          url: "https://linear.app/acme/issue/RSC",
          state: { type: "unstarted" },
          labels: [],
        },
      },
    });
    const sync = (await getTrackerSyncByExternalId("linear", "task", issueId))!;
    const taskId = sync.swarmId;
    expect(taskSessionMap.get(taskId)).toBe(sessionId);
    // Past the loop guard, which skips a finish within 5s of the inbound sync.
    await updateTrackerSync(sync.id, { lastSyncedAt: new Date(Date.now() - 60_000).toISOString() });
    // A restart drops every in-memory map; only the database knows the task's session.
    teardownLinearOutboundSync();
    taskSessionMap.delete(taskId);
    await Bun.sleep(5);
    initLinearOutboundSync();
    await ask(taskId, "Ship it?");
    // Before the fix the first task's session lived only in memory and the question never went out.
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "the first task's question",
    );
    await completeTask(taskId, "Asked whether to ship; waiting.");
    const approver = await linkedLinearUser("restart-created");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    const followUpId = await sessionMovedFrom(sessionId, taskId);
    await completeTask(followUpId, "Shipped.");
    await waitUntil(
      () => ofType(sessionId, "response").length === 1,
      () => "the closing response",
    );
    await waitUntil(
      async () =>
        !(await getKv(SESSION_MEMBERS, taskId)) && !(await getKv(SESSION_MEMBERS, followUpId)),
      () => "the closed session's member records",
    );
  });

  test("a deferred continuation's wake-up asks after a restart, next to the session's other task", async () => {
    const { task, issueId, sessionId } = await trackedSessionTask("restart-wake");
    await ask(task.id, "Ship it?");
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 1,
      () => "first elicitation",
    );
    await completeTask(task.id, "Asked whether to ship; waiting.");
    const approver = await linkedLinearUser("restart-wake");
    await reply(sessionId, issueId, "Approve", approver.linearUserId);
    const childId = await sessionMovedFrom(sessionId, task.id);
    await completeTask(childId, "Checking the deploy later", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(
      await createScheduledTask({
        name: `linear-restart-wake-${childId}`,
        scheduleType: "one_time",
        taskTemplate: "Check the deploy",
        taskType: "deferred",
        parentTaskId: childId,
        nextRunAt: new Date().toISOString(),
      }),
    );
    await waitUntil(
      () => taskSessionMap.get(wake.id) === sessionId && !taskSessionMap.has(childId),
      () => "the session never moved to the wake-up",
    );
    await Bun.sleep(20);
    // The wake-up replaced the deferred task in storage; the session's first task stays in it.
    expect(await getKv(SESSION_MEMBERS, childId)).toBeNull();
    const stored = (await getKv(SESSION_MEMBERS, task.id))?.value as { taskIds: string[] };
    expect([...stored.taskIds].sort()).toEqual([task.id, wake.id].sort());
    // A restart drops every in-memory map; only the database knows the wake-up's session.
    teardownLinearOutboundSync();
    taskSessionMap.delete(task.id);
    taskSessionMap.delete(wake.id);
    shownElicitations.delete(sessionId);
    await Bun.sleep(5);
    initLinearOutboundSync();
    await ask(wake.id, "Deploy too?");
    // Before the fix the transfer changed only memory and the wake-up's question never went out.
    await waitUntil(
      () => ofType(sessionId, "elicitation").length === 2,
      () => "the wake-up's question",
    );
  });

  test("the closing update links the PR of a result held for an answer, on any outcome", async () => {
    for (const outcome of ["completed", "failed"] as const) {
      const { task, issueId, sessionId } = await trackedSessionTask(`held-link-${outcome}`);
      await ask(task.id, "Merge it?");
      await waitUntil(
        () => ofType(sessionId, "elicitation").length === 1,
        () => "elicitation activity",
      );
      const pr = `https://github.com/acme/app/pull/${outcome === "completed" ? 77 : 78}`;
      await completeTask(task.id, `Opened ${pr}; asking before merge.`);
      const approver = await linkedLinearUser(`held-link-${outcome}`);
      await reply(sessionId, issueId, "Approve", approver.linearUserId);
      const followUpId = await sessionMovedFrom(sessionId, task.id);
      if (outcome === "completed") await completeTask(followUpId, "Merged.");
      else await failTask(followUpId, "CI broke.");
      await waitUntil(
        () => ofType(sessionId, outcome === "completed" ? "response" : "error").length === 1,
        () => "the closing activity",
      );
      // Before the fix only the closing task's own text was scanned for links.
      const linked = sessionUpdates(sessionId).flatMap(
        (u) => (u.addedExternalUrls as { url: string }[] | undefined) ?? [],
      );
      expect(linked.map((l) => l.url)).toContain(pr);
    }
  });

  test("a closed session keeps no settled close decision (or its output) in memory", async () => {
    const { task, sessionId } = await trackedSessionTask("forget");
    await completeTask(task.id, "Done.");
    await waitUntil(
      () => ofType(sessionId, "response").length === 1,
      () => "the closing response",
    );
    await waitUntil(
      () => !_hasSessionDecision(sessionId),
      () => "the session's close decision stayed in memory",
    );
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
    // Stored too, so the follow-up's question still reaches the session after a restart.
    expect((await getKv(SESSION_MEMBERS, followUp!.id))?.value).toEqual({
      sessionId,
      taskIds: [followUp!.id],
    });
  });

  async function finishedIssue(name: string) {
    const identifier = `${name}-${crypto.randomUUID().slice(0, 8)}`;
    const contextKey = linearContextKey({ issueIdentifier: identifier });
    const issueId = `issue-${name}-${crypto.randomUUID()}`;
    const first = await createTaskExtended("first pass", { source: "linear", contextKey });
    await completeTask(first.id, "done");
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      providerEntityType: "Issue",
      swarmId: first.id,
      externalId: issueId,
      syncDirection: "inbound",
    });
    return { identifier, contextKey, issueId, first };
  }

  test("two prompts at once on a finished task create one follow-up", async () => {
    const { identifier, contextKey, issueId } = await finishedIssue("PAR");
    const prompt = (body: string) =>
      handleAgentSessionPrompted({
        type: "AgentSessionEvent",
        action: "prompted",
        agentSession: { id: "session-par", issue: { id: issueId, identifier, title: "Par" } },
        agentActivity: { content: { body } },
      });
    await Promise.all([prompt("Also do A."), prompt("Also do B.")]);
    expect(await liveTasks(contextKey)).toHaveLength(1);
  });

  test("two new sessions at once on a finished task create one follow-up", async () => {
    const { identifier, contextKey, issueId } = await finishedIssue("SES");
    const open = (sessionId: string) =>
      handleAgentSessionEvent({
        type: "AgentSessionEvent",
        action: "created",
        agentSession: {
          id: sessionId,
          issue: {
            id: issueId,
            identifier,
            title: "Sessions",
            url: "https://linear.app/acme/issue/SES",
            state: { type: "unstarted" },
            labels: [],
          },
        },
      });
    await Promise.all([open("session-ses-1"), open("session-ses-2")]);
    expect(await liveTasks(contextKey)).toHaveLength(1);
  });

  test("a live descendant of the finished task refuses the prompt", async () => {
    const { identifier, contextKey, issueId, first } = await finishedIssue("DESC");
    const child = await createTaskExtended("delegated step, still running", {
      contextKey,
      parentTaskId: first.id,
      bypassTrackerContextDedup: true,
    });
    await handleAgentSessionPrompted({
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: { id: "session-desc", issue: { id: issueId, identifier, title: "Desc" } },
      agentActivity: { content: { body: "One more thing" } },
    });
    expect((await getTrackerSyncByExternalId("linear", "task", issueId))?.swarmId).toBe(first.id);
    expect((await liveTasks(contextKey)).map((t) => t.id)).toEqual([child.id]);
    expect(taskSessionMap.get(child.id)).toBe("session-desc");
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
      installFakeLinear();
    }
  });

  test("a progress retry still waiting on Retry-After when the session ends is dropped", async () => {
    const { task, sessionId } = await trackedSessionTask("retry-order");
    let release: () => void = () => {};
    let waiting = false;
    _setLinearRetrySleep(() => {
      waiting = true;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    let limited = false;
    respond = (call) => {
      const input = call.variables.input as Record<string, unknown>;
      if (limited || !call.query.includes("agentActivityCreate") || typeOf(input) !== "action") {
        return;
      }
      limited = true;
      return new Response("{}", { status: 429, headers: { "Retry-After": "1" } });
    };
    try {
      workflowEventBus.emit("task.progress", { taskId: task.id, progress: "Halfway there" });
      await waitUntil(
        () => waiting,
        () => "the 429 retry wait",
      );
      await completeTask(task.id, "Done.");
      await waitUntil(
        () => ofType(sessionId, "response").length === 1,
        () => "response activity",
      );
      release();
      await Bun.sleep(50);
      const actions = ofType(sessionId, "action").filter((a) =>
        String((a.content as { parameter?: string }).parameter).includes("Halfway"),
      );
      // Only the rate-limited first attempt: the retry never lands after the response.
      expect(actions).toHaveLength(1);
      const lastActionAt = calls.lastIndexOf(
        calls.find((c) => (c.variables.input as Record<string, unknown>) === actions[0])!,
      );
      const responseAt = calls.findIndex(
        (c) =>
          c.query.includes("agentActivityCreate") &&
          typeOf(c.variables.input as Record<string, unknown>) === "response",
      );
      expect(lastActionAt).toBeLessThan(responseAt);
    } finally {
      _setLinearRetrySleep(async () => {});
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

describe("Linear KV namespaces", () => {
  test("generic KV writes cannot forge Linear session rows; sibling integration namespaces stay writable", async () => {
    for (const ns of [
      "integration:linear:session-members",
      "integration:linear:elicitation",
      "integration:linear:prompt",
      "integration:linear:bot-app-user-id",
    ]) {
      expect(await kvWriteAuthError(ns, { agentId: undefined }, "k")).toContain(
        "Linear integration",
      );
    }
    expect(await kvWriteAuthError("integration:other", { agentId: undefined }, "k")).toBeNull();
    expect(await kvWriteAuthError("integration:linearish", { agentId: undefined }, "k")).toBeNull();
  });
});
