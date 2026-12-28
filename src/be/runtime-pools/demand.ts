import type { AgentTask, RuntimeInstance, RuntimePool } from "../../types";
import { requesterAdmission } from "../budget-admission";
import { checkDependencies } from "../db";
import { type AgentTaskRow, rowToAgentTask } from "../db/tasks/read";
import { getStorage } from "../storage";

export async function pendingWorkForAgent(
  agentId: string,
  now = new Date(),
): Promise<{
  work: number;
  topTask: AgentTask | null;
}> {
  const repo = getStorage().repos.runtimePools;
  const rows = await repo.listPendingWork<AgentTaskRow>(agentId);
  const tasks: AgentTask[] = [];
  for (const row of rows) {
    const task = rowToAgentTask(row);
    if (task.status === "offered" || (await checkDependencies(task.id)).ready) tasks.push(task);
  }
  // claimMentions claims one channel at a time, regardless of its message count.
  const mentions = await repo.countUnreadMentionChannels(agentId);
  // For a single requester the existing check at provision time covers the
  // entire queue. In a mixed queue count only work a new runtime could claim.
  const requesters = new Set(tasks.map((task) => task.requestedByUserId));
  const capped = new Set<string>();
  if (requesters.size > 1) {
    for (const id of requesters) {
      if (id && !(await requesterAdmission(id, now)).allowed) capped.add(id);
    }
  }
  const eligible = capped.size
    ? tasks.filter((task) => !task.requestedByUserId || !capped.has(task.requestedByUserId))
    : tasks;
  // Keep the original gate for a warm floor when every requester is capped.
  return { work: eligible.length + mentions, topTask: eligible[0] ?? tasks[0] ?? null };
}

export interface AgentDemand {
  agentId: string;
  maxTasks: number;
  work: number;
  current: number;
  freeSlots: number;
  provisioning: number;
}

/** The most runtimes one agent may hold: `maxTasks` split into whole runtimes. */
export function agentRuntimeLimit(maxTasks: number, slotsPerRuntime: number): number {
  return Math.floor(maxTasks / slotsPerRuntime);
}

/** Runtimes that count against a pool's `maxRuntimes`: provisioning, or active and fresh. */
export function countPoolRuntimes(
  runtimes: Pick<RuntimeInstance, "status" | "lastSeenAt">[],
  now: Date,
  staleMinutes: number,
): number {
  return runtimes.filter(
    (r) =>
      r.status === "provisioning" ||
      (r.status === "active" && Date.parse(r.lastSeenAt) >= now.getTime() - staleMinutes * 60_000),
  ).length;
}

/** Bound the pool's total additions here. Only a boot can spend one of them. */
export function computeDesired(
  pool: Pick<RuntimePool, "slotsPerRuntime" | "minRuntimes" | "maxRuntimes">,
  agents: AgentDemand[],
): { targets: Map<string, number>; planned: number } {
  const targets = new Map<string, number>();
  // Existing runtimes consume the pool cap before any agent receives new capacity.
  const available = Math.max(
    0,
    (pool.maxRuntimes ?? Infinity) - agents.reduce((n, a) => n + a.current, 0),
  );
  let requested = 0;
  for (const agent of agents) {
    const uncovered = Math.max(
      0,
      agent.work - agent.freeSlots - agent.provisioning * pool.slotsPerRuntime,
    );
    const limit = agentRuntimeLimit(agent.maxTasks, pool.slotsPerRuntime);
    const count = Math.min(
      limit,
      Math.max(pool.minRuntimes, agent.current + Math.ceil(uncovered / pool.slotsPerRuntime)),
    );
    targets.set(agent.agentId, count);
    requested += Math.max(0, count - agent.current);
  }
  return { targets, planned: Math.min(available, requested) };
}
