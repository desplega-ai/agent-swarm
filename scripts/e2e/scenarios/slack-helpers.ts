import type { SlackMessage } from "@desplega.ai/slack-mock";
import { sql } from "../db";
import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { ScenarioContext } from "../run";
import { retireAgent } from "./core-helpers";

let lastLead: { baseUrl: string; id: string } | undefined;

/**
 * Register the scenario's lead and close the one the last scenario left online: a Slack ask goes
 * to the first live lead by name, so a leftover could take this scenario's asks.
 */
export async function registerLead(ctx: ScenarioContext, name: string): Promise<string> {
  if (lastLead?.baseUrl === ctx.baseUrl) await retireAgent(ctx, lastLead.id);
  const response = await ctx.api("POST", "/api/agents", {
    body: { name, isLead: true },
  });
  expectStatus(response, [201], `register ${name}`);
  const leadId = asRecord(response.json).id;
  expect(typeof leadId === "string", `Registered agent ${name} has no id`);
  lastLead = { baseUrl: ctx.baseUrl, id: leadId };
  return leadId;
}

export async function registerWorker(ctx: ScenarioContext, name: string): Promise<string> {
  const response = await ctx.api("POST", "/api/agents", {
    body: { name, role: "worker", status: "online" },
  });
  expectStatus(response, [201], `register ${name}`);
  const workerId = asRecord(response.json).id;
  expect(typeof workerId === "string", `Registered agent ${name} has no id`);
  return workerId;
}

/**
 * Flips the delegated-delivery flags on for the rest of this run (plan
 * section 3.4): `SLACK_RENDER_V2` + `SLACK_RENDER_V2_DELEGATION` via the
 * config API, the same path an operator uses from the dashboard, and a short
 * settle window so a closure's deferred conclusion lands well inside a
 * scenario's poll timeouts. Global config, not per-scenario — call this only
 * from scenarios that run last, after any legacy-renderer coverage.
 */
export async function enableSlackDelegation(ctx: ScenarioContext): Promise<void> {
  for (const [key, value] of [
    ["SLACK_RENDER_V2", "true"],
    ["SLACK_RENDER_V2_DELEGATION", "true"],
    ["SLACK_CONCLUSION_SETTLE_SEC", "2"],
  ] as const) {
    expectStatus(
      await ctx.api("PUT", "/api/config", {
        body: { scope: "global", scopeId: null, key, value, isSecret: false },
      }),
      [200],
      `enable ${key} for delegation e2e`,
    );
  }
  // The config auto-reload that flips process.env is debounced ~250ms;
  // confirm the watcher actually saw it (recorded as delegation_activated_at)
  // before any scenario creates the tasks that depend on it.
  const activated = await pollUntil(() => {
    const row = ctx.db.get<{ delegation_activated_at: string | null }>(
      sql`SELECT delegation_activated_at FROM slack_render_v2_state WHERE id = 1`,
    );
    return row?.delegation_activated_at != null;
  }, 15_000);
  expect(activated, "Slack render v2 delegation never activated within 15 seconds");
}

/**
 * Flips SLACK_RENDER_V2 on but leaves SLACK_RENDER_V2_DELEGATION untouched —
 * the actual production state Taras confirmed on 2026-09-09 ("SLACK_RENDER_V2_DELEGATION
 * is not set, the render v2 yes"). Confirms delegation is really off, not just
 * "we didn't call enableSlackDelegation": reads slack_render_v2_state back
 * (activated_at must be set, delegation_activated_at must still be null) and
 * confirms the config API doesn't carry SLACK_RENDER_V2_DELEGATION=true either.
 * Must run before enableSlackDelegation, which flips delegation on globally
 * for the rest of the process — after that this scenario's premise is
 * unreachable (see run.ts's ordering comment on the slackDelegation* block).
 */
