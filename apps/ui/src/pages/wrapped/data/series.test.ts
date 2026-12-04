import { expect, test } from "bun:test";
import {
  buildExtras,
  buildMemory,
  buildModels,
  buildRecords,
  buildTogether,
  commentsRecord,
  sourceTotals,
} from "./chapters";
import {
  busiestDay,
  castAwards,
  growthMultiple,
  longestStreak,
  monthTotals,
  shipItems,
  summarizeHours,
  topSource,
  windowDays,
  wrappedWindow,
} from "./series";
import { askHeadline, canonicalModel, pickTitle, safeTitle } from "./text";

test("the window is the local calendar year, cut at now", () => {
  const now = Date.parse("2026-12-03T19:00:00Z");
  expect(wrappedWindow(2026, 60, now)).toEqual({
    year: 2026,
    from: "2025-12-31T23:00:00.000Z",
    to: "2026-12-03T19:00:00.000Z",
  });
  expect(wrappedWindow(2026, -300, Date.parse("2027-01-05T00:00:00Z")).to).toBe(
    "2027-01-01T05:00:00.000Z",
  );
});

test("window days count a started day whole", () => {
  expect(windowDays(wrappedWindow(2026, 60, Date.parse("2026-12-03T19:00:00Z")))).toBe(337);
  expect(windowDays(wrappedWindow(2026, 0, Date.parse("2027-02-01T00:00:00Z")))).toBe(365);
  expect(windowDays(wrappedWindow(2026, 0, Date.parse("2025-06-01T00:00:00Z")))).toBe(0);
});

test("month totals put each day in its month", () => {
  const months = monthTotals([
    { date: "2026-01-31", tasks: 2 },
    { date: "2026-02-01", tasks: 3 },
    { date: "2026-12-31", tasks: 4 },
  ]);
  expect(months).toEqual([2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4]);
});

test("the busiest day is the earliest of the top days", () => {
  expect(busiestDay([])).toBeNull();
  expect(
    busiestDay([
      { date: "2026-03-02", tasks: 9 },
      { date: "2026-03-01", tasks: 9 },
      { date: "2026-02-01", tasks: 4 },
    ]),
  ).toEqual({ date: "2026-03-01", tasks: 9 });
});

