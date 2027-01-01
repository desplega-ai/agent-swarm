import {
  findTaskByAgentMailThread,
  getAgentById,
  getAgentMailInboxMapping,
  getAllAgents,
} from "../be/db";
import { renderIdentity, resolveIdentityByEmail } from "../be/identity";
import { findOrCreateUserByEmail } from "../be/users";
import { resolveTemplate } from "../prompts/resolver";
import { createIngressBuffer } from "../tasks/additive-ingress";
import { agentmailContextKey } from "../tasks/context-key";
import { createTaskWithSiblingAwareness } from "../tasks/sibling-awareness";
import { workflowEventBus } from "../workflows/event-bus";
// Side-effect import: registers all AgentMail event templates in the in-memory registry
import "./templates";
import type { AgentMailMessage, AgentMailWebhookPayload } from "./types";

const ACTIVE_TASK_STATUSES = new Set(["pending", "in_progress", "offered", "paused"]);

interface BufferedAgentMailMessage {
  from: string;
  subject: string;
  inboxId: string;
  threadId: string;
  messageId: string;
  preview: string;
  agentId: string | null;
  parentTaskId: string;
  requestedByUserId: string | undefined;
}

const AGENTMAIL_BUFFER_TIMEOUT_MS = Number(process.env.ADDITIVE_AGENTMAIL_BUFFER_MS) || 10_000;

const agentmailBuffer = createIngressBuffer<BufferedAgentMailMessage>({
  source: "agentmail",
  envFlag: "ADDITIVE_AGENTMAIL",
  timeoutMs: AGENTMAIL_BUFFER_TIMEOUT_MS,
  onFlush: async (items, contextKey) => {
    if (items.length === 0) return;
    const first = items[0]!;
    const combinedPreview = items.map((m) => m.preview).join("\n---\n");
    // The task has a requester only when every buffered message is theirs.
    const requestedByUserId = items.every((m) => m.requestedByUserId === first.requestedByUserId)
      ? first.requestedByUserId
      : undefined;
    const followupResult = await resolveTemplate("agentmail.email.followup", {
      from: [...new Set(items.map((m) => m.from))].join(", "),
      subject: first.subject,
      inbox_id: first.inboxId,
      thread_id: first.threadId,
      preview: `[${items.length} buffered message(s)]\n\n${combinedPreview}`,
    });
    if (followupResult.skipped) return;
    const task = await createTaskWithSiblingAwareness(
      followupResult.text,
      {
        agentId: first.agentId,
        routingReason: "continuity",
        routingSource: "engine_default",
        source: "agentmail",
        taskType: "agentmail-reply",
        agentmailInboxId: first.inboxId,
        agentmailMessageId: first.messageId,
        agentmailThreadId: first.threadId,
        parentTaskId: first.parentTaskId,
        requestedByUserId,
        inheritParentRequester: false,
        contextKey,
      },
      { origin: "webhook" },
    );
    console.log(
      `[AgentMail] Buffered flush → task ${task.id} (${items.length} messages, thread ${first.threadId})`,
    );
  },
});

/**
 * Extract the mailbox from one from_ entry like "Taras Yarema <t@desplega.ai>" or "t@desplega.ai".
 * The mailbox is the trailing `<...>`; a display name may itself contain an address.
 */
function extractEmailFromField(from: string): string | undefined {
  const angleMatch = from.match(/<([^<>]+@[^<>]+)>\s*$/);
  if (angleMatch?.[1]) return angleMatch[1].trim().toLowerCase();
  if (from.includes("<")) return undefined;
  const bareMatch = from.match(/[\w.+-]+@[\w.-]+\.\w+/);
  return bareMatch?.[0]?.toLowerCase();
}

/**
 * Extract display name from a from_ field like "Taras Yarema <t@desplega.ai>".
 * Returns undefined if no display-name portion is present (bare address).
 */
function extractNameFromField(from: string): string | undefined {
  const angleMatch = from.match(/^\s*"?([^"<]+?)"?\s*<[^>]+@[^>]+>\s*$/);
  const name = angleMatch?.[1]?.trim();
  return name && name.length > 0 ? name : undefined;
}

/**
 * Check an email address against comma-separated filter entries.
 * An entry containing "@" matches that exact address; a bare entry matches any
 * address on that domain. Comparison is case-insensitive.
 */
function matchesAddressFilter(email: string, filter: string): boolean {
  const address = email.trim().toLowerCase();
  const domain = address.split("@")[1];
  if (!domain) return false;
  return filter
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .some((entry) => (entry.includes("@") ? entry === address : entry === domain));
}

/**
 * Check if an inbox address is allowed by the filter (full addresses or domains).
 * Returns true if no filter is set or the inbox matches an entry.
 */
export function isInboxAllowed(inboxId: string, filter: string | undefined): boolean {
  if (!filter) return true;
  return matchesAddressFilter(inboxId, filter);
}

/**
 * Check if a sender address is allowed by the filter (full addresses or domains).
 * Returns true if no filter is set or the first From entry matches an entry.
 * Only the first entry counts: handleMessageReceived takes the sender from it.
 */
