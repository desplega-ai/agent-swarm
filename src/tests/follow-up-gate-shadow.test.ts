import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getDbClient,
  getLogsByTaskIdAndEventType,
  getTaskById,
  initDb,
  startTask,
} from "../be/db";
import { upsertScriptByName } from "../be/scripts/db";
import * as savedScriptRunner from "../be/scripts/run-saved";
import type { RunScriptOutput } from "../scripts-runtime/loader";
import {
  drainFollowUpGateShadowForTest,
  type FollowUpGateDeps,
  setFollowUpGateDepsForTests,
  setFollowUpGateTimeoutMsForTests,
} from "../tasks/follow-up-gate";
import { createWorkerTaskFollowUp } from "../tasks/worker-follow-up";
import type { AgentTask } from "../types";

const GATED = "11111111-1111-4111-8111-111111111111";
const NOT_GATED = "22222222-2222-4222-8222-222222222222";
const ENV_KEYS = [
  "FOLLOW_UP_GATE_MODE",
  "FOLLOW_UP_GATE_SCHEDULE_IDS",
  "FOLLOW_UP_GATE_ENFORCE_SCHEDULE_IDS",
  "FOLLOW_UP_GATE_VERIFIER_SCRIPT",
] as const;

const VERIFIER = { name: "test-verifier", version: 3, contentHash: "abc123" };

let leadId: string;
let workerId: string;

beforeAll(async () => {
  // The first test reads "mode off" from an unset env; a host value must not leak in.
  for (const key of ENV_KEYS) delete process.env[key];
  initDb(":memory:");
  leadId = (
    await createAgent({
      name: "Lead",
      isLead: true,
      status: "busy",
      capabilities: [],
      maxTasks: 50,
    })
  ).id;
  workerId = (
    await createAgent({
      name: "Worker",
      isLead: false,
      status: "busy",
      capabilities: [],
      maxTasks: 50,
    })
  ).id;
});

afterEach(async () => {
  await drainFollowUpGateShadowForTest();
  setFollowUpGateDepsForTests(null);
  setFollowUpGateTimeoutMsForTests(null);
  for (const key of ENV_KEYS) delete process.env[key];
});

afterAll(() => closeDb());

function shadowEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  process.env.FOLLOW_UP_GATE_MODE = "shadow";
  process.env.FOLLOW_UP_GATE_SCHEDULE_IDS = GATED;
  process.env.FOLLOW_UP_GATE_VERIFIER_SCRIPT = VERIFIER.name;
  for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
}

/** Deps that record calls; `run` decides the verifier result. */
function stubDeps(run: FollowUpGateDeps["runVerifier"]) {
  const calls = { getVerifier: 0, runVerifier: 0 };
  const deps: FollowUpGateDeps = {
    getVerifier: async () => {
      calls.getVerifier++;
      return VERIFIER;
    },
    runVerifier: async (...args) => {
      calls.runVerifier++;
      return run(...args);
    },
  };
  setFollowUpGateDepsForTests(deps);
  return calls;
}

async function workerTask(options: Parameters<typeof createTaskExtended>[1] = {}) {
  const task = await createTaskExtended("scheduled work", {
    agentId: workerId,
    scheduleId: GATED,
    ...options,
  });
  await startTask(task.id);
  return (await getTaskById(task.id)) as AgentTask;
}

async function shadowRows(taskId: string) {
  await drainFollowUpGateShadowForTest();
  const rows = await getLogsByTaskIdAndEventType(taskId, "task_follow_up_gate_shadow");
  return rows.map((row) => ({ ...row, meta: JSON.parse(row.metadata ?? "{}") }));
}

async function finish(task: AgentTask, status: "completed" | "failed" = "completed") {
  const followUp = await createWorkerTaskFollowUp({ task, status, output: "done" });
  expect(followUp).not.toBeNull();
  expect(followUp?.parentTaskId).toBe(task.id);
  expect(await getTaskById(followUp!.id)).not.toBeNull();
  return followUp!;
}

