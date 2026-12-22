/**
 * Runtime operations that an administrator can grant to one installed extension version.
 *
 * Each named operation is the MCP tool behind a `ctx.swarm` method that the extension runtime
 * exposes. A shared-state grant names one exact `ext:` KV namespace, for example
 * `kv-namespace:ext:comms-gate`. Wildcards, private namespaces and Lead authority are never
 * grantable.
 *
 * A grant for a tool is consent for the RBAC checks inside that tool (src/rbac/can.ts). The tool
 * still limits an extension to its own work, and records the extension as the actor
 * (runbooks/extensions.md, "Runtime grants"). The task, workflow and script tools:
 * - `send-task` creates a task with the extension as its creator, and `get-task-details` reads
 *   only a task that the extension created.
 * - The workflow tools read only a workflow that the extension's package manages, and its runs.
 *   `trigger-workflow` starts a run of such a workflow, and `retry-workflow-run` retries a run
 *   that the running version started. Only from a hook, and the run executes only the nodes of
 *   EXTENSION_RUN_NODE_TYPES (src/workflows/extension-run-nodes.ts).
 * - `script-run` runs only an unchanged script that the extension's package manages.
 * - The app data tools (`app-list`, `app-get`, `app-query`, `app-rows-list`, `app-row-get`,
 *   `app-row-create`, `app-rows-create`, `app-row-patch`, `app-row-delete`, `app-rows-delete`)
 *   read and write only apps that the extension's package currently manages (`extension_assets`
 *   state `managed`). Row writes record the extension as the actor.
 * - The memory tools (`memory-search`, `memory-get`, `memory-store`, `memory-edit`,
 *   `memory-delete`) act only on private memories that the extension itself created.
 *   `memory-read-swarm` is a separate grant for reading shared swarm memories through
 *   `memory-search` and `memory-get`.
 * - The chat and human input tools: `slack-post` keeps its existing Slack targets (channels and
 *   direct messages); `slack-start-thread` and `chat-post` post only to verified channels (never
 *   direct messages or group DMs); `slack-update` edits only Slack messages the extension posted;
 *   `request-human-input` and `cancel-approval-request` create or cancel only detached human
 *   approval requests owned by the extension (no config questions).
 */
export const EXTENSION_RUNTIME_OPERATIONS = [
  "db-query", // ctx.swarm.db_query
  "get-config", // ctx.swarm.config_get
  "get-tasks", // ctx.swarm.task_list
  "slack-post", // ctx.swarm.slack_post
  "system-one-decide", // ctx.swarm.systemOne_decide
  "send-task", // ctx.swarm.task_send
  "get-task-details", // ctx.swarm.task_get
  "list-workflows", // ctx.swarm.workflow_list
  "get-workflow", // ctx.swarm.workflow_get
  "list-workflow-runs", // ctx.swarm.workflow_listRuns
  "get-workflow-run", // ctx.swarm.workflow_getRun
  "trigger-workflow", // ctx.swarm.workflow_trigger
  "retry-workflow-run", // ctx.swarm.workflow_retryRun
  "script-run", // ctx.swarm.script_run
  "app-list", // ctx.swarm.app_list
  "app-get", // ctx.swarm.app_get
  "app-query", // ctx.swarm.app_query
  "app-rows-list", // ctx.swarm.app_rows_list
  "app-row-get", // ctx.swarm.app_row_get
  "app-row-create", // ctx.swarm.app_row_create
  "app-rows-create", // ctx.swarm.app_rows_create
  "app-row-patch", // ctx.swarm.app_row_patch
  "app-row-delete", // ctx.swarm.app_row_delete
  "app-rows-delete", // ctx.swarm.app_rows_delete
  "memory-search", // ctx.swarm.memory_search (own memories)
  "memory-get", // ctx.swarm.memory_get (own memories)
  "memory-read-swarm", // shared swarm memories on ctx.swarm.memory_search and ctx.swarm.memory_get
  "memory-store", // ctx.swarm.memory_store (own memories)
  "memory-edit", // ctx.swarm.memory_edit (own memories)
  "memory-delete", // ctx.swarm.memory_delete (own memories)
  "task-content-read", // full task text, output, metadata and requester in task hooks
  "slack-start-thread", // ctx.swarm.slack_startThread (channels only, no DMs)
  "slack-update", // ctx.swarm.slack_update (own posted messages only)
  "chat-post", // ctx.swarm.chat_post (channels/threads only, no DMs or attachments)
  "request-human-input", // ctx.swarm.request_humanInput (detached, no config questions)
  "cancel-approval-request", // ctx.swarm.approval_cancel (own pending requests only)
] as const;