export async function enableSlackRenderV2Only(ctx: ScenarioContext): Promise<void> {
  const configResponse = await ctx.api("GET", "/api/config?scope=global");
  expectStatus(configResponse, [200], "list global config while confirming delegation is off");
  const configs = asRecord(configResponse.json).configs;
  expect(Array.isArray(configs), "Config list has no configs array");
  if (
    !configs
      .map(asRecord)
      .some((config) => config.key === "SLACK_RENDER_V2" && config.value === "true")
  ) {
    expectStatus(
      await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          scopeId: null,
          key: "SLACK_RENDER_V2",
          value: "true",
          isSecret: false,
        },
      }),
      [200],
      "enable SLACK_RENDER_V2 for flag-off-delegation e2e",
    );
    // Restart consumes the saved config without leaving a debounced reload pending.
    await ctx.restartSut();
  }
  await ctx.slack.waitForConnection(60_000);
  const activated = await pollUntil(() => {
    const row = ctx.db.get<{ activated_at: string | null }>(
      sql`SELECT activated_at FROM slack_render_v2_state WHERE id = 1`,
    );
    return row?.activated_at != null;
  }, 15_000);
  expect(activated, "Slack render v2 never activated within 15 seconds");

  const state = ctx.db.get<{ delegation_activated_at: string | null }>(
    sql`SELECT delegation_activated_at FROM slack_render_v2_state WHERE id = 1`,
  );
  expect(
    state?.delegation_activated_at == null,
    "SLACK_RENDER_V2_DELEGATION is already activated — this scenario must run before any flag-on delegation scenario",
  );

  expect(
    !configs
      .map(asRecord)
      .some((config) => config.key === "SLACK_RENDER_V2_DELEGATION" && config.value === "true"),
    "SLACK_RENDER_V2_DELEGATION is set to true in global config",
  );
}

/**
 * A non-lead agent finishing a task auto-spawns a "worker task follow-up"
 * review task for the lead (`createWorkerTaskFollowUp` in
 * `src/tasks/worker-follow-up.ts`) — unrelated to Slack delegation, it fires
 * for any worker completion. That follow-up inherits the child's Slack
 * thread and is itself a member of the ask's closure (`buildAskClosure` only
 * excludes `source === "slack"` members), so it must also go terminal before
 * the ask's conclusion can settle. Call this after finishing a delegated
 * child so the closure isn't left open forever.
 */
export async function settleWorkerFollowUp(
  ctx: ScenarioContext,
  leadId: string,
  childTaskId: string,
): Promise<void> {
  const followUpId = await findWorkerFollowUp(ctx, leadId, childTaskId);
  await claim(ctx, leadId, followUpId);
  await finish(ctx, leadId, followUpId, {
    status: "completed",
    output: "Reviewed the delegated result — looks good.",
  });
}

/** The id of the Lead's worker-completion follow-up for `childTaskId`. */
export async function findWorkerFollowUp(
  ctx: ScenarioContext,
  leadId: string,
  childTaskId: string,
): Promise<string> {
  let followUpId: string | undefined;
  const found = await pollUntil(async () => {
    const response = await ctx.api("GET", `/api/tasks?agentId=${leadId}&fields=full&limit=50`);
    expectStatus(response, [200], `list lead tasks while resolving follow-up for ${childTaskId}`);
    const tasks = asRecord(response.json).tasks;
    expect(Array.isArray(tasks), `Task list for lead ${leadId} has no tasks array`);
    const match = tasks
      .map(asRecord)
      .find((row) => row.parentTaskId === childTaskId && row.taskType === "follow-up");
    if (match) followUpId = String(match.id);
    return followUpId !== undefined;
  }, 15_000);
  expect(
    found && followUpId,
    `No worker-completion follow-up for child ${childTaskId} within 15 seconds`,
  );
  return followUpId as string;
}

/** Creates a delegated child task under `parentTaskId`, inheriting the parent's Slack thread. */
export async function createChildTask(
  ctx: ScenarioContext,
  parentTaskId: string,
  workerId: string,
  task: string,
): Promise<string> {
  const response = await ctx.api("POST", "/api/tasks", {
    body: { task, routingReason: "human_pinned", agentId: workerId, parentTaskId, source: "api" },
  });
  expectStatus(response, [201], `create delegated child under ${parentTaskId}`);
  const childId = asRecord(response.json).id;
  expect(typeof childId === "string", `Delegated child under ${parentTaskId} has no id`);
  return String(childId);
}

