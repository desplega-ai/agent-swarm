import { scrubObject } from "./utils/secret-scrubber";

/**
 * Namespace families owned by internal subsystems which write through the raw
 * DB helpers. Generic HTTP/MCP KV callers may read these namespaces for
 * inspection, but must not mutate them. A family is `<name>` and `<name>:*`,
 * mapped here to the error a generic write gets. A name may span segments
 * (`integrations:kapso`), so its siblings under `integrations:` stay writable.
 */
const RESERVED_FAMILIES = new Map([
  ["durable", "namespace holds durable object state; it is written only by object calls"],
  ["apps", "namespace is reserved for swarm apps; use the app row endpoints"],
  // step-9: Comb's "Send to swarm" claims (`comb:sent`).
  ["comb", "namespace is reserved for Comb; use POST /api/comb/review-batches"],
  // The org design system (src/themes/design-system.ts): writes must pass its token checks.
  [
    "design-system",
    "namespace is reserved for the org design system; use design-system-set or PUT /api/design-system",
  ],
  ["heartbeat-checklist", "namespace is reserved for heartbeat checklist receipts"],
  ["worker", "namespace is reserved for worker nudges"],
  // Credential kind of each agent's last registration (src/be/worker-credentials.ts). Only the
  // API writes it, because an operator changes the shared key on what it says. Generic KV reads
  // are refused too, but the kind is no secret: `db-query` and the runtime metadata can show it.
  [
    "worker-credential",
    "namespace is reserved for worker credentials; run agent-swarm worker-token status",
  ],
  // Versions whose Lead task exists (src/extensions/repair-task.ts).
  ["extension-upgrade-task", "namespace is reserved for extension upgrade and repair tasks"],
  // Durable dedupe for SLACK_BLOCK_EXTERNAL_CHANNELS alerts (src/slack/external-channel.ts).
  ["slack-external-alert", "namespace is reserved for Slack external channel alerts"],
  // Threads the swarm left via slack-leave-thread (src/slack/left-threads.ts).
  ["slack-left-thread", "namespace is reserved for left Slack threads; use slack-leave-thread"],
  // 👍/👎 votes on Slack outcome cards (src/slack/feedback.ts). Only a real click writes them.
  [
    "slack-feedback",
    "namespace is reserved for Slack answer feedback; votes come from Slack clicks",
  ],
  // Slack thread replies awaiting their buffer flush (src/slack/thread-buffer-store.ts). Private.
  ["slack-thread-buffer", "namespace is reserved for the Slack thread buffer"],
  // Source group labels (src/be/db/session-labels.ts). Private, see PRIVATE_FAMILIES.
  [
    "session-labels",
    "namespace is reserved for session source labels; GET /api/session-tree returns them",
  ],
  // What a finished result needs from the person (src/inbox/asks.ts). Private.
  ["inbox-ask", "namespace is reserved for the asks of the inbox; GET /api/inbox returns them"],
  // Slack profile emails read from users.info (src/slack/enrich.ts). They decide the
  // email-domain allowlist and the Slack-to-user auto-link, so only the API writes them.
  [
    "integration:user-enrichment",
    "namespace is reserved for integration profile enrichment; the API writes it from the provider",
  ],
  // Linear agent sessions (src/linear/sync.ts, src/linear/oauth.ts): session members, elicitations,
  // prompt dedupe and the bot app user id. A forged row could steer a task into another session.
  [
    "integration:linear",
    "namespace is reserved for the Linear integration; it writes these rows from Linear webhooks and OAuth",
  ],
  // Recorded results of scripts' keyed tool calls (src/be/scripts/tool-call-idempotency.ts). Private.
  [
    "tool-call-idempotency",
    "namespace is reserved for tool call idempotency records; send an Idempotency-Key to /api/mcp-bridge",
  ],
  // Kapso number routing and inbound dedupe (src/integrations/kapso/config.ts).
  [
    "integrations:kapso",
    "namespace is reserved for Kapso routing; use register-kapso-number or unregister-kapso-number",
  ],
  // Chat SDK channel routing (src/integrations/chat-sdk/router.ts). `channel-settings` stays writable.
  [
    "integrations:chat:channels",
    "namespace is reserved for chat channel routing; use register-chat-channel or unregister-chat-channel",
  ],
]);

