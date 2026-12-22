import { describe, expect, test } from "bun:test";
import type { AgentTask } from "../api/types";
import {
  approvalsByPart,
  buildTurns,
  deferralText,
  eventWaitOf,
  foldWaits,
  hasHandoffs,
  liveDeferralLabel,
  localClockTime,
  onlyWaits,
  partSteps,
  placeOfTask,
  resumedWaitLabel,
  resumedWaitsSummaryLabel,
  shownTry,
  type TurnPart,
} from "./session-turns";

const NOW = Date.parse("2026-10-21T12:00:00.000Z");
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const LEAD = "lead";

// The timeline kinds of the mockup data `demo-data-big.js`
// (agent-fs `/mockups/agent-swarm/sessions-v2/`).
type Item =
  | { kind: "human"; who: string; ago: number; text: string; via?: "slack" }
  | { kind: "reply"; who: string; ago: number; text: string }
  | { kind: "lead"; ago: number; status: string; text: string }
  | { kind: "work"; agent: string; taskType: string; ago: number; status: string; text: string }
  | { kind: "internal"; type: string; ago: number; text: string };

const h = (who: string, ago: number, text: string, via?: "slack"): Item => ({
  kind: "human",
  who,
  ago,
  text,
  via,
});
const l = (ago: number, status: string, text: string): Item => ({
  kind: "lead",
  ago,
  status,
  text,
});
const w = (agent: string, taskType: string, ago: number, status: string, text: string): Item => ({
  kind: "work",
  agent,
  taskType,
  ago,
  status,
  text,
});
const fu = (ago: number, text: string): Item => ({
  kind: "internal",
  type: "follow-up",
  ago,
  text,
});
const it = (type: string, ago: number, text: string): Item => ({
  kind: "internal",
  type,
  ago,
  text,
});

const STATUS: Record<string, AgentTask["status"]> = {
  completed: "completed",
  failed: "failed",
  running: "in_progress",
};

function task(fields: Partial<AgentTask> & Pick<AgentTask, "id" | "createdAt">): AgentTask {
  return {
    key: "shared/northwind/pricing/",
    agentId: LEAD,
    task: "",
    status: "completed",
    source: "mcp",
    tags: [],
    priority: 50,
    dependsOn: [],
    lastUpdatedAt: fields.createdAt,
    isLeadTask: true,
    ...fields,
  };
}

/**
 * Converts demo items to a chain the way the swarm writes one:
 * - A person's message is one lead task. Its output is the reply.
 * - Each worker completion wakes the lead with a `system` follow-up under
 *   that worker. A later lead line is the output of the lead task it came
 *   from: the last follow-up, or the wake-up.
 * - The demo's `deferred` / `resume` pair is one wake-up: the schedule
 *   creates a `deferred` task when it fires, under the task that waited, and
 *   its output is the resumed answer.
 * - Workers hang under the lead task that sent them. A step ends at the next
 *   item that is not a worker, as in the mockup (`stepEnd`).
 */