export async function ask(
  ctx: ScenarioContext,
  text: string,
  threadTs?: string,
): Promise<SlackMessage> {
  return ctx.slack.postMessage({
    channel: "general",
    user: "alice",
    text: `<@${ctx.slack.bot.userId}> ${text}`,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  });
}

export async function waitForReaction(
  ctx: ScenarioContext,
  ts: string,
  name: string,
  timeoutMs = 30_000,
  channel = "general",
): Promise<void> {
  const found = await pollUntil(
    () =>
      ctx.slack
        .messages(channel)
        .find((message) => message.ts === ts)
        ?.reactions?.some((reaction) => reaction.name === name) === true,
    timeoutMs,
  );
  expect(found, `Message ${ts} in ${channel} never got a ${name} reaction within ${timeoutMs}ms`);
}

export async function waitForReactionAbsence(
  ctx: ScenarioContext,
  ts: string,
  name: string,
  timeoutMs = 30_000,
): Promise<void> {
  const gone = await pollUntil(() => {
    const message = ctx.slack.messages("general").find((candidate) => candidate.ts === ts);
    expect(
      message !== undefined,
      `Message ${ts} not found in general while waiting for the ${name} reaction to clear`,
    );
    return message.reactions?.some((reaction) => reaction.name === name) !== true;
  }, timeoutMs);
  expect(gone, `Message ${ts} in general still had a ${name} reaction after ${timeoutMs}ms`);
}