/** Runtime grant that allows hooks to read full task content instead of the reduced task shape. */
export const TASK_CONTENT_READ_OPERATION = "task-content-read" as const;

/**
 * Grantable operations in EXTENSION_RUNTIME_OPERATIONS that control scope or hook visibility
 * rather than naming a standalone MCP tool.
 */
export const EXTENSION_SCOPE_OPERATIONS = [
  "memory-read-swarm",
  TASK_CONTENT_READ_OPERATION,
] as const;

/**
 * The operations that give an extension the same answers as the legacy `ext:` agent it ran as
 * before. The first upgrade of a legacy installation keeps only these without an admin, and an
 * exact shared `ext:` namespace: a `pre` hook fails open, so a gate that reads less would silently
 * stop to block. Add an operation here only after you compared both paths. An operation that is
 * not listed waits for an admin. Not listed on purpose: `get-tasks`, because it ignores the filters
 * that only GET /api/tasks has (`agentId`, `offset`, `source`).
 */
export const EXTENSION_EQUAL_REACH_OPERATIONS: readonly (typeof EXTENSION_RUNTIME_OPERATIONS)[number][] =
  ["db-query", "get-config", "slack-post", "system-one-decide", TASK_CONTENT_READ_OPERATION];

/** What each grant lets the extension do, in plain words: its reach, not only the call it names. */
export const EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS: Readonly<
  Record<(typeof EXTENSION_RUNTIME_OPERATIONS)[number], string>
> = {
  "db-query":
    "Run read queries on the swarm database. Can read every memory, private ones included.",
  "get-config": "Read swarm configuration values, with secrets masked",
  "get-tasks": "List and read every task, with only the filters of get-tasks",
  "slack-post": "Post a message or card to Slack (channels and direct messages) as this extension",
  "system-one-decide": "Ask System One for a decision",
  "send-task":
    "Ask any agent, the Lead included, to do work in its own words, and choose the model, the effort and the working directory. The task names the extension as its sender.",
  "get-task-details":
    "Read the tasks that the extension sent, with their output and logs. This includes their retries and the follow-ups of a human reply, of the Lead and of a budget refusal.",
  "list-workflows": "List the workflows of this extension",
  "get-workflow": "Read a workflow of this extension",
  "list-workflow-runs": "List the runs of the workflows of this extension",
  "get-workflow-run": "Read a run of a workflow of this extension, with its trigger data",
  "trigger-workflow":
    "Start a run of a workflow of this extension from a hook. The run acts as the extension and runs only its scripts and control flow.",
  "retry-workflow-run":
    "Retry a failed run of a workflow of this extension that its running version started, from a hook",
  "script-run":
    "Run the scripts of this extension from a hook, with all the grants of the extension",
  "app-list": "List the apps of this extension",
  "app-get": "Read an app of this extension, its definition and sync status",
  "app-query": "Run a named query on an app of this extension",
  "app-rows-list": "List rows of an app of this extension",
  "app-row-get": "Read a row of an app of this extension",
  "app-row-create": "Create a row in an app of this extension",
  "app-rows-create": "Create up to 500 rows in an app of this extension",
  "app-row-patch": "Update a row in an app of this extension",
  "app-row-delete": "Delete a row from an app of this extension",
  "app-rows-delete": "Delete matching rows from an app of this extension",
  "memory-search": "Search the memories that this extension created",
  "memory-get": "Read the memories that this extension created",
  "memory-read-swarm":
    "Read the shared memories that agents and people wrote, through memory-search and memory-get. Private memories of agents and people stay unreadable.",
  "memory-store": "Store private memories owned by this extension",
  "memory-edit": "Edit or move memories that this extension created",
  "memory-delete": "Delete memories that this extension created",
  "task-content-read":
    "Read the full text, output, and metadata of every task in task hooks (does not cover pre.task.create or tool-call hooks)",
  "slack-start-thread":
    "Start a new thread in a Slack channel as this extension (channels only, no direct messages or group DMs)",
  "slack-update": "Edit a Slack message that this extension posted",
  "chat-post":
    "Post text or a card to a verified Chat SDK channel or thread with a sender prefix naming this extension (channels only, no direct messages, group DMs, or file attachments)",
  "request-human-input":
    "Create a detached human approval request titled with this extension's name (no config questions)",
  "cancel-approval-request": "Cancel a pending approval request that this extension created",
};

