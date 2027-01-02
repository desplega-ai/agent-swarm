/**
 * GitLab Webhook Event Handlers
 *
 * Mirrors the pattern from src/github/handlers.ts:
 * - Parses GitLab webhook payloads
 * - Creates agent tasks via createTaskExtended()
 * - Deduplicates events via in-memory TTL map
 * - Detects bot mentions
 */

import { failTask, findActiveTasksByVcs, getAllAgents, incrKv, upsertKv } from "../be/db";
import { renderIdentity, resolveIdentity } from "../be/identity";
import { isUnmappedIdentityDismissed } from "../be/unmapped-identities";
import {
  findOrCreateUserByEmail,
  findUserByEmail,
  findUserByExternalAccount,
  linkIdentity,
} from "../be/users";
import { resolveTemplate } from "../prompts/resolver";
import { gitlabContextKey } from "../tasks/context-key";
import { createTaskWithSiblingAwareness } from "../tasks/sibling-awareness";
import type { AgentTask } from "../types";
import { escapeRegExp } from "../utils/escape-regexp";
import { getGitLabBotName } from "./auth";
import { addGitLabNoteReaction, addGitLabReaction } from "./reactions";
import type { GitLabProject, GitLabUser } from "./types";
// Side-effect import: registers all GitLab event templates in the in-memory registry
import "./templates";
import type { IssueEvent, MergeRequestEvent, NoteEvent, PipelineEvent } from "./types";

// ── Dedup cache (same pattern as GitHub) ──
const processedEvents = new Map<string, number>();
const DEDUP_TTL_MS = 60_000;

function isDuplicate(key: string): boolean {
  const now = Date.now();
  // Cleanup expired
  for (const [k, ts] of processedEvents) {
    if (now - ts > DEDUP_TTL_MS) processedEvents.delete(k);
  }
  if (processedEvents.has(key)) return true;
  processedEvents.set(key, now);
  return false;
}

// ── Helpers ──

function botMentionPattern(flags: "i" | "gi"): RegExp {
  return new RegExp(`@${escapeRegExp(getGitLabBotName())}(?![\\w-])`, flags);
}

function detectMention(text: string | null | undefined): boolean {
  if (!text) return false;
  return botMentionPattern("i").test(text);
}

function extractMentionContext(text: string): string {
  return text.replace(botMentionPattern("gi"), "").trim();
}

// Legacy rows written before contextKey existed: scoped only on positive evidence.
const LEGACY_SCOPE = {
  mr: {
    taskTypes: new Set(["gitlab-mr", "gitlab-ci"]),
    eventTypes: new Set(["merge_request", "note_on_mr", "pipeline"]),
  },
  issue: {
    taskTypes: new Set(["gitlab-issue"]),
    eventTypes: new Set(["issue", "note_on_issue"]),
  },
};

/**
 * GitLab issue and MR iids are separate per-project sequences, so a vcsNumber
 * match alone hits both issue #N and MR !N. Match on the contextKey instead; a
 * row without one counts only when its taskType or vcsEventType names the kind.
 */
function isScopedTask(task: AgentTask, kind: "mr" | "issue", contextKey: string): boolean {
  if (task.contextKey) return task.contextKey === contextKey;
  const legacy = LEGACY_SCOPE[kind];
  return (
    (task.taskType !== undefined && legacy.taskTypes.has(task.taskType)) ||
    (task.vcsEventType !== undefined && legacy.eventTypes.has(task.vcsEventType))
  );
}

async function findScopedActiveTasks(project: GitLabProject, kind: "mr" | "issue", iid: number) {
  const contextKey = gitlabContextKey({ projectId: project.id, kind, iid });
  const tasks = await findActiveTasksByVcs(project.path_with_namespace, iid, "gitlab");
  return tasks.filter((task) => isScopedTask(task, kind, contextKey));
}

async function findLeadAgent() {
  const agents = await getAllAgents();
  return (
    agents.find((a) => a.role === "lead" && a.status === "idle") ??
    agents.find((a) => a.role === "lead") ??
    null
  );
}

// ── Identity resolution ──

