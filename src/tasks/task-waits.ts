/**
 * Shared reads for callers that wait on other tasks: `await-tasks` (inline
 * wait, then defer), `defer-task` (member admission), and the worker
 * follow-up (skip the Lead follow-up an inline waiter returns itself).
 *
 * Settlement follows the deferred-wait machinery in
 * `src/scheduler/deferred-task-waits.ts`: a workflow step cut for its retry
 * reads as failed, a superseded task continues in its resume, and a task that
 * deferred itself continues in its wake-up.
 */
import { createLogEntry, getChildTasks, getLogsByTaskIdAndEventType, getTaskById } from "@/be/db";
import { getStorage } from "@/be/storage";
import { type AgentTask, isTerminalTaskStatus, SUPERSEDED_WORKFLOW_TASK_REASON } from "@/types";

/** Hop cap for continuation walks; a defer/resume chain is short. */
const MAX_CONTINUATION_HOPS = 32;
/** Re-reads when a member's work moves to a continuation during one resolution. */
const MAX_RESOLVE_ATTEMPTS = 5;

export const INLINE_WAIT_STARTED_EVENT = "task_inline_wait_started";
export const INLINE_WAIT_ENDED_EVENT = "task_inline_wait_ended";
export const INLINE_WAIT_DELIVERED_EVENT = "task_inline_wait_delivered";
export const INLINE_WAIT_ABANDONED_EVENT = "task_inline_wait_abandoned";
const FOLLOW_UP_SUPPRESSED_EVENT = "task_follow_up_suppressed";

/** A defer wake-up (`schedule/deferred`) or a resume (`system/resume`) continues its parent. */
export function isContinuationTask(task: AgentTask): boolean {
  return (
    (task.source === "schedule" && task.taskType === "deferred") ||
    (task.source === "system" && task.taskType === "resume")
  );
}

function isWorkflowCut(task: AgentTask): boolean {
  return task.status === "superseded" && task.failureReason === SUPERSEDED_WORKFLOW_TASK_REASON;
}

/**
 * True when deferred waits read `task` as settled. A superseded task (other
 * than a workflow cut) and a task whose wake-up does not exist yet are
 * terminal rows whose work goes on, so a wait may still watch them.
 */
export async function settlesForWaits(task: AgentTask): Promise<boolean> {
  if (!isTerminalTaskStatus(task.status)) return false;
  if (task.status === "superseded") return isWorkflowCut(task);
  return !(await getStorage().repos.tasks.hasPendingDeferral(task.id));
}

export type WaitMemberState = {
  /** The id the caller asked about. */
  taskId: string;
  /** The task that carries the work now: `taskId`, or its resume or defer wake-up. */
  current: AgentTask;
  settled: boolean;
  /** Status as waits read it: a workflow step cut for its retry reads as `failed`. */
  status: string;
};

/** Follow `task` through its resumes and defer wake-ups to the task that carries the work now. */
async function walkContinuations(task: AgentTask): Promise<AgentTask> {
  let current = task;
  for (let hop = 0; hop < MAX_CONTINUATION_HOPS; hop++) {
    const handsOff =
      (current.status === "superseded" && !isWorkflowCut(current)) ||
      (isTerminalTaskStatus(current.status) && current.statusKind === "deferred");
    const next = handsOff
      ? (await getChildTasks(current.id)).find((child) => isContinuationTask(child))
      : undefined;
    if (!next) break;
    current = next;
  }
  return current;
}

/**
 * Resolve `task` to the task that carries its work and whether that settled.
 * A resume or a defer wake-up can appear between the walk and the settled
 * read (a timer that fires there makes the deferred row read as settled with
 * its deferral note), so the walk runs again after the read and the whole
 * resolution repeats until both agree.
 */
export async function resolveWaitMember(task: AgentTask): Promise<WaitMemberState> {
  let current = await walkContinuations(task);
  for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt++) {
    const settled = await settlesForWaits(current);
    const again = await walkContinuations((await getTaskById(task.id)) ?? task);
    if (again.id === current.id && again.status === current.status) {
      return {
        taskId: task.id,
        current,
        settled,
        status: isWorkflowCut(current) ? "failed" : current.status,
      };
    }
    current = again;
  }
  // Still moving: report it as running, never as a result it is about to replace.
  return { taskId: task.id, current, settled: false, status: current.status };
}

type InlineWaitMeta = { waitId?: string; waiterTaskId?: string; until?: string };

function meta<T>(log: { metadata?: string | null }): T {
  try {
    return JSON.parse(log.metadata ?? "{}") as T;
  } catch {
    return {} as T;
  }
}

/**
 * Record that `waiterTaskId` is reading `taskIds` inline until `until`. While
 * it holds and the waiter is still in progress, a settlement of one of these
 * tasks (or of a continuation of one) creates no Lead follow-up for `agentId`:
 * the waiter returns that result itself, or recovers it if its call is aborted.
 */
