/**
 * Loop guard for row and task events (`ONTOLOGY_EVENT_NAMES`). A run or task
 * started by an event carries the chain of workflows and actions it descends
 * from (`originChain`, migration 455; `objectChain` on a script's run token),
 * and every event its writes emit carries that chain back.
 */
import { getStorage } from "../be/storage";
import { resolveConfigValue } from "../http/config-values";

/** Hops before a chain stops: a workflow started from an event that a third workflow caused. */
export const MAX_ORIGIN_CHAIN = 3;
export const DEFAULT_EVENT_RUNS_PER_MINUTE = 30;
export const RATE_CAP_ERROR = "rate-cap";

export type OriginCheck = { ok: true } | { ok: false; reason: string };

/** `self` is `workflow:<id>` or `action:<appId>/<name>`. */
export function checkOrigin(chain: readonly string[], self: string): OriginCheck {
  if (chain.includes(self)) return { ok: false, reason: "already in chain" };
  if (chain.length >= MAX_ORIGIN_CHAIN) {
    return { ok: false, reason: `origin chain at ${MAX_ORIGIN_CHAIN} hops` };
  }
  return { ok: true };
}

/** The per-workflow cap; swarm config `ONTOLOGY_EVENT_RUNS_PER_MINUTE` overrides it. */
export async function eventRunsPerMinuteCap(): Promise<number> {
  const raw = Number(await resolveConfigValue("ONTOLOGY_EVENT_RUNS_PER_MINUTE"));
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_EVENT_RUNS_PER_MINUTE;
}

/** Event runs of the workflow that started in the last minute and were not skipped. */
export function eventRunsInLastMinute(workflowId: string): Promise<number> {
  const since = new Date(Date.now() - 60_000).toISOString();
  return getStorage().repos.workflows.countEventRunsSince(workflowId, since);
}

export async function overEventRateCap(workflowId: string): Promise<boolean> {
  return (await eventRunsInLastMinute(workflowId)) >= (await eventRunsPerMinuteCap());
}
