import { sql } from "../db";
import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  readTask,
  registerLead,
  registerWorker,
  retireAgent,
  UUID,
} from "./core-helpers";

const GHOST = "00000000-0000-4000-8000-00000000dead";

/** Session id, title and VCS metadata a worker or the dashboard attaches to a task. */
async function taskMetadata(ctx: ScenarioContext, agentId: string, otherId: string) {
  const taskId = await createAssignedTask(ctx, agentId, `metadata task ${ctx.nonce}`);
  await claimTask(ctx, agentId, taskId);

  for (const [index, model] of ["claude-sonnet-5-5", "claude-opus-5-5", "default"].entries()) {
    const stored = await ctx.api("POST", "/api/session-costs", {
      body: {
        agentId,
        taskId,
        sessionId: `model-${index}-${ctx.nonce}`,
        model,
        totalCostUsd: 0.25,
        createdAt: Date.now() + index,
      },
    });
    expectStatus(stored, [201], "store the session model");
  }
  const listed = await ctx.api("GET", `/api/tasks?search=${taskId}`);
  expectStatus(listed, [200], "list the task with recorded session costs");
  const listedTask = asRecords(listed.json, "tasks").find((task) => task.id === taskId);
  expect(listedTask, "task missing from the list");
  expect(
    listedTask.runModel === "claude-opus-5-5" && listedTask.model === undefined,
    `expected the latest named session model on an unpinned task, got ${String(listedTask.runModel)}`,
  );

  // PUT /api/tasks/{id}/session
  let response = await ctx.api("PUT", `/api/tasks/${taskId}/session`, {
    body: {
      claudeSessionId: `claude-${ctx.nonce}`,
      provider: "claude",
      model: "sonnet",
      effort: "high",
      providerMeta: { transport: "sdk" },
    },
  });
  expectStatus(response, [200], "record the provider session");
  let task = asRecord(response.json);
  expect(
    task.claudeSessionId === `claude-${ctx.nonce}` &&
      task.provider === "claude" &&
      task.model === "sonnet" &&
      task.resolvedEffort === "high",
    `Session fields not stored: ${JSON.stringify(task)}`,
  );
  expect(
    ctx.db.get<{ claudeSessionId: string }>(
      sql`SELECT "claudeSessionId" FROM agent_tasks WHERE id = ${taskId}`,
    )?.claudeSessionId === `claude-${ctx.nonce}`,
    "agent_tasks row lacks the session id",
  );
  response = await ctx.api("PUT", `/api/tasks/${taskId}/session`, {
    body: {
      claudeSessionId: `claude-${ctx.nonce}`,
      harnessVariantMeta: {
        observedModel: "claude-sonnet-fixture",
        observedReasoningEffort: "low",
      },
    },
  });
  expectStatus(response, [200], "save observed request settings");
  const saved = await readTask(ctx, taskId);
  const observed = asRecord(saved.harnessVariantMeta);
  expect(
    saved.resolvedEffort === "high" &&
      observed.observedModel === "claude-sonnet-fixture" &&
      observed.observedReasoningEffort === "low",
    "task detail lost the configured effort or the observed request settings",
  );
  response = await ctx.api("PUT", `/api/tasks/${taskId}/session`, {
    body: {
      claudeSessionId: `devin-${ctx.nonce}`,
      provider: "devin",
      providerMeta: { sessionUrl: "https://example.com/session/1" },
    },
  });
  expectStatus(response, [200], "record a devin session");
  expect(
    asRecord(asRecord(response.json).providerMeta).sessionUrl === "https://example.com/session/1",
    "Devin providerMeta not stored",
  );
  expectStatus(
    await ctx.api("PUT", `/api/tasks/${taskId}/session`, {
      body: { claudeSessionId: "x", provider: "not-a-provider" },
    }),
    [400],
    "unknown provider",
  );
  expectStatus(
    await ctx.api("PUT", `/api/tasks/${GHOST}/session`, { body: { claudeSessionId: "x" } }),
    [404],
    "session of an unknown task",
  );

  // PATCH /api/tasks/{id}/title: set, clear with null, clear with "", 404.
  response = await ctx.api("PATCH", `/api/tasks/${taskId}/title`, {
    body: { title: `Renamed ${ctx.nonce}` },
  });
  expectStatus(response, [200], "set the title");
  expect(asRecord(asRecord(response.json).task).title === `Renamed ${ctx.nonce}`, "Title not set");
  expect((await readTask(ctx, taskId)).title === `Renamed ${ctx.nonce}`, "Title not persisted");
  response = await ctx.api("PATCH", `/api/tasks/${taskId}/title`, { body: { title: null } });
  expectStatus(response, [200], "clear the title with null");
  expect(!("title" in asRecord(asRecord(response.json).task)), "null did not clear the title");
  await ctx.api("PATCH", `/api/tasks/${taskId}/title`, { body: { title: "again" } });
  response = await ctx.api("PATCH", `/api/tasks/${taskId}/title`, { body: { title: "" } });
  expectStatus(response, [200], "clear the title with an empty string");
  expect(!("title" in asRecord(asRecord(response.json).task)), "Empty title did not clear it");
  expectStatus(
    await ctx.api("PATCH", `/api/tasks/${taskId}/title`, { body: { title: 5 } }),
    [400],
    "title of the wrong type",
  );
  expectStatus(
    await ctx.api("PATCH", `/api/tasks/${GHOST}/title`, { body: { title: "x" } }),
    [404],
    "title of an unknown task",
  );

  // PATCH /api/tasks/{id}/tags: add, remove (remove wins), empty body, 404.
  const before = await readTask(ctx, taskId);
  response = await ctx.api("PATCH", `/api/tasks/${taskId}/tags`, {
    body: { add: ["ui:dismissed", "ui:e2e-keep"] },
  });
  expectStatus(response, [200], "add tags");
  let tags = asRecord(asRecord(response.json).task).tags;
  expect(
    Array.isArray(tags) && tags.includes("ui:dismissed") && tags.includes("ui:e2e-keep"),
    "Tags not added",
  );
  expect(
    (await readTask(ctx, taskId)).lastUpdatedAt === before.lastUpdatedAt,
    "A tag write moved lastUpdatedAt",
  );
  response = await ctx.api("PATCH", `/api/tasks/${taskId}/tags`, {
    body: { add: ["ui:dismissed"], remove: ["ui:dismissed"] },
  });
  expectStatus(response, [200], "remove a tag");
  tags = (await readTask(ctx, taskId)).tags;
  expect(
    Array.isArray(tags) && !tags.includes("ui:dismissed") && tags.includes("ui:e2e-keep"),
    "Tag not removed, or another tag lost",
  );
  expectStatus(
    await ctx.api("PATCH", `/api/tasks/${taskId}/tags`, { body: {} }),
    [400],
    "tags with nothing to change",
  );
  expectStatus(
    await ctx.api("PATCH", `/api/tasks/${taskId}/tags`, { body: { add: ["heartbeat"] } }),
    [400],
    "a behaviour tag outside the ui: namespace",
  );
  expectStatus(
    await ctx.api("PATCH", `/api/tasks/${GHOST}/tags`, { body: { add: ["ui:x"] } }),
    [404],
    "tags of an unknown task",
  );

  // PATCH /api/tasks/{id}/vcs
  const vcs = {
    vcsProvider: "github",
    vcsRepo: `desplega-ai/core-${ctx.nonce}`,
    vcsNumber: 42,
    vcsUrl: `https://github.com/desplega-ai/core-${ctx.nonce}/pull/42`,
  };
  response = await ctx.api("PATCH", `/api/tasks/${taskId}/vcs`, { body: vcs });
  expectStatus(response, [200], "attach a pull request");
  task = await readTask(ctx, taskId);
  expect(
    task.vcsProvider === "github" && task.vcsNumber === 42 && task.vcsUrl === vcs.vcsUrl,
    "VCS fields not persisted",
  );
  expectStatus(
    await ctx.api("PATCH", `/api/tasks/${taskId}/vcs`, { body: { ...vcs, vcsProvider: "nope" } }),
    [400],
    "unknown VCS provider",
  );
  expectStatus(
    await ctx.api("PATCH", `/api/tasks/${GHOST}/vcs`, { body: vcs }),
    [404],
    "vcs of an unknown task",
  );
  // A worker token may only touch its own agent's tasks.
  const minted = await ctx.api("POST", `/api/agents/${otherId}/token`, { body: {} });
  expectStatus(minted, [200], "mint the other agent's token");
  const otherToken = String(asRecord(minted.json).plaintext);
  response = await ctx.api("PATCH", `/api/tasks/${taskId}/vcs`, { apiKey: otherToken, body: vcs });
  expectStatus(response, [403], "vcs from another agent's token");
  expect(String(asRecord(response.json).error).includes("another token agent"), "403 lacks reason");
  await ctx.api("DELETE", `/api/agents/${otherId}/token`);

  await cancelQuietly(ctx, taskId);
}

