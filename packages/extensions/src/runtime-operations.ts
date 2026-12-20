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
 * - The workflow tools see, trigger and retry only a workflow that the extension's package
 *   manages, so a run never acts as an agent, the Lead or the operator key.
 * - `script-run` runs only an unchanged script that the extension's package manages.
 */
export const EXTENSION_RUNTIME_OPERATIONS = [
  "db-query", // ctx.swarm.db_query
  "get-config", // ctx.swarm.config_get
  "get-tasks", // ctx.swarm.task_list
  "slack-post", // ctx.swarm.slack_post
  "system-one-decide", // ctx.swarm.systemOne_decide
  "send-task", // ctx.swarm.task_send
  "get-task-details", // ctx.swarm.task_get
  "trigger-workflow", // ctx.swarm.workflow_trigger
  "list-workflows", // ctx.swarm.workflow_list
  "get-workflow", // ctx.swarm.workflow_get
  "list-workflow-runs", // ctx.swarm.workflow_listRuns
  "get-workflow-run", // ctx.swarm.workflow_getRun
  "retry-workflow-run", // ctx.swarm.workflow_retryRun
  "script-run", // ctx.swarm.script_run
] as const;

/** What each grant lets the extension do, in plain words: its reach, not only the call it names. */
export const EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS: Readonly<
  Record<(typeof EXTENSION_RUNTIME_OPERATIONS)[number], string>
> = {
  "db-query": "Run read queries on the swarm database",
  "get-config": "Read swarm configuration values, with secrets masked",
  "get-tasks": "List and read every task",
  "slack-post": "Post messages to Slack",
  "system-one-decide": "Ask System One for a decision",
  "send-task":
    "Ask any agent, the Lead included, to do work in its own words, and choose the model, the effort and the working directory. The task names the extension as its sender.",
  "get-task-details": "Read the tasks that the extension sent, with their output and logs",
  "trigger-workflow":
    "Start the workflows of its own package. Such a run runs only its package scripts (as the extension) and control flow: never agent tasks, messages, LLM calls or other workflows.",
  "list-workflows": "List the workflows of its own package",
  "get-workflow": "Read a workflow of its own package",
  "list-workflow-runs": "List the runs of the workflows of its own package",
  "get-workflow-run": "Read a run of a workflow of its own package, with its trigger data",
  "retry-workflow-run": "Run the failed steps of a run of its own package again",
  "script-run":
    "Run the scripts of its own package from a hook, with all the grants of the extension",
};

/** The calls that start new work. One installation may make at most this many per minute. */
export const EXTENSION_CREATE_OPERATIONS = [
  "send-task",
  "trigger-workflow",
  "retry-workflow-run",
] as const;

/** The most creating calls (EXTENSION_CREATE_OPERATIONS) one installation may make per minute. */
export const EXTENSION_CREATE_CALLS_PER_MINUTE = 60;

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

/** The most `script-run` calls one installation may make per minute. */
export const EXTENSION_SCRIPT_RUNS_PER_MINUTE = 60;

/** The most `script-run` runs of one installation that may be in progress at once. */
export const EXTENSION_CONCURRENT_SCRIPT_RUNS = 8;

/**
 * A count of the runs in progress per installation, in one process. `enter` returns a release
 * function, or null (and counts nothing) while `limit` runs of that installation are in progress.
 */
export function createConcurrencyGate(limit = EXTENSION_CONCURRENT_SCRIPT_RUNS) {
  const running = new Map<string, number>();
  return {
    enter(extensionId: string): (() => void) | null {
      const count = running.get(extensionId) ?? 0;
      if (count >= limit) return null;
      running.set(extensionId, count + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (running.get(extensionId) ?? 1) - 1;
        if (left > 0) running.set(extensionId, left);
        else running.delete(extensionId);
      };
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