/**
 * Reserved families that generic KV callers may not read either. Their rows
 * hold data that another route returns only to callers with access (a
 * source label names a private channel or a DM partner; a buffered Slack
 * reply holds a message from one; an ask repeats the result of a session).
 */
const PRIVATE_FAMILIES = new Set([
  "session-labels",
  "inbox-ask",
  "worker-credential",
  "slack-thread-buffer",
  "slack-feedback",
  // A recorded tool result can hold what only its caller may read.
  "tool-call-idempotency",
]);

/**
 * Private families a Lead agent may still read through generic KV, with the
 * error everyone else gets. A Slack vote names its voter and the task's
 * channel and thread, so only the operator's Lead reads them.
 */
const LEAD_READABLE_FAMILIES = new Map([
  ["slack-feedback", "Slack feedback votes are readable only by a Lead agent"],
]);

/**
 * Families only the Lead may write (and, for `extension:<id>`, that extension).
 * `usecase:<key>` holds the Slack or chat thread a use case reports to; the
 * Lead posts run summaries there, so a worker must not be able to point it at
 * another thread. `workflow-suggest` is the Lead's suggestion ledger; a worker
 * write could fake a decline.
 */
const LEAD_ONLY_FAMILIES = new Set([
  "usecase",
  "workflow-suggest",
  // The private state of one extension installation (`extension:<id>`): the extension writes it
  // through ctx.state (src/tools/kv/kv-write-auth.ts), and from outside only the Lead does, as
  // for an agent's own namespace. No other worker can forge it.
  "extension",
]);

/**
 * Key prefixes only the Lead may write inside a namespace every agent can write. `weekly/` in
 * `dreaming-v2` holds the weekly-dreaming memory backup, apply ledger and skill install state.
 * The Lead's rollback and install act on those rows, so a worker must not be able to forge one.
 */
const LEAD_ONLY_KEY_PREFIXES = new Map([["dreaming-v2", "weekly/"]]);

/** True when a write to `key` in `namespace` needs a Lead agent (`kv.write.any`). */
export function requiresLeadToWrite(namespace: string, key: string): boolean {
  if (LEAD_ONLY_FAMILIES.has(namespace.split(":", 1)[0] ?? "")) return true;
  const prefix = LEAD_ONLY_KEY_PREFIXES.get(namespace);
  return prefix !== undefined && key.startsWith(prefix);
}

export function isReservedNamespace(namespace: string): boolean {
  return reservedNamespaceError(namespace) !== null;
}

export function reservedNamespaceError(namespace: string): string | null {
  for (const [family, error] of RESERVED_FAMILIES) {
    if (namespace === family || namespace.startsWith(`${family}:`)) return error;
  }
  return null;
}

/** The error a generic KV read of a private family gets, or null. */
export function privateNamespaceError(
  namespace: string,
  caller: { isLead?: boolean } = {},
): string | null {
  const family = namespace.split(":", 1)[0] ?? "";
  if (!PRIVATE_FAMILIES.has(family)) return null;
  const leadError = LEAD_READABLE_FAMILIES.get(family);
  if (leadError) return caller.isLead ? null : leadError;
  return reservedNamespaceError(namespace);
}

export function reservedRoomKeyError(key: string): string | null {
  return key.startsWith("_room/")
    ? "room snapshot keys are reserved; use the room endpoints"
    : null;
}

/** Scrub durable state before generic KV reads return it. */
export function scrubReservedRead(namespace: string, value: unknown): unknown {
  return namespace.split(":", 1)[0] === "durable" ? scrubObject(value) : value;
}
