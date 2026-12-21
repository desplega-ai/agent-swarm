import { AsyncLocalStorage } from "node:async_hooks";
import { getCachedWorkflowsByEventName } from "../be/db/workflows/read";
import { getStorage } from "../be/storage";
import type { OntologyEventName } from "../types";
import { ontologyChain, parseOriginChain } from "../utils/origin-chain";
import { getCurrentRequestAuth, getCurrentRunProvenance } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";

export type OntologyOrigin = {
  kind: "user" | "agent" | "script" | "workflow" | "sync" | "system" | "extension";
  runId?: string;
  userId?: string;
  agentId?: string;
  extensionId?: string;
  extensionVersion?: number;
  /** Workflows and actions this write descends from (`workflow:<id>`, `action:<appId>/<name>`). */
  chain: string[];
};

/** The payload of an `app.row.*` or `swarm:task.updated` event, snapshotted inside the write transaction. */
export type OntologyEventPayload = {
  /** Absent on task events. */
  appId?: string;
  /** `swarm:task` on task events. */
  model: string;
  rowId: string;
  op: "created" | "updated" | "deleted";
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  changed: string[];
  origin: OntologyOrigin;
  delivery_id: string;
};

/**
 * Start the workflows whose event trigger matches. Goes straight to
 * `handleEventTrigger`, never `workflowEventBus.emit`, so no `wait` node and no
 * other bus listener sees row or task data. Never throws: it runs from an
 * after-commit hook.
 */
export async function dispatchOntologyEvent(
  name: OntologyEventName,
  payload: OntologyEventPayload,
): Promise<void> {
  try {
    // Lazy: the row store and the task repository load before the workflow engine.
    const [{ handleEventTrigger }, { getExecutorRegistry }] = await Promise.all([
      import("./triggers"),
      import("./index"),
    ]);
    await handleEventTrigger(name, payload, getExecutorRegistry());
  } catch (err) {
    console.error(
      `[workflows] Failed to dispatch ${name} event:`,
      scrubSecrets(err instanceof Error ? err.message : String(err)),
    );
  }
}

const sourceTask = new AsyncLocalStorage<string>();

/** Run `fn` as a write made on behalf of `taskId` (an MCP call's `X-Source-Task-Id`). */
export function withOntologySourceTask<T>(taskId: string | undefined, fn: () => T): T {
  return taskId ? sourceTask.run(taskId, fn) : fn();
}

function parseExtensionActor(
  actor: string | undefined,
): { extensionId: string; extensionVersion?: number } | undefined {
  if (!actor?.startsWith("extension:")) return undefined;
  const rest = actor.slice("extension:".length);
  if (!rest) return undefined;
  const at = rest.lastIndexOf("@");
  if (at <= 0) return { extensionId: rest };
  const version = Number(rest.slice(at + 1));
  return Number.isInteger(version) && version > 0
    ? { extensionId: rest.slice(0, at), extensionVersion: version }
    : { extensionId: rest };
}

/**
 * Who made the current write, for an event's `origin`. `actor` is the row
 * store's (`user:<id>`, `agent:<id>`, `extension:<id>@<version>`, `operator`,
 * `sync:<source>`). The chain joins `rowChain` (a task's own `originChain`)
 * with the caller's: the script run token's, else the task the write was made for.
 */
export async function currentOntologyOrigin(
  actor: string | undefined,
  rowChain: readonly string[] = [],
): Promise<OntologyOrigin> {
  const provenance = getCurrentRunProvenance();
  const auth = getCurrentRequestAuth();
  let callerChain = ontologyChain(provenance?.objectChain);
  if (!callerChain.length) {
    const taskId = sourceTask.getStore() ?? (auth?.kind === "agent" ? auth.taskId : null);
    if (taskId)
      callerChain = parseOriginChain(await getStorage().repos.tasks.findTaskOriginChain(taskId));
  }
  const chain = [...new Set([...rowChain, ...callerChain])];
  const extension = parseExtensionActor(actor);
  const agentId = actor?.startsWith("agent:")
    ? actor.slice("agent:".length)
    : !extension && auth?.kind === "agent"
      ? auth.agentId
      : undefined;
  const userId = actor?.startsWith("user:")
    ? actor.slice("user:".length)
    : !extension && auth?.kind === "user"
      ? auth.userId
      : undefined;
  const who = {
    ...(agentId ? { agentId } : {}),
    ...(userId ? { userId } : {}),
    ...(extension ? extension : {}),
    chain,
  };
  if (actor?.startsWith("sync:")) return { kind: "sync", ...who };
  if (provenance?.sourceScriptRunId)
    return { kind: "script", runId: provenance.sourceScriptRunId, ...who };
  if (provenance?.sourceStepId) return { kind: "workflow", ...who };
  if (extension) return { kind: "extension", ...who };
  if (userId) return { kind: "user", ...who };
  if (agentId) return { kind: "agent", ...who };
  return { kind: "system", ...who };
}

/**
 * Dispatch after the current transaction commits; dropped on rollback. The
 * payload is the snapshot taken inside the transaction; `origin` resolves
 * after commit, still inside the writing request's context.
 */
export function dispatchOntologyEventAfterCommit(
  name: OntologyEventName,
  payload: Omit<OntologyEventPayload, "origin">,
  origin: { actor?: string; rowChain?: readonly string[] },
): void {
  getStorage().afterCommit(async () => {
    try {
      // Most writes have no subscriber: skip the origin lookup (a sync pass writes thousands of rows).
      if ((await getCachedWorkflowsByEventName(name)).length === 0) return;
      const resolved = await currentOntologyOrigin(origin.actor, origin.rowChain);
      await dispatchOntologyEvent(name, { ...payload, origin: resolved });
    } catch (err) {
      console.error(
        `[workflows] Failed to resolve ${name} event origin:`,
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  });
}
