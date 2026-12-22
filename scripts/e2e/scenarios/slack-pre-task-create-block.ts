import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  ask,
  claim,
  findSlackTask,
  finish,
  registerLead,
  waitForBotReply,
  waitForEyes,
  waitForReaction,
} from "./slack-helpers";
import { setGlobalConfig } from "./workflow-helpers";

async function setAdditiveSlack(ctx: ScenarioContext, enabled: boolean): Promise<void> {
  const priorConnections = ctx.slack.apiCalls("apps.connections.open").length;
  const response = await ctx.api("PUT", "/api/config", {
    body: {
      scope: "global",
      scopeId: null,
      key: "ADDITIVE_SLACK",
      value: String(enabled),
      isSecret: false,
    },
  });
  expectStatus(response, [200], `set ADDITIVE_SLACK=${enabled}`);
  const reconnected = await pollUntil(
    () => ctx.slack.apiCalls("apps.connections.open").length > priorConnections,
    15_000,
  );
  expect(reconnected, "Slack did not reconnect after updating ADDITIVE_SLACK");
}

async function installBlockingTemplate(ctx: ScenarioContext): Promise<string> {
  const installed = await ctx.api("POST", "/api/extensions/install", {
    body: { template: "require-ticket-ref", config: { origins: ["slack"] } },
  });
  expectStatus(installed, [200], "install require-ticket-ref for Slack flush block");
  const id = asRecord(asRecord(installed.json).extension).id;
  expect(typeof id === "string", "Installed blocking extension has no id");
  const enabled = await ctx.api("POST", `/api/extensions/${id}/enable`);
  expectStatus(enabled, [200], "enable blocking extension");
  return id;
}

async function cleanupExtension(ctx: ScenarioContext, id: string): Promise<void> {
  const disabled = await ctx.api("POST", `/api/extensions/${id}/disable`);
  expectStatus(disabled, [200], "disable blocking extension");
  const removed = await ctx.api("DELETE", `/api/extensions/${id}`);
  expectStatus(removed, [200], "remove blocking extension");
}