export async function waitForEyes(ctx: ScenarioContext, ts: string): Promise<void> {
  const reaction = await ctx.slack
    .waitForApiCall("reactions.add", {
      timeoutMs: 30_000,
      where: (call) => call.args.name === "eyes" && call.args.timestamp === ts,
    })
    .catch((error) => {
      throw new Error(
        `eyes reaction on general ts ${ts}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  expect(
    reaction.ok === true,
    `reactions.add in general on ts ${ts} failed: ${reaction.error ?? "no error reported"}`,
  );
}

export async function waitForBotReply(
  ctx: ScenarioContext,
  threadTs: string,
): Promise<SlackMessage> {
  try {
    return await ctx.slack.waitForMessage(
      { channel: "general", thread_ts: threadTs, from: "bot" },
      { timeoutMs: 30_000 },
    );
  } catch (error) {
    throw new Error(
      `bot reply in C0GENERAL0 thread ${threadTs}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * How long an absence assertion watches a Slack thread: 3 watcher ticks, at least 10 s.
 * 30 s at the API's 10 s default tick, 10 s (10 passes) at the runner's 1 s tick, so a
 * `--sut-env SLACK_TASK_WATCHER_INTERVAL_MS=...` override keeps the window honest.
 */
export function slackAbsenceWindowMs(ctx: ScenarioContext): number {
  const tick = Number(ctx.sutEnv.SLACK_TASK_WATCHER_INTERVAL_MS);
  return Math.max(10_000, 3 * (Number.isInteger(tick) && tick > 0 ? tick : 10_000));
}

/**
 * Lets absence windows overlap: `during` starts a check and the scenario goes on, `settled` awaits
 * them all. Each window keeps its full length. Call `settled` before a step that changes what the
 * open checks watch: a mode, a restart, an injected failure.
 */
export function overlappingChecks() {
  const checks: Promise<void>[] = [];
  return {
    during(check: Promise<void>): void {
      // Reported by `settled`; a step that fails first must not leave an unhandled rejection.
      check.catch(() => {});
      checks.push(check);
    },
    async settled(): Promise<void> {
      await Promise.all(checks.splice(0));
    },
  };
}

/**
 * Asserts a message matching `needle` never lands in the thread within
 * `timeoutMs`. The default window spans several watcher ticks
 * (`slackAbsenceWindowMs`), so absence is a real assertion bounded by the
 * watcher's own cadence, not a race that just happens to return before the
 * card would have appeared.
 */
export async function waitForOutcomeAbsence(
  ctx: ScenarioContext,
  threadTs: string,
  needle: string,
  timeoutMs = slackAbsenceWindowMs(ctx),
): Promise<void> {
  const appeared = await pollUntil(
    () =>
      ctx.slack
        .messages("general")
        .some(
          (message) =>
            message.channel === "C0GENERAL0" &&
            message.thread_ts === threadTs &&
            JSON.stringify(message).includes(needle),
        ),
    timeoutMs,
  );
  expect(
    !appeared,
    `Expected "${needle}" to never land in C0GENERAL0 thread ${threadTs}, but it did within ${timeoutMs}ms`,
  );
}

export async function findSlackTask(
  ctx: ScenarioContext,
  triggerTs: string,
): Promise<Record<string, unknown>> {
  let task: Record<string, unknown> | undefined;
  const found = await pollUntil(async () => {
    const response = await ctx.api("GET", "/api/tasks?source=slack&fields=full&limit=50");
    expectStatus(response, [200], `list slack tasks for general ts ${triggerTs}`);
    const tasks = asRecord(response.json).tasks;
    expect(Array.isArray(tasks), `Task list for general ts ${triggerTs} has no tasks array`);
    const records = tasks.map(asRecord);
    task =
      records.find((row) => row.slackTriggerMessageTs === triggerTs) ??
      records.find((row) => row.slackThreadTs === triggerTs);
    return task !== undefined;
  }, 30_000);
  expect(found && task, `No Slack task for general ts ${triggerTs} within 30 seconds`);
  return task;
}

export async function claim(ctx: ScenarioContext, leadId: string, taskId: string): Promise<void> {
  expectStatus(
    await ctx.api("GET", "/api/poll", { agentId: leadId }),
    [200],
    `agent ${leadId} claims Slack task ${taskId}`,
  );
  const claimed = await pollUntil(async () => {
    const response = await ctx.api("GET", `/api/tasks/${taskId}`);
    expectStatus(response, [200], `read claimed Slack task ${taskId}`);
    return asRecord(response.json).status === "in_progress";
  }, 15_000);
  expect(claimed, `Slack task ${taskId} did not reach in_progress within 15 seconds`);
}

export async function finish(
  ctx: ScenarioContext,
  leadId: string,
  taskId: string,
  body: {
    status: "completed" | "failed";
    output?: string;
    failureReason?: string;
    force?: boolean;
  },
): Promise<void> {
  expectStatus(
    await ctx.api("POST", `/api/tasks/${taskId}/finish`, { agentId: leadId, body }),
    [200],
    `finish Slack task ${taskId}`,
  );
}

export async function waitForOutcome(
  ctx: ScenarioContext,
  threadTs: string,
  needle: string,
): Promise<SlackMessage> {
  try {
    return await ctx.slack.waitForMessage(
      (message) =>
        message.channel === "C0GENERAL0" &&
        message.thread_ts === threadTs &&
        JSON.stringify(message).includes(needle),
      { timeoutMs: 30_000 },
    );
  } catch (error) {
    throw new Error(
      `task outcome in C0GENERAL0 thread ${threadTs}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * A deferral shows no wake-up time anywhere in the thread: the time is a
 * ceiling, not an estimate. `timeZone` is the zone a card would have used.
 */
export function expectNoChannelWakeTime(
  ctx: ScenarioContext,
  threadTs: string,
  label: string,
  deferredUntil: string,
  timeZone = "UTC",
): void {
  const visible = JSON.stringify(
    ctx.slack
      .messages("general")
      .filter((message) => message.ts === threadTs || message.thread_ts === threadTs)
      .map((message) => [message.text, message.blocks]),
  );
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(deferredUntil));
  for (const [what, pattern] of [
    ["an `at the latest` ceiling", /at the latest/],
    ["a stored-card wake-up day", /\b(?:today|tomorrow|on \d{2}-\d{2}) at\b/],
    ["a check-back line", /Checking back/],
    ["a resumes-by line", /resumes by/],
    ["the wake-up time", new RegExp(`\\b${clock}\\b`)],
  ] as const) {
    const match = visible.match(pattern);
    expect(!match, `${label} Slack thread showed ${what}: ${JSON.stringify(match?.[0])}`);
  }
}

/**
 * Optional pause between steps, so a live recording of the mock's web UI
 * shows each card state long enough to read. Zero in CI.
 */
const slackPaceMs = Number(process.env.E2E_SLACK_PACE_MS ?? 0);

/** When paced, `step` is printed as `E2E_SLACK_STEP <step>` for a recorder to sync on. */
export function slackPace(step?: string): Promise<void> {
  if (slackPaceMs <= 0) return Promise.resolve();
  if (step) console.log(`E2E_SLACK_STEP ${step}`);
  return Bun.sleep(slackPaceMs);
}

/**
 * When paced, print a live-view URL of the mock (`E2E_SLACK_UI <url>`) and
 * pause, so a recorder can open it before the next step. A no-op in CI.
 */
export async function announceLiveView(ctx: ScenarioContext, path: string): Promise<void> {
  if (slackPaceMs <= 0) return;
  console.log(`E2E_SLACK_UI ${ctx.slack.baseUrl.replace(/\/$/, "")}${path}`);
  await slackPace();
}

/**
 * The transport-neutral mention round trip on the built-in Slack: mention, eyes reaction,
 * threaded bot reply, one pending `source: slack` task with its thread key and channel
 * label, then claim and finish for the outcome message and the check reaction. It drives
 * `ctx.slack`, so a caller on another transport passes `{ ...ctx, slack: otherMock }`
 * after its own connection checks.
 */
export async function runSlackMentionFlow(
  ctx: ScenarioContext,
  leadName: string,
  options: { pinLead?: boolean } = {},
): Promise<void> {
  const leadId = await registerLead(ctx, leadName);
  // `swarm#<id>` pins the task to this lead: a scenario that runs late in the suite meets
  // older leads, some busy, and routing may hand the task to one of them.
  const message = await ask(
    ctx,
    `${options.pinLead ? `swarm#${leadId} ` : ""}say hello from the E2E worker`,
  );
  ctx.markThread("mention", "C0GENERAL0", message.ts);
  await waitForEyes(ctx, message.ts);

  const reply = await waitForBotReply(ctx, message.ts);
  expect(
    reply.thread_ts === message.ts,
    `Bot replied in general on thread ${String(reply.thread_ts)}, expected ${message.ts}`,
  );

  const task = await findSlackTask(ctx, message.ts);
  const taskId = String(task.id);
  expect(task.status === "pending", `Slack task ${taskId} is ${String(task.status)}, not pending`);

  const row = ctx.db.get<{ source: string; key: string }>(
    sql`SELECT source, "key" FROM agent_tasks WHERE id = ${taskId}`,
  );
  expect(
    row?.source === "slack",
    `agent_tasks row for ${taskId} has source ${row?.source ?? "<missing row>"}`,
  );
  expect(
    row?.key === `shared/slack/${"C0GENERAL0".toLowerCase()}/thread:${message.ts}/`,
    `agent_tasks row for ${taskId} has key ${row?.key ?? "<missing row>"}`,
  );

  expect(
    await pollUntil(async () => {
      const response = await ctx.api("GET", "/api/session-tree");
      const tree = response.json as { labels?: Record<string, string> };
      return response.status === 200 && tree.labels?.["shared/slack/c0general0/"] === "#general";
    }, 10_000),
    "Session tree did not return the mock channel label",
  );

  await claim(ctx, leadId, taskId);
  const output = "Hello from the E2E worker.";
  await finish(ctx, leadId, taskId, { status: "completed", output });

  const outcome = await waitForOutcome(ctx, message.ts, output);
  expect(
    outcome.bot_id === ctx.slack.bot.botId,
    `Outcome message came from ${String(outcome.bot_id)}, expected the bot`,
  );
  await waitForReaction(ctx, message.ts, "white_check_mark");
}
