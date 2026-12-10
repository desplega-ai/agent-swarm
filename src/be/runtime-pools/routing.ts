import type { TaskModelPinFields } from "../../tasks/model-pin";
import type { Agent, AgentTask, RuntimePool } from "../../types";
import { isMultiRuntimeEnabled } from "../../utils/multi-runtime";
import { isRuntimePoolsEnabled } from "../../utils/runtime-pools-flag";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { workflowEventBus } from "../../workflows/event-bus";
import { canClaim } from "../budget-admission";
import {
  assignUnassignedTaskPending,
  checkDependencies,
  createLogEntry,
  getAllAgents,
  getIdleWorkersWithCapacity,
  getTaskById,
  getUnassignedPoolTasks,
  isAgentEligibleForTask,
  MAX_EMPTY_POLLS,
  releaseTask,
} from "../db";
import { rowToAgentTask } from "../db/tasks/read";
import { resolveGroupForAgent } from "../model-group-resolution";
import { checkProfileForAgent, runtimeReadsRepoSecrets } from "../model-profile-check";
import { poolTaskRunsOnHarness } from "../model-validation";
import {
  agentsWithLiveRuntime,
  liveRuntimeAuthModes,
  runtimeStaleThresholdMinutes,
} from "../multi-runtime";
import { getStorage } from "../storage";
import { listRuntimePools } from "./db";
import { isRuntimePoolWakeable } from "./reachability";

function nonnegativeEnv(key: string, fallback: number): number {
  const raw = process.env[key]?.trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= 0 ? n : fallback;
}

function positiveEnv(key: string, fallback: number): number {
  const raw = process.env[key]?.trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n > 0 ? n : fallback;
}

async function eligibleRuntimeSlots(agentId?: string): Promise<Map<string, number>> {
  const runtimes = await getStorage().repos.runtimePools.listEligibleRuntimeSlots(
    new Date(Date.now() - runtimeStaleThresholdMinutes() * 60000).toISOString(),
    agentId,
  );
  return new Map(runtimes.map((runtime) => [runtime.agent_id, runtime.free_slots]));
}

/** A worker the router hands pool tasks to now. Legacy workers at the empty-poll limit would exit on their next poll. */
function isWarmWorker(
  agent: Agent,
  enabled: boolean,
  withLiveRuntime: Set<string> | null,
): boolean {
  return (
    !agent.isLead &&
    agent.status !== "offline" &&
    agent.status !== "waiting_for_credentials" &&
    (enabled || (agent.emptyPollCount ?? 0) < MAX_EMPTY_POLLS) &&
    (withLiveRuntime === null || withLiveRuntime.has(agent.id))
  );
}

/** A worker the router can wake for a pool task: its runtime pool is wakeable. */
function isWakeWorker(agent: Agent, pools: RuntimePool[], now: Date): boolean {
  if (agent.isLead || agent.status === "waiting_for_credentials" || !agent.runtimePoolId)
    return false;
  const pool = pools.find((p) => p.id === agent.runtimePoolId);
  return pool !== undefined && isRuntimePoolWakeable(pool, now);
}

type PoolTaskFields = Pick<
  AgentTask,
  | "routingAffinity"
  | "routingAffinityInvalid"
  | "profile"
  | "modelGroup"
  | "vcsRepo"
  | "fallbackHops"
> &
  TaskModelPinFields;

/**
 * Whether a pool task fits an agent, free slots aside: routing affinity, harness, and
 * (for an explicit `profile` or model group) the profile check, as on the poll's
 * unassigned scan. A runtime token's config read may omit secret repo rows while a
 * shared-key runtime reads them, so judge the config each runtime that could start
 * the task gets: every live runtime, plus the token a woken runtime is minted for a
 * wake. `runtimeAuthModes` null: no runtimes, the agent reads its own config. Memoized.
 */
