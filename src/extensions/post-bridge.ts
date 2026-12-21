import { getTaskById } from "../be/db";
import { isTerminalWorkflowRunStatus } from "../be/db/workflow-runs";
import { scrubSecrets } from "../utils/secret-scrubber";
import { workflowEventBus } from "../workflows/event-bus";
import type {
  ApprovalResolvedEvent,
  ChatMessageEvent,
  JiraIssueEvent,
  KapsoMessageEvent,
  MemoryChangedEvent,
  MemoryRatedEvent,
  ScheduleFiredEvent,
  TaskBlockedEvent,
  TaskBudgetRefusedEvent,
  TaskReopenedEvent,
  VcsEvent,
  VcsEventKind,
  VcsProvider,
  WorkflowRunFinishedEvent,
} from "./contract";
import {
  dispatchPost,
  extensionIdForAgent,
  extensionIdForCreator,
  hasHandlers,
  scheduleOwnerExtensionId,
} from "./dispatcher";

let subscribed = false;

function observed(
  eventName: string,
  handler: (data: unknown) => Promise<void>,
): (data: unknown) => void {
  return (data): void => {
    handler(data).catch((error) => {
      console.error(
        `[extensions] ${eventName} bridge failed:`,
        scrubSecrets(error instanceof Error ? error.message : String(error)),
      );
    });
  };
}

async function taskFrom(data: unknown) {
  const taskId = (data as { taskId?: unknown } | null)?.taskId;
  if (typeof taskId !== "string") return null;
  return await getTaskById(taskId);
}

// The creating extension does not hear its own task: a principal-mode extension is named in the
// event (`creatorExtensionId`), a legacy one is known by its `ext:` agent.
const onTaskCreated = observed("task.created", async (data) => {
  const task = await taskFrom(data);
  if (!task) return;
  const creatorExtensionId = (data as { creatorExtensionId?: unknown }).creatorExtensionId;
  await dispatchPost(
    "post.task.created",
    { task },
    {
      skipExtensionId:
        typeof creatorExtensionId === "string"
          ? creatorExtensionId
          : extensionIdForCreator(task.creatorAgentId),
    },
  );
});

const onTaskBlocked = observed("task.create_blocked", async (data) => {
  const { skipExtensionId, ...event } = data as TaskBlockedEvent & { skipExtensionId?: string };
  await dispatchPost("post.task.blocked", event, { skipExtensionId });
});