/**
 * The calls that start new work. One installation may make at most this many per minute, all of
 * them together. The `agent-task` nodes of a workflow that acts as the extension count too
 * (src/extensions/extension-task.ts): a run can loop.
 */
export const EXTENSION_CREATE_OPERATIONS = [
  "send-task",
  "trigger-workflow",
  "retry-workflow-run",
] as const;

/** The most creating calls (EXTENSION_CREATE_OPERATIONS) one installation may make per minute. */
export const EXTENSION_CREATE_CALLS_PER_MINUTE = 60;

/** Memory write operations that share a per-minute limit per installation. */
export const EXTENSION_MEMORY_WRITE_OPERATIONS = [
  "memory-store",
  "memory-edit",
  "memory-delete",
] as const;

/** The most memory writes (EXTENSION_MEMORY_WRITE_OPERATIONS) one installation may make per minute. */
export const EXTENSION_MEMORY_WRITES_PER_MINUTE = 60;

/** Maximum UTF-8 byte length of memory content an extension may store or edit (16 KB). */
export const EXTENSION_MEMORY_CONTENT_MAX_BYTES = 16 * 1024;

/** Chat and human-input creating operations that share a per-minute limit per installation. */
export const EXTENSION_CHAT_POST_OPERATIONS = [
  "slack-post",
  "slack-start-thread",
  "slack-update",
  "chat-post",
  "request-human-input",
] as const;

/** The most chat and human-input posts (EXTENSION_CHAT_POST_OPERATIONS) one installation may make per minute. */
export const EXTENSION_CHAT_POSTS_PER_MINUTE = 60;

/**
 * A sliding window of creating calls per installation, in one process. `take` records a call and
 * returns true, or returns false (and records nothing) after `limit` calls in the last `windowMs`.
 */
export function createCallLimiter(limit = EXTENSION_CREATE_CALLS_PER_MINUTE, windowMs = 60_000) {
  const calls = new Map<string, number[]>();
  return {
    take(extensionId: string, now = Date.now()): boolean {
      const recent = (calls.get(extensionId) ?? []).filter((at) => now - at < windowMs);
      const allowed = recent.length < limit;
      if (allowed) recent.push(now);
      calls.set(extensionId, recent);
      return allowed;
    },
  };
}

/**
 * The most script runs one installation may start per minute, in one process: its `script-run`
 * calls and the `swarm-script` nodes of the workflow runs that it starts or retries, together.
 */
export const EXTENSION_SCRIPT_RUNS_PER_MINUTE = 60;

/**
 * The most workflow runs that one installation started or retried and that are in progress
 * (running or waiting) at once. `trigger-workflow` and `retry-workflow-run` refuse past it. Runs
 * that a person, a schedule or a webhook starts do not count.
 */
export const EXTENSION_ACTIVE_RUNS = 8;

