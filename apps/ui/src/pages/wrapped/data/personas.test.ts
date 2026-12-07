import { expect, test } from "bun:test";
import type { PersonaId } from "../types";
import { type PersonaInput, pickPersona } from "./personas";

/** A person with no habit above any threshold. */
const base: PersonaInput = {
  directAsks: 1000,
  totalTasks: 1200,
  fanOut: 1.2,
  activeDays: 100,
  biggestDay: { date: "2026-03-04", tasks: 40 },
  peakHour: 15,
  nightPct: 3,
  earlyPct: 5,
  weekendPct: 8,
  prLinks: 10,
  agentsReached: 4,
  reposReached: 3,
  slackThreads: 50,
  windowDays: 337,
  slackPct: 30,
};

test("each rule wins when its own signal is the only strong one", () => {
  const cases: [Partial<PersonaInput>, PersonaId][] = [
    [{ fanOut: 3 }, "delegator"],
    [{ agentsReached: 15 }, "conductor"],
    [{ nightPct: 15 }, "night-owl"],
    [{ earlyPct: 25 }, "early-bird"],
    [{ weekendPct: 30 }, "weekend-warrior"],
    [{ activeDays: 300 }, "marathoner"],
    [{ biggestDay: { date: "2026-05-01", tasks: 400 } }, "sprinter"],
    [{ prLinks: 400 }, "pr-machine"],
    [{ slackPct: 90 }, "slack-whisperer"],
    [{}, "steady-hand"],
  ];
  for (const [change, id] of cases) {
    expect({ change, id: pickPersona({ ...base, ...change })?.id }).toEqual({ change, id });
  }
});
