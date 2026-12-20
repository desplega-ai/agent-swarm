/**
 * Runtime operations that an administrator can grant to one installed extension version.
 *
 * Each named operation is the MCP tool behind a `ctx.swarm` method that the extension runtime
 * exposes today. The list holds only what the shipped packages call: database reads, config
 * reads, task reads, notifications and the System One decision. A shared-state grant names one
 * exact `ext:` KV namespace, for example `kv-namespace:ext:comms-gate`. Wildcards, private
 * namespaces and Lead authority are never grantable.
 */
export const EXTENSION_RUNTIME_OPERATIONS = [
  "db-query", // ctx.swarm.db_query
  "get-config", // ctx.swarm.config_get
  "get-tasks", // ctx.swarm.task_list
  "slack-post", // ctx.swarm.slack_post
  "system-one-decide", // ctx.swarm.systemOne_decide
] as const;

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

/** The most grants one installation can hold. */
export const MAX_RUNTIME_GRANTS = 64;

/** `ext:` and a name that starts with an ASCII letter or digit. No wildcard character matches. */
const SHARED_STATE_NAMESPACE = /^ext:[A-Za-z0-9][A-Za-z0-9._:-]{0,507}$/;

/** True for a named operation or for an exact `kv-namespace:ext:<namespace>` grant. */
export function isGrantableRuntimeOperation(operation: string): boolean {
  if ((EXTENSION_RUNTIME_OPERATIONS as readonly string[]).includes(operation)) return true;
  return (
    operation.startsWith(SHARED_STATE_GRANT_PREFIX) &&
    SHARED_STATE_NAMESPACE.test(operation.slice(SHARED_STATE_GRANT_PREFIX.length))
  );
}