function toChain(items: Item[]): AgentTask[] {
  const chain: AgentTask[] = [];
  let n = 0;
  let delegator: AgentTask | null = null;
  let lastLead: AgentTask | null = null;
  let waiting: AgentTask | null = null;
  const awaitingFollowUp: AgentTask[] = [];
  items.forEach((item, index) => {
    const id = `t${++n}`;
    const createdAt = at(item.ago);
    const leaf = chain.at(-1);
    if (item.kind === "human" || item.kind === "reply") {
      const next = items[index + 1];
      const reply = next?.kind === "lead" ? next : null;
      const t = task({
        id,
        createdAt,
        source: item.kind === "human" && item.via === "slack" ? "slack" : "ui",
        requestedByUserId: item.who,
        task: item.text,
        parentTaskId: leaf?.id,
        status: reply ? STATUS[reply.status] : "pending",
        output: reply?.status === "completed" ? reply.text : undefined,
      });
      chain.push(t);
      delegator = t;
      lastLead = t;
      awaitingFollowUp.length = 0;
      return;
    }
    if (item.kind === "lead") {
      const previous = items[index - 1];
      if (previous?.kind === "human" || previous?.kind === "reply") return;
      if (lastLead) {
        lastLead.output = item.text;
        lastLead.status = STATUS[item.status];
        delegator = lastLead;
      }
      return;
    }
    if (item.kind === "work") {
      let end: number | null = null;
      for (const later of items.slice(index + 1)) {
        if (later.kind === "work") continue;
        if (later.ago < item.ago) end = NOW - later.ago * 60_000;
        break;
      }
      const t = task({
        id,
        createdAt,
        agentId: item.agent,
        isLeadTask: false,
        taskType: item.taskType,
        task: `Do ${item.taskType}`,
        parentTaskId: delegator?.id,
        status: STATUS[item.status],
        ...(item.status === "completed" ? { output: item.text } : {}),
        ...(item.status === "failed" ? { failureReason: item.text } : {}),
        ...(end && item.status !== "running" ? { finishedAt: new Date(end).toISOString() } : {}),
      });
      chain.push(t);
      if (item.status !== "running") awaitingFollowUp.push(t);
      return;
    }
    if (item.type === "follow-up") {
      // Failed tries that were retried got no follow-up in the demo data.
      const worker = awaitingFollowUp.find((t) => t.status === "completed") ?? awaitingFollowUp[0];
      awaitingFollowUp.splice(awaitingFollowUp.indexOf(worker), 1);
      const t = task({
        id,
        createdAt,
        source: "system",
        taskType: "follow-up",
        task: "Worker task completed, review needed.",
        parentTaskId: worker.id,
        output: item.text,
      });
      chain.push(t);
      delegator = t;
      lastLead = t;
      return;
    }
    if (item.type === "deferred") {
      waiting = lastLead;
      return;
    }
    const wake = item.type === "resume" && waiting;
    const t = task({
      id,
      createdAt,
      source: wake ? "schedule" : "system",
      taskType: wake ? "deferred" : item.type,
      task: item.text,
      parentTaskId: (wake ? waiting : lastLead)?.id,
      output: item.text,
    });
    waiting = null;
    chain.push(t);
    delegator = t;
    lastLead = t;
  });
  return chain;
}

// sB1 "Q4 pricing page rewrite" (dashboard, Taras and Lena take turns).
const SB1 = toChain([
  h("taras", 1560, "Rewrite the pricing page for Q4."),
  l(1558, "completed", "Plan: research competitor tiers, draft copy, review."),
  w("researcher", "research", 1556, "completed", "Compared 6 competitors."),
  w("writer", "content", 1556, "completed", "Draft v1: three tiers."),
  fu(1530, "Researcher finished. The lead merged the findings into the plan."),
  fu(1528, "Writer finished. The lead queued a review."),
  l(1527, "completed", "Draft v1 is ready. Lena, can you review the copy?"),
  h("lena", 1440, "The Scale tier reads like enterprise."),
  l(1438, "completed", "Renaming Scale to Business. Sending it back to the Writer."),
  w("writer", "content", 1436, "completed", "Draft v2: Business tier."),
  fu(1418, "Writer finished. The lead sent draft v2 to the Reviewer."),
  w("reviewer", "review", 1416, "completed", "Brand review: 3 issues."),
  fu(1398, "Reviewer finished. The lead asked the Writer to fix the 3 issues."),
  w("writer", "review-fix", 1396, "failed", "Could not open the brand guide."),
  w("writer", "review-fix", 1380, "completed", "Fixed the 3 review issues."),
  fu(1379, "Writer finished. The lead checked the fixes."),
  l(1378, "completed", "Draft v3 passes review. I will check tomorrow morning."),
  it("deferred", 1377, "The lead scheduled a wake-up for tomorrow 09:00."),
  it("resume", 900, "Wake-up at 09:00. The lead resumed the session."),
  l(899, "completed", "Finance confirmed the numbers. Updating the table."),
  w("writer", "content", 897, "completed", "Team price set to 32 per seat."),
  fu(880, "Writer finished. The lead checked the table."),
  l(879, "completed", "The table now shows 32 per seat for Team. Nothing else changed."),
  h("taras", 600, "Add a toggle for monthly and annual."),
  l(598, "completed", "Adding the toggle. Sending it to the Coder."),
  w("coder", "implementation", 596, "failed", "Build failed: single price field."),
  w("coder", "implementation", 560, "failed", "Build failed again: a snapshot test."),
  w("coder", "implementation", 520, "completed", "Toggle added, annual is the default."),
  fu(500, "Coder finished. The lead opened the preview."),
  l(499, "completed", "The toggle is live in the preview. It took three tries."),
  h("lena", 8, "Looks good. Last thing: the FAQ answer about refunds is too long."),
  l(7, "completed", "Shortening the refund answer. Sending it to the Writer."),
  w("writer", "content", 4, "running", "Editing the refund answer."),
]);
const stepShape = (part: TurnPart) =>
  partSteps(part).map((s) => `${s.agentId}:${s.taskType}:${s.tries.length}`);