/** Context-window snapshots a worker reports while it runs. */
async function contextSnapshots(ctx: ScenarioContext, agentId: string) {
  const taskId = await createAssignedTask(ctx, agentId, `context task ${ctx.nonce}`);
  await claimTask(ctx, agentId, taskId);

  let response = await ctx.api("POST", `/api/tasks/${taskId}/context`, {
    agentId,
    body: {
      eventType: "progress",
      sessionId: `ctx-${ctx.nonce}`,
      contextUsedTokens: 40_000,
      contextTotalTokens: 200_000,
      contextPercent: 20,
    },
  });
  expectStatus(response, [200], "record a progress snapshot");
  expect(
    asRecord(response.json).ok === true && UUID.test(String(asRecord(response.json).snapshotId)),
    "Snapshot response is malformed",
  );
  response = await ctx.api("POST", `/api/tasks/${taskId}/context`, {
    agentId,
    body: {
      eventType: "compaction",
      sessionId: `ctx-${ctx.nonce}`,
      contextUsedTokens: 90_000,
      contextTotalTokens: 200_000,
      contextPercent: 45,
      compactTrigger: "auto",
      preCompactTokens: 170_000,
    },
  });
  expectStatus(response, [200], "record a compaction snapshot");

  response = await ctx.api("GET", `/api/tasks/${taskId}/context`);
  expectStatus(response, [200], "read context history");
  const history = asRecord(response.json);
  const snapshots = asRecords(history, "snapshots");
  expect(snapshots.length === 2, `Expected 2 snapshots, got ${snapshots.length}`);
  expect(
    snapshots.every((row) => row.taskId === taskId && row.agentId === agentId),
    "Snapshots carry the wrong task or agent",
  );
  const summary = asRecord(history.summary);
  expect(
    summary.snapshotCount === 2 &&
      summary.compactionCount === 1 &&
      summary.peakContextPercent === 45 &&
      summary.contextWindowSize === 200_000,
    `Unexpected context summary ${JSON.stringify(summary)}`,
  );
  response = await ctx.api("GET", `/api/tasks/${taskId}/context?limit=1`);
  expect(asRecords(response.json, "snapshots").length === 1, "limit=1 returned more than one row");
  expect(
    ctx.db.get<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM task_context_snapshots WHERE "taskId" = ${taskId}`,
    )?.n === 2,
    "task_context_snapshots does not hold both rows",
  );

  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/context`, {
      body: { eventType: "progress", sessionId: "x" },
    }),
    [400],
    "snapshot without X-Agent-ID",
  );
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/context`, {
      agentId,
      body: { eventType: "nonsense", sessionId: "x" },
    }),
    [400],
    "snapshot with an unknown event type",
  );
  expectStatus(
    await ctx.api("POST", `/api/tasks/${GHOST}/context`, {
      agentId,
      body: { eventType: "progress", sessionId: "x" },
    }),
    [404],
    "snapshot of an unknown task",
  );
  expectStatus(
    await ctx.api("GET", `/api/tasks/${GHOST}/context`),
    [404],
    "context of unknown task",
  );
  await cancelQuietly(ctx, taskId);
}

/** Request composition manifests: per-session seq, server-side token estimates, owner-only posts. */
async function requestComposition(ctx: ScenarioContext, agentId: string, otherId: string) {
  const taskId = await createAssignedTask(ctx, agentId, `composition task ${ctx.nonce}`);
  await claimTask(ctx, agentId, taskId);
  const path = `/api/tasks/${taskId}/request-composition`;
  const body = {
    sessionId: `rc-${ctx.nonce}`,
    provider: "claude",
    model: "sonnet",
    toolLoading: "none",
    parts: [
      { kind: "system_section", id: "base", label: "base prompt", chars: 4_000 },
      { kind: "task_prompt", id: "task", label: "task prompt", chars: 800, fidelity: "estimate" },
    ],
  };

  let response = await ctx.api("POST", path, { agentId, body });
  expectStatus(response, [200], "record the first manifest");
  expect(
    asRecord(response.json).ok === true &&
      UUID.test(String(asRecord(response.json).id)) &&
      asRecord(response.json).seq === 0,
    `First manifest response is malformed: ${JSON.stringify(response.json)}`,
  );
  response = await ctx.api("POST", path, { agentId, body: { ...body, model: undefined } });
  expectStatus(response, [200], "record the second manifest");
  expect(asRecord(response.json).seq === 1, "The second manifest did not take seq 1");

  response = await ctx.api("GET", path);
  expectStatus(response, [200], "read the manifests");
  const manifests = asRecords(response.json, "manifests");
  expect(manifests.length === 2, `Expected 2 manifests, got ${manifests.length}`);
  const first = manifests[0] ?? {};
  expect(
    first.taskId === taskId &&
      first.agentId === agentId &&
      first.seq === 0 &&
      first.model === "sonnet" &&
      first.source === "worker",
    `First manifest is wrong: ${JSON.stringify(first)}`,
  );
  const parts = asRecords(first, "parts");
  expect(
    parts.length === 2 &&
      parts.every((part) => typeof part.estTokens === "number" && part.estTokens > 0) &&
      parts[0]?.fidelity === "exact" &&
      parts[1]?.fidelity === "estimate",
    `Parts lack server estimates or fidelity defaults: ${JSON.stringify(parts)}`,
  );
  expect(manifests[1]?.model === null, "An omitted model was not stored as null");
  response = await ctx.api("GET", `${path}?limit=1`);
  expect(asRecords(response.json, "manifests").length === 1, "limit=1 returned more than one row");
  expect(
    ctx.db.get<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM request_composition WHERE "taskId" = ${taskId}`,
    )?.n === 2,
    "request_composition does not hold both rows",
  );

  expectStatus(await ctx.api("POST", path, { body }), [400], "manifest without X-Agent-ID");
  expectStatus(
    await ctx.api("POST", path, { agentId, body: { ...body, toolLoading: "nonsense" } }),
    [400],
    "manifest with an unknown tool loading",
  );
  expectStatus(
    await ctx.api("POST", path, { agentId: otherId, body }),
    [403],
    "manifest from an agent that does not own the task",
  );
  expectStatus(
    await ctx.api("POST", `/api/tasks/${GHOST}/request-composition`, { agentId, body }),
    [404],
    "manifest of an unknown task",
  );
  expectStatus(
    await ctx.api("GET", `/api/tasks/${GHOST}/request-composition`),
    [404],
    "manifests of an unknown task",
  );
  expectStatus(await ctx.api("GET", `${path}?limit=0`), [400], "limit=0");
  await cancelQuietly(ctx, taskId);
}

