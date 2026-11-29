/**
 * Maintenance pause (issue #3656): a persistent, swarm-wide stop on new work so
 * an operator can apply profile changes that no worker overwrites.
 *
 * While paused, polls and MCP claims hand out no task, and the runtime pool
 * supervisor provisions nothing and drains its idle runtimes. The profile PUT
 * keeps working. Unlike the API drain (src/be/api-drain.ts), the state lives in
 * the database, so it survives an API restart and holds for every API process.
 *
 * `getMaintenanceStatus` reports what still stands between the pause and a safe
 * profile change: live sessions, runtimes not confirmed stopped, and agents
 * whose last session's final profile sync failed or was followed by a worker
 * write.
 */

import type { ActiveSession, RuntimeInstance } from "../types";
import { getActiveSessions } from "./db";
import { getAllAgents } from "./db/agents";
import { getContextVersionHistory } from "./db/context-versions";
import { listProfileSyncReceipts } from "./db/profile-sync-receipts";
import { listRuntimeInstancesForAgent } from "./multi-runtime";
import { getStorage } from "./storage";

const PAUSE_KEY = "maintenance-pause";
/** Profile writes from a worker's own files; any other source is an operator or Lead edit. */
const WORKER_CHANGE_SOURCES = new Set(["session_sync", "self_edit"]);

export type MaintenancePause = { pausedAt: string; reason: string | null };

export type AgentSyncBlocker = {
  agentId: string;
  agentName: string;
  /** `failed`: the latest receipt says the final sync failed. `late-write`: a worker wrote the profile after it. */
  reason: "failed" | "late-write";
  receiptCreatedAt: string;
};

export async function getMaintenancePause(): Promise<MaintenancePause | null> {
  const raw = await getStorage().repos.maintenance.getState(PAUSE_KEY);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MaintenancePause>;
    return { pausedAt: String(parsed.pausedAt), reason: parsed.reason ?? null };
  } catch {
    // An unreadable row still means paused: failing open would hand out work.
    return { pausedAt: "", reason: null };
  }
}

export async function isMaintenancePaused(): Promise<boolean> {
  return (await getStorage().repos.maintenance.getState(PAUSE_KEY)) !== null;
}

/** Idempotent: a second pause keeps the first one's time and reason. */
export async function pauseMaintenance(reason: string | null): Promise<MaintenancePause> {
  const existing = await getMaintenancePause();
  if (existing) return existing;
  const pause = { pausedAt: new Date().toISOString(), reason };
  await getStorage().repos.maintenance.setState(PAUSE_KEY, JSON.stringify(pause));
  return pause;
}

/** Returns whether a pause was lifted. */
export async function resumeMaintenance(): Promise<boolean> {
  const paused = await isMaintenancePaused();
  if (paused) await getStorage().repos.maintenance.deleteStatesLike(PAUSE_KEY);
  return paused;
}

export async function getMaintenanceStatus(): Promise<{
  pause: MaintenancePause | null;
  ready: boolean;
  activeSessions: ActiveSession[];
  runtimesNotStopped: Omit<RuntimeInstance, "metadata" | "externalHandle">[];
  syncBlockers: AgentSyncBlocker[];
}> {
  const pause = await getMaintenancePause();
  const activeSessions = await getActiveSessions();
  const runtimesNotStopped: Omit<RuntimeInstance, "metadata" | "externalHandle">[] = [];
  const syncBlockers: AgentSyncBlocker[] = [];
  // shortcut: three reads per agent; fine for tens of agents, batch the queries if a swarm grows to hundreds.
  for (const agent of await getAllAgents({ slim: true })) {
    for (const {
      isLive: _isLive,
      metadata: _metadata,
      externalHandle: _handle,
      ...runtime
    } of await listRuntimeInstancesForAgent(agent.id))
      if (runtime.status !== "offline" || runtime.terminateError) runtimesNotStopped.push(runtime);
    const [receipt] = await listProfileSyncReceipts(agent.id, undefined, 1);
    if (!receipt) continue;
    const base = { agentId: agent.id, agentName: agent.name, receiptCreatedAt: receipt.createdAt };
    if (receipt.status === "failed") {
      syncBlockers.push({ ...base, reason: "failed" });
      continue;
    }
    const versions = await getContextVersionHistory({ agentId: agent.id, limit: 20 });
    if (
      versions.some(
        (v) => v.createdAt > receipt.createdAt && WORKER_CHANGE_SOURCES.has(v.changeSource),
      )
    )
      syncBlockers.push({ ...base, reason: "late-write" });
  }
  return {
    pause,
    ready:
      pause !== null &&
      activeSessions.length === 0 &&
      runtimesNotStopped.length === 0 &&
      syncBlockers.length === 0,
    activeSessions,
    runtimesNotStopped,
    syncBlockers,
  };
}
