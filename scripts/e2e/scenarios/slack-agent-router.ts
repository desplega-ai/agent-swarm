import { asRecord, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { ask, findSlackTask, registerLead, registerWorker } from "./slack-helpers";

const GENERAL = "C0GENERAL0";

async function routedAgent(ctx: ScenarioContext, text: string): Promise<string> {
  const message = await ask(ctx, `${text} ${ctx.nonce}`);
  return String((await findSlackTask(ctx, message.ts)).agentId);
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

      expect((await routedAgent(ctx, "pm: plan the sprint")) === pmId, "pm: prefix not routed");
      expect(
        (await routedAgent(ctx, "ask the Project Manager about scope")) === pmId,
        "Project Manager keyword not routed",
      );
      const passthrough = await routedAgent(ctx, "summarize the week");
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

      expect(
        (await routedAgent(ctx, "summarize the week again")) === opsId,
        "Channel default not applied",
      );
      expect((await routedAgent(ctx, "pm: route still wins")) === pmId, "Route lost to default");
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
    }
  },
};