/** The answer each part of a turn shows, in order. */
const answers = (turn: { parts: TurnPart[] }) =>
  turn.parts.map((part) => shownTry(part.answer).output);

describe("buildTurns on sB1 (dashboard, two people)", () => {
  const model = buildTurns(SB1);
  const { turns, rest } = model;

  test("a turn per person message, with the person's own task as the first reply", () => {
    expect(rest).toEqual([]);
    expect(turns.map((t) => t.person?.requestedByUserId)).toEqual([
      "taras",
      "lena",
      "taras",
      "lena",
    ]);
    for (const turn of turns) expect(turn.parts[0].reply).toBe(turn.person as AgentTask);
    expect(turns.map((t) => t.parts.length)).toEqual([3, 6, 2, 1]);
  });

  test("every lead answer opens a part, in time order", () => {
    expect(answers(turns[0])).toEqual([
      "Plan: research competitor tiers, draft copy, review.",
      "Researcher finished. The lead merged the findings into the plan.",
      "Draft v1 is ready. Lena, can you review the copy?",
    ]);
    // Lena's turn: each follow-up with an output is a lead answer; the overnight wake-up is one more.
    expect(answers(turns[1])).toEqual([
      "Renaming Scale to Business. Sending it back to the Writer.",
      "Writer finished. The lead sent draft v2 to the Reviewer.",
      "Reviewer finished. The lead asked the Writer to fix the 3 issues.",
      "Draft v3 passes review. I will check tomorrow morning.",
      "Finance confirmed the numbers. Updating the table.",
      "The table now shows 32 per seat for Team. Nothing else changed.",
    ]);
    expect(turns[1].parts[4].reply.taskType).toBe("deferred");
    expect(answers(turns[2])[1]).toBe("The toggle is live in the preview. It took three tries.");
    expect(answers(turns[3])).toEqual(["Shortening the refund answer. Sending it to the Writer."]);
    // Every follow-up here answered, so none waits behind the Handoffs toggle.
    expect(hasHandoffs(turns)).toBe(false);
  });
});

describe("live lead work never replaces a shown answer", () => {
  const base = [
    task({ id: "r", createdAt: at(60), source: "ui", requestedByUserId: "alex", output: "On it." }),
    task({ id: "w", createdAt: at(59), agentId: "forge", isLeadTask: false, parentTaskId: "r" }),
    task({
      id: "f1",
      createdAt: at(50),
      source: "system",
      taskType: "follow-up",
      parentTaskId: "w",
      output: "Done: the draft is ready.",
    }),
  ];

  test("a follow-up that runs now shows under the latest answer", () => {
    const chain = [
      ...base,
      task({
        id: "w2",
        createdAt: at(49),
        agentId: "forge",
        isLeadTask: false,
        parentTaskId: "f1",
      }),
      task({
        id: "f2",
        createdAt: at(40),
        source: "system",
        taskType: "follow-up",
        parentTaskId: "w2",
        status: "in_progress",
      }),
    ];
    const [first, part] = buildTurns(chain).turns[0].parts;
    expect(stepShape(first)).toEqual(["forge::1"]);
    expect(part.id).toBe("f1");
    expect(stepShape(part)).toEqual(["forge::1"]);
    expect(part.live?.id).toBe("f2");
    expect(part.internal.map((t) => t.id)).toEqual([]);
  });
});