export async function startInlineWait(args: {
  waitId: string;
  waiterTaskId: string;
  agentId: string;
  taskIds: string[];
  until: string;
}): Promise<void> {
  await getStorage().transaction(async () => {
    for (const taskId of args.taskIds) {
      await createLogEntry({
        eventType: INLINE_WAIT_STARTED_EVENT,
        taskId,
        agentId: args.agentId,
        metadata: { waitId: args.waitId, waiterTaskId: args.waiterTaskId, until: args.until },
      });
    }
  });
}

async function writeInlineWaitEnd(waitId: string, agentId: string, taskIds: string[]) {
  for (const taskId of taskIds) {
    await createLogEntry({
      eventType: INLINE_WAIT_ENDED_EVENT,
      taskId,
      agentId,
      metadata: { waitId },
    });
  }
}

/** The settlement a delivery record names: a reopened retry is a new settlement. */
function settlementOf(task: AgentTask) {
  return {
    status: task.status,
    finishedAt: task.finishedAt ?? null,
    claimEpoch: task.claimEpoch ?? null,
  };
}

/**
 * Record that `waiterTaskId` handed the settled `states` to its caller, so a
 * Lead follow-up for one of those settlements that runs later does not repeat
 * it. Call it in the same transaction as the read the caller gets, or before
 * the caller's task ends (a deferral), so a follow-up never runs between them.
 */
export async function recordInlineDeliveries(args: {
  waitId: string;
  waiterTaskId: string;
  agentId: string;
  states: WaitMemberState[];
  already: Set<string>;
}): Promise<void> {
  for (const state of args.states) {
    if (!state.settled) continue;
    const settlement = settlementOf(state.current);
    const key = `${state.current.id}:${settlement.claimEpoch}:${settlement.finishedAt}`;
    if (args.already.has(key)) continue;
    await createLogEntry({
      eventType: INLINE_WAIT_DELIVERED_EVENT,
      taskId: state.current.id,
      agentId: args.agentId,
      metadata: { waitId: args.waitId, waiterTaskId: args.waiterTaskId, ...settlement },
    });
    args.already.add(key);
  }
}

/**
 * End the hold and take the read the caller gets, in one transaction: a
 * follow-up that saw the hold was suppressed before this read, so its
 * settlement is in it and delivered; one that runs after sees the delivery,
 * or a settlement this read did not return and creates its follow-up.
 */
export async function finishInlineWait(args: {
  waitId: string;
  waiterTaskId: string;
  agentId: string;
  heldTaskIds: string[];
  read: () => Promise<WaitMemberState[] | string>;
  delivered: Set<string>;
}): Promise<WaitMemberState[] | string> {
  const { result, delivered } = await getStorage().transaction(async () => {
    // A replayed attempt starts again from the keys committed before it.
    const delivered = new Set(args.delivered);
    await writeInlineWaitEnd(args.waitId, args.agentId, args.heldTaskIds);
    const result = await args.read();
    if (typeof result !== "string") {
      await recordInlineDeliveries({
        waitId: args.waitId,
        waiterTaskId: args.waiterTaskId,
        agentId: args.agentId,
        states: result,
        already: delivered,
      });
    }
    return { result, delivered };
  });
  for (const key of delivered) args.delivered.add(key);
  return result;
}

/** End the hold without handing anything to the caller (a deferral that already carries the results). */
export async function endInlineWait(args: {
  waitId: string;
  agentId: string;
  taskIds: string[];
}): Promise<void> {
  await getStorage().transaction(() => writeInlineWaitEnd(args.waitId, args.agentId, args.taskIds));
}

/** `heldId` and every continuation after it, oldest first. */
async function continuationChain(heldId: string): Promise<AgentTask[]> {
  const chain: AgentTask[] = [];
  let current = await getTaskById(heldId);
  while (current && chain.length < MAX_CONTINUATION_HOPS) {
    chain.push(current);
    current = (await getChildTasks(current.id)).find((child) => isContinuationTask(child)) ?? null;
  }
  return chain;
}

/**
 * The call holding `heldTaskIds` was aborted, so its reply never reached the
 * caller. End the hold, void its delivery records, and return the settled
 * tasks whose Lead follow-up it suppressed: the caller must create those now.
 * One transaction against `claimInlineFollowUpRoute`: a follow-up decided
 * before it is in the returned list, one decided after it sees no hold.
 */
export async function abandonInlineWait(args: {
  waitId: string;
  agentId: string;
  heldTaskIds: string[];
  deliveredTaskIds: string[];
}): Promise<AgentTask[]> {
  return getStorage().transaction(async () => {
    await writeInlineWaitEnd(args.waitId, args.agentId, args.heldTaskIds);
    const seen = new Set<string>();
    const recover: AgentTask[] = [];
    const candidates: AgentTask[] = [];
    for (const heldId of args.heldTaskIds) candidates.push(...(await continuationChain(heldId)));
    for (const id of args.deliveredTaskIds) {
      const task = await getTaskById(id);
      if (task) candidates.push(task);
    }
    for (const task of candidates) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      const delivered = (await getLogsByTaskIdAndEventType(task.id, INLINE_WAIT_DELIVERED_EVENT))
        .filter((log) => log.agentId === args.agentId)
        .some((log) => meta<InlineWaitMeta>(log).waitId === args.waitId);
      if (delivered) {
        await createLogEntry({
          eventType: INLINE_WAIT_ABANDONED_EVENT,
          taskId: task.id,
          agentId: args.agentId,
          metadata: { waitId: args.waitId },
        });
      }
      const suppressedByThisWait = (
        await getLogsByTaskIdAndEventType(task.id, FOLLOW_UP_SUPPRESSED_EVENT)
      ).some((log) => {
        const m = meta<{ reason?: string; waitId?: string }>(log);
        return (
          log.agentId === args.agentId &&
          m.waitId === args.waitId &&
          (m.reason === "inline_waiter" || m.reason === "inline_delivered")
        );
      });
      if (suppressedByThisWait) recover.push(task);
    }
    return recover;
  });
}