export function isSenderAllowed(
  from: AgentMailMessage["from_"],
  filter: string | undefined,
): boolean {
  if (!filter) return true;
  const email = extractEmailFromField((Array.isArray(from) ? from[0] : from) ?? "");
  return email !== undefined && matchesAddressFilter(email, filter);
}

/** AgentMail marks a sender it could not authenticate by event type, by label, or by both. */
export function isSenderAuthenticated(payload: AgentMailWebhookPayload): boolean {
  return (
    payload.event_type !== "message.received.unauthenticated" &&
    !payload.message?.labels?.includes("unauthenticated")
  );
}

// Simple deduplication cache (60 second TTL)
const processedEvents = new Map<string, number>();
const EVENT_TTL = 60_000;

function isDuplicate(eventKey: string): boolean {
  const now = Date.now();

  // Clean old entries
  for (const [key, timestamp] of processedEvents) {
    if (now - timestamp > EVENT_TTL) {
      processedEvents.delete(key);
    }
  }

  if (processedEvents.has(eventKey)) {
    return true;
  }

  processedEvents.set(eventKey, now);
  return false;
}

/**
 * Find the lead agent to receive AgentMail messages when no inbox mapping exists
 */
async function findLeadAgent() {
  const agents = await getAllAgents();
  const onlineLead = agents.find((a) => a.isLead && a.status !== "offline");
  if (onlineLead) return onlineLead;
  return agents.find((a) => a.isLead) ?? null;
}

/**
 * Handle message.received webhook event
 */