describe("real server shapes", () => {
  test("a dashboard follow-up with no picked user still opens a turn", () => {
    const chain = [
      task({
        id: "r",
        createdAt: at(60),
        source: "ui",
        requestedByUserId: "alex",
        output: "Done.",
      }),
      task({
        id: "u",
        createdAt: at(30),
        source: "ui",
        parentTaskId: "r",
        task: "And the FAQ?",
        output: "Updated.",
      }),
    ];
    const { turns } = buildTurns(chain);
    expect(turns.map((t) => t.person?.id)).toEqual(["r", "u"]);
    expect(turns[0].parts).toHaveLength(1);
  });
});

describe("approvalsByPart", () => {
  test("an approval sits in the part that asked, also when a handoff asked", () => {
    // A follow-up with no output is a handoff, in the part of the answer before it.
    const { turns } = buildTurns(SB1.map((t) => (t.id === "t11" ? { ...t, output: "" } : t)));
    const handoff = turns[1].parts[0].internal[0];
    expect(handoff.id).toBe("t11");
    const placed = approvalsByPart(turns, [
      { id: "a1", status: "pending", sourceTaskId: handoff.id, title: "Ship it?" },
      { id: "a2", status: "pending", sourceTaskId: turns[1].parts[1].reply.id, title: "Publish?" },
      { id: "a3", status: "pending", sourceTaskId: "elsewhere", title: "Other" },
    ]);
    expect(placed.get(turns[1].parts[0].id)?.map((a) => a.id)).toEqual(["a1"]);
    expect(placed.get(turns[1].parts[1].id)?.map((a) => a.id)).toEqual(["a2"]);
    expect(placed.get(null)?.map((a) => a.id)).toEqual(["a3"]);
  });
});

describe("personText (an app page's messages)", () => {
  // An app page sends each message as an `api` task whose prompt carries it.
  const appTask = (id: string, createdAt: string, message: string, parentTaskId?: string) =>
    task({ id, createdAt, source: "api", task: `prompt\n[msg] ${message}`, parentTaskId });
  const personText = (t: AgentTask) =>
    t.source === "api" ? (/^\[msg\] (.*)$/m.exec(t.task)?.[1] ?? null) : null;

  test("a task it names opens a turn, the root included", () => {
    const chain = [appTask("a", at(10), "hi"), appTask("b", at(5), "again", "a")];
    const { turns } = buildTurns(chain, { personText });
    expect(turns.map((turn) => turn.person?.id)).toEqual(["a", "b"]);
  });
});

