import { describe, expect, test } from "bun:test";
import type { AgentTask } from "../api/types";
import {
  approvalsByPart,
  buildTurns,
  deferralText,
  hasHandoffs,
  isDeferral,
  partSteps,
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

describe("deferrals", () => {
  const waiting = (who: string, time: string) =>
    `Waiting on ${who} \u2014 or today at ${time} at the latest`;
  test("deferralText reads who and when from legacy rows", () => {
    const legacy = (output: string, deferredUntil?: string, now?: Date) =>
      deferralText(task({ id: "old", createdAt: at(8), output, deferredUntil }), now);
    expect(legacy(waiting("Picateclas", "17:50"))).toEqual({
      who: "Picateclas",
      by: "17:50",
    });
    expect(legacy("Checking back tomorrow at 09:00")).toEqual({
      who: null,
      by: "tomorrow 09:00",
    });
    // defer-task writes far dates as "on MM-DD at HH:MM".
    expect(legacy("Checking back on 11-02 at 09:00")).toEqual({
      who: null,
      by: "11-02 09:00",
    });
    expect(legacy('{"status":"pending"}')).toEqual({ who: null, by: null });
    // `deferredUntil` wins over the text's time, rendered in the viewer's local timezone.
    const now = new Date(2030, 0, 15, 12, 0);
    const until = (h: number, day = 15) => new Date(2030, 0, day, h, 5).toISOString();
    expect(legacy(waiting("Picateclas", "17:50"), until(16), now)).toEqual({
      who: "Picateclas",
      by: "16:05",
    });
    expect(legacy("Checking back today at 18:38", until(9, 16), now).by).toBe("tomorrow 09:05");
    expect(legacy("Checking back today at 18:38", until(9, 20), now).by).toBe("01-20 09:05");
    expect(legacy('{"status":"pending"}', until(16), now)).toEqual({ who: null, by: null });
  });

  test("structured cards use the requester clock and preserve custom text", () => {
    const t = task({
      id: "new",
      createdAt: at(8),
      deferredAt: at(9),
      deferredUntil: "2030-12-05T08:00:00Z",
      waitingOn: "the team",
      deferralTemplate: "With {who}. Update {when}.",
      deferralTimezone: "Europe/Madrid",
      deferralDefaultTimezone: "UTC",
      output: "opaque",
    });
    const now = new Date("2030-12-03T08:00:00Z");
    expect(isDeferral(t)).toBe(true);
    expect(deferralText(t, now).text).toBe("With the team. Update Dec 5 09:00 CET.");
    expect(deferralText({ ...t, statusText: "Editing slide 13 now." }, now).text).toBe(
      "Editing slide 13 now. Next update by Dec 5 09:00 CET.",
    );
    expect(isDeferral({ ...t, outputSchema: { type: "string" } })).toBe(false);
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
