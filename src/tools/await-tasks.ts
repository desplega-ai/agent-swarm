import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById, getTaskById } from "@/be/db";
import {
  abandonInlineWait,
  endInlineWait,
  finishInlineWait,
  recordInlineDeliveries,
  resolveWaitMember,
  startInlineWait,
  type WaitMemberState,
} from "@/tasks/task-waits";
import { createWorkerTaskFollowUp } from "@/tasks/worker-follow-up";
import { runDeferTask } from "@/tools/defer-task";
import { assertOwnsTask, ownerCtx } from "@/tools/task-tool-ctx";
import {
  createToolRegistrar,
  type RequestInfo,
  type SwarmToolResult,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";

/** One call holds at most this long; harness MCP timeouts (Codex: 120 s) stay well above it. */
export const AWAIT_TASKS_MAX_WAIT_SECONDS = 25;
/** Wake-up ceiling when the caller gives none: a deferred wait still wakes once by then. */
export const AWAIT_TASKS_DEFAULT_CEILING_MS = 2 * 60 * 60 * 1000;
const MAX_AWAITED_TASKS = 20;
/** A member settling between the last read and the deferral aborts it; retry on the rest. */
const MAX_DEFER_ATTEMPTS = 3;
/** The hold outlives the wait by this much, so a crashed call cannot hide a follow-up for long. */
const INLINE_HOLD_SLACK_MS = 60_000;
// shortcut: DB re-read every 500 ms, like app-action-status; switch to the task event bus if load matters.
const POLL_INTERVAL_MS = 500;

export const awaitTasksInputSchema = z.object({
  taskIds: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_AWAITED_TASKS)
    .refine((ids) => new Set(ids).size === ids.length, { message: "taskIds must be unique." })
    .describe("The tasks whose results you need, usually the children you delegated."),
  mode: z
    .enum(["all", "any"])
    .optional()
    .describe("all (default): return when every task settled. any: return on the first."),
  waitSeconds: z
    .number()
    .min(0)
    .max(AWAIT_TASKS_MAX_WAIT_SECONDS)
    .optional()
    .describe(
      `Hold the call up to this many seconds (default and max ${AWAIT_TASKS_MAX_WAIT_SECONDS}).`,
    ),
  note: z
    .string()
    .min(1)
    .max(2000)
    .optional()
    .describe(
      "What you will do with the results. On timeout it becomes the brief of your wake-up task.",
    ),
  ceilingMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "On timeout, wake up after this long even if the tasks are still running (default 2 h).",
    ),
  output: z
    .string()
    .optional()
    .describe(
      "Only when your task has an outputSchema: the JSON its deferral stores as terminal output.",
    ),
});

type AwaitTasksInput = z.infer<typeof awaitTasksInputSchema>;

type MemberView = {
  taskId: string;
  currentTaskId?: string;
  status: string;
  settled: boolean;
  title?: string;
  output?: string;
  failureReason?: string;
};

function view(state: WaitMemberState): MemberView {
  const { current } = state;
  return {
    taskId: state.taskId,
    ...(current.id !== state.taskId ? { currentTaskId: current.id } : {}),
    status: state.status,
    settled: state.settled,
    ...(current.title ? { title: current.title } : {}),
    ...(state.settled && current.output ? { output: current.output } : {}),
    ...(state.settled && current.failureReason ? { failureReason: current.failureReason } : {}),
  };
}

const isDone = (states: WaitMemberState[], mode: "all" | "any") =>
  mode === "all" ? states.every((s) => s.settled) : states.some((s) => s.settled);

async function readMembers(taskIds: string[]): Promise<WaitMemberState[] | string> {
  const states: WaitMemberState[] = [];
  for (const id of taskIds) {
    const task = await getTaskById(id);
    if (!task) return `Task ${id} not found.`;
    states.push(await resolveWaitMember(task));
  }
  return states;
}

function summarize(states: WaitMemberState[]): string {
  return states
    .map(
      (s) => `${s.taskId}${s.current.id !== s.taskId ? ` (now ${s.current.id})` : ""}: ${s.status}`,
    )
    .join("; ");
}

/**
 * The wake-up brief: every member, settled or not, and when to wait again.
 * An any-mode wake-up fires on the first settlement, so the others still
 * running are expected and keep their own follow-ups.
 */
export function wakeNote(
  states: WaitMemberState[],
  note: string | undefined,
  mode: "all" | "any",
): string {
  const ids = states.map((s) => s.current.id).join(", ");
  const read =
    mode === "any"
      ? `This wake-up fires when any of these tasks settles (mode any), or at the ceiling: ${ids}. Read each settled one once with get-task-details and act on it. A task still running reports through its own follow-up; call await-tasks again only if none of them has settled, and do not poll.`
      : `This wake-up fires when all of these tasks settled (mode all), or at the ceiling: ${ids}. Read each result once with get-task-details. Call await-tasks again only for a task still running, and do not poll.`;
  return note
    ? `${note}\n\n${read}`
    : `Continue with the results of the tasks you awaited. ${read}`;
}

