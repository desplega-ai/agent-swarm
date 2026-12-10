// Model test: one task, two workers, every lifecycle transition, calls overlapping
// (concurrency 2). Asserts facts the row must show whatever the order:
// no double claim in a round, no owner-less pending/in_progress row, terminal
// rows stay terminal (except failed -> reopen), claimEpoch never goes down.
// Run: bunx tear test src/tests/tear/task-lifecycle.tear.ts --runs 200
import { assert, type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import {
  assignUnassignedTaskPending,
  cancelTask,
  claimTask,
  completeTask,
  createTaskExtended,
  failTask,
  getPendingTaskForAgent,
  getTaskById,
  pauseTask,
  releaseTask,
  resumeTask,
  skipTask,
  startTask,
  supersedeTask,
} from "../../be/db";
import { reopenTask } from "../../be/db/tasks/reopen";
import { getStorage } from "../../be/storage";
import { bootDb, freshWorkers } from "./boot";

type W = 0 | 1;
type Act =
  | { op: "claim"; w: W }
  | { op: "assign"; w: W }
  | { op: "poll"; w: W }
  | {
      op:
        | "release"
        | "complete"
        | "fail"
        | "cancel"
        | "skip"
        | "supersede"
        | "pause"
        | "resume"
        | "reopen";
    };
type Reply = { ok: boolean; epoch: number };
interface App {
  taskId: string;
  workers: string[];
}
interface Snap {
  status: string;
  hasAgent: boolean;
  claimEpoch: number;
  output: string | null;
  workerIdx: number;
}
interface State {
  terminal: string | null;
  epoch: number;
  claimStep: number;
  claims: number;
}

const TERMINAL = new Set(["completed", "failed", "cancelled", "superseded", "skipped"]);

async function run(app: App, a: Act): Promise<Reply> {
  const r = await op(app, a);
  return { ok: r.ok, epoch: (await getTaskById(app.taskId))?.claimEpoch ?? 0 };
}

async function op(app: App, a: Act): Promise<{ ok: boolean }> {
  const id = app.taskId;
  switch (a.op) {
    case "claim":
      return { ok: !!(await claimTask(id, app.workers[a.w]!)) };
    case "assign":
      return { ok: !!(await assignUnassignedTaskPending(id, app.workers[a.w]!)) };
    case "poll":
      // The start step of the MCP poll-task loop (src/tools/poll-task.ts): one transaction.
      return {
        ok: await getStorage().transaction(async () => {
          const p = await getPendingTaskForAgent(app.workers[a.w]!);
          return p?.id === id ? !!(await startTask(p.id)) : false;
        }),
      };
    case "release":
      return { ok: !!(await releaseTask(id)) };
    case "complete":
      return { ok: !!(await completeTask(id, "done-output")) };
    case "fail":
      return { ok: !!(await failTask(id, "boom")) };
    case "cancel":
      return { ok: !!(await cancelTask(id, "stop")) };
    case "skip":
      return { ok: !!(await skipTask(id, "not mine")) };
    case "supersede":
      return {
        ok: !!(await supersedeTask(id, { reason: "graceful_shutdown", resumeTaskId: null })),
      };
    case "pause":
      return { ok: !!(await pauseTask(id)) };
    case "resume":
      return { ok: !!(await resumeTask(id)) };
    case "reopen":
      return { ok: (await reopenTask(id, { unassign: true })).ok };
  }
}

const tasks = host<App, Act, Reply, Snap>({
  open: async () => {
    await bootDb();
    const workers = await freshWorkers(2);
    const t = await createTaskExtended("tear lifecycle task", { source: "mcp" } as never);
    return { taskId: t.id, workers };
  },
  act: (app, a) => run(app, a),
  observe: async (app) => {
    const t = (await getTaskById(app.taskId))!;
    return {
      status: t.status,
      // Worker index, not the random uuid, so replays compare equal.
      hasAgent: !!t.agentId,
      claimEpoch: t.claimEpoch ?? 0,
      output: t.output ?? null,
      workerIdx: t.agentId ? app.workers.indexOf(t.agentId) : -1,
    };
  },
});

export default test<Act, State, { tasks: typeof tasks }>({
  id: "task-lifecycle",
  maxSteps: 12,
  concurrency: 2,
  hosts: { tasks },
  state: () => ({ terminal: null, epoch: 0, claimStep: 0, claims: 0 }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "claim", w: 0 }, 2),
      choice<Act>({ op: "claim", w: 1 }, 2),
      choice<Act>({ op: "assign", w: 0 }),
      choice<Act>({ op: "assign", w: 1 }),
      choice<Act>({ op: "poll", w: 0 }),
      choice<Act>({ op: "poll", w: 1 }),
      choice<Act>({ op: "release" }),
      choice<Act>({ op: "complete" }),
      choice<Act>({ op: "fail" }),
      choice<Act>({ op: "cancel" }),
      choice<Act>({ op: "skip" }),
      choice<Act>({ op: "supersede" }),
      choice<Act>({ op: "pause" }),
      choice<Act>({ op: "resume" }),
      choice<Act>({ op: "reopen" }),
    ];
  },
  act(w, a) {
    w.hosts.tasks.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as Reply;
    const a = sent.action as Act;
    w.state.epoch = Math.max(w.state.epoch, r.epoch);
    if (a.op === "claim" && r.ok) {
      if (w.state.claimStep !== sent.step) {
        w.state.claimStep = sent.step;
        w.state.claims = 0;
      }
      w.state.claims += 1;
      // A round of two claims must not hand the task to both workers.
      assert(
        w.state.claims <= 1,
        "single-claim-per-round",
        `step ${sent.step}: ${w.state.claims} claims won`,
      );
    }
    if (!r.ok) return;
    if (a.op === "reopen") w.state.terminal = null;
    if (["complete", "fail", "cancel", "skip", "supersede"].includes(a.op)) {
      assert(
        w.state.terminal === null,
        "one-terminal-win",
        `${a.op} won after ${w.state.terminal}`,
      );
      w.state.terminal = (
        {
          complete: "completed",
          fail: "failed",
          cancel: "cancelled",
          skip: "skipped",
          supersede: "superseded",
        } as Record<string, string>
      )[a.op]!;
    }
  },
  check(w) {
    const s = w.snapshots.tasks;
    if (s.status === "pending" || s.status === "in_progress" || s.status === "paused") {
      assert(s.hasAgent, "owned-when-active", `status ${s.status} with no agentId`);
    }
    if (s.status === "unassigned")
      assert(!s.hasAgent, "unowned-when-unassigned", `worker ${s.workerIdx}`);
    assert(s.claimEpoch >= w.state.epoch, "epoch-monotone", `${w.state.epoch} -> ${s.claimEpoch}`);
    if (w.state.terminal) expect(s.status, "terminal-sticks").toEqual(w.state.terminal);
    else
      assert(
        !TERMINAL.has(s.status),
        "terminal-has-a-winner",
        `status ${s.status} but no terminal call won`,
      );
    if (s.status === "completed") expect(s.output, "completed-keeps-output").toEqual("done-output");
  },
});
