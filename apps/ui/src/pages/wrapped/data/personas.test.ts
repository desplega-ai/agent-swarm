import { expect, test } from "bun:test";
import type { PersonaId } from "../types";
import {
  MIN_LIFT,
  type MixShares,
  type PersonaInput,
  personaMix,
  pickPersona,
  type TeamSignals,
  teamSignals,
} from "./personas";
import type { HabitsRow } from "./queries-extra";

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

/** Production person A: 20,105 asks, 284 active days of 337, night 19%, weekend 16%. */
const personA: PersonaInput = {
  ...base,
  directAsks: 20105,
  totalTasks: 32168,
  fanOut: 1.6,
  activeDays: 284,
  biggestDay: { date: "2026-10-14", tasks: 410 },
  peakHour: 16,
  nightPct: 19,
  weekendPct: 16,
};

/** Production person B: 8,933 asks, fan-out 1.5, night 3%, weekend 14%, peak 15:00. */
const personB: PersonaInput = {
  ...base,
  directAsks: 8933,
  totalTasks: 13400,
  fanOut: 1.5,
  activeDays: 230,
  biggestDay: { date: "2026-09-02", tasks: 180 },
  peakHour: 15,
  nightPct: 3,
  weekendPct: 14,
};

const wordCount = (s: string) => s.trim().split(/\s+/).length;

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

test("the strongest signal wins, not the first rule that passes", () => {
  // Fan-out 2.2 passes barely (score 0.1); night 19% is far above 10% (score 0.9).
  expect(pickPersona({ ...base, fanOut: 2.2, nightPct: 19 })?.id).toBe("night-owl");
  // A 95% Slack share (0.875) beats a weak night habit (0.2).
  expect(pickPersona({ ...base, nightPct: 12, slackPct: 95 })?.id).toBe("slack-whisperer");
});

test("the two production people get different, fitting personas", () => {
  const a = pickPersona(personA);
  const b = pickPersona(personB);
  expect(a?.id).toBe("night-owl");
  expect(b?.id).toBe("marathoner");
  expect(b?.reason).toBe("230 active days out of 337.");
  // Without enough active days, B has no habit: the steady hand is the honest answer.
  expect(pickPersona({ ...personB, activeDays: 150 })?.id).toBe("steady-hand");
});

test("thresholds: a signal just under its threshold does not pass", () => {
  expect(pickPersona({ ...base, fanOut: 1.99 })?.id).toBe("steady-hand");
  expect(pickPersona({ ...base, nightPct: 9.9 })?.id).toBe("steady-hand");
  // PR links need a floor of 20 and 1 link per 5 asks.
  const small = { ...base, biggestDay: { date: "2026-03-04", tasks: 5 } };
  expect(pickPersona({ ...small, directAsks: 50, prLinks: 19 })?.id).toBe("steady-hand");
  expect(pickPersona({ ...small, directAsks: 100, prLinks: 20 })?.id).toBe("pr-machine");
  expect(pickPersona({ ...small, directAsks: 101, prLinks: 20 })?.id).toBe("steady-hand");
  // The biggest day needs 20% of all asks.
  expect(pickPersona({ ...base, biggestDay: { date: "2026-03-04", tasks: 199 } })?.id).toBe(
    "steady-hand",
  );
  // A marathon needs 30 active days, even in a short window.
  expect(pickPersona({ ...base, activeDays: 29, windowDays: 30 })?.id).toBe("steady-hand");
});

test("the reason is short, carries the person's number, and has no 'their' or em dash", () => {
  const inputs: PersonaInput[] = [
    personA,
    personB,
    base,
    { ...base, fanOut: 3.24 },
    { ...base, agentsReached: 15 },
    { ...base, earlyPct: 25 },
    { ...base, weekendPct: 30 },
    { ...base, biggestDay: { date: "2026-05-01", tasks: 400 } },
    { ...base, prLinks: 400 },
    { ...base, slackPct: 90 },
  ];
  for (const input of inputs) {
    const persona = pickPersona(input);
    const reason = persona?.reason ?? "";
    expect({ reason, ok: wordCount(reason) <= 9 }).toEqual({ reason, ok: true });
    expect(reason).toMatch(/\d/);
    expect(reason.toLowerCase()).not.toContain("their");
    expect(reason).not.toContain(String.fromCharCode(0x2014));
  }
  expect(pickPersona(personA)?.reason).toContain("19%");
  expect(pickPersona({ ...base, fanOut: 3.24 })?.reason).toContain("3.2");
});

