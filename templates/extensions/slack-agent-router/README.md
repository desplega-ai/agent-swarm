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

- Only root asks addressed to the bot (a mention, or a DM) are routed. Unaddressed channel chatter never creates a task.
- Thread replies are out of scope: routes and channel defaults both skip them, so the agent that owns the thread keeps every reply, even one that names another agent's keyword.
- An explicit `swarm#<agent-uuid>` pin or a `swarm#all` broadcast skips the table and keeps its built-in meaning.
- An unknown agent id, or an extension identity, falls back to the built-in router. The routed task is pinned to the agent (`routingReason: human_pinned`), and each reroute is logged in the extension runs.
- The message text is not changed: the agent sees `pm: ...` as written.