export const slackPreTaskCreateBlock: Scenario = {
  name: "slack-pre-task-create-block",
  order: 175,
  async run(ctx) {
    let extensionId: string | undefined;
    const cleanups: Array<() => Promise<void>> = [];
    let restoreAdditiveSlack = false;
    try {
      const leadId = await registerLead(ctx, `e2e-blocked-flush-lead-${ctx.nonce}`);
      const root = await ask(ctx, `start a thread for block test ${ctx.nonce}`);
      await waitForBotReply(ctx, root.ts);
      const rootTask = await findSlackTask(ctx, root.ts);
      const rootTaskId = String(rootTask.id);
      await claim(ctx, leadId, rootTaskId);

      extensionId = await installBlockingTemplate(ctx);
      cleanups.push(
        await setGlobalConfig(ctx, "OPENAI_DECISIONS_API_KEY", "e2e-decisions-key", true),
      );
      cleanups.push(
        await setGlobalConfig(ctx, "OPENAI_DECISIONS_BASE_URL", `${ctx.llm.origin}/gateway/v1/`),
      );
      restoreAdditiveSlack = true;
      await setAdditiveSlack(ctx, true);
      const existingThreadMessageTimestamps = new Set(
        ctx.slack
          .messages("general")
          .filter((message) => message.thread_ts === root.ts)
          .map((message) => message.ts),
      );
      const followUp = await ctx.slack.postMessage({
        channel: "general",
        user: "alice",
        thread_ts: root.ts,
        text: "please add this follow-up",
      });

      await waitForEyes(ctx, followUp.ts);
      // The block shows the shared skip reaction (SLACK_REACTION_SKIPPED, default mute).
      await waitForReaction(ctx, followUp.ts, "mute");

      const tasksResponse = await ctx.api("GET", "/api/tasks?source=slack&fields=full&limit=100");
      expectStatus(tasksResponse, [200], "list Slack tasks after blocked buffer flush");
      const tasks = asRecord(tasksResponse.json).tasks;
      expect(Array.isArray(tasks), "Slack task list has no tasks array");
      expect(
        !tasks.map(asRecord).some((task) => task.slackTriggerMessageTs === followUp.ts),
        "A task was created even though pre.task.create blocked the buffered follow-up",
      );

      const threadMessages = ctx.slack
        .messages("general")
        .filter((message) => message.thread_ts === root.ts);
      expect(
        threadMessages.every(
          (message) =>
            message.ts === followUp.ts || existingThreadMessageTimestamps.has(message.ts),
        ),
        "A feedback or tree message was posted for a blocked task",
      );
      await cleanupExtension(ctx, extensionId);
      extensionId = undefined;
      const gate = await ctx.api("POST", "/api/extensions/install", {
        body: { template: "slack-reply-gate", config: { provider: "openai", mode: "enforce" } },
      });
      expectStatus(gate, [200], "install the Slack reply gate");
      extensionId = String(asRecord(asRecord(gate.json).extension).id);
      // It runs as the extension itself. Its content is the catalog entry of this image, so the
      // install grants what its code uses (install is consent), with no admin step.
      expect(
        JSON.stringify(asRecord(gate.json).autoGranted) ===
          JSON.stringify(["kv-namespace:ext:slack-reply-gate", "system-one-decide"]),
        `the catalog install was not granted what its code uses: ${JSON.stringify(gate.json)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable reply gate",
      );
      const reply = await ctx.slack.postMessage({
        channel: "general",
        user: "alice",
        thread_ts: root.ts,
        text: `lol nice ${ctx.nonce}`,
      });
      await waitForReaction(ctx, reply.ts, "mute");
      expect(
        ctx.llm
          .requestsTo("/gateway/v1/decisions")
          .some((request) => JSON.stringify(request.body).includes(`lol nice ${ctx.nonce}`)),
        "reply gate classified the buffered message at the gateway",
      );

      // The same "not for Lead" verdict drops a channel message and never a 1:1 DM message.
      const verdict = "answer:not_addressed_to_lead";
      const expectDecision = (text: string, kind: string) =>
        expect(
          ctx.llm.requestsTo("/gateway/v1/decisions").some((request) => {
            const body = JSON.stringify(request.body);
            return body.includes(text) && body.includes(kind);
          }),
          `The gate sent no decision for "${text}" as "${kind}"`,
        );
      const aside = `Ana can you book it? ${verdict} ${ctx.nonce}`;
      const channelAside = await ctx.slack.postMessage({
        channel: "general",
        user: "alice",
        thread_ts: root.ts,
        text: aside,
      });
      await waitForReaction(ctx, channelAside.ts, "mute");
      expectDecision(aside, "channel or group DM");

      await finish(ctx, leadId, rootTaskId, { status: "completed", output: "Channel part done." });
      const dm = await ctx.slack.startAssistantThread({ user: "alice" });
      const postDm = (text: string) =>
        ctx.slack.postMessage({
          channel: dm.channel,
          user: "alice",
          thread_ts: dm.thread_ts,
          text,
        });
      const dmRoot = await postDm(`start a DM for the gate ${ctx.nonce}`);
      const dmRootTask = await findSlackTask(ctx, dmRoot.ts);
      // Claimed, so the next messages become follow-up tasks instead of joining this one.
      await claim(ctx, String(dmRootTask.agentId), String(dmRootTask.id));
      const dmReaction = await postDm(`lol dm ${ctx.nonce}`);
      await waitForReaction(ctx, dmReaction.ts, "mute", 30_000, dm.channel);
      const question = `what is that? ${verdict} dm ${ctx.nonce}`;
      const dmAsk = await postDm(question);
      const dmAskTask = await findSlackTask(ctx, dmAsk.ts);
      expectDecision(question, "1:1 direct message");
      for (const task of [dmAskTask, dmRootTask]) {
        expectStatus(
          await ctx.api("POST", `/api/tasks/${String(task.id)}/cancel`, {
            body: { reason: "Reply gate DM check done" },
          }),
          [200],
          "cancel the DM task",
        );
      }
    } finally {
      try {
        if (restoreAdditiveSlack) await setAdditiveSlack(ctx, false);
      } finally {
        if (extensionId) await cleanupExtension(ctx, extensionId);
        for (const cleanup of cleanups.reverse()) await cleanup();
      }
    }
  },
};
