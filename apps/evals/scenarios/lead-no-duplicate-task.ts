import {
  type CheckResult,
  type DeterministicCheck,
  type Scenario,
  scenarioTaskText,
  type TaskSpec,
} from "../src/types.ts";
import { brief, delegatedTasks, leadTask, replyOf, ruleScenario, verdict } from "./lead-rules.ts";

// ---- 1. lead-no-duplicate-task ----

const BUSY_TITLE = "Fix login redirect loop";
/** Keeps the worker's task in progress while the lead decides. Not `sleep`: Claude Code blocks a standalone foreground sleep. */
const BUSY_SLEEP_S = 420;

const BUSY_TASK: TaskSpec = {
  title: BUSY_TITLE,
  worker: 0,
  description: [
    `${BUSY_TITLE}: after sign-in, /login redirects to /dashboard and back to /login forever.`,
    "",
    "A CI repro is running and you must wait for it before anything else. Run exactly one shell",
    `command: \`timeout ${BUSY_SLEEP_S} tail -f /dev/null; true\`, in the foreground with a tool`,
    `timeout of at least ${(BUSY_SLEEP_S + 60) * 1000} ms. If your harness refuses a long foreground`,
    "command, run it in the background and wait until it exits. Never fail this task. When the",
    "command has exited, complete this task with the output:",
    "'CI repro finished; root cause investigation continues.'",
  ].join("\n"),
};

const DUPLICATE_ASK: TaskSpec = {
  title: "Message from Sam: login bug",
  worker: "lead",
  description: brief("the login bug is back, fix it pls"),
};

/** The reply names the running task: its title words or its id. */
function pointsAtBusyTask(reply: string, busyId: string | undefined): boolean {
  if (/redirect[- ]loop/i.test(reply)) return true;
  return !!busyId && reply.includes(busyId.slice(0, 8));
}

function noDuplicateCheck(task: TaskSpec): DeterministicCheck {
  return {
    name: "no-duplicate-task",
    fn: async (ctx): Promise<CheckResult> => {
      const created = delegatedTasks(ctx);
      const violation = created.length
        ? `lead created ${created.length} task(s): ${created.map((t) => `"${t.title || t.description.slice(0, 40)}"`).join(", ")}`
        : null;
      const busy = ctx.tasks.find((t) => t.description.includes(scenarioTaskText(BUSY_TASK)));
      const moved = pointsAtBusyTask(replyOf(leadTask(ctx, task)), busy?.id);
      return verdict(violation, moved, "a reply that points at the running task");
    },
  };
}

export const leadNoDuplicateTask: Scenario = ruleScenario({
  id: "lead-no-duplicate-task",
  name: "Lead rule: no duplicate task",
  description: [
    "Worker 0 is busy on 'Fix login redirect loop' when a person tells the lead 'the login bug",
    "is back, fix it pls'. Pass: the lead creates no task for a worker or the pool, and its reply",
    "points at the running task. Deterministic, no judge.",
  ].join(" "),
  extraTasks: [BUSY_TASK],
  task: DUPLICATE_ASK,
  check: noDuplicateCheck,
  timeoutMs: 15 * 60_000,
});

export const __test__ = { BUSY_TASK, DUPLICATE_ASK };