/** The most items of one `foreach` in a workflow run that an installation started or retried. */
export const EXTENSION_RUN_FOREACH_ITEMS = 16;

/**
 * The most script runs of one installation that may be in progress at once, in one process. The
 * count covers every run that acts as the extension: `script-run` from a hook, the `swarm-script`
 * nodes of its package workflows and its scheduled scripts.
 */
export const EXTENSION_CONCURRENT_SCRIPT_RUNS = 8;

/** The longest a workflow node of an extension waits for a free run slot. */
export const EXTENSION_SCRIPT_RUN_WAIT_MS = 60_000;

/**
 * The most runs of one installation that may wait for a slot at once. A run past it is refused
 * at once: each waiter holds a timer and a workflow step.
 */
export const EXTENSION_SCRIPT_RUN_QUEUE = 4 * EXTENSION_CONCURRENT_SCRIPT_RUNS;

/**
 * How long a workflow node with a time budget of `budgetMs` waits for a slot: half its budget,
 * at most EXTENSION_SCRIPT_RUN_WAIT_MS. The step watchdog counts the wait too, so the wait ends
 * first, with an error that names the limit.
 */
export function extensionScriptRunWaitMs(budgetMs: number): number {
  return Math.min(EXTENSION_SCRIPT_RUN_WAIT_MS, Math.floor(budgetMs / 2));
}

/** The time budget a run keeps after it waited `waitedMs` for its slot: the rest, never 0. */
export function scriptTimeLeftMs(budgetMs: number, waitedMs: number): number {
  return Math.max(1, budgetMs - waitedMs);
}

/** No run slot of the installation was free, or none became free within the wait. */
export class TooManyScriptRunsError extends Error {
  readonly code = "too_many_runs";
}

/**
 * A count of the runs in progress per installation, in one process, with a first-in, first-out
 * queue. `run` starts `task` in a free slot, with the time it waited for it, and frees the slot
 * when `task` settles. While `limit` runs are in progress, it waits up to `waitMs` for a slot,
 * then rejects with TooManyScriptRunsError. It rejects at once with `waitMs` 0, or when
 * `maxWaiting` runs of the installation already wait. An abort of `signal` takes the waiter out
 * of the queue. A freed slot goes to the oldest waiter, so a new run never jumps the queue.
 */
export function createConcurrencyGate(
  limit = EXTENSION_CONCURRENT_SCRIPT_RUNS,
  maxWaiting = EXTENSION_SCRIPT_RUN_QUEUE,
) {
  const running = new Map<string, number>();
  const waiting = new Map<string, Array<() => void>>();

  const free = (key: string) => {
    const next = waiting.get(key)?.[0];
    // The slot goes to the oldest waiter: the count stays the same.
    if (next) return next();
    const left = (running.get(key) ?? 1) - 1;
    if (left > 0) running.set(key, left);
    else running.delete(key);
  };

  // A waiter exists only while `limit` runs are in progress, so a free slot never has a queue.
  // Resolves to the milliseconds the run waited.
  const slot = (key: string, waitMs: number, signal?: AbortSignal) =>
    new Promise<number>((resolve, reject) => {
      signal?.throwIfAborted();
      const count = running.get(key) ?? 0;
      if (count < limit) {
        running.set(key, count + 1);
        return resolve(0);
      }
      const queue = waiting.get(key) ?? [];
      const refuse = (why: string) =>
        new TooManyScriptRunsError(
          `Too many runs: an extension may have at most ${limit} script runs in progress at once, from hooks, workflows and schedules together. ${why}`,
        );
      if (waitMs <= 0) return reject(refuse("Wait for a run to end."));
      if (queue.length >= maxWaiting) {
        return reject(refuse(`${queue.length} runs already wait for a slot.`));
      }
      waiting.set(key, queue);
      const startedAt = Date.now();
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const at = queue.indexOf(take);
        if (at >= 0) queue.splice(at, 1);
        if (queue.length === 0) waiting.delete(key);
      };
      const take = () => {
        leave();
        resolve(Date.now() - startedAt);
      };
      const onAbort = () => {
        leave();
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        leave();
        reject(refuse(`No run ended within ${waitMs} ms.`));
      }, waitMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(take);
    });

  return {
    async run<T>(
      key: string,
      task: (waitedMs: number) => Promise<T>,
      options: { waitMs?: number; signal?: AbortSignal } = {},
    ): Promise<T> {
      const waitedMs = await slot(key, options.waitMs ?? 0, options.signal);
      try {
        return await task(waitedMs);
      } finally {
        free(key);
      }
    },
  };
}