test("facts fit the persona: 2 or 3 short ones, never the same set for all", () => {
  const owl = pickPersona(personA);
  expect(owl?.facts).toEqual([
    { label: "Night asks", value: "19%" },
    { label: "Peak hour", value: "16:00" },
    { label: "Direct asks", value: "20,105" },
  ]);
  const machine = pickPersona({ ...base, prLinks: 400 });
  expect(machine?.facts.map((f) => f.label)).toEqual(["PR links", "Repos touched", "Direct asks"]);
  // A null fact is skipped, and the list still has at least 2.
  const conductor = pickPersona({ ...base, agentsReached: 15, reposReached: null });
  expect(conductor?.facts).toEqual([
    { label: "Agents reached", value: "15" },
    { label: "Fan-out", value: "1.2x" },
    { label: "Direct asks", value: "1,000" },
  ]);
  const unknown = pickPersona({ ...base, peakHour: null, slackPct: 90, slackThreads: null });
  expect(unknown?.facts.map((f) => f.label)).toEqual(["Via Slack", "Direct asks"]);
  for (const persona of [owl, machine, conductor, unknown, pickPersona(personB)]) {
    expect(persona?.facts.length).toBeGreaterThanOrEqual(2);
    expect(persona?.facts.length).toBeLessThanOrEqual(3);
    for (const fact of persona?.facts ?? []) expect(wordCount(fact.label)).toBeLessThanOrEqual(3);
  }
});

test("too few asks give no persona, and unknown signals pass no rule", () => {
  expect(pickPersona({ ...base, directAsks: 9 })).toBeNull();
  const unknown: PersonaInput = {
    ...base,
    fanOut: null,
    peakHour: null,
    nightPct: null,
    earlyPct: null,
    weekendPct: null,
    prLinks: null,
    agentsReached: null,
    biggestDay: null,
    slackPct: null,
    windowDays: 0,
  };
  expect(pickPersona(unknown)?.id).toBe("steady-hand");
  expect(pickPersona(unknown)?.facts.length).toBeGreaterThanOrEqual(2);
});

/** No channel or kind stands out. */
const flat: MixShares = {
  slack: 30,
  ticket: 0,
  inbox: 0,
  dashboard: 5,
  terminal: 10,
  noRepo: 50,
  research: 5,
  bug: 5,
};

test("channel, kind and coach personas win on their own signal", () => {
  const cases: [Partial<MixShares>, PersonaId][] = [
    [{ ticket: 70 }, "ticket-master"],
    [{ inbox: 50 }, "inbox-hero"],
    [{ dashboard: 80 }, "dashboard-pilot"],
    [{ terminal: 90 }, "terminal-dweller"],
    [{ noRepo: 95 }, "strategist"],
    [{ research: 50 }, "researcher"],
    [{ bug: 40 }, "bug-hunter"],
  ];
  for (const [change, id] of cases) {
    const mix = { person: { ...flat, ...change }, team: flat, handAsks: 500 };
    expect({ change, id: pickPersona({ ...base, mix })?.id }).toEqual({ change, id });
  }
  expect(pickPersona({ ...base, steering: 150 })?.id).toBe("coach");
  // Fewer than 20 messages is not a habit, whatever the rate.
  const quiet = { ...base, directAsks: 100, biggestDay: { date: "2026-03-04", tasks: 5 } };
  expect(pickPersona({ ...quiet, steering: 19 })?.id).toBe("steady-hand");
  expect(pickPersona({ ...quiet, steering: 20 })?.id).toBe("coach");
});