/** Sleep `ms`, or less when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * `signal` aborts when the caller cancels the call or its MCP session closes.
 * An aborted call's reply reaches nobody, so it gives back every result it
 * held: the Lead follow-ups the hold suppressed are created then.
 */
export async function awaitTasks(
  input: AwaitTasksInput,
  requestInfo: RequestInfo,
  signal?: AbortSignal,
): Promise<SwarmToolResult> {
  const agentId = requestInfo.agentId;
  if (!agentId) return toolErr('Agent ID not found. Set the "X-Agent-ID" header.');
  if (!(await getAgentById(agentId))) return toolErr(`Agent not found: ${agentId}`);
  const mode = input.mode ?? "all";
  const waitMs = (input.waitSeconds ?? AWAIT_TASKS_MAX_WAIT_SECONDS) * 1000;

  // The caller's own task is what a timeout defers, so it must be a live task of the caller.
  const callerTaskId = requestInfo.sourceTaskId;
  if (!callerTaskId) {
    return toolErr(
      "await-tasks needs a task context (X-Source-Task-Id) to defer on timeout. Use get-task-details for a one-off read.",
    );
  }
  const caller = await getTaskById(callerTaskId);
  if (!caller || caller.agentId !== agentId) {
    return toolErr(`Task ${callerTaskId} is not assigned to you.`);
  }
  if (caller.status !== "in_progress") {
    return toolErr(
      `Your task ${callerTaskId} is ${caller.status}; nothing to wait in. If it was deferred, stop: the wake-up task continues it.`,
    );
  }
  if (input.taskIds.includes(callerTaskId)) {
    return toolErr("Cannot await the task you are running.");
  }
  for (const id of input.taskIds) {
    const task = await getTaskById(id);
    if (!task) return toolErr(`Task ${id} not found.`);
    const forbidden = assertOwnsTask(ownerCtx(requestInfo), task);
    if (forbidden) return forbidden;
  }

  const startedAt = Date.now();
  const waitId = crypto.randomUUID();
  /** Settlements already recorded as delivered by this call. */
  const delivered = new Set<string>();
  let held: string[] = [];
  const deliveredTaskIds = () => [...delivered].map((key) => key.split(":")[0]!);

  const respond = (states: WaitMemberState[]) => {
    const tasks = states.map(view);
    const settled = states.filter((s) => s.settled).length;
    return toolOk(
      `${settled} of ${states.length} task(s) settled (${summarize(states)}). Their results are in tasks[]; act on them now.`,
      {
        data: {
          yourAgentId: agentId,
          done: true,
          deferred: false,
          mode,
          tasks,
          waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
        },
      },
    );
  };

  /** The reply reaches nobody: end the hold and create the follow-ups it suppressed. */
  const abandon = async (): Promise<SwarmToolResult> => {
    const recover = await abandonInlineWait({
      waitId,
      agentId,
      heldTaskIds: held,
      deliveredTaskIds: deliveredTaskIds(),
    });
    for (const task of recover) {
      if (task.status !== "completed" && task.status !== "failed") continue;
      await createWorkerTaskFollowUp({
        task,
        status: task.status,
        output: task.output ?? undefined,
        failureReason: task.failureReason ?? undefined,
      }).catch((err) => {
        console.error(
          `[await-tasks] Follow-up recovery failed for ${task.id.slice(0, 8)} after an aborted wait:`,
          err,
        );
      });
    }
    return toolErr("await-tasks was cancelled; the results it held go to their Lead follow-ups.");
  };
  const deliver = async (states: WaitMemberState[]) => {
    if (signal?.aborted) return abandon();
    return respond(states);
  };

  /** End the hold and take the read the caller gets, recording what it hands over. */
  const finish = () =>
    finishInlineWait({
      waitId,
      waiterTaskId: callerTaskId,
      agentId,
      heldTaskIds: held,
      delivered,
      read: () => readMembers(input.taskIds),
    });

  const initial = await readMembers(input.taskIds);
  if (typeof initial === "string") return toolErr(initial);
  let states: WaitMemberState[] = initial;
  if (isDone(states, mode)) {
    // Handed over now: a follow-up of one of these settlements still on its way would repeat it.
    const final = await finish();
    return deliver(typeof final === "string" ? states : final);
  }

  // Hold the open members so their Lead follow-ups do not repeat what this call returns.
  held = [...new Set(states.filter((s) => !s.settled).map((s) => s.current.id))];
  await startInlineWait({
    waitId,
    waiterTaskId: callerTaskId,
    agentId,
    taskIds: held,
    until: new Date(startedAt + waitMs + INLINE_HOLD_SLACK_MS).toISOString(),
  });

  try {
    const deadline = startedAt + waitMs;
    while (!isDone(states, mode) && !signal?.aborted && Date.now() < deadline) {
      await sleep(Math.min(POLL_INTERVAL_MS, deadline - Date.now()), signal);
      if (signal?.aborted) break;
      const next = await readMembers(input.taskIds);
      if (typeof next === "string") break;
      states = next;
    }
    if (signal?.aborted) return await abandon();

    let deferError = "";
    for (let attempt = 0; !isDone(states, mode) && attempt < MAX_DEFER_ATTEMPTS; attempt++) {
      const open = [...new Set(states.filter((s) => !s.settled).map((s) => s.current.id))];
      // The wake-up brief carries the settled ones. Record that before the
      // deferral ends this task, so their follow-ups never read the hold as gone.
      await recordInlineDeliveries({
        waitId,
        waiterTaskId: callerTaskId,
        agentId,
        states,
        already: delivered,
      });
      const deferred = await runDeferTask(
        {
          taskId: callerTaskId,
          delayMs: input.ceilingMs ?? AWAIT_TASKS_DEFAULT_CEILING_MS,
          wakeOn: { event: "settled", taskIds: open, mode },
          summary: `Waiting on ${open.length} task(s): ${summarize(states)}.`,
          note: wakeNote(states, input.note, mode),
          output: input.output,
        },
        requestInfo,
      );
      if (deferred.ok) {
        // The wake-up carries the results now, aborted call or not.
        await endInlineWait({ waitId, agentId, taskIds: held });
        const scheduleId = deferred.data?.scheduleId;
        const nextRunAt = deferred.data?.nextRunAt;
        return toolOk(
          `Still running after ${Math.round(waitMs / 1000)} s: ${summarize(states)}. Your task ${callerTaskId} is now completed and deferred; one wake-up task resumes it when ${mode === "any" ? "one of them settles" : "they settle"} (ceiling ${String(nextRunAt)}). Stop working on this task now.`,
          {
            data: {
              yourAgentId: agentId,
              done: false,
              deferred: true,
              mode,
              tasks: states.map(view),
              waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
              scheduleId,
              nextRunAt,
            },
          },
        );
      }
      deferError = deferred.message;
      // The deferral rolled back. A member that settled or moved to a continuation meanwhile is why: read again.
      const next = await readMembers(input.taskIds);
      if (typeof next === "string") break;
      const moved = next.some(
        (s, i) => s.settled !== states[i]?.settled || s.current.id !== states[i]?.current.id,
      );
      states = next;
      if (!moved) break;
    }

    const final = await finish();
    if (typeof final !== "string") states = final;
    if (signal?.aborted) return await abandon();
    if (isDone(states, mode)) return respond(states);
    return toolErr(
      `Still running after ${Math.round(waitMs / 1000)} s (${summarize(states)}), and the automatic deferral failed: ${deferError}. Do not poll: end or defer your task (defer-task with wakeOn settled).`,
      {
        data: {
          yourAgentId: agentId,
          done: false,
          deferred: false,
          mode,
          tasks: states.map(view),
          waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
        },
      },
    );
  } catch (error) {
    await abandon().catch(() => {});
    throw error;
  }
}

