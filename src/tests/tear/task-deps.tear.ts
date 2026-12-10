// Model test: dependsOn readiness and the cascade/hold policies under overlapping calls.
// A prerequisite P; dependents created during the trial with cascade or hold.
// Facts checked at quiet:
//   - a dependent only runs (pending/in_progress/completed) once P is completed or skipped
//   - P failed/cancelled => every cascade dependent is terminal
//   - a hold dependent is never cascade-failed
// Run: bunx tear test src/tests/tear/task-deps.tear.ts --runs 200
import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import {
  cancelTask,
  claimTask,
  completeTask,
  createTaskExtended,
  failTask,
  getTaskById,
  skipTask,
  supersedeTask,
} from "../../be/db";
import { reopenTask } from "../../be/db/tasks/reopen";
import { bootDb, freshWorkers } from "./boot";

type Policy = "cascade" | "hold";
type Act =
  | { op: "p"; to: "complete" | "fail" | "cancel" | "skip" | "supersede" | "reopen" | "claim" }
  | { op: "create"; policy: Policy }
  | { op: "claim"; i: number }
  | { op: "cancelDep"; i: number };
type Reply = { ok: boolean };
interface App {
  p: string;
  deps: { id: string; policy: Policy }[];
  worker: string;
}
interface Snap {
  p: string;
  deps: { status: string; policy: Policy; failureReason: string | null }[];
}
interface State {
  created: number;
  cancelled: number[];
}

const RUNNING = new Set(["pending", "in_progress", "completed", "paused"]);
const TERMINAL = new Set(["completed", "failed", "cancelled", "superseded", "skipped"]);

async function op(app: App, a: Act): Promise<Reply> {
  switch (a.op) {
    case "p": {
      const id = app.p;
      if (a.to === "complete") return { ok: !!(await completeTask(id, "ok")) };
      if (a.to === "fail") return { ok: !!(await failTask(id, "boom")) };
      if (a.to === "cancel") return { ok: !!(await cancelTask(id, "stop")) };
      if (a.to === "skip") return { ok: !!(await skipTask(id, "skip")) };
      if (a.to === "supersede")
        return {
          ok: !!(await supersedeTask(id, { reason: "graceful_shutdown", resumeTaskId: null })),
        };
      if (a.to === "claim") return { ok: !!(await claimTask(id, app.worker)) };
      return { ok: (await reopenTask(id, { unassign: true })).ok };
    }
    case "create": {
      try {
        const t = await createTaskExtended("tear dependent", {
          source: "mcp",
          dependsOn: [app.p],
          onDependencyFailed: a.policy,
        } as never);
        app.deps.push({ id: t.id, policy: a.policy });
        return { ok: true };
      } catch {
        return { ok: false }; // rejected: prerequisite already failed/cancelled
      }
    }
    case "claim":
      return { ok: !!(app.deps[a.i] && (await claimTask(app.deps[a.i]!.id, app.worker))) };
    case "cancelDep":
      return { ok: !!(app.deps[a.i] && (await cancelTask(app.deps[a.i]!.id, "user"))) };
  }
}

const deps = host<App, Act, Reply, Snap>({
  open: async () => {
    await bootDb();
    const [worker] = await freshWorkers(1, 50);
    const p = await createTaskExtended("tear prerequisite", { source: "mcp" } as never);
    const app: App = { p: p.id, deps: [], worker: worker! };
    for (const policy of ["cascade", "hold"] as const) await op(app, { op: "create", policy });
    return app;
  },
  act: (app, a) => op(app, a),
  observe: async (app) => ({
    p: (await getTaskById(app.p))!.status,
    deps: await Promise.all(
      app.deps.map(async (d) => {
        const t = (await getTaskById(d.id))!;
        return { status: t.status, policy: d.policy, failureReason: t.failureReason ?? null };
      }),
    ),
  }),
});

export default test<Act, State, { deps: typeof deps }>({
  id: "task-deps",
  maxSteps: 12,
  concurrency: 2,
  hosts: { deps },
  state: () => ({ created: 2, cancelled: [] }),
  choices(w): Choice<Act>[] {
    const n = w.state.created;
    const out: Choice<Act>[] = [];
    for (const to of [
      "complete",
      "fail",
      "cancel",
      "skip",
      "supersede",
      "reopen",
      "claim",
    ] as const)
      out.push(choice<Act>({ op: "p", to }));
    out.push(
      choice<Act>({ op: "create", policy: "cascade" }),
      choice<Act>({ op: "create", policy: "hold" }),
    );
    for (let i = 0; i < Math.min(n, 4); i++) {
      out.push(choice<Act>({ op: "claim", i }, 2), choice<Act>({ op: "cancelDep", i }));
    }
    return out;
  },
  act(w, a) {
    w.hosts.deps.send(a);
  },
  reply(w, sent, reply) {
    const a = sent.action as Act;
    if (a.op === "create" && (reply as Reply).ok) w.state.created += 1;
    if (a.op === "cancelDep" && (reply as Reply).ok) w.state.cancelled.push(a.i);
  },
  check(w) {
    const s = w.snapshots.deps;
    const pDone = s.p === "completed" || s.p === "skipped";
    s.deps.forEach((d, i) => {
      if (RUNNING.has(d.status)) {
        assert(
          pDone,
          "runs-only-after-prereq",
          `dep ${i} (${d.policy}) is ${d.status} while prereq is ${s.p}`,
        );
      }
      if (d.policy === "cascade" && (s.p === "failed" || s.p === "cancelled")) {
        assert(
          TERMINAL.has(d.status),
          "cascade-settles",
          `dep ${i} still ${d.status} after prereq ${s.p}`,
        );
      }
      if (d.policy === "hold") {
        assert(
          d.status !== "failed",
          "hold-never-cascades",
          `hold dep ${i} failed: ${d.failureReason}`,
        );
      }
    });
  },
});