describe("deferral lifecycle: live wait, resumed, and multiple waits", () => {
  test("negative control: a deferred turn with no resumed child stays live", () => {
    const deferredAt = "2026-12-09T15:24:02.670Z";
    const deferredUntil = "2026-12-09T15:36:02.670Z";
    const root = task({
      id: "d1",
      source: "ui",
      requestedByUserId: "taras",
      createdAt: "2026-12-09T15:23:33.545Z",
      finishedAt: deferredAt,
      deferredAt,
      deferredUntil,
      output: "Waiting on Fast Coder — or today at 16:36 at the latest",
    });
    const { turns } = buildTurns([root]);
    const [part] = turns[0].parts;
    expect(part.resumed).toBeUndefined();
    expect(part.waits).toBeUndefined();
    expect(onlyWaits(part)).toBe(true);
    expect(liveDeferralLabel(root, Date.parse(deferredAt))).toBe(
      "Waiting on Fast Coder · ~12m left",
    );
    expect(liveDeferralLabel(root, Date.parse(deferredUntil) + 60_000)).toBe(
      "Waiting on Fast Coder · resuming soon",
    );
  });

  test("positive control: resumed deferral hides standalone wait and folds into next answer", () => {
    // Mirrors Lead task 26d2ae2b -> Fast Coder 26099074 + wake-up 7a01fe1a (15:32 UTC / 16:32 CET).
    const deferredAt = "2026-12-09T15:24:02.670Z";
    const resumedAt = "2026-12-09T15:32:26.328Z";
    const root = task({
      id: "26d2ae2b",
      source: "ui",
      requestedByUserId: "taras",
      createdAt: "2026-12-09T15:23:33.545Z",
      finishedAt: deferredAt,
      deferredAt,
      deferredUntil: "2026-12-09T16:09:02.660Z",
      output: "Waiting on Fast Coder — or today at 17:09 at the latest",
    });
    const worker = task({
      id: "26099074",
      agentId: "fast-coder",
      isLeadTask: false,
      source: "mcp",
      parentTaskId: root.id,
      createdAt: "2026-12-09T15:23:57.335Z",
      finishedAt: "2026-12-09T15:32:25.942Z",
      output: "Built Swarm Rush",
    });
    const wake = task({
      id: "7a01fe1a",
      source: "schedule",
      taskType: "deferred",
      parentTaskId: root.id,
      createdAt: resumedAt,
      finishedAt: "2026-12-09T15:36:49.882Z",
      output: "Neon built Swarm Rush in about 8 minutes.",
    });

    const { turns } = buildTurns([root, worker, wake]);
    expect(turns).toHaveLength(1);
    const [deferredPart, answerPart] = turns[0].parts;
    expect(deferredPart.resumed).toBe(true);
    expect(onlyWaits(deferredPart)).toBe(false);
    expect(partSteps(deferredPart)).toHaveLength(1);
    expect(answerPart.resumed).toBeUndefined();
    expect(answerPart.waits).toHaveLength(1);
    expect(answerPart.waits?.[0]).toEqual({ task: root, resumedAt });
    expect(resumedWaitLabel(answerPart.waits![0])).toBe(
      `Waited 8m on Fast Coder (${localClockTime(deferredAt)} → ${localClockTime(resumedAt)})`,
    );
  });

  test("an interleaved user message does not mark a deferral resumed; the wake-up does", () => {
    const d1 = task({
      id: "d1",
      source: "ui",
      requestedByUserId: "taras",
      task: "Ask Jackknife to check this",
      createdAt: "2026-12-09T15:22:09.000Z",
      finishedAt: "2026-12-09T15:22:38.000Z",
      deferredAt: "2026-12-09T15:22:38.000Z",
      deferredUntil: "2026-12-09T15:50:37.000Z",
      output: "Waiting on Jackknife — or today at 16:50 at the latest",
    });
    const userFollowUp = task({
      id: "u2",
      source: "ui",
      requestedByUserId: "taras",
      task: "Any update?",
      parentTaskId: d1.id,
      createdAt: "2026-12-09T15:22:43.000Z",
      finishedAt: "2026-12-09T15:23:00.000Z",
      output: "Got it, still waiting on Jackknife.",
    });
    const beforeWake = buildTurns([d1, userFollowUp]).turns;
    expect(beforeWake[0].parts[0].resumed).toBeUndefined();

    const wake = task({
      id: "w1",
      source: "schedule",
      taskType: "deferred",
      parentTaskId: d1.id,
      createdAt: "2026-12-09T15:26:12.000Z",
      finishedAt: "2026-12-09T15:26:40.000Z",
      output: "Jackknife finished.",
    });
    const afterWake = buildTurns([d1, userFollowUp, wake]).turns;
    expect(afterWake[0].parts[0].resumed).toBe(true);
    expect(afterWake[1].parts[1].waits).toEqual([
      { task: d1, resumedAt: "2026-12-09T15:26:12.000Z" },
    ]);
  });

  test("multiple chained waits collapse into one summary on the final answer", () => {
    const d1 = task({
      id: "d1",
      source: "ui",
      requestedByUserId: "taras",
      createdAt: "2026-12-09T14:28:00.000Z",
      finishedAt: "2026-12-09T14:29:00.000Z",
      deferredAt: "2026-12-09T14:29:00.000Z",
      deferredUntil: "2026-12-09T15:29:00.000Z",
      output: "Waiting on Picateclas — or today at 16:29 at the latest",
    });
    const d2 = task({
      id: "d2",
      source: "schedule",
      taskType: "deferred",
      parentTaskId: "d1",
      createdAt: "2026-12-09T14:31:00.000Z",
      finishedAt: "2026-12-09T14:31:30.000Z",
      deferredAt: "2026-12-09T14:31:30.000Z",
      deferredUntil: "2026-12-09T15:16:30.000Z",
      output: "Waiting on Reviewer — or today at 16:16 at the latest",
    });
    const d3 = task({
      id: "d3",
      source: "schedule",
      taskType: "deferred",
      parentTaskId: "d2",
      createdAt: "2026-12-09T14:35:30.000Z",
      finishedAt: "2026-12-09T14:36:00.000Z",
      deferredAt: "2026-12-09T14:36:00.000Z",
      deferredUntil: "2026-12-09T15:36:00.000Z",
      output: "Waiting on Picateclas — or today at 16:36 at the latest",
    });
    const finalAnswer = task({
      id: "a1",
      source: "schedule",
      taskType: "deferred",
      parentTaskId: "d3",
      createdAt: "2026-12-09T14:41:00.000Z",
      finishedAt: "2026-12-09T14:41:30.000Z",
      output: "All done.",
    });

    // Mid-chain while d3 is still live: d1 and d2 are resumed, d3 is live and carries [d1, d2].
    const mid = buildTurns([d1, d2, d3]).turns[0].parts;
    expect(mid.map((p) => p.resumed)).toEqual([true, true, undefined]);
    expect(mid[2].waits?.map((w) => w.task.id)).toEqual(["d1", "d2"]);

    // After final answer: d1, d2, d3 are all resumed; a1 carries all 3 waits (2m + 4m + 5m = 11m).
    const done = buildTurns([d1, d2, d3, finalAnswer]).turns[0].parts;
    expect(done.map((p) => p.resumed)).toEqual([true, true, true, undefined]);
    expect(done[3].waits?.map((w) => w.task.id)).toEqual(["d1", "d2", "d3"]);
    expect(resumedWaitsSummaryLabel(done[3].waits!)).toBe("Waited 3 times · 11m total");
  });

  test("worker-assigned UI deferral: completed deferred child marks parent resumed, preserves worker, and attaches wait to worker step", () => {
    const deferredAt = "2026-12-09T15:24:00.000Z";
    const resumedAt = "2026-12-09T15:30:00.000Z";
    const root = task({
      id: "w-root",
      source: "ui",
      requestedByUserId: "taras",
      agentId: "fast-coder",
      isLeadTask: false,
      createdAt: "2026-12-09T15:23:00.000Z",
      finishedAt: deferredAt,
      deferredAt,
      deferredUntil: "2026-12-09T15:40:00.000Z",
      output: "Waiting on CI — or today at 16:40 at the latest",
    });

    // Negative control: before wake-up arrives, parent stays live.
    const live = buildTurns([root]).turns[0].parts;
    expect(live).toHaveLength(1);
    expect(live[0].resumed).toBeUndefined();
    expect(onlyWaits(live[0])).toBe(true);

    // Positive control: worker deferred child completes -> root is resumed, worker step stays and gets the wait.
    const wake = task({
      id: "w-wake",
      source: "schedule",
      taskType: "deferred",
      agentId: "fast-coder",
      isLeadTask: false,
      parentTaskId: root.id,
      createdAt: resumedAt,
      finishedAt: "2026-12-09T15:31:00.000Z",
      output: "CI is green and PR is updated.",
    });

    const { turns } = buildTurns([root, wake]);
    expect(turns).toHaveLength(1);
    expect(turns[0].parts).toHaveLength(1);
    const [part] = turns[0].parts;
    expect(part.resumed).toBe(true);
    expect(part.waits).toBeUndefined();
    expect(onlyWaits(part)).toBe(false);

    const steps = partSteps(part);
    expect(steps).toHaveLength(1);
    expect(steps[0].agentId).toBe("fast-coder");
    expect(steps[0].tries.map((t) => t.id)).toEqual(["w-wake"]);
    expect(steps[0].waits).toEqual([{ task: root, resumedAt }]);
    expect(resumedWaitLabel(steps[0].waits![0])).toBe(
      `Waited 6m on CI (${localClockTime(deferredAt)} → ${localClockTime(resumedAt)})`,
    );
  });

  test("worker-assigned UI deferral: chained worker deferrals and interleaved user message preserve waits", () => {
    const root = task({
      id: "wr1",
      source: "ui",
      requestedByUserId: "taras",
      agentId: "fast-coder",
      isLeadTask: false,
      createdAt: "2026-12-09T14:00:00.000Z",
      finishedAt: "2026-12-09T14:01:00.000Z",
      deferredAt: "2026-12-09T14:01:00.000Z",
      deferredUntil: "2026-12-09T14:30:00.000Z",
      output: "Waiting on CI — or today at 15:30 at the latest",
    });
    const followUp = task({
      id: "wu2",
      source: "ui",
      requestedByUserId: "taras",
      agentId: "fast-coder",
      isLeadTask: false,
      parentTaskId: root.id,
      createdAt: "2026-12-09T14:03:00.000Z",
      finishedAt: "2026-12-09T14:03:30.000Z",
      task: "Any update?",
      output: "Still waiting on CI.",
    });
    const wake1 = task({
      id: "ww1",
      source: "schedule",
      taskType: "deferred",
      agentId: "fast-coder",
      isLeadTask: false,
      parentTaskId: root.id,
      createdAt: "2026-12-09T14:05:00.000Z",
      finishedAt: "2026-12-09T14:06:00.000Z",
      deferredAt: "2026-12-09T14:06:00.000Z",
      deferredUntil: "2026-12-09T14:40:00.000Z",
      output: "Waiting on Reviewer — or today at 15:40 at the latest",
    });
    const wake2 = task({
      id: "ww2",
      source: "schedule",
      taskType: "deferred",
      agentId: "fast-coder",
      isLeadTask: false,
      parentTaskId: wake1.id,
      createdAt: "2026-12-09T14:11:00.000Z",
      finishedAt: "2026-12-09T14:12:00.000Z",
      output: "Approved and ready.",
    });

    const { turns } = buildTurns([root, followUp, wake1, wake2]);
    expect(turns).toHaveLength(2);
    expect(turns[0].parts[0].resumed).toBe(true);
    const steps = partSteps(turns[1].parts[0]);
    expect(steps.map((s) => s.tries[0].id)).toEqual(["ww1", "ww2"]);
    expect(steps[0].waits).toBeUndefined();
    expect(steps[1].waits).toEqual([
      { task: root, resumedAt: "2026-12-09T14:05:00.000Z" },
      { task: wake1, resumedAt: "2026-12-09T14:11:00.000Z" },
    ]);
    expect(resumedWaitsSummaryLabel(steps[1].waits!)).toBe("Waited 2 times · 9m total");
  });

  test("grouped live deferrals keep historical waits on a resumed wake-up that defers again", () => {
    const root = task({
      id: "g-root",
      source: "ui",
      requestedByUserId: "taras",
      createdAt: "2026-12-09T15:00:00.000Z",
      finishedAt: "2026-12-09T15:01:00.000Z",
      deferredAt: "2026-12-09T15:01:00.000Z",
      deferredUntil: "2026-12-09T15:30:00.000Z",
      output: "Waiting on Fast Coder — or today at 16:30 at the latest",
    });
    const leadFollowUp = task({
      id: "g-fu",
      source: "system",
      taskType: "follow-up",
      parentTaskId: root.id,
      createdAt: "2026-12-09T15:02:00.000Z",
      finishedAt: "2026-12-09T15:03:00.000Z",
      deferredAt: "2026-12-09T15:03:00.000Z",
      deferredUntil: "2026-12-09T15:40:00.000Z",
      output: "Waiting on Reviewer — or today at 16:40 at the latest",
    });
    const wakeDefer = task({
      id: "g-wake",
      source: "schedule",
      taskType: "deferred",
      parentTaskId: root.id,
      createdAt: "2026-12-09T15:05:00.000Z",
      finishedAt: "2026-12-09T15:06:00.000Z",
      deferredAt: "2026-12-09T15:06:00.000Z",
      deferredUntil: "2026-12-09T15:50:00.000Z",
      output: "Waiting on Builder — or today at 16:50 at the latest",
    });

    const { turns } = buildTurns([root, leadFollowUp, wakeDefer]);
    const liveParts = turns[0].parts.filter((part) => !part.resumed);
    const runs = foldWaits(liveParts);
    expect(runs).toHaveLength(1);
    expect(runs[0].kind).toBe("waits");
    if (runs[0].kind === "waits") {
      expect(runs[0].parts.map((p) => p.id)).toEqual(["g-fu", "g-wake"]);
      expect(runs[0].parts[1].waits).toEqual([
        { task: root, resumedAt: "2026-12-09T15:05:00.000Z" },
      ]);
    }
  });
});