export async function handleMessageReceived(
  payload: AgentMailWebhookPayload,
): Promise<{ created: boolean; taskId?: string }> {
  const message = payload.message;
  if (!message) {
    console.log("[AgentMail] message.received event missing message payload");
    return { created: false };
  }

  // Deduplicate using event_id
  if (isDuplicate(`agentmail:${payload.event_id}`)) {
    console.log(`[AgentMail] Duplicate event ${payload.event_id}, skipping`);
    return { created: false };
  }

  const { inbox_id, thread_id, message_id } = message;
  const from =
    (Array.isArray(message.from_) ? message.from_.join(", ") : message.from_) || "unknown";
  const subject = message.subject || "(no subject)";
  const body = message.text || message.html || "";

  // Resolve canonical user from sender email — per Q17.F, email is the
  // primary identifier for inbound email events, so always auto-create when
  // missing. findOrCreateUserByEmail emits identity_added (new row) or
  // auto_merge (existing row matched via primary email or emailAliases).
  // A sender that failed authentication is never linked to a user.
  const senderEntry = (Array.isArray(message.from_) ? message.from_[0] : message.from_) ?? "";
  const senderEmail = extractEmailFromField(senderEntry);
  const senderName = extractNameFromField(senderEntry);
  const senderAuthenticated = isSenderAuthenticated(payload);
  let requestedByUserId: string | undefined;
  if (senderEmail && senderAuthenticated) {
    const { user } = await findOrCreateUserByEmail(
      senderEmail,
      { name: senderName ?? undefined },
      { kind: "system", id: "webhook:agentmail" },
    );
    requestedByUserId = user.id;
  }
  // Render the resolved canonical name (or the UNKNOWN sentinel) for
  // agent-visible text — never the raw From header. `findOrCreateUserByEmail`
  // above auto-creates on a real email, so an authenticated `senderEmail`
  // implies resolved; an unauthenticated sender or a missing/unparseable From
  // header renders the non-name sentinel shape via the identity primitive
  // rather than echoing the raw header string.
  const senderDisplay = renderIdentity(
    senderEmail && senderAuthenticated
      ? await resolveIdentityByEmail(senderEmail)
      : { status: "unknown", kind: "email", externalId: senderEmail ?? "unknown" },
  );
  const preview = body.length > 500 ? `${body.substring(0, 500)}...` : body;

  // Emit workflow trigger event
  workflowEventBus.emit("agentmail.message.received", {
    inboxId: inbox_id,
    from,
    subject,
    body: preview,
    threadId: thread_id,
    messageId: message_id,
  });

  // Check for thread continuity - find existing task for this thread
  const existingTask = await findTaskByAgentMailThread(thread_id);
  if (existingTask) {
    const contextKey = agentmailContextKey({ threadId: thread_id });
    const siblingInFlight = ACTIVE_TASK_STATUSES.has(existingTask.status);

    // Opt-in: when ADDITIVE_AGENTMAIL is true, buffer rapid follow-ups while
    // the prior task is still running — coalesce into ONE follow-up task.
    if (
      agentmailBuffer.enabled &&
      agentmailBuffer.maybeBuffer(contextKey, siblingInFlight, {
        from: senderDisplay,
        subject,
        inboxId: inbox_id,
        threadId: thread_id,
        messageId: message_id,
        preview,
        agentId: existingTask.agentId,
        parentTaskId: existingTask.id,
        requestedByUserId,
      })
    ) {
      console.log(
        `[AgentMail] Buffered follow-up for thread ${thread_id} (parent ${existingTask.id}, status ${existingTask.status})`,
      );
      return { created: false };
    }

    // Create a follow-up task with parentTaskId to continue the session
    const followupResult = await resolveTemplate("agentmail.email.followup", {
      from: senderDisplay,
      subject,
      inbox_id,
      thread_id,
      preview,
    });

    if (followupResult.skipped) {
      return { created: false };
    }

    const task = await createTaskWithSiblingAwareness(
      followupResult.text,
      {
        agentId: existingTask.agentId,
        routingReason: existingTask.agentId ? "continuity" : undefined,
        routingSource: existingTask.agentId ? "engine_default" : undefined,
        source: "agentmail",
        taskType: "agentmail-reply",
        agentmailInboxId: inbox_id,
        agentmailMessageId: message_id,
        agentmailThreadId: thread_id,
        parentTaskId: existingTask.id,
        requestedByUserId,
        // The sender owns this task: an unresolved one never takes the parent's requester.
        inheritParentRequester: false,
        contextKey,
      },
      { origin: "webhook" },
    );

    console.log(
      `[AgentMail] Created follow-up task ${task.id} for thread ${thread_id} (parent: ${existingTask.id})`,
    );
    return { created: true, taskId: task.id };
  }

  // Look up agent from inbox mapping
  const mapping = await getAgentMailInboxMapping(inbox_id);

  if (mapping) {
    const agent = await getAgentById(mapping.agentId);
    if (agent) {
      if (agent.isLead) {
        // Route to lead as task
        const leadResult = await resolveTemplate("agentmail.email.mapped_lead", {
          from: senderDisplay,
          subject,
          inbox_id,
          thread_id,
          message_id,
          preview,
        });

        if (leadResult.skipped) {
          return { created: false };
        }

        const task = await createTaskWithSiblingAwareness(
          leadResult.text,
          {
            agentId: agent.id,
            routingReason: "human_pinned",
            routingSource: "engine_default",
            source: "agentmail",
            taskType: "agentmail-message",
            agentmailInboxId: inbox_id,
            agentmailMessageId: message_id,
            agentmailThreadId: thread_id,
            requestedByUserId,
            contextKey: agentmailContextKey({ threadId: thread_id }),
          },
          { origin: "webhook" },
        );

        console.log(
          `[AgentMail] Created task ${task.id} for lead ${agent.name} (inbox: ${inbox_id})`,
        );
        return { created: true, taskId: task.id };
      }

      // Route to worker as task
      const workerResult = await resolveTemplate("agentmail.email.mapped_worker", {
        from: senderDisplay,
        subject,
        inbox_id,
        thread_id,
        preview,
      });

      if (workerResult.skipped) {
        return { created: false };
      }

      const task = await createTaskWithSiblingAwareness(
        workerResult.text,
        {
          agentId: agent.id,
          routingReason: "human_pinned",
          routingSource: "engine_default",
          source: "agentmail",
          taskType: "agentmail-message",
          agentmailInboxId: inbox_id,
          agentmailMessageId: message_id,
          agentmailThreadId: thread_id,
          requestedByUserId,
          contextKey: agentmailContextKey({ threadId: thread_id }),
        },
        { origin: "webhook" },
      );

      console.log(
        `[AgentMail] Created task ${task.id} for worker ${agent.name} (inbox: ${inbox_id})`,
      );
      return { created: true, taskId: task.id };
    }
  }

  // No mapping found - route to lead as task
  const lead = await findLeadAgent();
  if (lead) {
    const unmappedResult = await resolveTemplate("agentmail.email.unmapped", {
      from: senderDisplay,
      subject,
      inbox_id,
      thread_id,
      message_id,
      preview,
    });

    if (unmappedResult.skipped) {
      return { created: false };
    }

    const task = await createTaskWithSiblingAwareness(
      unmappedResult.text,
      {
        agentId: lead.id,
        routingReason: "skill",
        routingSource: "engine_default",
        source: "agentmail",
        taskType: "agentmail-message",
        agentmailInboxId: inbox_id,
        agentmailMessageId: message_id,
        agentmailThreadId: thread_id,
        requestedByUserId,
        contextKey: agentmailContextKey({ threadId: thread_id }),
      },
      { origin: "webhook" },
    );

    console.log(
      `[AgentMail] Created task ${task.id} for lead ${lead.name} (unmapped inbox: ${inbox_id})`,
    );
    return { created: true, taskId: task.id };
  }

  // No lead available - create unassigned task
  const noAgentResult = await resolveTemplate("agentmail.email.no_agent", {
    from: senderDisplay,
    subject,
    inbox_id,
    thread_id,
    preview,
  });

  if (noAgentResult.skipped) {
    return { created: false };
  }

  const task = await createTaskWithSiblingAwareness(
    noAgentResult.text,
    {
      source: "agentmail",
      taskType: "agentmail-message",
      agentmailInboxId: inbox_id,
      agentmailMessageId: message_id,
      agentmailThreadId: thread_id,
      requestedByUserId,
      contextKey: agentmailContextKey({ threadId: thread_id }),
    },
    { origin: "webhook" },
  );

  console.log(`[AgentMail] Created unassigned task ${task.id} (no lead or mapping available)`);
  return { created: true, taskId: task.id };
}