test("a habit the whole team shares names nobody", () => {
  const person = { ...flat, noRepo: 95 };
  // The rest of the team is at 92%: 3 points is less than a quarter of the 20-point scale.
  expect(
    pickPersona({ ...base, mix: { person, team: { ...flat, noRepo: 92 }, handAsks: 500 } })?.id,
  ).toBe("steady-hand");
  // No team to compare with (a one-person swarm): the share alone decides.
  expect(pickPersona({ ...base, mix: { person, team: null, handAsks: 500 } })?.id).toBe(
    "strategist",
  );
  // The Strategist needs 30 hand-typed asks.
  expect(pickPersona({ ...base, mix: { person, team: flat, handAsks: 29 } })?.id).toBe(
    "steady-hand",
  );
});

test("the mix compares a person with the rest of the team", () => {
  const row = (source: string, bucket: string, asks: number, noRepo: number) => ({
    source,
    bucket,
    asks,
    noRepo,
    chars: 0,
    words: 0,
  });
  const mine = [
    row("linear", "other", 60, 60),
    row("slack", "other", 30, 0),
    row("schedule", "auto", 10, 10),
  ];
  const swarm = [...mine.map((r) => ({ ...r, asks: r.asks + 0 })), row("slack", "bug", 100, 100)];
  const mix = personaMix(mine, swarm);
  expect(mix?.person.ticket).toBe(60);
  expect(mix?.handAsks).toBe(90);
  // Hand-typed only: the scheduled asks leave the kind shares.
  expect(mix?.person.noRepo).toBeCloseTo(66.67, 1);
  expect(mix?.team).toMatchObject({ ticket: 0, bug: 100, noRepo: 100 });
  expect(personaMix(mine, [row("slack", "bug", 5, 5), ...mine])?.team).toBeNull();
  expect(personaMix(null, swarm)).toBeNull();
  expect(pickPersona({ ...base, mix })?.id).toBe("ticket-master");
});

test("new persona reasons and facts follow the same rules", () => {
  const inputs: PersonaInput[] = [
    { ...base, steering: 150 },
    ...(["ticket", "inbox", "dashboard", "terminal", "noRepo", "research", "bug"] as const).map(
      (field) => ({
        ...base,
        mix: { person: { ...flat, [field]: 96 }, team: flat, handAsks: 500 },
      }),
    ),
  ];
  for (const input of inputs) {
    const persona = pickPersona(input);
    const reason = persona?.reason ?? "";
    expect({ reason, ok: wordCount(reason) <= 9 }).toEqual({ reason, ok: true });
    expect(reason).toMatch(/\d/);
    expect(persona?.facts.length).toBeGreaterThanOrEqual(2);
    for (const fact of persona?.facts ?? []) expect(wordCount(fact.label)).toBeLessThanOrEqual(3);
  }
});

// ---- Lift against the team ----

const habits = (userId: string, row: Partial<HabitsRow>): HabitsRow => ({
  userId,
  asks: 0,
  night: 0,
  early: 0,
  weekend: 0,
  activeDays: 0,
  biggestDay: 0,
  tasks: 0,
  agents: 0,
  prLinks: 0,
  steering: 0,
  ...row,
});

/** Two heavy users, a bot and a light user. Synthetic. */
const teamRows: HabitsRow[] = [
  habits("heavy-a", {
    asks: 20000,
    night: 4000,
    early: 2400,
    weekend: 3000,
    activeDays: 280,
    biggestDay: 400,
    tasks: 32000,
    agents: 22,
    prLinks: 2600,
    steering: 200,
  }),
  habits("heavy-b", {
    asks: 9000,
    night: 360,
    early: 900,
    weekend: 1260,
    activeDays: 230,
    biggestDay: 260,
    tasks: 13500,
    agents: 13,
    prLinks: 700,
    steering: 150,
  }),
  habits("bot", {
    asks: 400,
    night: 56,
    early: 4,
    weekend: 40,
    activeDays: 55,
    biggestDay: 44,
    tasks: 560,
    agents: 6,
    prLinks: 120,
  }),
  habits("light", { asks: 300, night: 30, activeDays: 40, biggestDay: 30, tasks: 330, agents: 4 }),
];