describe("external-event waits", () => {
  const wait = (output: string, fields: Partial<AgentTask> = {}) =>
    task({ id: "e1", createdAt: at(5), deferredAt: at(5), output, ...fields });

  const ci = "Waiting on CI on widget PR #7 — or today at 17:14 at the latest";

  test("a PR wait links the wait's own repo, never the task's", () => {
    const fork = wait(ci, {
      vcsRepo: "fork/widget",
      deferredWait: {
        kind: "event",
        source: "github",
        event: "vcs.pr.checks_done",
        repo: "upstream/widget",
        number: 7,
      },
    });
    expect(eventWaitOf(fork)).toEqual({ kind: "checks", number: 7, repo: "upstream/widget" });
    const merge = wait("Waiting on widget PR #7 to merge — or today at 17:14 at the latest", {
      deferredWait: {
        kind: "event",
        source: "github",
        event: "vcs.pr.merged",
        repo: "upstream/widget",
        number: 7,
      },
    });
    expect(eventWaitOf(merge)?.kind).toBe("merged");
    // Another provider's event has no PR to show.
    expect(
      eventWaitOf(wait(ci, { deferredWait: { kind: "event", source: "linear", event: "x" } })),
    ).toBeNull();
  });

  test("a task wait whose title reads like a CI label stays a task wait", () => {
    expect(eventWaitOf(wait(ci, { deferredWait: { kind: "tasks" } }))).toBeNull();
    // Deferred before the field existed: today's label alone is plain text.
    expect(eventWaitOf(wait(ci, { vcsRepo: "upstream/widget" }))).toBeNull();
  });

  test("old raw labels read as today's and keep their owner", () => {
    const raw = wait(
      "Waiting on vcs.pr.checks_done on github (repo=desplega-ai/agent-swarm, number=4100) — or today at 18:13 at the latest",
    );
    expect(deferralText(raw.output).who).toBe("CI on agent-swarm PR #4100");
    expect(eventWaitOf(raw)).toEqual({
      kind: "checks",
      number: 4100,
      repo: "desplega-ai/agent-swarm",
    });
  });

  test("task and time-only waits are not event waits", () => {
    expect(eventWaitOf(wait("Waiting on Fast Coder — or today at 17:09 at the latest"))).toBeNull();
    expect(eventWaitOf(wait("Checking back today at 17:14"))).toBeNull();
  });
});