function poolTaskFit(
  runtimeAuthModes: Map<string, boolean[]> | null,
): (agent: Agent, task: PoolTaskFields, viaWake: boolean) => Promise<boolean> {
  const secretViews = (agent: Agent, viaWake: boolean): boolean[] => {
    if (runtimeAuthModes === null) return [true];
    const tokenView = runtimeReadsRepoSecrets(agent);
    const views = (runtimeAuthModes.get(agent.id) ?? []).map((runtimeToken) =>
      runtimeToken ? tokenView : true,
    );
    if (viaWake || !views.length) views.push(tokenView);
    return [...new Set(views)];
  };
  const profileOk = new Map<string, boolean>();
  const passesProfileCheck = async (
    agent: Agent,
    task: PoolTaskFields,
    viaWake: boolean,
  ): Promise<boolean> => {
    // A model group task waits for an agent with a member that passes; a hop's
    // resume names its member as `profile`, which wins.
    const profile = task.profile;
    const group = profile ? undefined : task.modelGroup;
    if (!profile && !group) return true;
    for (const includeRepoSecrets of secretViews(agent, viaWake)) {
      const memoKey = JSON.stringify([
        agent.id,
        profile ? "profile" : "group",
        profile ?? group,
        task.vcsRepo ?? null,
        includeRepoSecrets,
      ]);
      let ok = profileOk.get(memoKey);
      if (ok === undefined) {
        if (profile) {
          const result = await checkProfileForAgent(agent.id, profile, {
            vcsRepo: task.vcsRepo,
            includeRepoSecrets,
            fallbacks: false,
          });
          ok = result?.ok !== false;
        } else {
          const resolution = await resolveGroupForAgent(group as string, agent.id, {
            vcsRepo: task.vcsRepo,
            includeRepoSecrets,
          });
          ok = resolution.kind !== "none";
        }
        profileOk.set(memoKey, ok);
      }
      if (!ok) return false;
    }
    return true;
  };
  return async (agent, task, viaWake) =>
    isAgentEligibleForTask(agent, task) &&
    (await poolTaskRunsOnHarness(task, agent.harnessProvider ?? agent.provider ?? null)) &&
    (await passesProfileCheck(agent, task, viaWake));
}

/**
 * Whether the router could hand `task` to some worker now or by a wake, free slots
 * aside (a busy worker takes it once a slot frees). Same worker filters and profile
 * check as `routePoolTasks`. With `harness`, only a worker known to run that harness
 * counts: one with no harness recorded passes the router's check, but may run another.
 */
export async function hasPoolWorkerFor(
  task: PoolTaskFields,
  opts: { harness?: string } = {},
): Promise<boolean> {
  const enabled = isRuntimePoolsEnabled() && isMultiRuntimeEnabled();
  const now = new Date();
  const pools = enabled ? await listRuntimePools() : [];
  const withLiveRuntime = enabled
    ? new Set((await eligibleRuntimeSlots()).keys())
    : isMultiRuntimeEnabled()
      ? await agentsWithLiveRuntime()
      : null;
  const fits = poolTaskFit(withLiveRuntime === null ? null : await liveRuntimeAuthModes());
  for (const agent of await getAllAgents()) {
    if (opts.harness && (agent.harnessProvider ?? agent.provider) !== opts.harness) continue;
    if (isWarmWorker(agent, enabled, withLiveRuntime) && (await fits(agent, task, false)))
      return true;
    if (enabled && isWakeWorker(agent, pools, now) && (await fits(agent, task, true))) return true;
  }
  return false;
}