const UNMAPPED_NAMESPACE = "integration:unmapped:gitlab";
const UNMAPPED_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const GITLAB_WEBHOOK_ACTOR = { kind: "system", id: "webhook:gitlab" } as const;
const EMAIL_ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Resolve a GitLab webhook sender to a `users.id`.
 *
 * Cascade (Q17):
 *   1. Fast path — the `gitlab` link for `user.username`. GitLab lets people
 *      change a username and lets another account take the old one, so the link
 *      also stores the account's numeric `user.id` and matches only that account.
 *   2. If missing AND `user.email` is an email address that an existing user
 *      owns (or the sender is in GITLAB_ALLOWED_SENDERS), run
 *      `findOrCreateUserByEmail` + `linkIdentity`. GitLab sends other values
 *      for senders without a public email (`""` on some installations — Q17.E
 *      manual spot-check — or a redaction marker such as `[REDACTED]`). Many
 *      senders share such a value, so it never identifies one person.
 *      GitLab accepts only a confirmed address as the public email.
 *   3. Otherwise record an unmapped tracker entry (kv) for operator triage.
 *      This includes a username whose link belongs to another account: an
 *      operator removes the old link before the new account can be linked.
 *
 * Returns `undefined` when no mapping could be established — callers pass
 * that straight to `requestedByUserId`.
 */
async function resolveGitLabSender(
  user: GitLabUser,
  sampleEventType: string,
  sampleContext: string,
): Promise<string | undefined> {
  const accountId = Number.isInteger(user.id) ? String(user.id) : undefined;
  const { user: existing, heldByOtherAccount } = await findUserByExternalAccount(
    "gitlab",
    user.username,
    accountId,
    GITLAB_WEBHOOK_ACTOR,
  );
  if (existing) return existing.id;
  if (heldByOtherAccount) {
    console.log(
      `[GitLab] ${user.username} is linked to another GitLab account; remove that link on the People page to link this one`,
    );
  }

  // Inline-email cascade — only run when email is an address. Empty strings and
  // redaction markers fall through to the unmapped tracker. A linked sender may
  // open tasks with a mention, so a new user is created only for an allowed sender.
  const inlineEmail = typeof user.email === "string" ? user.email.trim() : "";
  if (
    !heldByOtherAccount &&
    EMAIL_ADDRESS_RE.test(inlineEmail) &&
    (isAllowedGitLabSender(user.username) || (await findUserByEmail(inlineEmail)))
  ) {
    const { user: linked } = await findOrCreateUserByEmail(
      inlineEmail,
      { name: user.name },
      GITLAB_WEBHOOK_ACTOR,
    );
    await linkIdentity(linked.id, "gitlab", user.username, GITLAB_WEBHOOK_ACTOR, accountId);
    return linked.id;
  }

  // No mapping + no inline email → unmapped tracker, unless an operator dismissed it.
  if (await isUnmappedIdentityDismissed("gitlab", user.username)) return undefined;
  await upsertKv({
    namespace: UNMAPPED_NAMESPACE,
    key: `${user.username}:meta`,
    value: {
      lastSeenAt: new Date().toISOString(),
      sampleEventType,
      sampleContext: sampleContext.slice(0, 100),
    },
    valueType: "json",
    expiresAt: Date.now() + UNMAPPED_TTL_MS,
  });
  await incrKv(UNMAPPED_NAMESPACE, `${user.username}:count`, 1);
  return undefined;
}

