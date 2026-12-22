export type HookDecisionTone = "block" | "modify" | "allow" | "observe";

export interface HookExample {
  /** What the hook does on this event, in plain words. */
  description: string;
  /** An event that the hook gets, as JSON. */
  exampleInput: string;
  /** What the hook answers to it. */
  exampleDecision: string;
  decisionLabel: string;
  decisionTone: HookDecisionTone;
}

/** Written examples of the hooks of the built-in extensions, by `<extension>:<event>`. */
const HOOK_EXAMPLES: Record<string, HookExample> = {
  "comms-adherence-gate:pre.tool.call": {
    description:
      "Scores outgoing Slack replies and completed Slack task outputs against the requester's comms preferences and a plain-language rubric. Blocks up to the per-task limit in enforce mode.",
    exampleInput: `{
  "tool": "slack-reply",
  "args": {
    "taskId": "8f3a1c2d-9b41-4c22-a70e-1234567890ab",
    "message": "p50 delta +120ms vs baseline (n=37); error rate 2.1% -> 0.4%."
  },
  "requestInfo": {
    "agentId": "lead",
    "callOrigin": "mcp"
  }
}`,
    exampleDecision: `{
  "action": "block",
  "reason": "Comms gate: this message is not in plain words for Alex.\\nplain (0.14 vs 0.25): a reader outside the swarm cannot follow it on first read."
}`,
    decisionLabel: "Blocked",
    decisionTone: "block",
  },

  "deploy-awareness:pre.task.create": {
    description:
      "Checks whether the configured Dokploy compose has an active deployment and appends a one-line checkpoint reminder to new task descriptions.",
    exampleInput: `{
  "origin": "slack",
  "description": "Check why the checkout page is slow",
  "options": {
    "source": "slack",
    "slackChannelId": "C0123456789"
  }
}`,
    exampleDecision: `{
  "action": "modify",
  "data": {
    "description": "Check why the checkout page is slow\\n\\nNote: a prod deploy started at 14:20 UTC is in progress; your worker may restart in the next few minutes. Checkpoint with store-progress before long steps."
  }
}`,
    decisionLabel: "Modified",
    decisionTone: "modify",
  },

  "github-sender-allowlist:pre.task.create": {
    description:
      "Blocks incoming GitHub webhook tasks unless the sender is listed on the internal, external, or reviewBots allowlists for that task type.",
    exampleInput: `{
  "origin": "webhook",
  "description": "Issue comment on org/repo#412",
  "options": {
    "source": "github",
    "taskType": "github-comment",
    "vcsAuthor": "unknown-user",
    "vcsUrl": "https://github.com/org/repo/issues/412"
  }
}`,
    exampleDecision: `{
  "action": "block",
  "reason": "GitHub sender \\"unknown-user\\" is blocked: sender is not on the internal, external, or reviewBots allowlist."
}`,
    decisionLabel: "Blocked",
    decisionTone: "block",
  },

  "notify-on-complete:post.task.completed": {
    description:
      "Posts a clipped completion summary with the task title and short ID to the configured Slack channel, then increments the completed notification counter.",
    exampleInput: `{
  "task": {
    "id": "4e91c0ab-7c1d-4d91-9b0a-22a1d880f104",
    "title": "Run nightly dependency audit"
  },
  "output": "Checked 42 dependencies. No high or critical advisories found."
}`,
    exampleDecision: `// Returns nothing (observe only)
// Side effect: posts summary to Slack channel C0123456789
// Side effect: ctx.state.incr("notified:completed")`,
    decisionLabel: "Observed",
    decisionTone: "observe",
  },

  "notify-on-complete:post.task.failed": {
    description:
      "Posts the failure reason to the configured Slack channel when includeFailed is enabled, then increments the failed notification counter.",
    exampleInput: `{
  "task": {
    "id": "9a14d2ef-3b02-4a8e-b811-77c4e12093bb",
    "title": "Sync staging fixtures"
  },
  "failureReason": "Database connection timed out after 30s"
}`,
    exampleDecision: `// Returns nothing (observe only)
// Side effect: posts failure alert to Slack channel C0123456789
// Side effect: ctx.state.incr("notified:failed")`,
    decisionLabel: "Observed",
    decisionTone: "observe",
  },

  "require-ticket-ref:pre.task.create": {
    description:
      "Checks tasks from configured origins against a ticket pattern (for example DES-123) and blocks task creation when no ticket reference is present.",
    exampleInput: `{
  "origin": "slack",
  "description": "Fix the broken pagination on the billing page",
  "options": {
    "source": "slack"
  }
}`,
    exampleDecision: `{
  "action": "block",
  "reason": "Task must reference a ticket (pattern \\\\b[A-Z]{2,10}-\\\\d+\\\\b). Add the ticket id to the description and retry."
}`,
    decisionLabel: "Blocked",
    decisionTone: "block",
  },

  "require-verification-note:pre.tool.call": {
    description:
      "Blocks store-progress completion calls unless the output includes the configured verification marker (default Verified:).",
    exampleInput: `{
  "tool": "store-progress",
  "args": {
    "status": "completed",
    "output": "Updated the webhook handler and cleaned up unused imports."
  },
  "requestInfo": {
    "agentId": "worker-1",
    "sourceTaskId": "c72e11a0-5501-48f3-9f9a-001122334455"
  }
}`,
    exampleDecision: `{
  "action": "block",
  "reason": "Completion output must contain a \\"Verified:\\" line that says how the result was checked. Add it and call store-progress again."
}`,
    decisionLabel: "Blocked",
    decisionTone: "block",
  },

  "slack-agent-router:pre.slack.route": {
    description:
      "Matches root Slack @mentions against regex route rules or channel defaults and redirects the message to the chosen agent instead of Lead.",
    exampleInput: `{
  "channelId": "C08BILLING",
  "userId": "U04ALICE",
  "text": "<@U01BOT> refund invoice #8841 for acme",
  "botMentioned": true
}`,
    exampleDecision: `{
  "action": "modify",
  "data": {
    "target": {
      "kind": "agent",
      "agentId": "billing-agent"
    }
  }
}`,
    decisionLabel: "Modified",
    decisionTone: "modify",
  },

  "slack-reply-gate:pre.task.create": {
    description:
      "Classifies buffered Slack thread follow-ups with a decision model. In enforce mode it blocks tasks that are reactions, banter between humans, or not aimed at Lead. In a 1:1 DM it blocks only reactions. The default mode is shadow: it records the decision and blocks nothing.",
    exampleInput: `{
  "origin": "slack",
  "description": "[Thread follow-up \u2014 1 message(s) buffered]\\n<@U04ALICE>: lol nice catch :joy:",
  "options": {
    "source": "slack",
    "slackChannelId": "C01ENG",
    "slackThreadTs": "1734800123.004200",
    "slackUserId": "U04ALICE"
  }
}`,
    exampleDecision: `{
  "action": "block",
  "reason": "slack-reply-gate: no reply needed (reaction_only, p(skip) 0.94)"
}`,
    decisionLabel: "Blocked in enforce mode",
    decisionTone: "block",
  },

  "sql-admin-only:pre.tool.call": {
    description:
      "Blocks db-query tool calls on a task whose recorded creator does not hold the built-in RBAC admin role. A call with no task, and a task with no recorded creator, pass. A failed lookup blocks the call.",
    exampleInput: `{
  "tool": "db-query",
  "args": {
    "sql": "SELECT id, email FROM users LIMIT 20"
  },
  "requestInfo": {
    "agentId": "worker-2",
    "sourceTaskId": "5d20f9b1-90aa-47c0-8200-aabbccddeeff"
  }
}`,
    exampleDecision: `{
  "action": "block",
  "reason": "db-query is restricted to admin task creators. Task 5d20f9b1-90aa-47c0-8200-aabbccddeeff was created by user usr_member_14, who does not hold the RBAC admin role."
}`,
    decisionLabel: "Blocked",
    decisionTone: "block",
  },

  "task-digest:post.task.completed": {
    description:
      "Increments a live completed counter in extension state whenever a task completes, keeping a quick signal between scheduled daily digests.",
    exampleInput: `{
  "task": {
    "id": "a1b2c3d4-1111-4222-8333-444455556666",
    "title": "Summarize customer feedback"
  },
  "output": "Grouped 18 responses into 3 themes."
}`,
    exampleDecision: `// Returns nothing (observe only)
// Side effect: ctx.state.incr("completed")`,
    decisionLabel: "Observed",
    decisionTone: "observe",
  },

  "task-digest:post.task.failed": {
    description:
      "Increments a live failed counter in extension state whenever a task fails, keeping a quick signal between scheduled daily digests.",
    exampleInput: `{
  "task": {
    "id": "f0e1d2c3-5555-4666-8777-888899990000",
    "title": "Export invoice batch"
  },
  "failureReason": "Upstream API returned HTTP 503"
}`,
    exampleDecision: `// Returns nothing (observe only)
// Side effect: ctx.state.incr("failed")`,
    decisionLabel: "Observed",
    decisionTone: "observe",
  },
};

export function hookExample(packageName: string, event: string): HookExample | undefined {
  const key = `${packageName}:${event}`;
  return Object.hasOwn(HOOK_EXAMPLES, key) ? HOOK_EXAMPLES[key] : undefined;
}