export async function routePoolTasks(
  opts: { taskIds?: string[]; now?: Date } = {},
): Promise<Array<{ taskId: string; agentId: string }>> {
  const enabled = isRuntimePoolsEnabled() && isMultiRuntimeEnabled();
  const now = opts.now ?? new Date();
  const pools = enabled ? await listRuntimePools() : [];
  const allAgents = enabled ? await getAllAgents() : [];
  const runtimeSlots = enabled ? await eligibleRuntimeSlots() : new Map<string, number>();
  const provisioning = new Set<string>();
  if (enabled && !opts.taskIds) {
    const starting = await getStorage().repos.runtimePools.listProvisioningAgentIds();
    for (const agentId of starting) provisioning.add(agentId);
  }
  const releasedFrom = new Map<string, string>();
  if (enabled && !opts.taskIds) {
    const pending = await getStorage().repos.tasks.listPoolPendingTasks();
    for (const task of pending.map(rowToAgentTask)) {
      // Native definitions belong to the explicitly selected worker.
      if (task.opencodeAgent) continue;
      const agent = allAgents.find((a) => a.id === task.agentId);
      const pool = pools.find((p) => p.id === agent?.runtimePoolId);
      const expired =
        task.poolWakeAt &&
        now.getTime() - Date.parse(task.poolWakeAt) >=
          nonnegativeEnv("RUNTIME_WAKE_REROUTE_SEC", 600) * 1000;
      const circuitOpen =
        task.poolWakeAt &&
        pool?.circuitOpenUntil &&
        Date.parse(pool.circuitOpenUntil) > now.getTime();
      const stranded =
        !task.poolWakeAt &&
        (!pool || !isRuntimePoolWakeable(pool, now)) &&
        !runtimeSlots.has(task.agentId!) &&
        !provisioning.has(task.agentId!);
      if (!(expired || circuitOpen || stranded) || !task.agentId) continue;
      if (task.poolWakeAt) {
        if (await releaseTask(task.id, task)) releasedFrom.set(task.id, task.agentId);
      } else {
        // The sweep routes this release itself, without an independent routing event.
        const released = await getStorage().repos.tasks.releasePendingPoolTask(
          task.id,
          task.agentId,
          new Date().toISOString(),
        );
        if (released) {
          releasedFrom.set(task.id, task.agentId);
          try {
            await createLogEntry({
              eventType: "task_released",
              agentId: task.agentId,
              taskId: task.id,
              oldValue: "pending",
              newValue: "unassigned",
            });
          } catch {}
        }
      }
    }
  }

  // Runtime liveness stays inert when multi-runtime mode is disabled.
  const withLiveRuntime = enabled
    ? new Set(runtimeSlots.keys())
    : isMultiRuntimeEnabled()
      ? await agentsWithLiveRuntime()
      : null;
  const warm = (enabled ? allAgents : await getIdleWorkersWithCapacity()).filter((a) =>
    isWarmWorker(a, enabled, withLiveRuntime),
  );
  const wake = enabled ? allAgents.filter((a) => isWakeWorker(a, pools, now)) : [];
  if (!warm.length && !wake.length) return [];

  const reserved = new Map<string, number>();
  const headroom = async (agent: Agent): Promise<number> => {
    let count = reserved.get(agent.id);
    if (count === undefined) {
      const occupied = await getStorage().repos.tasks.countAgentOpenTasks(agent.id);
      count = occupied?.count ?? 0;
      reserved.set(agent.id, count);
      if (runtimeSlots.has(agent.id))
        runtimeSlots.set(agent.id, runtimeSlots.get(agent.id)! - (occupied?.pending ?? 0));
    }
    return (agent.maxTasks ?? 1) - count;
  };
  const fits = poolTaskFit(withLiveRuntime === null ? null : await liveRuntimeAuthModes());
  const eligible = async (agent: Agent, task: AgentTask, viaWake = false): Promise<boolean> =>
    (await headroom(agent)) > 0 && (await fits(agent, task, viaWake));

  const assigned: Array<{ taskId: string; agentId: string }> = [];
  const limit = nonnegativeEnv("HEARTBEAT_MAX_AUTO_ASSIGN", 5);
  // SQLite treats a negative LIMIT as "no limit", so only positive integers are accepted.
  const batchSize = positiveEnv("HEARTBEAT_POOL_SCAN_BATCH_SIZE", 50);
  const cap = Number(process.env.HEARTBEAT_POOL_SCAN_CAP) || 500;
  let offset = 0;
  let scanned = 0;
  // Page past incompatible tasks to prevent starvation behind the first batch.
  while (assigned.length < limit && scanned < cap) {
    const batch = opts.taskIds
      ? (await Promise.all(opts.taskIds.map((id) => getTaskById(id)))).filter(
          (task): task is AgentTask => task?.status === "unassigned",
        )
      : await getUnassignedPoolTasks(batchSize, offset);
    if (!batch.length) break;
    let assignedInBatch = 0;
    for (const task of batch) {
      if (assigned.length >= limit) break;
      if (task.dependsOn.length > 0 && !(await checkDependencies(task.id)).ready) continue;
      let worker: Agent | undefined;
      let poolWakeAt: string | undefined;
      for (const agent of warm) {
        if (
          agent.id !== releasedFrom.get(task.id) &&
          (await eligible(agent, task)) &&
          (!enabled || (runtimeSlots.get(agent.id) ?? 0) > 0)
        ) {
          worker = agent;
          break;
        }
      }
      if (
        !worker &&
        enabled &&
        now.getTime() - Date.parse(task.createdAt) >=
          nonnegativeEnv("RUNTIME_WAKE_GRACE_SEC", 15) * 1000
      ) {
        const candidates: Array<{ agent: Agent; headroom: number }> = [];
        for (const agent of wake) {
          if (await eligible(agent, task, true))
            candidates.push({ agent, headroom: await headroom(agent) });
        }
        candidates.sort(
          (a, b) => b.headroom - a.headroom || a.agent.name.localeCompare(b.agent.name),
        );
        for (const { agent } of candidates) {
          // Retry the old agent only if no other eligible wake candidate exists.
          if (agent.id === releasedFrom.get(task.id) && candidates.length > 1) continue;
          if ((await canClaim(agent.id, now, task.requestedByUserId)).allowed) {
            worker = agent;
            poolWakeAt = now.toISOString();
            break;
          }
        }
      }
      if (!worker) continue;
      const assignmentOptions = {
        poolWakeAt,
        routingSnapshot: {
          task,
          agent: worker,
          pool: poolWakeAt ? pools.find((p) => p.id === worker.runtimePoolId) : undefined,
        },
      };
      const workerId = worker.id;
      const assignment =
        enabled && !poolWakeAt
          ? await getStorage().transaction(async () => {
              // Recheck physical capacity under the assignment's write lock.
              const slots = (await eligibleRuntimeSlots(workerId)).get(workerId) ?? 0;
              const pending = await getStorage().repos.tasks.countAgentPendingTasks(workerId);
              if (slots <= pending) return null;
              return await assignUnassignedTaskPending(task.id, workerId, assignmentOptions);
            })
          : await assignUnassignedTaskPending(task.id, workerId, assignmentOptions);
      if (assignment) {
        assigned.push({ taskId: task.id, agentId: worker.id });
        reserved.set(worker.id, (reserved.get(worker.id) ?? 0) + 1);
        if (runtimeSlots.has(worker.id))
          runtimeSlots.set(worker.id, runtimeSlots.get(worker.id)! - 1);
        assignedInBatch++;
      }
    }
    scanned += batch.length;
    // Successful assignments remove rows from the enabled scan, shifting subsequent pages.
    offset += batch.length - (enabled ? assignedInBatch : 0);
    if (opts.taskIds || batch.length < batchSize) break;
  }
  return assigned;
}