function isAllowedGitLabSender(username: string): boolean {
  return (process.env.GITLAB_ALLOWED_SENDERS ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
    .includes(username.toLowerCase());
}

/**
 * Whether a sender may open a lead task with a mention, which anyone able to
 * comment on the project can post: a linked swarm user or a username listed in
 * GITLAB_ALLOWED_SENDERS (comma-separated).
 */
function isTrustedGitLabSender(username: string, requestedByUserId: string | undefined): boolean {
  return !!requestedByUserId || isAllowedGitLabSender(username);
}

function logUntrustedSender(eventType: string, username: string, repo: string) {
  console.log(
    `[GitLab] Skipped ${eventType} mention by ${username} on ${repo}: sender is not a linked user or an allowed sender`,
  );
}

/**
 * Render a GitLab sender for agent-visible text: the resolved canonical name
 * or the explicit UNKNOWN sentinel — never the raw `username`. A sender that
 * `resolveGitLabSender` did not resolve is unknown, even when the username has
 * a link, because that link then belongs to another account.
 */
async function renderGitLabIdentity(
  username: string,
  requestedByUserId: string | undefined,
): Promise<string> {
  return renderIdentity(
    requestedByUserId
      ? await resolveIdentity("gitlab", username)
      : { status: "unknown", kind: "gitlab", externalId: username },
  );
}

// ── Event Handlers ──

export async function handleMergeRequest(
  event: MergeRequestEvent,
): Promise<{ created: boolean; taskId?: string }> {
  const { user, project, object_attributes: mr } = event;
  const action = mr.action;
  const repo = project.path_with_namespace;

  // Resolve canonical user from GitLab sender
  const requestedByUserId = await resolveGitLabSender(
    user,
    "merge_request",
    `MR !${mr.iid}: ${mr.title}`,
  );

  console.log(`[GitLab] MR #${mr.iid} ${action} by ${user.username} in ${repo}`);

  const dedupKey = `gitlab-mr-${repo}-${mr.iid}-${action}-${user.username}`;
  if (isDuplicate(dedupKey)) {
    console.log(`[GitLab] Skipping duplicate MR event`);
    return { created: false };
  }

  const lead = await findLeadAgent();

  switch (action) {
    case "open": {
      // Check for bot mention in description
      const hasMention = detectMention(mr.description);
      if (!hasMention) {
        console.log(`[GitLab] MR opened without bot mention, skipping`);
        return { created: false };
      }
      if (!isTrustedGitLabSender(user.username, requestedByUserId)) {
        logUntrustedSender("merge_request", user.username, repo);
        return { created: false };
      }

      const context = mr.description ? extractMentionContext(mr.description) : "";
      const contextSection = context ? `Context: ${context}\n\n` : "";
      const username = await renderGitLabIdentity(user.username, requestedByUserId);
      const result = await resolveTemplate("gitlab.merge_request.opened", {
        mr_iid: mr.iid,
        mr_title: mr.title,
        repo,
        username,
        source_branch: mr.source_branch,
        target_branch: mr.target_branch,
        mr_url: mr.url,
        context_section: contextSection,
      });

      if (result.skipped) {
        return { created: false };
      }

      const task = await createTaskWithSiblingAwareness(
        result.text,
        {
          agentId: lead?.id ?? null,
          routingReason: lead ? "skill" : undefined,
          routingSource: lead ? "engine_default" : undefined,
          source: "gitlab",
          vcsProvider: "gitlab",
          taskType: "gitlab-mr",
          vcsRepo: repo,
          vcsEventType: "merge_request",
          vcsNumber: mr.iid,
          vcsAuthor: user.username,
          requestedByUserId,
          inheritParentRequester: false,
          vcsUrl: mr.url,
          contextKey: gitlabContextKey({
            projectId: String(project.id),
            kind: "mr",
            iid: mr.iid,
          }),
        },
        { origin: "webhook" },
      );

      try {
        await addGitLabReaction(repo, "mr", mr.iid, "eyes");
      } catch {}

      return { created: true, taskId: task.id };
    }

    case "close":
    case "merge": {
      // Every active task, not only the newest: a note task is a child of the
      // MR task, and failTask does not cascade up to the parent.
      const reason = action === "merge" ? "MR was merged" : "MR was closed";
      const tasks = await findScopedActiveTasks(project, "mr", mr.iid);
      for (const task of tasks) {
        console.log(`[GitLab] Cancelling task ${task.id} — ${reason}`);
        await failTask(task.id, reason, { statusKind: "external" });
      }
      return { created: false };
    }

    case "update": {
      // Check if there's an active task for this MR — if so, notify about the update
      const [task] = await findScopedActiveTasks(project, "mr", mr.iid);
      if (task) {
        console.log(`[GitLab] MR #${mr.iid} updated, active task exists: ${task.id}`);
      }
      return { created: false };
    }

    default:
      console.log(`[GitLab] Ignoring MR action: ${action}`);
      return { created: false };
  }
}

export async function handleIssue(
  event: IssueEvent,
): Promise<{ created: boolean; taskId?: string }> {
  const { user, project, object_attributes: issue } = event;
  const action = issue.action;
  const repo = project.path_with_namespace;

  // Resolve canonical user from GitLab sender
  const requestedByUserId = await resolveGitLabSender(
    user,
    "issue",
    `Issue #${issue.iid}: ${issue.title}`,
  );

  console.log(`[GitLab] Issue #${issue.iid} ${action} by ${user.username} in ${repo}`);

  const dedupKey = `gitlab-issue-${repo}-${issue.iid}-${action}-${user.username}`;
  if (isDuplicate(dedupKey)) {
    return { created: false };
  }

  const lead = await findLeadAgent();

  switch (action) {
    case "open": {
      const hasMention = detectMention(issue.description);
      const isBotAssigned = event.assignees?.some(
        (a) => a.username.toLowerCase() === getGitLabBotName().toLowerCase(),
      );
      if (!hasMention && !isBotAssigned) {
        console.log(`[GitLab] Issue opened without bot mention/assignment, skipping`);
        return { created: false };
      }
      // Assigning an issue already needs at least Reporter access, so only a bare mention is gated.
      if (!isBotAssigned && !isTrustedGitLabSender(user.username, requestedByUserId)) {
        logUntrustedSender("issue", user.username, repo);
        return { created: false };
      }

      const context = issue.description ? extractMentionContext(issue.description) : "";
      const contextSection = context ? `Context: ${context}\n\n` : "";
      const username = await renderGitLabIdentity(user.username, requestedByUserId);
      const result = await resolveTemplate("gitlab.issue.assigned", {
        issue_iid: issue.iid,
        issue_title: issue.title,
        repo,
        username,
        issue_url: issue.url,
        context_section: contextSection,
      });

      if (result.skipped) {
        return { created: false };
      }

      const task = await createTaskWithSiblingAwareness(
        result.text,
        {
          agentId: lead?.id ?? null,
          routingReason: lead ? "skill" : undefined,
          routingSource: lead ? "engine_default" : undefined,
          source: "gitlab",
          vcsProvider: "gitlab",
          taskType: "gitlab-issue",
          vcsRepo: repo,
          vcsEventType: "issue",
          vcsNumber: issue.iid,
          vcsAuthor: user.username,
          requestedByUserId,
          inheritParentRequester: false,
          vcsUrl: issue.url,
          contextKey: gitlabContextKey({
            projectId: String(project.id),
            kind: "issue",
            iid: issue.iid,
          }),
        },
        { origin: "webhook" },
      );

      try {
        await addGitLabReaction(repo, "issue", issue.iid, "eyes");
      } catch {}

      return { created: true, taskId: task.id };
    }

    case "close": {
      // Newest issue-scoped task only; MR !N shares the iid but not the issue.
      const [existingTask] = await findScopedActiveTasks(project, "issue", issue.iid);
      if (existingTask) {
        console.log(`[GitLab] Cancelling task ${existingTask.id} — issue closed`);
        await failTask(existingTask.id, "Issue was closed", { statusKind: "external" });
      }
      return { created: false };
    }

    default:
      return { created: false };
  }
}

export async function handleNote(event: NoteEvent): Promise<{ created: boolean; taskId?: string }> {
  const { user, project, object_attributes: note } = event;
  const repo = project.path_with_namespace;

  // Resolve canonical user from GitLab sender.
  const requestedByUserId = await resolveGitLabSender(user, "note", note.note);

  // Only handle comments with bot mentions
  if (!detectMention(note.note)) {
    return { created: false };
  }
  if (!isTrustedGitLabSender(user.username, requestedByUserId)) {
    logUntrustedSender("note", user.username, repo);
    return { created: false };
  }

  console.log(`[GitLab] Note by ${user.username} in ${repo} (${note.noteable_type})`);

  const dedupKey = `gitlab-note-${note.id}`;
  if (isDuplicate(dedupKey)) {
    return { created: false };
  }

  const lead = await findLeadAgent();
  const context = extractMentionContext(note.note);

  // Determine the target entity (MR or issue)
  let targetNumber: number | undefined;
  let targetUrl: string;
  let kind: "mr" | "issue";
  let entityLabel: string;

  if (note.noteable_type === "MergeRequest" && event.merge_request) {
    targetNumber = event.merge_request.iid;
    targetUrl = event.merge_request.url ?? note.url;
    kind = "mr";
    entityLabel = `MR #${targetNumber}`;
  } else if (note.noteable_type === "Issue" && event.issue) {
    targetNumber = event.issue.iid;
    targetUrl = event.issue.url ?? note.url;
    kind = "issue";
    entityLabel = `Issue #${targetNumber}`;
  } else {
    console.log(`[GitLab] Ignoring note on ${note.noteable_type}`);
    return { created: false };
  }

  // Check if there's already an active task for this entity
  const [existingTask] = targetNumber
    ? await findScopedActiveTasks(project, kind, targetNumber)
    : [];

  const existingTaskNote = existingTask
    ? `\n\n_Note: There's an active task (${existingTask.id}) for this ${entityLabel}._`
    : "";

  const username = await renderGitLabIdentity(user.username, requestedByUserId);
  const noteResult = await resolveTemplate("gitlab.comment.mentioned", {
    entity_label: entityLabel,
    username,
    repo,
    target_url: targetUrl,
    context,
    existing_task_note: existingTaskNote,
  });

  if (noteResult.skipped) {
    return { created: false };
  }

  const task = await createTaskWithSiblingAwareness(
    noteResult.text,
    {
      agentId: lead?.id ?? null,
      routingReason: lead ? "skill" : undefined,
      routingSource: lead ? "engine_default" : undefined,
      source: "gitlab",
      vcsProvider: "gitlab",
      taskType: "gitlab-comment",
      vcsRepo: repo,
      vcsEventType: `note_on_${kind}`,
      vcsNumber: targetNumber,
      vcsCommentId: note.id,
      vcsAuthor: user.username,
      requestedByUserId,
      inheritParentRequester: false,
      vcsUrl: targetUrl,
      parentTaskId: existingTask?.id,
      contextKey: targetNumber
        ? gitlabContextKey({ projectId: project.id, kind, iid: targetNumber })
        : undefined,
    },
    { origin: "webhook" },
  );

  try {
    await addGitLabNoteReaction(repo, kind, targetNumber!, note.id, "eyes");
  } catch {}

  return { created: true, taskId: task.id };
}

export async function handlePipeline(
  event: PipelineEvent,
): Promise<{ created: boolean; taskId?: string }> {
  const { user, project, object_attributes: pipeline } = event;
  const repo = project.path_with_namespace;

  // Resolve canonical user from GitLab sender — whoever triggered the pipeline.
  const requestedByUserId = await resolveGitLabSender(user, "pipeline", `Pipeline #${pipeline.id}`);

  // Only handle failed pipelines that are associated with a merge request
  if (pipeline.status !== "failed") {
    return { created: false };
  }

  if (!event.merge_request) {
    console.log(`[GitLab] Pipeline failed but no associated MR, skipping`);
    return { created: false };
  }

  const mrIid = event.merge_request.iid;
  const dedupKey = `gitlab-pipeline-${pipeline.id}`;
  if (isDuplicate(dedupKey)) {
    return { created: false };
  }

  // Only create task if there's already an active task for this MR
  const [existingTask] = await findScopedActiveTasks(project, "mr", mrIid);
  if (!existingTask) {
    return { created: false };
  }

  const lead = await findLeadAgent();
  const pipelineResult = await resolveTemplate("gitlab.pipeline.failed", {
    pipeline_id: pipeline.id,
    mr_iid: mrIid,
    repo,
    mr_title: event.merge_request.title,
    mr_url: event.merge_request.url,
    source_branch: event.merge_request.source_branch,
  });

  if (pipelineResult.skipped) {
    return { created: false };
  }

  const task = await createTaskWithSiblingAwareness(
    pipelineResult.text,
    {
      agentId: lead?.id ?? null,
      routingReason: lead ? "skill" : undefined,
      routingSource: lead ? "engine_default" : undefined,
      source: "gitlab",
      vcsProvider: "gitlab",
      taskType: "gitlab-ci",
      vcsRepo: repo,
      vcsEventType: "pipeline",
      vcsNumber: mrIid,
      vcsAuthor: "",
      requestedByUserId,
      vcsUrl: event.merge_request.url,
      parentTaskId: existingTask.id,
      contextKey: gitlabContextKey({
        projectId: String(project.id),
        kind: "mr",
        iid: mrIid,
      }),
    },
    { origin: "webhook" },
  );

  return { created: true, taskId: task.id };
}
