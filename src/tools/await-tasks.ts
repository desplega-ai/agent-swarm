import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById, getTaskById } from "@/be/db";
import { resolveWaitMember, type WaitMemberState } from "@/tasks/task-waits";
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
 * `signal` aborts when the caller cancels the call or its MCP session closes:
 * the wait stops without deferring the caller. It suppresses no Lead
 * follow-up, so every member's result still reaches the Lead that way.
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
  const deadline = startedAt + waitMs;
  const cancelled = () =>
    toolErr("await-tasks was cancelled; each task's result reaches you as its Lead follow-up.");

  const initial = await readMembers(input.taskIds);
  if (typeof initial === "string") return toolErr(initial);
  let states: WaitMemberState[] = initial;
  let deferError = "";
  let deferAttempts = 0;
  for (;;) {
    if (signal?.aborted) return cancelled();
    if (isDone(states, mode)) {
      // A member can reopen while a later one is read: return a done read only when the next agrees.
      const again = await readMembers(input.taskIds);
      if (typeof again === "string") return toolErr(again);
      if (signal?.aborted) return cancelled();
      if (isDone(again, mode)) {
        const settled = again.filter((s) => s.settled).length;
        return toolOk(
          `${settled} of ${again.length} task(s) settled (${summarize(again)}). Their results are in tasks[]; act on them now.`,
          {
            data: {
              yourAgentId: agentId,
              done: true,
              deferred: false,
              mode,
              tasks: again.map(view),
              waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
            },
          },
        );
      }
      states = again;
    }
    if (Date.now() < deadline) {
      await sleep(Math.min(POLL_INTERVAL_MS, deadline - Date.now()), signal);
      if (signal?.aborted) return cancelled();
      const next = await readMembers(input.taskIds);
      if (typeof next === "string") return toolErr(next);
      states = next;
      continue;
    }
    if (deferAttempts++ >= MAX_DEFER_ATTEMPTS) break;

    const open = [...new Set(states.filter((s) => !s.settled).map((s) => s.current.id))];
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
      // The settled members are not watched, so the deferral rechecks them before it commits.
      { settledTaskIds: states.filter((s) => s.settled).map((s) => s.taskId), signal },
    );
    if (deferred.ok) {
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
    if (signal?.aborted) return cancelled();
    deferError = deferred.message;
    // The deferral rolled back. A member that settled or moved to a continuation meanwhile is why: read again.
    const next = await readMembers(input.taskIds);
    if (typeof next === "string") return toolErr(next);
    const moved = next.some(
      (s, i) => s.settled !== states[i]?.settled || s.current.id !== states[i]?.current.id,
    );
    states = next;
    if (!moved) break;
  }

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
}

export const registerAwaitTasksTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "await-tasks",
    {
      title: "Await tasks",
      annotations: { destructiveHint: false, idempotentHint: false },
      description: `Wait for tasks whose results you need, usually children you delegated. Use it instead of polling get-task-details. Holds up to ${AWAIT_TASKS_MAX_WAIT_SECONDS} s and returns the results when they settle (all by default, or any). If they are still running then, it defers your task with a wake-up on their settlement: your task completes and one wake-up task continues it, so stop working when it says deferred. Deferred and superseded tasks are followed to the task that continues them. Each task's own Lead follow-up still fires, so a result you read here can reach you again that way.`,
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