let timer: ReturnType<typeof setInterval> | null = null;
let isSweeping = false;
function reportRoutingError(error: unknown): void {
  console.error("[runtime-pools] Routing failed:", scrubSecrets(String(error)));
}
const onTaskAvailable = (data: unknown): void => {
  if (!isRuntimePoolsEnabled() || !isMultiRuntimeEnabled()) return;
  const taskId = (data as { taskId?: unknown } | null)?.taskId;
  if (typeof taskId !== "string") return;
  // Re-read committed state. Creation events do not carry status or offeree.
  void (async () => {
    const task = await getTaskById(taskId);
    if (task?.status === "unassigned") await routePoolTasks({ taskIds: [taskId] });
  })().catch(reportRoutingError);
};

export function startPoolRouting(): void {
  if (timer) return;
  if (isRuntimePoolsEnabled() && !isMultiRuntimeEnabled())
    console.warn("[runtime-pools] Routing requires MULTI_RUNTIME_ENABLED. Using legacy routing.");
  workflowEventBus.on("task.created", onTaskAvailable);
  workflowEventBus.on("task.unassigned", onTaskAvailable);
  timer = setInterval(
    () => {
      if (isSweeping || !isRuntimePoolsEnabled() || !isMultiRuntimeEnabled()) return;
      isSweeping = true;
      void routePoolTasks()
        .catch(reportRoutingError)
        .finally(() => {
          isSweeping = false;
        });
    },
    Math.max(500, nonnegativeEnv("RUNTIME_ROUTING_INTERVAL_MS", 5000) || 5000),
  );
  timer.unref?.();
}

export function stopPoolRouting(): void {
  if (timer) clearInterval(timer);
  timer = null;
  workflowEventBus.off("task.created", onTaskAvailable);
  workflowEventBus.off("task.unassigned", onTaskAvailable);
}