/** Pause, resume and the paused-task list. */
async function pauseAndResume(ctx: ScenarioContext, agentId: string, otherId: string) {
  const taskId = await createAssignedTask(ctx, agentId, `pause task ${ctx.nonce}`);
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/pause`, { agentId }),
    [400],
    "pause a task that has not started",
  );
  await claimTask(ctx, agentId, taskId);

  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/pause`, { agentId: otherId }),
    [403],
    "pause as another agent",
  );
  const prePauseEpoch = (await readTask(ctx, taskId)).claimEpoch;
  let response = await ctx.api("POST", `/api/tasks/${taskId}/pause`, { agentId });
  expectStatus(response, [200], "pause");
  expect(
    asRecord(response.json).success === true &&
      asRecord(asRecord(response.json).task).status === "paused",
    "Pause did not report a paused task",
  );
  expect((await readTask(ctx, taskId)).status === "paused", "Task is not paused");
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/pause`, { agentId }),
    [400],
    "pause a paused task",
  );

  response = await ctx.api("GET", "/api/paused-tasks", { agentId });
  expectStatus(response, [200], "list paused tasks");
  const paused = asRecords(response.json, "tasks");
  expect(
    paused.some((task) => task.id === taskId),
    "Paused list omitted the task",
  );
  response = await ctx.api("GET", "/api/paused-tasks", { agentId: otherId });
  expect(
    !asRecords(response.json, "tasks").some((task) => task.id === taskId),
    "Another agent sees the paused task",
  );
  expectStatus(await ctx.api("GET", "/api/paused-tasks"), [400], "paused list without X-Agent-ID");

  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/resume`, { agentId: otherId }),
    [403],
    "resume as another agent",
  );
  response = await ctx.api("POST", `/api/tasks/${taskId}/resume`, { agentId });
  expectStatus(response, [200], "resume");
  const resumed = asRecord(asRecord(response.json).task);
  expect(resumed.status === "in_progress", "Resume did not restart");
  // Resume is a new claim: the runner takes the epoch from this row, a pre-pause session is fenced.
  expect(
    typeof prePauseEpoch === "number" && resumed.claimEpoch === prePauseEpoch + 1,
    `Resume did not bump claimEpoch: ${String(prePauseEpoch)} -> ${String(resumed.claimEpoch)}`,
  );
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/progress`, {
      agentId,
      body: { progress: "stale session", claimEpoch: prePauseEpoch },
    }),
    [409],
    "progress with the pre-pause epoch",
  );
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/progress`, {
      agentId,
      body: { progress: "resumed session", claimEpoch: resumed.claimEpoch },
    }),
    [200],
    "progress with the resumed epoch",
  );
  expect((await readTask(ctx, taskId)).wasPaused === true, "wasPaused flag not set after resume");
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/resume`, { agentId }),
    [400],
    "resume a running task",
  );
  expectStatus(await ctx.api("POST", `/api/tasks/${GHOST}/pause`), [404], "pause unknown task");
  expectStatus(await ctx.api("POST", `/api/tasks/${GHOST}/resume`), [404], "resume unknown task");
  await cancelQuietly(ctx, taskId);
}

/** Supersede: terminate a running task and spawn its resume task. */
async function supersede(ctx: ScenarioContext, agentId: string, otherId: string) {
  const pending = await createAssignedTask(ctx, agentId, `supersede pending ${ctx.nonce}`);
  expectStatus(
    await ctx.api("POST", `/api/tasks/${pending}/supersede`, {
      agentId,
      body: { reason: "manual_supersede" },
    }),
    [400],
    "supersede a task that has not started",
  );
  await cancelQuietly(ctx, pending);

  const taskId = await createAssignedTask(ctx, agentId, `supersede running ${ctx.nonce}`);
  await claimTask(ctx, agentId, taskId);
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/supersede`, {
      agentId: otherId,
      body: { reason: "manual_supersede" },
    }),
    [403],
    "supersede as another agent",
  );
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/supersede`, { agentId, body: { reason: "bogus" } }),
    [400],
    "supersede with an unknown reason",
  );
  // provider_fallback needs its errorClass, and only it takes one.
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/supersede`, {
      agentId,
      body: { reason: "provider_fallback" },
    }),
    [400],
    "provider_fallback without errorClass",
  );
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/supersede`, {
      agentId,
      body: { reason: "manual_supersede", errorClass: "rate_limit" },
    }),
    [400],
    "errorClass on another reason",
  );
  // No profile at claim, so no fallback: the task is left for the worker to fail.
  let response = await ctx.api("POST", `/api/tasks/${taskId}/supersede`, {
    agentId,
    body: { reason: "provider_fallback", errorClass: "rate_limit" },
  });
  expectStatus(response, [200], "provider_fallback with no profile");
  expect(
    asRecord(response.json).kind === "noFallback" && asRecord(response.json).resumeTaskId === null,
    `provider_fallback with no profile answered ${String(asRecord(response.json).kind)}`,
  );
  expect(
    (await readTask(ctx, taskId)).status === "in_progress",
    "provider_fallback with no fallback changed the task",
  );
  response = await ctx.api("POST", `/api/tasks/${taskId}/supersede`, {
    agentId,
    body: { reason: "manual_supersede" },
  });
  expectStatus(response, [200], "supersede");
  const result = asRecord(response.json);
  expect(
    result.kind === "resumed" && result.success === true,
    `Supersede kind ${String(result.kind)}`,
  );
  expect(asRecord(result.task).status === "superseded", "Original task is not superseded");
  expect((await readTask(ctx, taskId)).status === "superseded", "superseded status not persisted");
  // Like cancel and finish, supersede recomputes the agent's status from its capacity.
  const afterSupersede = asRecord((await ctx.api("GET", `/api/agents/${agentId}`)).json);
  expect(
    asRecord(afterSupersede.capacity).current === 0 && afterSupersede.status === "idle",
    `Expected the agent to be idle after its only task was superseded, got ${String(afterSupersede.status)}`,
  );

  const resumeId = result.resumeTaskId;
  expect(typeof resumeId === "string" && UUID.test(resumeId), "Supersede created no resume task");
  const resume = await readTask(ctx, resumeId);
  expect(
    resume.parentTaskId === taskId && resume.taskType === "resume",
    `Resume task is wrong: parent ${String(resume.parentTaskId)} type ${String(resume.taskType)}`,
  );

  response = await ctx.api("POST", `/api/tasks/${taskId}/supersede`, {
    agentId,
    body: { reason: "manual_supersede" },
  });
  expectStatus(response, [200], "supersede again");
  expect(
    asRecord(response.json).kind === "alreadyFinished",
    "A second supersede is not idempotent",
  );
  expectStatus(
    await ctx.api("POST", `/api/tasks/${GHOST}/supersede`, {
      body: { reason: "manual_supersede" },
    }),
    [404],
    "supersede unknown task",
  );

  // Lineage walks from any task to the root and down again.
  response = await ctx.api("GET", `/api/tasks/${resumeId}/lineage`);
  expectStatus(response, [200], "lineage of the resume task");
  const lineage = asRecord(response.json);
  const ids = asRecords(lineage, "tasks").map((row) => row.id);
  expect(
    lineage.rootTaskId === taskId && ids.includes(taskId) && ids.includes(resumeId),
    `Lineage ${JSON.stringify(lineage)}`,
  );
  response = await ctx.api("GET", `/api/tasks/${taskId}/lineage?maxNodes=1`);
  expectStatus(response, [200], "bounded lineage");
  expect(asRecord(response.json).truncated === true, "A one-node lineage should be truncated");
  expectStatus(await ctx.api("GET", `/api/tasks/${GHOST}/lineage`), [404], "unknown lineage");
  expectStatus(
    await ctx.api("GET", `/api/tasks/${taskId}/lineage?maxNodes=0`),
    [400],
    "lineage with maxNodes=0",
  );

  await cancelQuietly(ctx, resumeId);
}

/** Draft tasks stay out of dispatch until they are promoted. */
async function drafts(ctx: ScenarioContext, agentId: string) {
  const response = await ctx.api("POST", "/api/tasks", {
    body: {
      task: `draft task ${ctx.nonce}`,
      agentId,
      routingReason: "human_pinned",
      source: "api",
      draft: true,
    },
  });
  expectStatus(response, [201], "create a draft");
  const draftId = String(asRecord(response.json).id);
  expect(asRecord(response.json).status === "draft", "A draft task is not in the draft status");

  const poll = await ctx.api("GET", "/api/poll", { agentId });
  expectStatus(poll, [200], "poll with a draft pending");
  expect(
    asRecord(asRecord(poll.json).trigger ?? {}).taskId !== draftId,
    "A draft task was dispatched",
  );

  const promoted = await ctx.api("POST", `/api/tasks/${draftId}/promote-draft`);
  expectStatus(promoted, [200], "promote the draft");
  expect(asRecord(promoted.json).status === "pending", "A promoted owned draft is not pending");
  expect((await readTask(ctx, draftId)).status === "pending", "Promotion not persisted");
  const again = await ctx.api("POST", `/api/tasks/${draftId}/promote-draft`);
  expectStatus(again, [200], "promote again");
  expect(asRecord(again.json).status === "pending", "Promotion is not idempotent");
  expectStatus(
    await ctx.api("POST", `/api/tasks/${GHOST}/promote-draft`),
    [404],
    "promote an unknown task",
  );
  await claimTask(ctx, agentId, draftId);
  await cancelQuietly(ctx, draftId);
}

/**
 * A runner exiting during review without accepting or rejecting the offer must
 * release it back to the pool, whether the harness failed to start or exited cleanly.
 */
async function offerReviewExit(ctx: ScenarioContext, status: "failed" | "completed") {
  // With a lead online: a task without an agentId defaults to the lead, an offer must not.
  const label = `offer-review-exit-${status}`;
  const leadId = await registerLead(ctx, label);
  const workerId = await registerWorker(ctx, label);
  const offered = await ctx.api("POST", "/api/tasks", {
    body: {
      task: `offer review exit ${status} ${ctx.nonce}`,
      offeredTo: workerId,
      routingReason: "human_pinned",
      source: "api",
    },
  });
  expectStatus(offered, [201], "offer a task");
  const taskId = String(asRecord(offered.json).id);
  const poll = await ctx.api("GET", "/api/poll", { agentId: workerId });
  expectStatus(poll, [200], "poll the offer");
  const trigger = asRecord(asRecord(poll.json).trigger ?? {});
  expect(
    trigger.type === "task_offered" && trigger.taskId === taskId,
    `The offer was not dispatched: ${JSON.stringify(trigger)}`,
  );
  expect((await readTask(ctx, taskId)).status === "reviewing", "A polled offer is not reviewing");

  // The runner reports each tool call as progress; a harness that failed to start reports none.
  const reportProgress = async () =>
    expectStatus(
      await ctx.api("POST", `/api/tasks/${taskId}/progress`, {
        agentId: workerId,
        body: { progress: "Reviewing task details" },
      }),
      [200],
      "report review progress",
    );
  if (status === "completed") {
    await reportProgress();
    expect(
      (await readTask(ctx, taskId)).status === "reviewing",
      "A progress report ended the offer review",
    );
  }

  const body =
    status === "failed"
      ? { status, failureReason: "Prep failed: boom" }
      : { status, output: "Review finished without a decision" };
  const finished = await ctx.api("POST", `/api/tasks/${taskId}/finish`, {
    agentId: workerId,
    body,
  });
  expectStatus(finished, [200], "finish the review without accepting");
  expect(asRecord(finished.json).success === true, "Review exit did not succeed");
  const task = await readTask(ctx, taskId);
  expect(
    task.status === "unassigned" && task.offeredTo == null && task.agentId == null,
    `A ${status} runner exit left the offer ${String(task.status)}, offered to ${String(task.offeredTo)}`,
  );
  expect(
    typeof task.rejectionReason === "string" && task.rejectionReason.length > 0,
    "The reason for releasing the offer was not kept",
  );
  if (status === "failed") {
    expect(task.rejectionReason === "Prep failed: boom", "The failure reason was not kept");
  }
  expect(task.output == null, "Review output became a completed task result");
  const worker = asRecord((await ctx.api("GET", `/api/agents/${workerId}`)).json);
  expect(
    asRecord(worker.capacity).current === 0 && worker.status === "idle",
    "Exiting a review did not release the worker's capacity",
  );

  // A late progress report must not restart the released task without an owner.
  await reportProgress();
  const replay = await ctx.api("POST", `/api/tasks/${taskId}/finish`, {
    agentId: workerId,
    body,
  });
  expectStatus(replay, [200], "replay the review exit");
  const afterReplay = await readTask(ctx, taskId);
  expect(
    afterReplay.status === "unassigned" && afterReplay.rejectionReason === task.rejectionReason,
    "Replaying the review exit changed the released offer",
  );
  await retireAgent(ctx, leadId);
  await cancelQuietly(ctx, taskId);
}

/**
 * Hold one `offered` and one `paused` task for the strict state-surface gate, and record both now:
 * once a later scenario retires the offered worker, the heartbeat releases its offer.
 */
async function parkForStateGate(ctx: ScenarioContext, agentId: string) {
  // A worker that never polls keeps its offer open: nobody accepts or rejects it.
  const offeredToId = await registerWorker(ctx, "offered");
  const offered = await ctx.api("POST", "/api/tasks", {
    body: {
      task: `parked offer ${ctx.nonce}`,
      offeredTo: offeredToId,
      routingReason: "human_pinned",
      source: "api",
    },
  });
  expectStatus(offered, [201], "offer a task to a worker that never polls");
  expect(asRecord(offered.json).status === "offered", "An offered task is not offered");
  expect(
    (await readTask(ctx, String(asRecord(offered.json).id))).status === "offered",
    "The offer was not persisted",
  );

  // A paused task stays paused: nobody resumes it.
  const pausedId = await createAssignedTask(ctx, agentId, `parked pause ${ctx.nonce}`);
  await claimTask(ctx, agentId, pausedId);
  const paused = await ctx.api("POST", `/api/tasks/${pausedId}/pause`, { agentId });
  expectStatus(paused, [200], "pause the parked task");
  expect((await readTask(ctx, pausedId)).status === "paused", "The parked task is not paused");
  ctx.captureStateSurface("task-statuses");
}

export const coreTaskControls: Scenario = {
  name: "core-task-controls",
  order: 220,
  async run(ctx) {
    const agentId = await registerWorker(ctx, "controls", { maxTasks: 4 });
    const otherId = await registerWorker(ctx, "controls-other");
    await taskMetadata(ctx, agentId, otherId);
    await contextSnapshots(ctx, agentId);
    await requestComposition(ctx, agentId, otherId);
    await pauseAndResume(ctx, agentId, otherId);
    await supersede(ctx, agentId, otherId);
    await drafts(ctx, agentId);
    await offerReviewExit(ctx, "failed");
    await offerReviewExit(ctx, "completed");
    await parkForStateGate(ctx, agentId);
  },
};
