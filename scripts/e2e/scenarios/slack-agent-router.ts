import { asRecord, asRecords, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { findSlackTask, registerLead, registerWorker, slackAbsenceWindowMs } from "./slack-helpers";

const GENERAL = "C0GENERAL0";

/**
 * The handler takes 10 asks per user per minute. The shared alice and bob already spent
 * theirs in earlier scenarios of the same shard, so each pass and the chatter get their own mock sender.
 */
function askers(ctx: ScenarioContext) {
  return {
    router: ctx.slack.addUser({ name: "router-asker" }).id,
    control: ctx.slack.addUser({ name: "router-control" }).id,
    chatter: ctx.slack.addUser({ name: "router-chatter" }).id,
  };
}

function askAs(ctx: ScenarioContext, user: string, text: string, threadTs?: string) {
  return ctx.slack.postMessage({
    channel: "general",
    user,
    text: `<@${ctx.slack.bot.userId}> ${text} ${ctx.nonce}`,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  });
}

async function routedAgent(
  ctx: ScenarioContext,
  text: string,
  user: string,
  threadTs?: string,
): Promise<string> {
  const message = await askAs(ctx, user, text, threadTs);
  return String((await findSlackTask(ctx, message.ts)).agentId);
}

async function slackTasksFor(ctx: ScenarioContext, triggerTs: string) {
  const response = await ctx.api("GET", "/api/tasks?source=slack&fields=full&limit=100");
  expectStatus(response, [200], `list Slack tasks for general ts ${triggerTs}`);
  return asRecords(response.json, "tasks").filter((t) => t.slackTriggerMessageTs === triggerTs);
}

/** swarm#all reaches both workers (not only the channel default); cancels the broadcast tasks. */
async function broadcastReaches(
  ctx: ScenarioContext,
  agentIds: string[],
  user: string,
): Promise<boolean> {
  const message = await askAs(ctx, user, "swarm#all status check");
  let ids: string[] = [];
  let taskIds: string[] = [];
  const reached = await pollUntil(async () => {
    const tasks = await slackTasksFor(ctx, message.ts);
    ids = tasks.map((t) => String(t.agentId));
    taskIds = tasks.map((t) => String(t.id));
    return agentIds.every((id) => ids.includes(id));
  }, 30_000);
  for (const id of taskIds) {
    await ctx.api("POST", `/api/tasks/${id}/cancel`, { body: { reason: "e2e cleanup" } });
  }
  return reached;
}

export const slackAgentRouter: Scenario = {
  name: "slack-agent-router",
  order: 175.5,
  async run(ctx) {
    let extensionId: string | undefined;
    try {
      await registerLead(ctx, `e2e-router-lead-${ctx.nonce}`);
      const pmId = await registerWorker(ctx, `e2e-router-pm-${ctx.nonce}`);
      const opsId = await registerWorker(ctx, `e2e-router-ops-${ctx.nonce}`);
      const asker = askers(ctx);
      const routes = [{ match: "^(@pm\\b|pm:)|project manager", agentId: pmId }];

      const installed = await ctx.api("POST", "/api/extensions/install", {
        body: {
          template: "slack-agent-router",
          config: { routes: [{ match: "(", agentId: pmId }] },
        },
      });
      expectStatus(installed, [200], "install slack-agent-router");
      const id = asRecord(asRecord(installed.json).extension).id;
      expect(typeof id === "string", "Installed slack-agent-router has no id");
      extensionId = id;
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/enable`),
        [400],
        "enable slack-agent-router with an invalid regex",
      );
      const configured = await ctx.api("PATCH", `/api/extensions/${id}`, {
        body: { config: { routes, channelDefaults: { C0OTHER000: opsId } } },
      });
      expectStatus(configured, [200], "configure slack-agent-router");
      expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable router");

      expect(
        (await routedAgent(ctx, "pm: plan the sprint", asker.router)) === pmId,
        "pm: prefix not routed",
      );
      expect(
        (await routedAgent(ctx, "ask the Project Manager about scope", asker.router)) === pmId,
        "Project Manager keyword not routed",
      );
      const passthrough = await routedAgent(ctx, "summarize the week", asker.router);
      expect(
        passthrough !== pmId && passthrough !== opsId,
        `Unmatched ask was rerouted to ${passthrough}`,
      );

      const apiTask = await ctx.api("POST", "/api/tasks", {
        body: { task: `pm: not from Slack ${ctx.nonce}`, source: "api" },
      });
      expectStatus(apiTask, [201], "create non-Slack task");
      expect(asRecord(apiTask.json).agentId !== pmId, "A non-Slack task was routed");

      expectStatus(await ctx.api("POST", `/api/extensions/${id}/disable`), [200], "disable router");
      const patched = await ctx.api("PATCH", `/api/extensions/${id}`, {
        body: { config: { routes, channelDefaults: { [GENERAL]: opsId } } },
      });
      expectStatus(patched, [200], "map general to the ops agent");
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/enable`),
        [200],
        "re-enable router",
      );

      // Unaddressed chatter in a mapped channel creates no task.
      const chatter = await ctx.slack.postMessage({
        channel: "general",
        user: asker.chatter,
        text: `pm: just chatting with the team ${ctx.nonce}`,
      });
      const ownedRoot = await askAs(ctx, asker.router, "summarize the week again");
      expect(
        String((await findSlackTask(ctx, ownedRoot.ts)).agentId) === opsId,
        "Channel default not applied",
      );
      const leaked = await pollUntil(
        async () => (await slackTasksFor(ctx, chatter.ts)).length > 0,
        slackAbsenceWindowMs(ctx),
      );
      expect(!leaked, "Unmentioned chatter in a mapped channel created a task");
      expect(
        (await routedAgent(ctx, "pm: route still wins", asker.router)) === pmId,
        "Route lost to default",
      );

      // Explicit pins and broadcasts beat the table; thread replies stay with the thread owner.
      // Each check runs with the router on, then again off as the control.
      for (const [state, user] of [
        ["enabled", asker.router],
        ["disabled", asker.control],
      ] as const) {
        expect(
          (await routedAgent(ctx, `swarm#${pmId} pin wins (${state})`, user)) === pmId,
          `swarm#<pm> pin did not reach the pinned agent with the router ${state}`,
        );
        expect(
          await broadcastReaches(ctx, [pmId, opsId], user),
          `swarm#all did not reach every worker with the router ${state}`,
        );
        expect(
          (await routedAgent(
            ctx,
            `Did the Project Manager reply? (${state})`,
            user,
            ownedRoot.ts,
          )) === opsId,
          `A thread reply left the thread owner with the router ${state}`,
        );
        if (state === "enabled") {
          expectStatus(
            await ctx.api("POST", `/api/extensions/${id}/disable`),
            [200],
            "disable router for the control",
          );
        }
      }
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
    }
  },
};