const onTaskCompleted = observed("task.completed", async (data) => {
  const task = await taskFrom(data);
  if (!task) return;
  const output = (data as { output?: unknown }).output;
  await dispatchPost(
    "post.task.completed",
    {
      task,
      output: typeof output === "string" ? output : (task.output ?? ""),
    },
    { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
  );
});

const onTaskFailed = observed("task.failed", async (data) => {
  const task = await taskFrom(data);
  if (!task) return;
  const failureReason = (data as { failureReason?: unknown }).failureReason;
  await dispatchPost(
    "post.task.failed",
    {
      task,
      failureReason: typeof failureReason === "string" ? failureReason : (task.failureReason ?? ""),
    },
    { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
  );
});

const onTaskCancelled = observed("task.cancelled", async (data) => {
  const task = await taskFrom(data);
  if (task)
    await dispatchPost(
      "post.task.cancelled",
      { task },
      { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
    );
});

const onTaskSuperseded = observed("task.superseded", async (data) => {
  const task = await taskFrom(data);
  if (!task) return;
  const source = data as { resumeTaskId?: unknown; supersededBy?: unknown };
  const supersededBy =
    typeof source.supersededBy === "string"
      ? source.supersededBy
      : typeof source.resumeTaskId === "string"
        ? source.resumeTaskId
        : "";
  await dispatchPost(
    "post.task.superseded",
    { task, supersededBy },
    { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
  );
});

const onTaskProgress = observed("task.progress", async (data) => {
  const task = await taskFrom(data);
  if (!task) return;
  const progress = (data as { progress?: unknown }).progress;
  await dispatchPost(
    "post.task.progress",
    {
      task,
      progress: typeof progress === "string" ? progress : (task.progress ?? ""),
    },
    { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
  );
});

const onTaskSkipped = observed("task.skipped", async (data) => {
  const task = await taskFrom(data);
  if (!task) return;
  const reason = (data as { failureReason?: unknown }).failureReason;
  await dispatchPost(
    "post.task.skipped",
    { task, reason: typeof reason === "string" ? reason : (task.failureReason ?? "") },
    { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
  );
});

const onTaskUnassigned = observed("task.unassigned", async (data) => {
  const task = await taskFrom(data);
  if (task)
    await dispatchPost(
      "post.task.unassigned",
      { task },
      { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
    );
});

const onWorkflowRunFinished = observed("workflow.run.finished", async (data) => {
  const source = (data ?? {}) as Record<string, unknown>;
  const runId = text(source.runId);
  const workflowId = text(source.workflowId);
  const status = source.status as WorkflowRunFinishedEvent["status"];
  // emitRunFinished already drops live statuses; this keeps a stray running/waiting emit out too.
  if (!runId || !workflowId || !isTerminalWorkflowRunStatus(status)) return;
  await dispatchPost("post.workflow.run.finished", { runId, workflowId, status });
});

// The scheduler builds the payload; the extension that owns the schedule does not hear its own fire.
const onScheduleFired = observed("schedule.fired", async (data) => {
  const event = data as ScheduleFiredEvent;
  if (!event?.schedule?.id || !event.fireId) return;
  if (!hasHandlers("post.schedule.fired")) return;
  await dispatchPost("post.schedule.fired", event, {
    skipExtensionId: await scheduleOwnerExtensionId(event.schedule),
  });
});

const onSlackMessage = observed("slack.message", async (data) => {
  const source = data as {
    channel?: unknown;
    channelId?: unknown;
    user?: unknown;
    userId?: unknown;
    text?: unknown;
    threadTs?: unknown;
    taskId?: unknown;
  };
  const channelId =
    typeof source.channelId === "string"
      ? source.channelId
      : typeof source.channel === "string"
        ? source.channel
        : undefined;
  const userId =
    typeof source.userId === "string"
      ? source.userId
      : typeof source.user === "string"
        ? source.user
        : undefined;
  if (!channelId || !userId || typeof source.text !== "string") return;
  await dispatchPost("post.slack.message", {
    channelId,
    userId,
    text: source.text,
    ...(typeof source.threadTs === "string" ? { threadTs: source.threadTs } : {}),
    ...(typeof source.taskId === "string" ? { taskId: source.taskId } : {}),
  });
});

const APPROVAL_STATUSES: ReadonlySet<unknown> = new Set<ApprovalResolvedEvent["status"]>([
  "approved",
  "rejected",
  "timeout",
  "cancelled",
]);

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function compact<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
}

const onTaskReopened = observed("task.reopened", async (data) => {
  const task = await taskFrom(data);
  if (!task) return;
  const source = data as Record<string, unknown>;
  const previousStatus = text(source.previousStatus);
  if (!previousStatus) return;
  await dispatchPost(
    "post.task.reopened",
    compact<TaskReopenedEvent>({
      task,
      previousStatus: previousStatus as TaskReopenedEvent["previousStatus"],
      previousAgentId: text(source.previousAgentId),
      previousFailureReason: text(source.previousFailureReason),
      reason: text(source.reason),
    }),
    { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
  );
});

const onApprovalResolved = observed("approval.resolved", async (data) => {
  const source = (data ?? {}) as Record<string, unknown>;
  const requestId = text(source.requestId);
  if (!requestId || !APPROVAL_STATUSES.has(source.status)) return;
  const responses = source.responses;
  await dispatchPost(
    "post.approval.resolved",
    compact<ApprovalResolvedEvent>({
      requestId,
      status: source.status as ApprovalResolvedEvent["status"],
      responses:
        typeof responses === "object" && responses !== null && !Array.isArray(responses)
          ? (responses as Record<string, unknown>)
          : null,
      workflowRunId: text(source.workflowRunId),
      workflowRunStepId: text(source.workflowRunStepId),
      sourceTaskId: text(source.sourceTaskId),
    }),
  );
});

const onTaskBudgetRefused = observed("task.budget_refused", async (data) => {
  const task = await taskFrom(data);
  if (!task) return;
  const source = data as Record<string, unknown>;
  const agentId = text(source.agentId);
  const resetAt = text(source.resetAt);
  const cause = source.cause;
  if (!agentId || !resetAt) return;
  if (cause !== "agent" && cause !== "global" && cause !== "user") return;
  await dispatchPost(
    "post.task.budgetRefused",
    compact<TaskBudgetRefusedEvent>({
      task,
      agentId,
      cause,
      agentSpendUsd: count(source.agentSpendUsd),
      agentBudgetUsd: count(source.agentBudgetUsd),
      globalSpendUsd: count(source.globalSpendUsd),
      globalBudgetUsd: count(source.globalBudgetUsd),
      userSpendUsd: count(source.userSpendUsd),
      userBudgetUsd: count(source.userBudgetUsd),
      resetAt,
    }),
    { skipExtensionId: extensionIdForCreator(task.creatorAgentId) },
  );
});

const onEmailReceived = observed("agentmail.message.received", async (data) => {
  const source = (data ?? {}) as Record<string, unknown>;
  const inboxId = text(source.inboxId);
  const from = text(source.from);
  const subject = text(source.subject);
  const body = text(source.body);
  const threadId = text(source.threadId);
  const messageId = text(source.messageId);
  if (
    inboxId === undefined ||
    from === undefined ||
    subject === undefined ||
    body === undefined ||
    threadId === undefined ||
    messageId === undefined
  ) {
    return;
  }
  await dispatchPost("post.email.received", {
    inboxId,
    from,
    subject,
    body,
    threadId,
    messageId,
  });
});

const onKapsoMessage = observed("kapso.message.received", async (data) => {
  const source = (data ?? {}) as Record<string, unknown>;
  const phoneNumberId = text(source.phoneNumberId);
  const messageId = text(source.messageId);
  const messageText = text(source.text);
  if (phoneNumberId === undefined || messageId === undefined || messageText === undefined) return;
  await dispatchPost(
    "post.kapso.message",
    compact<KapsoMessageEvent>({
      phoneNumberId,
      conversationId: text(source.conversationId),
      messageId,
      from: text(source.from),
      type: text(source.type),
      text: messageText,
    }),
  );
});

/** `chat.message.received` and `chat.message.sent` carry the same fields; the name sets the direction. */
function chatMessageBridge(eventName: string, direction: ChatMessageEvent["direction"]) {
  return observed(eventName, async (data) => {
    const source = (data ?? {}) as Record<string, unknown>;
    const adapter = text(source.adapter);
    const channelId = text(source.channelId);
    const threadId = text(source.threadId);
    const messageText = text(source.text);
    if (
      adapter === undefined ||
      channelId === undefined ||
      threadId === undefined ||
      messageText === undefined
    ) {
      return;
    }
    await dispatchPost(
      "post.chat.message",
      compact<ChatMessageEvent>({
        adapter,
        channelId,
        threadId,
        userId: text(source.userId),
        text: messageText,
        direction,
        taskId: text(source.taskId),
        messageId: text(source.messageId),
      }),
    );
  });
}

const onChatMessageReceived = chatMessageBridge("chat.message.received", "inbound");
const onChatMessageSent = chatMessageBridge("chat.message.sent", "outbound");

const JIRA_ACTIONS: ReadonlySet<unknown> = new Set<JiraIssueEvent["action"]>([
  "assigned",
  "commented",
  "transitioned",
]);

// Payload fields from jiraWorkflowEvents (src/jira/workflow-events.ts). Jira is an issue tracker,
// not a code host: its string issue key and status change have no place in post.vcs.event.
const onJiraIssue = observed("jira.issue", async (data) => {
  const source = (data ?? {}) as Record<string, unknown>;
  const issueKey = text(source.issue_key);
  const deliveryId = text(source.delivery_id);
  if (!issueKey || !deliveryId || !JIRA_ACTIONS.has(source.action)) return;
  const labels = source.labels;
  await dispatchPost(
    "post.jira.issue",
    compact<JiraIssueEvent>({
      action: source.action as JiraIssueEvent["action"],
      issueKey,
      issueId: text(source.issue_id),
      project: text(source.project),
      title: text(source.title),
      labels: Array.isArray(labels)
        ? labels.filter((label): label is string => typeof label === "string")
        : [],
      status: text(source.status),
      previousStatus: text(source.previous_status),
      // An assignment names the new assignee from the changelog; the issue fields may lag it.
      assignee: text(source.assigned_to) ?? text(source.assignee),
      assigneeAccountId: text(source.assigned_to_account_id) ?? text(source.assignee_account_id),
      previousAssignee: text(source.previous_assignee),
      comment: text(source.comment),
      commentId: text(source.comment_id),
      author: text(source.user_login),
      authorAccountId: text(source.user_account_id),
      deliveryId,
    }),
  );
});

// The memory store builds the payload; an extension's own ctx.swarm writes do not loop back to it.
// A purge is the server's own cleanup: it names ids only, and no actor.
const onMemoryChanged = observed("memory.changed", async (data) => {
  const event = data as MemoryChangedEvent;
  if (!event?.changeId || !Array.isArray(event.memoryIds) || event.memoryIds.length === 0) return;
  if (event.action !== "purged" && !event.memory?.id) return;
  await dispatchPost("post.memory.changed", event, {
    skipExtensionId:
      event.action === "purged" ? undefined : extensionIdForAgent(event.actorAgentId),
  });
});

// One event per rating call; an extension's own ratings do not loop back to it.
const onMemoryRated = observed("memory.rated", async (data) => {
  const event = data as MemoryRatedEvent;
  if (!event?.changeId || !Array.isArray(event.ratings) || event.ratings.length === 0) return;
  await dispatchPost("post.memory.rated", event, {
    skipExtensionId: extensionIdForAgent(event.actorAgentId),
  });
});

// The code-host events are named `<provider>.<kind>.<action>` and the last
// segment is open-ended (`github.pull_request.<action>`, `gitlab.pipeline.<status>`),
// so one prefix subscription per provider covers them all.
const VCS_PROVIDERS: ReadonlySet<string> = new Set<VcsProvider>([
  "github",
  "gitlab",
  "azure-devops",
  "bitbucket",
]);
const VCS_KINDS: ReadonlySet<string> = new Set<VcsEventKind>([
  "pull_request",
  "merge_request",
  "issue",
  "issue_comment",
  "note",
  "pull_request_review",
  "pipeline",
  "check_run",
  "work_item",
]);
const VCS_PREFIXES = [...VCS_PROVIDERS].map((provider) => `${provider}.`);

function parseVcsEventName(name: string): Pick<VcsEvent, "provider" | "kind" | "action"> | null {
  const [provider, kind, ...rest] = name.split(".");
  const action = rest.join(".");
  if (!provider || !kind || !action) return null;
  if (!VCS_PROVIDERS.has(provider) || !VCS_KINDS.has(kind)) return null;
  return { provider: provider as VcsProvider, kind: kind as VcsEventKind, action };
}

async function bridgeVcsEvent(name: string, data: unknown): Promise<void> {
  const parsed = parseVcsEventName(name);
  const source = (data ?? {}) as Record<string, unknown>;
  // An Azure DevOps work item names its project, its id, and its comment in its own fields.
  const workItem = parsed?.kind === "work_item";
  const repo = text(workItem ? source.project : source.repo);
  if (!parsed || !repo) return;
  const body = workItem ? source.comment : source.body;
  const pullRequests = source.pullRequests;
  await dispatchPost(
    "post.vcs.event",
    compact<VcsEvent>({
      ...parsed,
      repo,
      number: count(workItem ? source.work_item_id : source.number),
      // A check run has no title; its name stands in.
      title: text(source.title) ?? text(source.name),
      body: typeof body === "string" || body === null ? body : undefined,
      author: text(source.user_login),
      url: text(source.html_url),
      merged: typeof source.merged === "boolean" ? source.merged : undefined,
      changedFiles: count(source.changed_files),
      reviewState: text(source.state),
      conclusion: text(source.conclusion),
      headSha: text(source.headSha),
      pullRequests:
        Array.isArray(pullRequests) && pullRequests.every((n) => typeof n === "number")
          ? pullRequests
          : undefined,
    }),
  );
}

const onVcsEvent = (name: string, data: unknown): void => {
  bridgeVcsEvent(name, data).catch((error) => {
    console.error(
      `[extensions] ${name} bridge failed:`,
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  });
};

// Every bus name the bridge forwards to extension handlers. Handlers trust these payloads,
// so only server code may emit them (the workflow-events API refuses them).
const BRIDGED_EVENTS: ReadonlyArray<readonly [string, (data: unknown) => void]> = [
  ["task.created", onTaskCreated],
  ["task.create_blocked", onTaskBlocked],
  ["task.completed", onTaskCompleted],
  ["task.failed", onTaskFailed],
  ["task.cancelled", onTaskCancelled],
  ["task.superseded", onTaskSuperseded],
  ["task.progress", onTaskProgress],
  ["task.skipped", onTaskSkipped],
  ["task.reopened", onTaskReopened],
  ["task.unassigned", onTaskUnassigned],
  ["workflow.run.finished", onWorkflowRunFinished],
  ["schedule.fired", onScheduleFired],
  ["slack.message", onSlackMessage],
  ["approval.resolved", onApprovalResolved],
  ["task.budget_refused", onTaskBudgetRefused],
  ["agentmail.message.received", onEmailReceived],
  ["kapso.message.received", onKapsoMessage],
  ["chat.message.received", onChatMessageReceived],
  ["chat.message.sent", onChatMessageSent],
  // Only the three names jiraWorkflowEvents emits; jira.issue.followup is a task template.
  ["jira.issue.assigned", onJiraIssue],
  ["jira.issue.commented", onJiraIssue],
  ["jira.issue.transitioned", onJiraIssue],
  ["memory.stored", onMemoryChanged],
  ["memory.edited", onMemoryChanged],
  ["memory.moved", onMemoryChanged],
  ["memory.deleted", onMemoryChanged],
  ["memory.purged", onMemoryChanged],
  ["memory.rated", onMemoryRated],
];
const BRIDGED_EVENT_NAMES: ReadonlySet<string> = new Set(BRIDGED_EVENTS.map(([name]) => name));

/** True for a bus name the extension post-bridge forwards: server-emitted only. */
export function isExtensionBridgedEvent(name: string): boolean {
  return BRIDGED_EVENT_NAMES.has(name) || VCS_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function initExtensionPostBridge(): void {
  if (subscribed) return;
  subscribed = true;
  for (const [name, handler] of BRIDGED_EVENTS) workflowEventBus.on(name, handler);
  for (const prefix of VCS_PREFIXES) workflowEventBus.onPrefix(prefix, onVcsEvent);
}

export function teardownExtensionPostBridge(): void {
  if (!subscribed) return;
  subscribed = false;
  for (const [name, handler] of BRIDGED_EVENTS) workflowEventBus.off(name, handler);
  for (const prefix of VCS_PREFIXES) workflowEventBus.offPrefix(prefix, onVcsEvent);
}