/**
 * Tools that no grant ever opens to an extension, also when a grant row exists: configuration
 * and secrets, people, roles and credentials, the extension lifecycle, runtime pools, and every
 * write of code or schema (scripts, workflows, schedules, skills, MCP servers, prompt templates,
 * app schemas, pages, Slack channels). Every tool that is not grantable is refused too, so this
 * list is a second wall: a later edit of EXTENSION_RUNTIME_OPERATIONS cannot open these.
 */
export const EXTENSION_DENIED_OPERATIONS = [
  "set-config",
  "delete-config",
  "list-config",
  "manage-user",
  "user-roles",
  "credential-bindings",
  "get-oauth-access-token",
  "script-apis",
  "script-connections",
  "script-upsert",
  "script-delete",
  "create-workflow",
  "update-workflow",
  "patch-workflow",
  "patch-workflow-node",
  "delete-workflow",
  "create-schedule",
  "delete-schedule",
  "skill-create",
  "skill-update",
  "skill-delete",
  "skill-install",
  "skill-install-remote",
  "set-prompt-template",
  "delete-prompt-template",
  "app-upsert",
  "app-patch",
  "app-patch-node",
  "app-rollback",
  "create_page",
  "delete-page",
  "slack-create-channel",
  "slack-invite-to-channel",
  "slack-archive-channel",
  "slack-delete",
  "create-channel",
  "delete-channel",
] as const;

/** Tool name prefixes that EXTENSION_DENIED_OPERATIONS covers as a whole family. */
export const EXTENSION_DENIED_PREFIXES = [
  "extension-",
  "runtime-pool-",
  "runtime-controller-",
  "mcp-server-",
] as const;

/** True for a tool that no grant opens to an extension (EXTENSION_DENIED_OPERATIONS). */
export function isDeniedRuntimeOperation(operation: string): boolean {
  return (
    (EXTENSION_DENIED_OPERATIONS as readonly string[]).includes(operation) ||
    EXTENSION_DENIED_PREFIXES.some((prefix) => operation.startsWith(prefix))
  );
}

/** Prefix of a grant for one exact shared KV namespace. */
export const SHARED_STATE_GRANT_PREFIX = "kv-namespace:";

/**
 * The KV operations behind `ctx.state` and `ctx.swarm.kv_*` (`kv_list` included). An extension
 * that runs as itself needs no grant for them, because each call is limited to one namespace:
 * its own private state namespace (`extensionStateNamespace`) needs nothing, and a shared `ext:`
 * namespace needs a `kv-namespace:` grant. Every other namespace is refused. Each KV tool asks
 * this per call (src/tools/kv/kv-read-auth.ts, src/tools/kv/kv-write-auth.ts).
 */
export const EXTENSION_STATE_OPERATIONS = [
  "kv-get",
  "kv-set",
  "kv-incr",
  "kv-delete",
  "kv-list",
] as const;

/** The private KV namespace of one installation. The API refuses writes from every other caller. */
export function extensionStateNamespace(extensionId: string): string {
  return `extension:${extensionId}`;
}

/**
 * The owner ID stored in `agent_memory.agentId` for memories that an installation creates.
 * Uses `extension:<id>` so memories persist across version upgrades and no agent or header can
 * claim it (`claimsExtensionActor`). Version rows and events record `extensionActorId`.
 */
export function extensionMemoryOwner(extensionId: string): string {
  return extensionStateNamespace(extensionId);
}