describe("follow-up gate shadow runner", () => {
  test("mode off never looks up the verifier and writes no rows", async () => {
    const calls = stubDeps(async () => ({ ok: true, controls: { ok: true } }));
    process.env.FOLLOW_UP_GATE_SCHEDULE_IDS = GATED;
    process.env.FOLLOW_UP_GATE_VERIFIER_SCRIPT = VERIFIER.name;
    const task = await workerTask();
    const followUp = await finish(task);
    expect(followUp.taskType).toBe("follow-up");
    expect(followUp.agentId).toBe(leadId);
    expect(await shadowRows(task.id)).toHaveLength(0);
    expect(calls).toEqual({ getVerifier: 0, runVerifier: 0 });
  });

  test("ok:false, ok:null and failing controls record would_keep", async () => {
    shadowEnv();
    for (const result of [
      { ok: false, controls: { ok: true } },
      { ok: null, controls: { ok: true } },
      { ok: true, controls: { ok: false } },
      { ok: true },
    ]) {
      stubDeps(async () => result);
      const task = await workerTask();
      await finish(task);
      const rows = await shadowRows(task.id);
      expect(rows.map((row) => row.meta.decision)).toEqual(["would_keep"]);
    }
  });

  test("a non-object result records verifier_error", async () => {
    shadowEnv();
    stubDeps(async () => undefined);
    const task = await workerTask();
    await finish(task);
    const rows = await shadowRows(task.id);
    expect(rows[0]!.meta).toMatchObject({ decision: "error", reason: "verifier_error" });
  });

  test("the follow-up returns before the verifier settles", async () => {
    shadowEnv();
    let release!: (value: unknown) => void;
    let started = false;
    stubDeps(() => {
      started = true;
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const task = await workerTask();
    const followUp = await finish(task);
    expect(followUp.id).toBeTruthy();
    expect(await getLogsByTaskIdAndEventType(task.id, "task_follow_up_gate_shadow")).toHaveLength(
      0,
    );
    while (!started) await Bun.sleep(1);
    release({ ok: true, controls: { ok: true } });
    const rows = await shadowRows(task.id);
    expect(rows.map((row) => row.meta.decision)).toEqual(["would_skip"]);
  });

  test("ungated and unscheduled runs write nothing", async () => {
    shadowEnv();
    const calls = stubDeps(async () => ({ ok: true, controls: { ok: true } }));
    const ungated = await workerTask({ scheduleId: NOT_GATED });
    const unscheduled = await workerTask({ scheduleId: undefined });
    await finish(ungated);
    // A clean unscheduled completion creates no follow-up at all.
    expect(
      await createWorkerTaskFollowUp({ task: unscheduled, status: "completed", output: "done" }),
    ).toBeNull();
    expect(await shadowRows(ungated.id)).toHaveLength(0);
    expect(await shadowRows(unscheduled.id)).toHaveLength(0);
    expect(calls).toEqual({ getVerifier: 0, runVerifier: 0 });
  });

  describe("default verifier lookup and runner", () => {
    const runOutput = (overrides: Partial<RunScriptOutput>) => ({
      exitCode: 0,
      result: undefined as unknown,
      stdout: "",
      stderr: "",
      durationMs: 1,
      truncated: { stdout: false, stderr: false },
      ...overrides,
    });

    beforeAll(async () => {
      await upsertScriptByName({
        name: "gate-fixture",
        scope: "global",
        source: "export default () => ({ ok: true, controls: { ok: true } });",
        description: "Follow-up gate fixture",
        intent: "Exercise the default verifier path",
        signatureJson: JSON.stringify({ args: { type: "object" }, result: { type: "object" } }),
        typeChecked: true,
        embeddingMode: "skip",
      });
    });

    test("runs the global script as the Lead and records its version and hash", async () => {
      shadowEnv({ FOLLOW_UP_GATE_VERIFIER_SCRIPT: "gate-fixture" });
      const saved = spyOn(savedScriptRunner, "runSavedScriptAsAgent").mockResolvedValue(
        runOutput({ result: { ok: true, controls: { ok: true } } }),
      );
      try {
        const task = await workerTask();
        await finish(task);
        const rows = await shadowRows(task.id);
        expect(rows[0]!.meta.decision).toBe("would_skip");
        expect(rows[0]!.meta.verifier.name).toBe("gate-fixture");
        expect(rows[0]!.meta.verifier.version).toBeGreaterThanOrEqual(1);
        expect(rows[0]!.meta.verifier.contentHash).toMatch(/^[0-9a-f]{64}$/);
        const call = saved.mock.calls[0]![0];
        expect(call.agentId).toBe(leadId);
        expect(call.input).toEqual({ taskId: task.id });
        expect(call.timeoutMs).toBe(60_000);
      } finally {
        saved.mockRestore();
      }
    });
  });
});

describe("follow-up gate enforce", () => {
  function enforceEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
    shadowEnv({
      FOLLOW_UP_GATE_MODE: "enforce",
      FOLLOW_UP_GATE_SCHEDULE_IDS: NOT_GATED,
      FOLLOW_UP_GATE_ENFORCE_SCHEDULE_IDS: GATED,
      ...overrides,
    });
  }

  async function followUpsOf(taskId: string) {
    await drainFollowUpGateShadowForTest();
    return getDbClient().query<{ id: string }>(
      "SELECT id FROM agent_tasks WHERE parentTaskId = ? AND taskType = 'follow-up'",
      [taskId],
    );
  }

  /** Finish an enforced run: no follow-up up front, then the gate decides after commit. */
  async function finishEnforced(task: AgentTask) {
    expect(
      await createWorkerTaskFollowUp({ task, status: "completed", output: "done" }),
    ).toBeNull();
    const followUps = await followUpsOf(task.id);
    const rows = await shadowRows(task.id);
    expect(rows).toHaveLength(1);
    return { followUps, meta: rows[0]!.meta };
  }

  test("would_skip skips the follow-up and logs the decision", async () => {
    enforceEnv();
    const calls = stubDeps(async () => ({ ok: true, controls: { ok: true } }));
    const task = await workerTask();
    const { followUps, meta } = await finishEnforced(task);
    expect(followUps).toHaveLength(0);
    expect(meta).toMatchObject({
      mode: "enforce",
      decision: "would_skip",
      skipped: true,
      followUpTaskId: null,
      scheduleId: GATED,
      verifier: VERIFIER,
    });
    const suppressed = await getLogsByTaskIdAndEventType(task.id, "task_follow_up_suppressed");
    expect(suppressed.map((row) => JSON.parse(row.metadata ?? "{}"))).toEqual([
      { reason: "follow_up_gate", status: "completed" },
    ]);
    expect(calls.runVerifier).toBe(1);
  });

  test("would_keep creates the follow-up after the verifier", async () => {
    enforceEnv();
    stubDeps(async () => ({ ok: false, controls: { ok: true } }));
    const task = await workerTask();
    const { followUps, meta } = await finishEnforced(task);
    expect(followUps).toHaveLength(1);
    expect(meta).toMatchObject({
      mode: "enforce",
      decision: "would_keep",
      skipped: false,
      followUpTaskId: followUps[0]!.id,
    });
    expect((await getTaskById(followUps[0]!.id))?.agentId).toBe(leadId);
  });

  test("fail open: a verifier throw creates the follow-up", async () => {
    enforceEnv();
    stubDeps(async () => {
      throw new Error("boom");
    });
    const task = await workerTask();
    const { followUps, meta } = await finishEnforced(task);
    expect(followUps).toHaveLength(1);
    expect(meta).toMatchObject({
      decision: "error",
      reason: "verifier_error",
      skipped: false,
      followUpTaskId: followUps[0]!.id,
    });
  });

  test("fail open: a timeout creates the follow-up", async () => {
    enforceEnv();
    setFollowUpGateTimeoutMsForTests(20);
    stubDeps(() => new Promise(() => {}));
    const task = await workerTask();
    const { followUps, meta } = await finishEnforced(task);
    expect(followUps).toHaveLength(1);
    expect(meta).toMatchObject({ decision: "error", reason: "timeout", skipped: false });
  });

  test("fail open: an unset or missing verifier creates the follow-up", async () => {
    enforceEnv({ FOLLOW_UP_GATE_VERIFIER_SCRIPT: "" });
    stubDeps(async () => ({ ok: true, controls: { ok: true } }));
    const unset = await finishEnforced(await workerTask());
    expect(unset.followUps).toHaveLength(1);
    expect(unset.meta).toMatchObject({ decision: "error", reason: "no_verifier", skipped: false });

    enforceEnv();
    setFollowUpGateDepsForTests({
      getVerifier: async () => null,
      runVerifier: async () => {
        throw new Error("must not run");
      },
    });
    const missing = await finishEnforced(await workerTask());
    expect(missing.followUps).toHaveLength(1);
    expect(missing.meta).toMatchObject({ decision: "error", reason: "no_verifier" });
  });

  test("ineligible runs get their follow-up up front without the verifier", async () => {
    enforceEnv();
    const calls = stubDeps(async () => ({ ok: true, controls: { ok: true } }));
    const failed = await workerTask();
    const failedFollowUp = await createWorkerTaskFollowUp({
      task: failed,
      status: "failed",
      failureReason: "x",
    });
    expect(failedFollowUp).not.toBeNull();
    const instructed = await workerTask({ followUpConfig: { onCompleted: "post the report" } });
    await finish(instructed);
    expect((await shadowRows(failed.id))[0]!.meta).toMatchObject({
      mode: "enforce",
      decision: "ineligible",
      reason: "status_failed",
      skipped: false,
      followUpTaskId: failedFollowUp!.id,
    });
    expect((await shadowRows(instructed.id))[0]!.meta).toMatchObject({
      decision: "ineligible",
      reason: "follow_up_instructions",
    });
    expect(calls.runVerifier).toBe(0);
  });

  describe("a rejected chainedTaskId keeps the recovery follow-up", () => {
    const chainChild = (parentTaskId: string, creatorAgentId = workerId) =>
      createTaskExtended("chained work", {
        agentId: workerId,
        creatorAgentId,
        parentTaskId,
        followUpConfig: { disabled: true },
      });

    test.each([
      ["an unknown id", async () => crypto.randomUUID(), "no task has this id"],
    ] as const)("%s", async (_, chainedTaskIdFor, reason) => {
      for (const mode of ["enforce", "shadow"] as const) {
        enforceEnv(
          mode === "shadow"
            ? { FOLLOW_UP_GATE_MODE: "shadow", FOLLOW_UP_GATE_SCHEDULE_IDS: GATED }
            : {},
        );
        const calls = stubDeps(async () => ({ ok: true, controls: { ok: true } }));
        const task = await workerTask();
        const followUp = await createWorkerTaskFollowUp({
          task,
          status: "completed",
          output: "done",
          chainedTaskId: await chainedTaskIdFor(task),
          completingAgentId: workerId,
        });
        expect(followUp).not.toBeNull();
        const followUps = await getDbClient().query<{ id: string; task: string; agentId: string }>(
          "SELECT id, task, agentId FROM agent_tasks WHERE parentTaskId = ? AND taskType = 'follow-up'",
          [task.id],
        );
        expect(followUps).toHaveLength(1);
        expect(followUps[0]!.agentId).toBe(leadId);
        expect(followUps[0]!.task).toContain(reason);
        expect((await shadowRows(task.id))[0]!.meta).toMatchObject({
          mode,
          decision: "ineligible",
          reason: "chain_rejected",
          followUpTaskId: followUp!.id,
        });
        expect(calls.runVerifier).toBe(0);
      }
    });

    test("a live chained child still suppresses the follow-up and the gate", async () => {
      enforceEnv();
      const calls = stubDeps(async () => ({ ok: false, controls: { ok: true } }));
      const task = await workerTask();
      const child = await chainChild(task.id);
      expect(
        await createWorkerTaskFollowUp({
          task,
          status: "completed",
          output: "done",
          chainedTaskId: child.id,
          completingAgentId: workerId,
        }),
      ).toBeNull();
      expect(await followUpsOf(task.id)).toHaveLength(0);
      expect(await shadowRows(task.id)).toHaveLength(0);
      expect(calls.runVerifier).toBe(0);
    });
  });

  test("a shadow-listed schedule keeps shadow behaviour in enforce mode", async () => {
    enforceEnv();
    stubDeps(async () => ({ ok: true, controls: { ok: true } }));
    const task = await workerTask({ scheduleId: NOT_GATED });
    const followUp = await finish(task);
    const rows = await shadowRows(task.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.meta).toMatchObject({
      mode: "shadow",
      decision: "would_skip",
      followUpTaskId: followUp.id,
    });
    expect(rows[0]!.meta).not.toHaveProperty("skipped");
  });

  test("shadow mode ignores the enforce list", async () => {
    enforceEnv({ FOLLOW_UP_GATE_MODE: "shadow", FOLLOW_UP_GATE_SCHEDULE_IDS: "" });
    const calls = stubDeps(async () => ({ ok: true, controls: { ok: true } }));
    const task = await workerTask();
    await finish(task);
    expect(await shadowRows(task.id)).toHaveLength(0);
    expect(calls.runVerifier).toBe(0);
  });
});

describe("clean completions", () => {
  async function unscheduled(options: Parameters<typeof createTaskExtended>[1] = {}) {
    return workerTask({ scheduleId: undefined, ...options });
  }

  test("a clean completion creates no follow-up and logs why", async () => {
    // A delegation under a non-dashboard root stays quiet too.
    const root = await createTaskExtended("api ask", { agentId: leadId, source: "api" });
    for (const task of [await unscheduled(), await unscheduled({ parentTaskId: root.id })]) {
      expect(
        await createWorkerTaskFollowUp({ task, status: "completed", output: "done" }),
      ).toBeNull();
      const logs = await getLogsByTaskIdAndEventType(task.id, "task_follow_up_suppressed");
      expect(logs.map((log) => JSON.parse(log.metadata ?? "{}"))).toEqual([
        { reason: "clean_completion", status: "completed" },
      ]);
    }
    // Review verdicts and a PR awaiting review do not wait on a person's approval.
    for (const output of [
      "APPROVE at abc1234. No blocking findings; CI green.",
      "REQUEST_CHANGES: the regression test passes without the fix.",
      "PR opened, awaiting review.",
      "PR opened, awaiting review of yesterday’s decision.",
    ]) {
      const task = await unscheduled();
      expect(await createWorkerTaskFollowUp({ task, status: "completed", output })).toBeNull();
    }
    // A negation directly before the approval phrase says nothing waits on a person.
    for (const output of [
      "APPROVE. No pending approval remains.",
      "Shipped; it does not need human approval.",
      "Done, doesn't need Eze's sign-off.",
    ]) {
      const task = await unscheduled();
      const followUp = await createWorkerTaskFollowUp({ task, status: "completed", output });
      expect({ output, followUp: followUp !== null }).toEqual({ output, followUp: false });
    }
  });

  test("accepted false wakes: a negation not directly before the phrase keeps the follow-up", async () => {
    for (const output of [
      "Published. No longer needs human approval.",
      "No workflow run is awaiting approval.",
    ]) {
      const task = await unscheduled();
      const followUp = await createWorkerTaskFollowUp({ task, status: "completed", output });
      expect({ output, followUp: followUp !== null }).toEqual({ output, followUp: true });
    }
  });

  test("a failure, instructions, a blocked Slack card or a conversation keep the follow-up", async () => {
    const failed = await finish(await unscheduled(), "failed");
    expect(failed.taskType).toBe("follow-up");

    const instructed = await finish(
      await unscheduled({ followUpConfig: { onCompleted: "Dispatch the reviewer." } }),
    );
    expect(instructed.task).toContain("Dispatch the reviewer.");

    // No Slack ask in the chain, so the engine posts no card and the Lead must know.
    const blocked = await finish(
      await unscheduled({ slackChannelId: "C123", slackThreadTs: "1700000000.000100" }),
    );
    expect(blocked.task).toContain("Result card NOT posted");

    const emailed = await finish(await unscheduled({ contextKey: "task:agentmail:thread-1" }));
    expect(emailed.taskType).toBe("follow-up");

    // A dashboard New session root (source ui) carries no context key; the
    // Lead's delegation inherits only the parent chain, also on a later message.
    const session = await createTaskExtended("dashboard ask", { agentId: leadId, source: "ui" });
    const delegated = await finish(await unscheduled({ parentTaskId: session.id, source: "mcp" }));
    expect(delegated.contextKey).toBeUndefined();
    const nextMessage = await createTaskExtended("second message", {
      agentId: leadId,
      source: "ui",
      parentTaskId: session.id,
    });
    await finish(await unscheduled({ parentTaskId: nextMessage.id, source: "mcp" }));
    const started = await createTaskExtended("lead started session", {
      agentId: leadId,
      source: "mcp",
      taskType: "lead-session",
    });
    await finish(await unscheduled({ parentTaskId: started.id, source: "mcp" }));
  });

  test("a resumed scheduled run or a hand-off to the Lead keeps the follow-up", async () => {
    // Resume and defer wake-up tasks carry no scheduleId; the chain reaches it.
    const scheduled = await workerTask({ scheduleId: NOT_GATED });
    const resumed = await unscheduled({
      parentTaskId: scheduled.id,
      source: "system",
      taskType: "resume",
    });
    expect(resumed.scheduleId).toBeFalsy();
    await finish(resumed);

    for (const output of [
      "PR opened.\n\nFollow-ups for Lead: route a reviewer.",
      "lead should merge it",
    ]) {
      const task = await unscheduled();
      expect(await createWorkerTaskFollowUp({ task, status: "completed", output })).not.toBeNull();
    }

    // A result waiting on a person's approval keeps it, so the Lead tells them.
    for (const output of [
      "Promo video rendered. Awaiting Eze's approval before publishing.",
      "Draft ready for Eze to approve.",
      "Needs human approval before it goes live.",
      "Upload is pending approval.",
      "Waiting on Taras' decision about the pricing copy.",
      // Full and accented names, in both phrasings.
      "Awaiting Ezequiel Cura’s approval",
      "Awaiting José's approval before publishing.",
      "Draft ready for José to approve",
      "Draft ready for Taras Yarema to approve",
      // A negated phrase does not hide a separate genuine wait.
      "No pending approval on the PR. Awaiting Eze's approval for the video.",
      "Published the post; no longer needs human approval. Draft ready for José to approve.",
      // A negation of another verb or an exception still leaves the wait.
      "Do not merge pending approval from Taras.",
      "No blockers except pending approval from Taras.",
      "No action taken pending approval from Taras.",
    ]) {
      const task = await unscheduled();
      const followUp = await createWorkerTaskFollowUp({ task, status: "completed", output });
      expect({ output, followUp: followUp !== null }).toEqual({ output, followUp: true });
    }

    const brief = await createTaskExtended("Open the PR. Lead owns every downstream step.", {
      agentId: workerId,
    });
    await startTask(brief.id);
    await finish((await getTaskById(brief.id)) as AgentTask);
  });
});