/**
 * The in-progress task of `agentId` that holds an inline wait on `task` or on
 * the work it continues, if any.
 */
export async function findInlineWaiter(
  task: AgentTask,
  agentId: string,
): Promise<{ waitId: string; waiterTaskId: string } | null> {
  const seen = new Set<string>();
  const now = new Date().toISOString();
  let current: AgentTask | null = task;
  while (current && !seen.has(current.id) && seen.size < MAX_CONTINUATION_HOPS) {
    seen.add(current.id);
    const ended = new Set(
      (await getLogsByTaskIdAndEventType(current.id, INLINE_WAIT_ENDED_EVENT))
        .filter((log) => log.agentId === agentId)
        .map((log) => meta<InlineWaitMeta>(log).waitId),
    );
    for (const log of await getLogsByTaskIdAndEventType(current.id, INLINE_WAIT_STARTED_EVENT)) {
      if (log.agentId !== agentId) continue;
      const m = meta<InlineWaitMeta>(log);
      if (!m.waitId || !m.waiterTaskId || ended.has(m.waitId)) continue;
      if (!m.until || m.until < now) continue;
      const waiter = await getTaskById(m.waiterTaskId);
      if (waiter?.status === "in_progress") {
        return { waitId: m.waitId, waiterTaskId: m.waiterTaskId };
      }
    }
    if (!isContinuationTask(current) || !current.parentTaskId) break;
    current = await getTaskById(current.parentTaskId);
  }
  return null;
}

/**
 * A delivery of this exact settlement of `task` to an `await-tasks` call of
 * `agentId` that was not abandoned. A reopened retry (new claim epoch or
 * finish time, or a reopen after the record) is a new settlement.
 */
export async function findInlineDelivery(
  task: AgentTask,
  agentId: string,
): Promise<{ waitId: string; waiterTaskId: string } | null> {
  const records = (await getLogsByTaskIdAndEventType(task.id, INLINE_WAIT_DELIVERED_EVENT)).filter(
    (log) => log.agentId === agentId,
  );
  if (!records.length) return null;
  const abandoned = new Set(
    (await getLogsByTaskIdAndEventType(task.id, INLINE_WAIT_ABANDONED_EVENT))
      .filter((log) => log.agentId === agentId)
      .map((log) => meta<InlineWaitMeta>(log).waitId),
  );
  let latestReopenAt: string | null = null;
  for (const log of await getLogsByTaskIdAndEventType(task.id, "task_reopened")) {
    if (!latestReopenAt || log.createdAt > latestReopenAt) latestReopenAt = log.createdAt;
  }
  const now = settlementOf(task);
  for (const log of records) {
    const m = meta<InlineWaitMeta & ReturnType<typeof settlementOf>>(log);
    if (!m.waitId || !m.waiterTaskId || abandoned.has(m.waitId)) continue;
    if (latestReopenAt && log.createdAt < latestReopenAt) continue;
    if (m.status !== now.status) continue;
    if (m.finishedAt !== now.finishedAt || m.claimEpoch !== now.claimEpoch) continue;
    return { waitId: m.waitId, waiterTaskId: m.waiterTaskId };
  }
  return null;
}

/**
 * Decide whether an `await-tasks` call of `agentId` owns the Lead's copy of
 * this settlement: it already delivered it, or it holds the task and will
 * return it. When it does, record the suppression in the same transaction, so
 * `abandonInlineWait` sees every follow-up a hold suppressed.
 */
export async function claimInlineFollowUpRoute(
  task: AgentTask,
  agentId: string,
  status: string,
): Promise<{
  reason: "inline_delivered" | "inline_waiter";
  waitId: string;
  waiterTaskId: string;
} | null> {
  return getStorage().transaction(async () => {
    const delivered = await findInlineDelivery(task, agentId);
    const holder = delivered ? null : await findInlineWaiter(task, agentId);
    const route = delivered
      ? { reason: "inline_delivered" as const, ...delivered }
      : holder
        ? { reason: "inline_waiter" as const, ...holder }
        : null;
    if (route) {
      await createLogEntry({
        eventType: FOLLOW_UP_SUPPRESSED_EVENT,
        taskId: task.id,
        agentId,
        metadata: { ...route, status },
      });
    }
    return route;
  });
}