export const registerAwaitTasksTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "await-tasks",
    {
      title: "Await tasks",
      annotations: { destructiveHint: false, idempotentHint: false },
      description: `Wait for tasks whose results you need, usually children you delegated. Use it instead of polling get-task-details. Holds up to ${AWAIT_TASKS_MAX_WAIT_SECONDS} s and returns the results when they settle (all by default, or any). If they are still running then, it defers your task with a wake-up on their settlement: your task completes and one wake-up task continues it, so stop working when it says deferred. Deferred and superseded tasks are followed to the task that continues them. While a call holds, a settlement it returns creates no separate Lead follow-up for you.`,
      inputSchema: awaitTasksInputSchema,
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        done: z.boolean().optional(),
        deferred: z.boolean().optional(),
        mode: z.string().optional(),
        tasks: z
          .array(
            z.looseObject({
              taskId: z.string().optional(),
              currentTaskId: z.string().optional(),
              status: z.string().optional(),
              settled: z.boolean().optional(),
              title: z.string().optional(),
              output: z.string().optional(),
              failureReason: z.string().optional(),
            }),
          )
          .optional(),
        waitedSeconds: z.number().optional(),
        scheduleId: z.string().optional(),
        nextRunAt: z.string().optional(),
      }),
    },
    async (input, requestInfo, meta) => awaitTasks(input, requestInfo, meta.signal),
  );
};