describe("placeOfTask", () => {
  const task = (id: string, minAgo: number, extra: Partial<AgentTask>) =>
    ({
      id,
      task: id,
      source: "mcp",
      status: "completed",
      agentId: "worker",
      isLeadTask: false,
      createdAt: at(minAgo),
      ...extra,
    }) as AgentTask;
  const lead = { agentId: LEAD, isLeadTask: true, source: "ui" as const };
  const { turns } = buildTurns([
    task("root", 60, lead),
    task("try-1", 55, { parentTaskId: "root", taskType: "fix", status: "failed" }),
    task("try-2", 50, { parentTaskId: "root", taskType: "fix" }),
    task("second", 40, { ...lead, parentTaskId: "root" }),
    task("other", 35, { parentTaskId: "second", taskType: "review" }),
  ]);
  const place = (taskId: string) => {
    const found = placeOfTask(turns, taskId);
    return found && [found.turn.id, found.part.id, found.stepId];
  };

  test("finds the turn, the part and the step's last try", () => {
    expect(place("second")).toEqual(["second", "second", null]);
    expect(place("try-1")).toEqual(["root", "root", "try-2"]);
    expect(place("try-2")).toEqual(["root", "root", "try-2"]);
    expect(place("other")).toEqual(["second", "second", "other"]);
  });

  test("a task in no turn has no place", () => {
    expect(place("gone")).toBeNull();
  });
});
