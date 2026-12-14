/**
 * Runner trigger prompt template definitions.
 *
 * Each template is registered at module load time via registerTemplate().
 * The runner imports this module for the side-effect of registration.
 *
 * Note: These templates use {{variable}} syntax. The fmt() function for
 * slash commands is pre-applied before template resolution (passed as a variable).
 */

import { registerTemplate } from "../prompts/registry";

// ============================================================================
// Task trigger prompts
// ============================================================================

registerTemplate({
  eventType: "task.trigger.assigned",
  header: "",
  defaultBody: `{{work_on_task_cmd}} {{task_id}}{{task_desc_section}}{{attachments_section}}{{output_instructions}}`,
  variables: [
    { name: "work_on_task_cmd", description: "Formatted /work-on-task command" },
    { name: "task_id", description: "Task ID" },
    { name: "task_desc_section", description: "Task description section or empty string" },
    {
      name: "attachments_section",
      description:
        "Ready-to-run fetch recipe per task attachment (or empty string if none) — lets the agent download an attachment in one call instead of discovering the path/provider itself",
    },
    {
      name: "output_instructions",
      description:
        "Output format instructions (with outputSchema if present, or generic store-progress)",
    },
  ],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.trigger.offered",
  header: "",
  defaultBody: `{{review_offered_task_cmd}} {{task_id}}{{task_desc_section}}

Accept if you have capacity and skills. Reject with a reason if you cannot handle it.`,
  variables: [
    { name: "review_offered_task_cmd", description: "Formatted /review-offered-task command" },
    { name: "task_id", description: "Task ID" },
    { name: "task_desc_section", description: "Task description section or empty string" },
  ],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.profile_sync_rejection",
  header: "",
  defaultBody: `=== PERSISTED PROFILE SYNC REJECTION ===
A {{timestamp}} sync of {{field_label}} did not reach the database. Disk size: {{disk_size}}; DB size: {{db_size}}; budget: {{budget}}; delta: {{delta}}.
Audit event: {{event_id}}. {{recovery_guidance}}
=== END PROFILE SYNC REJECTION ===

`,
  variables: [
    { name: "timestamp", description: "UTC timestamp of the rejected sync" },
    { name: "field_label", description: "Profile field and its harness-specific file path" },
    { name: "disk_size", description: "Rejected local file size" },
    { name: "db_size", description: "Stored database field size" },
    { name: "budget", description: "Configured field budget" },
    { name: "delta", description: "Signed size delta" },
    { name: "event_id", description: "Persisted audit event ID" },
    { name: "recovery_guidance", description: "Accurate field-specific recovery instructions" },
  ],
  category: "task_lifecycle",
});

// Sent at most once per session by the pi adapter when the model's final turn
// carries no text and no tool call (see PiMonoSession.repromptAfterEmptyFinalTurn).
registerTemplate({
  eventType: "task.nudge.empty_final_turn",
  header: "",
  defaultBody: `Your last turn returned no text and no tool call. Finish now: if the task needs a result, call store-progress with it.`,
  variables: [],
  category: "task_lifecycle",
});

// Sent at most once per session by the codex adapter when a task with an
// outputSchema ends with no matching result (see CodexSession.runSession).
registerTemplate({
  eventType: "task.nudge.structured_output_missing",
  header: "",
  defaultBody: `Your last message was not valid JSON for the required schema. Call store-progress with output matching it.`,
  variables: [],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.trigger.unread_mentions",
  header: "",
  defaultBody: `You have {{mention_count}} mention(s) in chat channels.

1. Use \`read-messages\` with unreadOnly: true to see them
2. Respond to questions or requests directed at you
3. If a message requires work, create a task using \`send-task\``,
  variables: [{ name: "mention_count", description: "Number of unread mentions or 'unread'" }],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.trigger.pool_available",
  header: "",
  defaultBody: `{{task_count}} task(s) available in the pool.

1. Run \`get-tasks\` with unassigned: true to browse
2. Pick one matching your skills
3. Run \`task-action\` with action: "claim" and taskId: "<id>"

Note: Claims are first-come-first-serve. If claim fails, pick another.`,
  variables: [{ name: "task_count", description: "Number of available pool tasks" }],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.trigger.channel_activity",
  header: "",
  defaultBody: `## Slack Channel Activity

{{message_count}} new message(s) in monitored Slack channels:

{{messages_detail}}
## Your Task

Review these messages and decide if any require action:
1. If a message is a question or request, respond using \`slack-reply\` or create a task with \`send-task\`
2. If a message is informational, no action needed
3. Use \`slack-read\` with the channelId to get more context if needed`,
  variables: [
    { name: "message_count", description: "Number of new messages" },
    {
      name: "messages_detail",
      description: "Formatted list of messages with channel and user info",
    },
  ],
  category: "task_lifecycle",
});