/** The persona input of a row, as the loader builds it. */
function inputOf(row: HabitsRow, noRepo: number, team: TeamSignals | null): PersonaInput {
  const pct = (n: number) => (n / row.asks) * 100;
  return {
    ...base,
    directAsks: row.asks,
    totalTasks: row.tasks,
    fanOut: row.tasks / row.asks,
    activeDays: row.activeDays,
    biggestDay: { date: "2026-06-01", tasks: row.biggestDay },
    nightPct: pct(row.night),
    earlyPct: pct(row.early),
    weekendPct: pct(row.weekend),
    prLinks: row.prLinks,
    agentsReached: row.agents,
    steering: row.steering,
    mix: { person: { ...flat, noRepo }, team: { ...flat, noRepo: 75 }, handAsks: row.asks / 2 },
    team,
  };
}

const [heavyA, heavyB] = teamRows as [HabitsRow, HabitsRow];

test("the team leaves the person out and weighs each person by their asks", () => {
  const team = teamSignals(teamRows, "heavy-a", 337);
  // 360 + 56 + 30 night asks over 9,700 asks.
  expect(team?.nightPct).toBeCloseTo((446 / 9700) * 100, 6);
  expect(team?.agents).toBeCloseTo((9000 * 13 + 400 * 6 + 300 * 4) / 9700, 6);
  expect(team?.activeShare).toBeCloseTo((230 * 9000 + 55 * 400 + 40 * 300) / 9700 / 337, 6);
  // Too few asks from the others, or no rows: no team.
  expect(teamSignals([heavyA, habits("tiny", { asks: 9 })], "heavy-a", 337)).toBeNull();
  expect(teamSignals(null, "heavy-a", 337)).toBeNull();
});

test("two heavy users get different personas against the team", () => {
  // Absolute bars: both reach the most agents, so both are The Conductor.
  expect(pickPersona(inputOf(heavyA, 77, null))?.id).toBe("conductor");
  expect(pickPersona(inputOf(heavyB, 83, null))?.id).toBe("conductor");
  const a = pickPersona(inputOf(heavyA, 77, teamSignals(teamRows, "heavy-a", 337)));
  const b = pickPersona(inputOf(heavyB, 83, teamSignals(teamRows, "heavy-b", 337)));
  // A works at night far more than the others; B touches less code than the others.
  expect(a?.id).toBe("night-owl");
  expect(b?.id).toBe("strategist");
  expect(a?.id).not.toBe(b?.id);
});

test("a runner-up clearly above the team adds its word, the drawing stays", () => {
  const a = pickPersona(inputOf(heavyA, 77, teamSignals(teamRows, "heavy-a", 337)));
  expect(a).toMatchObject({ id: "night-owl", modifier: "conductor" });
  expect(a?.title).toBe("The Big-Band Night Owl");
  // Without team numbers there is no lift, so no modifier.
  const alone = pickPersona(inputOf(heavyA, 77, null));
  expect(alone?.modifier).toBeNull();
  expect(alone?.title).toBe("The Conductor");
});

test("the same numbers give the same persona on every refresh", () => {
  for (const row of teamRows) {
    const first = pickPersona(inputOf(row, 60, teamSignals(teamRows, row.userId, 337)));
    // A refresh loads the rows again: new objects, same values, rows in another order.
    const again = pickPersona(
      inputOf({ ...row }, 60, teamSignals([...teamRows].reverse(), row.userId, 337)),
    );
    expect(again).toEqual(first);
  }
});

test("a tie in lift goes to the rule earlier in the list", () => {
  const team: TeamSignals = {
    fanOut: 1,
    agents: 2,
    nightPct: 2,
    earlyPct: 2,
    weekendPct: 10,
    activeShare: 0.1,
    dayShare: 0.01,
    prPerAsk: 0,
    steeringPerAsk: 0,
  };
  // Night 2 to 12 and early 2 to 17: both lift by exactly 1 on their own scale.
  const tied = { ...base, nightPct: 12, earlyPct: 17, team };
  expect(pickPersona(tied)?.id).toBe("night-owl");
  expect(pickPersona(tied)?.title).toBe("The Sunrise Night Owl");
  // Just under the minimum lift: the rule drops out.
  const close = { ...base, nightPct: 11, team: { ...team, nightPct: 11 - MIN_LIFT * 10 + 0.01 } };
  expect(pickPersona(close)?.id).toBe("steady-hand");
});