/**
 * The actor ID that records what one version of an installation did: the creator of a task it
 * sends, the agent of a script run, the trigger of a workflow run. No agent has this ID.
 */
export function extensionActorId(binding: { extensionId: string; version: number }): string {
  return `extension:${binding.extensionId}@${binding.version}`;
}

/**
 * True for a value that claims an extension's actor ID (`extension:` and anything). Only the
 * extension principal path writes such a value: an agent ID, a request header and a
 * `pre.task.create` rewrite of `creatorAgentId` that claim it are refused.
 */
export function claimsExtensionActor(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("extension:");
}

const SENDER_LINE_TAIL =
  "not by a person or an agent. It holds only its granted rights. Do not use your own rights for it beyond the task.";

/** The fixed first line of a task that an extension sends, so the assignee sees the sender. */
export function extensionSenderLine(sender: {
  name: string;
  extensionId: string;
  version: number;
}): string {
  return `Sent by extension ${sender.name} (${sender.extensionId}@${sender.version}), ${SENDER_LINE_TAIL}`;
}

/** `text` after `extensionSenderLine`: the stored text of a task that the extension creates. */
export function withExtensionSenderLine(
  sender: Parameters<typeof extensionSenderLine>[0],
  text: string,
): string {
  return `${extensionSenderLine(sender)}\n\n${text}`;
}

const SENDER_LINE = new RegExp(
  `^Sent by extension [^\n]* \\([^\n]*@\\d+\\), ${SENDER_LINE_TAIL.replace(/\./g, "\\.")}\n\n`,
);

/** `text` without a leading `extensionSenderLine`: for comparing and titling the task itself. */
export function withoutSenderLine(text: string): string {
  return text.replace(SENDER_LINE, "");
}

/** True when `actorId` is `extensionActorId` of the installation, for any of its versions. */
export function isExtensionActor(actorId: string | null | undefined, extensionId: string): boolean {
  return !!actorId?.startsWith(`extension:${extensionId}@`);
}

/** The most grants one installation can hold. */
export const MAX_RUNTIME_GRANTS = 64;

/** `ext:` and a name that starts with an ASCII letter or digit. No wildcard character matches. */
const SHARED_STATE_NAMESPACE = /^ext:[A-Za-z0-9][A-Za-z0-9._:-]{0,507}$/;

/**
 * True for a named operation or for an exact `kv-namespace:ext:<namespace>` grant. False for a
 * denied tool (`isDeniedRuntimeOperation`), whatever the other lists hold.
 */
export function isGrantableRuntimeOperation(operation: string): boolean {
  if (isDeniedRuntimeOperation(operation)) return false;
  if ((EXTENSION_RUNTIME_OPERATIONS as readonly string[]).includes(operation)) return true;
  return (
    operation.startsWith(SHARED_STATE_GRANT_PREFIX) &&
    SHARED_STATE_NAMESPACE.test(operation.slice(SHARED_STATE_GRANT_PREFIX.length))
  );
}

/** True for a grantable operation that is not in EXTENSION_EQUAL_REACH_OPERATIONS. */
export function reachesLessThanLegacy(operation: string): boolean {
  return (
    isGrantableRuntimeOperation(operation) &&
    !operation.startsWith(SHARED_STATE_GRANT_PREFIX) &&
    !(EXTENSION_EQUAL_REACH_OPERATIONS as readonly string[]).includes(operation)
  );
}

/** `operation`, with the reason when a legacy installation loses reach on it: `name (reason)`. */
export function withReachReason(operation: string): string {
  if (!reachesLessThanLegacy(operation)) return operation;
  const does =
    EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS[
      operation as (typeof EXTENSION_RUNTIME_OPERATIONS)[number]
    ];
  const [first = ""] = does.split(/\.(?:\s|$)/);
  return `${operation} (less than the legacy agent can do: ${first.charAt(0).toLowerCase()}${first.slice(1)})`;
}