test("the streak counts consecutive days across month and year ends", () => {
  expect(longestStreak([])).toBe(0);
  expect(longestStreak(["2026-03-05"])).toBe(1);
  expect(
    longestStreak(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-03", "2026-03-04"]),
  ).toBe(3);
  expect(longestStreak(["2026-12-31", "2025-12-30", "2025-12-31", "2026-01-01"])).toBe(3);
});

test("growth needs 2 months with tasks and divides by the first one", () => {
  expect(growthMultiple([0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])).toBeNull();
  expect(growthMultiple([0, 10, 5, 40, 0, 0, 0, 0, 0, 0, 0, 0])).toBe(4);
});

test("hours give the peak, a Monday-first weekday, and the night and weekend shares", () => {
  const s = summarizeHours([
    { weekday: 0, hour: 3, tasks: 2 }, // Sunday night
    { weekday: 3, hour: 15, tasks: 5 }, // Wednesday afternoon
    { weekday: 1, hour: 15, tasks: 3 }, // Monday afternoon
    { weekday: 9, hour: 15, tasks: 50 }, // out of range: ignored
  ]);
  expect(s.total).toBe(10);
  expect(s.byHour[15]).toBe(8);
  expect(s.peakHour).toBe(15);
  expect(s.busiestWeekday).toBe(2);
  expect(s.nightPct).toBe(20);
  expect(s.weekendPct).toBe(20);
  expect(s.earlyPct).toBe(0);
  // Monday first: Sunday is the last row, Wednesday the third.
  expect(s.byWeekdayHour).toHaveLength(7);
  expect(s.byWeekdayHour.every((row) => row.length === 24)).toBe(true);
  expect(s.byWeekdayHour[6][3]).toBe(2);
  expect(s.byWeekdayHour[2][15]).toBe(5);
  expect(s.byWeekdayHour[0][15]).toBe(3);
  // 05:00 to 09:00 is early; hour 5 is night too.
  const early = summarizeHours([
    { weekday: 2, hour: 5, tasks: 1 },
    { weekday: 2, hour: 8, tasks: 1 },
    { weekday: 2, hour: 9, tasks: 2 },
  ]);
  expect(early.earlyPct).toBe(50);
  expect(early.nightPct).toBe(25);
  expect(summarizeHours([]).peakHour).toBeNull();
  expect(summarizeHours([]).nightPct).toBeNull();
  expect(summarizeHours([]).earlyPct).toBeNull();
});

test("awards: one per agent, cost awards above the 5% floor with a known cost", () => {
  const awards = castAwards([
    { tasks: 1000, costPerTaskUsd: 0.01 },
    { tasks: 300, costPerTaskUsd: 2.5 },
    { tasks: 200, costPerTaskUsd: 0.08 },
    { tasks: 100, costPerTaskUsd: null },
    { tasks: 40, costPerTaskUsd: 9 },
  ]);
  expect(awards).toEqual(["workhorse", "deep-thinker", "frugal", null, null]);
  expect(castAwards([{ tasks: 10, costPerTaskUsd: 1 }])).toEqual(["workhorse"]);
});

test("the ship log keeps kinds above zero, results first, and drops failed sources", () => {
  const items = shipItems({
    prLinks: 120,
    pages: 0,
    stats: { repos: 9, slackThreads: 300 },
    tasks: {
      emails: 4,
      issues: 0,
      scheduledRuns: 120,
      workflowTasks: 0,
      reports: 0,
      research: 2,
      reviews: 0,
      bugs: 0,
      features: 0,
    },
    attachments: null,
  });
  expect(items).toEqual([
    { id: "slack-threads", count: 300 },
    { id: "pr-links", count: 120 },
    { id: "repos", count: 9 },
    { id: "emails", count: 4 },
    { id: "research", count: 2 },
    // A run is not a thing shipped: it ranks after every result.
    { id: "scheduled-runs", count: 120 },
  ]);
  expect(
    shipItems({ prLinks: null, pages: null, stats: null, tasks: null, attachments: { files: 0 } }),
  ).toEqual([]);
});

test("the top source wins by count, then by name, and the Slack share covers all asks", () => {
  expect(topSource([])).toBeNull();
  expect(
    topSource([
      { source: "mcp", asks: 30 },
      { source: "slack", asks: 30 },
      { source: null, asks: 40 },
    ]),
  ).toEqual({ source: "mcp", slackPct: 30 });
  expect(topSource([{ source: null, asks: 5 }])).toEqual({ source: null, slackPct: 0 });
});

// ---- Text helpers and the later chapters (data/text.ts, data/chapters.ts) ----

test("an ask headline drops the thread history, Slack markup, ids and emails", () => {
  const raw = [
    "<thread_context> <@U0ABCDEF12|Ana>: old message </thread_context>",
    "",
    "[Thread follow-up 1 message(s) buffered] <@U0ABCDEF12|Ana>: ping <@U0ZZZZZZ99|Ben> about <https://x.dev/a|the doc> in <#C0QRSTUV12|general>, mail a@b.co &amp; D0A4T383F",
  ].join("\n");
  expect(askHeadline(raw)).toBe("ping @Ben about the doc in #general, mail &");
  expect(askHeadline("<thread_context> only history")).toBeNull();
  expect(askHeadline("[goal:abc]\n\nShip the thing\nmore")).toBe("Ship the thing");
  expect(askHeadline(`${"word ".repeat(40)}`)?.endsWith("...")).toBe(true);
});

test("a title comes from the task, then the session, then the ask", () => {
  expect(pickTitle("Own", "Other", "ask")).toEqual({ title: "Own", titleSource: "title" });
  expect(pickTitle(null, "Other", "ask")).toEqual({ title: "Other", titleSource: "session" });
  expect(pickTitle(null, null, "<@U0ABCDEF12|Ana>: fix it")).toEqual({
    title: "fix it",
    titleSource: "message",
  });
  expect(pickTitle(null, null, null)).toEqual({ title: null, titleSource: null });
});

test("model spellings merge into one id", () => {
  expect(canonicalModel("anthropic/claude-sonnet-4.6")).toBe("claude-sonnet-4-6");
  expect(canonicalModel("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  expect(canonicalModel("DeepSeek: DeepSeek V4 Flash")).toBe("deepseek-v4-flash");
  expect(canonicalModel("openrouter/~deepseek/deepseek-flash-latest")).toBe(
    "deepseek-flash-latest",
  );
  expect(canonicalModel("<synthetic>")).toBeNull();
  expect(canonicalModel("unknown")).toBeNull();
  expect(safeTitle("Report for a@b.co")).toBe("Report for");
});

test("models: merged lines, a journey only when the top model changes", () => {
  const rows = [
    { quarter: 1, model: "opus", sessions: 10, tokens: 900 },
    { quarter: 1, model: "gpt-5.5", sessions: 2, tokens: 100 },
    { quarter: 2, model: "anthropic/claude-opus-5.5", sessions: 5, tokens: 500 },
    { quarter: 2, model: "claude-opus-5-5", sessions: 5, tokens: 600 },
  ];
  const harness = [
    { harness: "claude", tasks: 990, handoffs: 4 },
    { harness: "pi", tasks: 5, handoffs: 4 },
    { harness: null, tasks: 500, handoffs: 4 },
  ];
  const chapter = buildModels(rows, harness);
  expect(chapter?.distinctModels).toBe(3);
  expect(chapter?.top[0]).toMatchObject({ model: "claude-opus-5-5", tokens: 1100, sessions: 10 });
  expect(chapter?.journey?.map((s) => s.model)).toEqual(["opus", "claude-opus-5-5"]);
  // pi is below 1% of the known harness tasks; unknown harnesses are left out.
  expect(chapter?.harnesses.map((h) => h.harness)).toEqual(["claude"]);
  expect(chapter?.handoffs).toBe(4);
  expect(buildModels([{ quarter: 1, model: "opus", sessions: 3, tokens: 9 }], null)).toBeNull();
  expect(buildModels(null, harness)).toBeNull();
  expect(buildModels(rows.slice(0, 2), null)?.journey).toBeNull();
});

test("together: gated on shared threads, names only, buddies capped", () => {
  const names = new Map([
    ["u1", "Ana"],
    ["u2", "Ben"],
  ]);
  const nameOf = (id: string) => names.get(id) ?? "A teammate";
  const row = {
    threads: 100,
    shared: 6,
    people: 3,
    tasks: 12,
    users: "u2,u1,u9",
    title: null,
    head: "<@U0ABCDEF12|Ana>: plan the launch",
  };
  const pairs = [
    { userA: "u1", userB: "u2", threads: 9 },
    { userA: "u1", userB: "u9", threads: 6 },
    { userA: "u2", userB: "u9", threads: 5 },
    { userA: "u3", userB: "u9", threads: 5 },
  ];
  const chapter = buildTogether(row, pairs, nameOf);
  expect(chapter).toMatchObject({ sharedThreads: 6, threads: 100, soloPct: 94 });
  expect(chapter?.crowdedThread).toEqual({
    people: 3,
    tasks: 12,
    names: ["Ben", "Ana", "A teammate"],
    title: "plan the launch",
    titleSource: "message",
    source: "slack",
  });
  expect(chapter?.buddies).toHaveLength(3);
  expect(chapter?.buddies[0]).toEqual({
    a: { userId: "u1", name: "Ana" },
    b: { userId: "u2", name: "Ben" },
    threads: 9,
  });
  expect(buildTogether({ ...row, shared: 4 }, pairs, nameOf)).toBeNull();
});

test("memory: gates per fact, the twist, and dreaming from the ledger", () => {
  const facts = [
    { kind: "stats", title: null, value: 500, extra: 300, extra2: 0 },
    { kind: "recalled", title: "Deploy notes", value: 40, extra: null, extra2: null },
    { kind: "useful", title: "Deploy notes", value: 12, extra: 10, extra2: 2 },
    { kind: "least", title: "Old rule", value: 3, extra: 1, extra2: 20 },
  ];
  const ratings = [
    { source: "implicit-citation", events: 200, positive: 50 },
    { source: "explicit-self", events: 10, positive: 9 },
  ];
  const dreams = [
    { kind: "identity", changes: 4, charsCut: -500, charsAdded: 100, nights: 5 },
    { kind: "memory-delete", changes: 3, charsCut: -9000, charsAdded: 0, nights: 5 },
    { kind: "memory-rename", changes: 2, charsCut: 0, charsAdded: 0, nights: 5 },
    { kind: "memory-edit", changes: 1, charsCut: 0, charsAdded: 0, nights: 5 },
  ];
  const memory = buildMemory(facts, ratings, dreams);
  expect(memory).toMatchObject({
    memories: 500,
    learnedThisYear: 300,
    curated: null,
    ratings: 210,
    citedPct: 25,
    // 10 self-ratings are below the gate of 20.
    selfUsefulPct: null,
    // The same memory as the most useful: only the stronger line stays.
    mostRecalled: null,
    mostUseful: { title: "Deploy notes", value: 12 },
    leastUseful: null,
  });
  expect(memory?.dreaming).toEqual({
    nights: 5,
    changes: 10,
    memoriesCreated: 0,
    memoriesEdited: 3,
    memoriesForgotten: 3,
    skillChanges: 0,
    instructionEdits: 4,
    // Only instructions count: the deleted memories' characters do not.
    instructionCharsCut: 400,
  });
  expect(
    buildMemory(
      facts,
      ratings,
      dreams.map((d) => ({ ...d, nights: 2 })),
    )?.dreaming,
  ).toBeNull();
  expect(buildMemory([{ ...facts[0], value: 5 }], ratings, null)).toBeNull();
  expect(buildMemory(null, ratings, dreams)).toBeNull();
});

test("records: gated, named, in reel order, at most 6", () => {
  const row = (
    kind: string,
    value: number | null,
    title: string | null = "Name",
    head: string | null = null,
  ) => ({
    kind,
    title,
    head,
    source: null,
    value,
    detail: 2.7,
  });
  const chapter = buildRecords([
    row("versions", 12, "1.0.0", "1.9.0"),
    row("longest-task", 30, null, "Long job"),
    row("top-schedule", 19),
    row("costliest-task", 80, null, "Big job"),
    row("most-viewed-page", 50),
    row("complex-app", 40, null),
    row("fast-skill", 25),
    row("forgotten-skill", 22),
    row("fastest-task", 4, "Quick"),
    commentsRecord([
      { userId: "u1", comments: 3 },
      { userId: null, comments: 4 },
    ]),
  ]);
  expect(chapter?.records.map((r) => r.id)).toEqual([
    "fast-skill",
    "forgotten-skill",
    "most-viewed-page",
    "costliest-task",
    "agent-fs-comments",
    "fastest-task",
  ]);
  expect(chapter?.records[1].detail).toBe(2);
  expect(chapter?.records[3]).toMatchObject({ title: "Big job", titleSource: "message" });
  expect(buildRecords([row("versions", 3, "1.0.0", "1.2.0")])).toBeNull();
  const versions = buildRecords([
    row("versions", 3, "1.0.0", "1.2.0"),
    row("fast-skill", 25),
    row("most-viewed-page", 50),
  ]);
  expect(versions?.records.at(-1)).toMatchObject({ id: "versions", title: "1.0.0 to 1.2.0" });
});

test("person extras: each gated, strongest first, ids never shown", () => {
  const extras = buildExtras({
    userId: "u1",
    models: [
      { model: "opus", sessions: 30, tokens: 700 },
      { model: "gpt-5.5", sessions: 3, tokens: 300 },
    ],
    topAgent: { name: "Lead", tasks: 50 },
    totalTasks: 100,
    pairs: [{ userA: "u0", userB: "u1", threads: 30 }],
    engagement: { steering: 4, approvals: 25 },
    comments: [{ userId: "u1", comments: 5 }],
    mix: [
      { source: "ui", bucket: "other", asks: 12, noRepo: 12, chars: 900, words: 150 },
      { source: "slack", bucket: "other", asks: 40, noRepo: 30, chars: 0, words: 0 },
    ],
    nameOf: (id) => (id === "u0" ? "Ana" : "A teammate"),
  });
  expect(extras.map((e) => e.id)).toEqual([
    "buddy",
    "top-model",
    "favourite-agent",
    "approvals",
    "agent-fs-comments",
    "words-typed",
  ]);
  expect(extras[0]).toMatchObject({ title: "Ana", value: 30, source: "slack" });
  expect(extras[1]).toMatchObject({ title: "opus", value: 70, source: "anthropic" });
  expect(
    buildExtras({
      userId: "u1",
      models: null,
      topAgent: null,
      totalTasks: 0,
      pairs: null,
      engagement: null,
      comments: null,
      mix: null,
      nameOf: () => "x",
    }),
  ).toEqual([]);
});

test("source totals sum the ask mix by source", () => {
  expect(
    sourceTotals([
      { source: "slack", bucket: "other", asks: 3, noRepo: 0, chars: 0, words: 0 },
      { source: "slack", bucket: "bug", asks: 2, noRepo: 0, chars: 0, words: 0 },
      { source: null, bucket: "auto", asks: 1, noRepo: 0, chars: 0, words: 0 },
    ]),
  ).toEqual([
    { source: "slack", asks: 5 },
    { source: null, asks: 1 },
  ]);
});