// ============================================================================
// Task resumption prompts
// ============================================================================

// Appended to the prompt of a resume task only (a `resume` task, or a task the runner
// resumes after a restart). It rode in every task prompt while it lived in the
// work-on-task skill, and resume tasks are about 2% of sessions.
registerTemplate({
  eventType: "task.resumption.guidance",
  header: "",
  defaultBody: `Resuming (a resume task, or work cut by a graceful shutdown): read the parent's last progress line, then re-read live state once (PR state and head SHA, branch, \`git status\`) before new work. Re-run controls only if the head moved. Never redo a pushed commit or open a second PR for the same branch. Store a progress line with branch, PR number and head SHA each time you push. A document task has no branch: its live state is the brief's agent-fs output path and the task attachments. Read the parent task's output and any agent-fs draft path it names before rewriting. Run \`agent-fs ls\` on that path, download any partial and extend it; a superseded parent with empty output and no draft means a rebuild, not an extension. Then list the task's local work directory: a shutdown can leave the newest draft only there, or leave cache files half-written. Re-run only the stages whose output is missing or unreadable. Before re-running a collection, call \`list-script-runs\` with your \`agentId\` and reuse the output (\`get-script-run\`) of each completed run that started after the parent task started. Never re-run collection steps that already produced artifacts. A render task (video, image, generated page) has no branch either: its live state is the local project directory plus the brief's agent-fs output. List both; timestamps are hints only. Before reusing an output, verify that it exists, is complete and valid, and corresponds to the current sources and render settings (for example, using recorded input/settings hashes). Agent-fs listing dates alone do not prove freshness. Re-render missing, invalid, incomplete or stale output. Hand over the file link from the Outputs section of your system prompt (the dashboard when configured) by default. Use a share link only when the requester asked for one or the reader has no agent-fs login: then reuse a usable one, and create a missing one or replace an expired, revoked or view-exhausted one without re-rendering a valid unchanged output. A task that covers several PRs re-reads every PR in scope (state, mergedAt, head SHA), not only the first: a PR that merged during the shutdown takes no more pushes. If your task's \`model\` differs from the parent's, say so in the output, because the result's provenance changed.`,
  variables: [],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.resumption.with_progress",
  header: "",
  defaultBody: `{{work_on_task_cmd}} {{task_id}}

**RESUMED TASK** - This task was interrupted during a deployment and is being resumed.

Task: "{{task_description}}"{{attachments_section}}

Previous Progress:
{{progress}}

Continue from where you left off. Review the progress above and complete the remaining work.{{completion_instructions}}`,
  variables: [
    { name: "work_on_task_cmd", description: "Formatted /work-on-task command" },
    { name: "task_id", description: "Task ID" },
    { name: "task_description", description: "Original task description" },
    { name: "attachments_section", description: "Task attachment fetch recipes" },
    { name: "progress", description: "Previous progress text" },
    {
      name: "completion_instructions",
      description: "Completion instructions (empty for providers without MCP)",
    },
  ],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.resumption.no_progress",
  header: "",
  defaultBody: `{{work_on_task_cmd}} {{task_id}}

**RESUMED TASK** - This task was interrupted during a deployment and is being resumed.

Task: "{{task_description}}"{{attachments_section}}

No progress was saved before the interruption. Start the task fresh but be aware files may have been partially modified.{{completion_instructions}}`,
  variables: [
    { name: "work_on_task_cmd", description: "Formatted /work-on-task command" },
    { name: "task_id", description: "Task ID" },
    { name: "task_description", description: "Original task description" },
    { name: "attachments_section", description: "Task attachment fetch recipes" },
    {
      name: "completion_instructions",
      description: "Completion instructions (empty for providers without MCP)",
    },
  ],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.output.schema",
  header: "",
  defaultBody: `\n\n**Required Output Format**: When completing this task, you MUST call store-progress with output that is valid JSON conforming to this schema:
\`\`\`json
{{schema}}
\`\`\`
Call store-progress with status "completed" and your JSON output. If your output doesn't match the schema, the tool call will fail and you should fix and retry.`,
  variables: [{ name: "schema", description: "Required output JSON schema" }],
  category: "task_lifecycle",
});

registerTemplate({
  eventType: "task.output.generic",
  header: "",
  defaultBody:
    '\n\nWhen done, use `store-progress` with status: "completed" and include your output.',
  variables: [],
  category: "task_lifecycle",
});
