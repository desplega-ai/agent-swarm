# slack-agent-router

Sends a Slack ask straight to a chosen agent, instead of the lead, when the message matches a route or comes from a mapped channel. Anything else keeps the built-in routing.

The entrypoint is always the Slack app: people still mention the bot. The extension only changes which agent the new task is created for, through the `pre.slack.route` hook.

Config:

```json
{
  "routes": [
    { "match": "^(@pm\\b|pm:)|project manager", "agentId": "<project-manager-agent-id>" },
    { "match": "\\bdeploy\\b", "agentId": "<ops-agent-id>", "channelId": "C0123OPS" }
  ],
  "channelDefaults": { "C0456PRODUCT": "<project-manager-agent-id>" }
}
```

- `routes`: checked in order, first match wins. `match` is a case-insensitive regular expression, so a plain keyword works. It runs on the message text with Slack mentions (the bot's included) removed. `channelId` limits a route to one channel.
- `channelDefaults`: Slack channel id to agent id, used when no route matches.

Rules:

- Only messages addressed to the bot (a mention, or a DM) are routed.
- A channel default applies to new asks only. A reply in a thread keeps the built-in follow-up routing, so the agent already working the thread keeps it. Routes apply in threads too, since a keyword is an explicit choice.
- An unknown agent id, or an extension identity, falls back to the built-in router. The routed task is pinned to the agent (`routingReason: human_pinned`), and each reroute is logged in the extension runs.
- The message text is not changed: the agent sees `pm: ...` as written.

The built-in `swarm#<agent-uuid>` syntax in a message still pins one ask to an agent without this extension.
