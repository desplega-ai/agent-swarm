import { modify, type SwarmExtension } from "swarm-extension";
import { z } from "zod";

const isRegex = (pattern: string) => {
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
};

export const config = z.object({
  routes: z
    .array(
      z.object({
        match: z.string().min(1).refine(isRegex, "match must be a valid regular expression"),
        agentId: z.string().min(1),
        channelId: z.string().optional(),
      }),
    )
    .default([]),
  channelDefaults: z.record(z.string(), z.string().min(1)).default({}),
});

const manifest = {
  name: "slack-agent-router",
  description: "Routes Slack asks to a chosen agent by keyword or channel instead of the lead",
  version: "1.0.0",
  runtime: "api",
  assets: { hooks: "hooks.ts" },
  config,
} as const;

const extension: SwarmExtension<typeof manifest> = (api) => {
  api.on("pre.slack.route", (event, ctx) => {
    // Unaddressed messages never become tasks; routing them would start one.
    if (!event.botMentioned) return;
    // Root asks only: a thread reply stays with the agent that owns the thread.
    if (event.threadTs) return;
    // An explicit swarm#<agent-id> pin or swarm#all broadcast wins over the table.
    if (/swarm#(?:[a-f0-9-]{36}|all)/i.test(event.text)) return;

    // Slack user mentions (the bot's included) are not part of the ask.
    const text = event.text.replace(/<@[A-Z0-9]+>/g, "").trim();
    const route = ctx.config.routes.find(
      (r) =>
        (!r.channelId || r.channelId === event.channelId) && new RegExp(r.match, "i").test(text),
    );
    const agentId = route?.agentId ?? ctx.config.channelDefaults[event.channelId];
    if (!agentId) return;

    ctx.log.info("Routing Slack message", {
      agentId,
      channelId: event.channelId,
      rule: route ? `match:${route.match}` : "channelDefault",
    });
    return modify({ target: { kind: "agent", agentId } });
  });
};

export default extension;
