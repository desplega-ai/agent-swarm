import { isTerminalTaskStatus, type RuntimeInstance, type RuntimePool } from "../../types";
import { getTaskById } from "../db";
import { getStorage } from "../storage";

export async function rotatingRuntimes(
  poolId: string,
  expiresBy: string,
  now: Date,
  maxContinuousSec?: number,
): Promise<Set<string>> {
  const configured = Number(process.env.RUNTIME_ROTATE_BEFORE_SEC);
  const beforeSec = Number.isInteger(configured) && configured > 0 ? configured : 600;
  const rotateAt =
    maxContinuousSec === undefined
      ? null
      : new Date(now.getTime() - Math.max(0, maxContinuousSec - beforeSec) * 1000).toISOString();
  return new Set(
    await getStorage().repos.runtimePools.listRotatingRuntimeIds(poolId, expiresBy, rotateAt),
  );
}

/**
 * Whether the runtime still runs an image its always-on pool has left. Other runtimes pick up a
 * new image at their next start. A runtime with a persistent workspace also stays: its replacement
 * would run beside it, so it could not mount the same volume.
 */
export function isOutdated(pool: RuntimePool, runtime: RuntimeInstance): boolean {
  return (
    pool.lifecycle === "idle" &&
    (pool.minRuntimes > 0 || pool.idleMinutes === null) &&
    runtime.poolId === pool.id &&
    runtime.status !== "offline" &&
    !!runtime.image &&
    !!pool.image &&
    runtime.image !== pool.image &&
    !(pool.workspace && runtime.workspaceSlot !== null)
  );
}

type AgentRuntime = RuntimeInstance & { isLive: boolean };

/** Whether an agent still has a runtime on an old image to fall back on. */
export function hasOutdated(pool: RuntimePool, agentRuntimes: AgentRuntime[]): boolean {
  return agentRuntimes.some((r) => r.isLive && isOutdated(pool, r));
}

/** Whether an agent needs its first runtime on the new image. Demand and the floor start the rest. */
export function needsReplacement(pool: RuntimePool, agentRuntimes: AgentRuntime[]): boolean {
  return (
    hasOutdated(pool, agentRuntimes) &&
    !agentRuntimes.some((r) => r.image === pool.image && (r.isLive || r.status === "provisioning"))
  );
}

/**
 * The outdated runtime an agent can do without: one at a time, idle ones first, while a runtime on
 * the new image takes work and no other one is starting.
 */
export function replacedRuntime(
  pool: RuntimePool,
  agentRuntimes: AgentRuntime[],
): RuntimeInstance | undefined {
  const serving = agentRuntimes.some(
    (r) => r.image === pool.image && r.isLive && !r.draining && r.credentialReady !== false,
  );
  if (!serving || agentRuntimes.some((r) => r.status === "provisioning")) return undefined;
  const rank = (r: RuntimeInstance) => (r.idleSince ? 0 : 2) + (r.draining ? 0 : 1);
  return agentRuntimes
    .filter((r) => r.status === "active" && isOutdated(pool, r))
    .sort((a, b) => rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt))[0];
}

export async function isRuntimeWanted(
  pool: RuntimePool,
  runtime: RuntimeInstance,
  rotating: boolean,
  remaining: number,
  now: Date,
): Promise<boolean> {
  if (!pool.enabled || runtime.draining || rotating) return false;
  if (
    pool.lifecycle === "idle" &&
    pool.idleMinutes !== null &&
    runtime.idleSince &&
    now.getTime() - Date.parse(runtime.idleSince) >= pool.idleMinutes * 60_000 &&
    remaining > pool.minRuntimes
  )
    return false;
  const task = runtime.taskId ? await getTaskById(runtime.taskId) : null;
  return !(pool.lifecycle === "per-task" && task && isTerminalTaskStatus(task.status));
}
