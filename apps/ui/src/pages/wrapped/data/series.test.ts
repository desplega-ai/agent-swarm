import { expect, test } from "bun:test";
import { eraTitle, fmtAwardValue, fmtMonthSpan } from "../format";
import { awardReason, PERSON_AWARD_LABELS, SWARM_AWARD_LABELS } from "../ship-labels";
import {
  awardScore,
  pickPersonAwards,
  pickSwarmAwards,
  type SwarmAwardInput,
  withoutAwarded,
} from "./awards";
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
import {
  buildHeat,
  buildTokens,
  buildWords,
  detectEras,
  heatStrip,
  READING_WPM,
  TOKENS_PER_NOVEL,
  WORDS_PER_TOKEN,
} from "./tokens";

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
    { month: 1, quarter: 1, model: "opus", sessions: 10, tokens: 900 },
    { month: 2, quarter: 1, model: "gpt-5.5", sessions: 2, tokens: 100 },
    { month: 4, quarter: 2, model: "anthropic/claude-opus-5.5", sessions: 5, tokens: 500 },
    { month: 5, quarter: 2, model: "claude-opus-5-5", sessions: 5, tokens: 600 },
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
  // February (gpt-5.5 only) is under 5% of the year: it folds into the larger
  // neighbour, the Opus 5.5 run, whose spellings merge.
  expect(chapter?.eras?.eras.map((e) => [e.fromMonth, e.toMonth, e.model])).toEqual([
    [1, 1, "opus"],
    [2, 5, "claude-opus-5-5"],
  ]);
  expect(chapter?.eras?.series).toEqual(["claude-opus-5-5", "opus", "gpt-5.5"]);
  expect(chapter?.eras?.months[1]).toEqual({ month: 2, byModel: [0, 0, 100], other: 0 });
  expect(
    buildModels([{ month: 1, quarter: 1, model: "opus", sessions: 3, tokens: 9 }], null),
  ).toBeNull();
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
    members: [
      { userId: "u2", name: "Ben" },
      { userId: "u1", name: "Ana" },
      { userId: "u9", name: "A teammate" },
    ],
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
    topAgent: { agentId: "a1", name: "Coder", tasks: 50 },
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
  expect(extras[0]).toMatchObject({ title: "Ana", refId: "u0", value: 30, source: "slack" });
  expect(extras[2]).toMatchObject({ title: "Coder", refId: "a1", value: 50 });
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

const TALLIES = {
  typedAsks: 40,
  typedWords: 1000,
  writtenTokens: 200_000,
  finishedTasks: 25,
  medianTaskTokens: 50_000,
  steering: 60,
  approvals: 3,
};

test("tokens: totals, cache hit share over prompt tokens, the peak day, real-world units", () => {
  const months = [
    {
      month: 1,
      costUsd: 1,
      input: 100_000,
      output: 300_000,
      cacheRead: 1_400_000,
      cacheWrite: 100_000,
      turns: null,
    },
    { month: 2, costUsd: 1, input: 0, output: 100_000, cacheRead: 0, cacheWrite: 0, turns: 3 },
  ];
  const days = [
    { kind: "day", day: "2026-01-03", model: null, tokens: 900 },
    { kind: "day", day: "2026-01-02", model: null, tokens: 900 },
    { kind: "peak", day: "2026-01-02", model: "anthropic/claude-opus-4.7", tokens: 500 },
    { kind: "peak", day: "2026-01-02", model: "claude-opus-4-7", tokens: 100 },
    { kind: "peak", day: "2026-01-02", model: "gpt-5", tokens: 550 },
  ];
  const chapter = buildTokens(months, days, TALLIES);
  expect(chapter).toMatchObject({
    total: 2_000_000,
    output: 400_000,
    cacheHitPct: 87.5,
    medianTaskTokens: 50_000,
    finishedTasks: 25,
    novels: 2_000_000 / TOKENS_PER_NOVEL,
    readingHours: (400_000 * WORDS_PER_TOKEN) / READING_WPM / 60,
  });
  // A tie on tokens takes the earlier day; its model merges the two spellings.
  expect(chapter?.peakDay).toEqual({
    date: "2026-01-02",
    tokens: 900,
    model: "claude-opus-4-7",
    vendor: "anthropic",
  });
  expect(buildTokens(months, null, { ...TALLIES, finishedTasks: 19 })).toMatchObject({
    peakDay: null,
    medianTaskTokens: null,
  });
  expect(buildTokens([{ ...months[1], output: 999_999 }], days, null)).toBeNull();
  expect(buildTokens(null, days, TALLIES)).toBeNull();
});

test("words: written words per typed word, gated on typed asks and words", () => {
  expect(buildWords(TALLIES)).toEqual({
    typedWords: 1000,
    typedAsks: 40,
    writtenWords: 150_000,
    ratio: 150,
  });
  expect(buildWords({ ...TALLIES, typedAsks: 19 })).toBeNull();
  expect(buildWords({ ...TALLIES, typedWords: 499 })).toBeNull();
  expect(buildWords({ ...TALLIES, writtenTokens: 0 })).toBeNull();
  expect(buildWords(null)).toBeNull();
});

test("eras: mixed months, small eras fold into the larger neighbour", () => {
  const month = (entries: [string, number][]) => new Map(entries);
  const empty = month([]);
  const eras = detectEras([
    month([["a", 100]]),
    month([["a", 100]]),
    // Mixed: no model reaches 40%.
    month([
      ["a", 35],
      ["b", 35],
      ["c", 30],
    ]),
    month([["b", 300]]),
    // 1% of the year: folds into the bigger neighbour, here the b run.
    month([["c", 10]]),
    empty,
    month([["b", 200]]),
    ...Array.from({ length: 5 }, () => empty),
  ]);
  expect(eras.map((e) => [e.fromMonth, e.toMonth, e.model])).toEqual([
    [1, 2, "a"],
    [3, 3, null],
    [4, 7, "b"],
  ]);
  expect(eras[2].sharePct).toBeCloseTo((500 / 510) * 100);
  expect(eras.reduce((t, e) => t + e.yearPct, 0)).toBeCloseTo(100);
  expect(detectEras(Array.from({ length: 12 }, () => empty))).toEqual([]);
});

test("heat: quartile levels, the peak and the longest streak, gated on 14 active days", () => {
  const days = Array.from({ length: 16 }, (_, i) => ({
    date: `2026-01-${String(i + 1).padStart(2, "0")}`,
    value: i + 1,
  }));
  days.push({ date: "2026-03-01", value: 100 }, { date: "2025-12-31", value: 999 });
  const strip = heatStrip(2026, days, "tokens");
  expect(strip?.levels.length).toBe(365);
  expect(strip?.levels.slice(0, 17)).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 0]);
  expect(strip?.levels[59]).toBe(4);
  expect(strip?.peakIndex).toBe(59);
  expect(strip?.streak).toEqual({ start: 0, days: 16 });
  expect(heatStrip(2028, [], "tasks")).toBeNull();
  // Too few token days: the strip falls back to tasks.
  const tasks = days.slice(0, 16).map((d) => ({ date: d.date, tasks: d.value }));
  expect(
    buildHeat(2026, [{ kind: "day", day: "2026-01-01", model: null, tokens: 5 }], tasks)?.basis,
  ).toBe("tasks");
  expect(buildHeat(2026, null, null)).toBeNull();
});

const NO_CHAPTERS: SwarmAwardInput = {
  climb: null,
  savings: null,
  cast: null,
  shipLog: null,
  rhythm: null,
  models: null,
  together: null,
  memory: null,
  records: null,
  tokens: null,
  words: null,
  heat: null,
  steering: null,
  approvals: null,
};

test("award scores: 0 at the bar, 1 at the extreme, linear or logarithmic", () => {
  expect(awardScore(80, 80, 100, "lin")).toBe(0);
  expect(awardScore(90, 80, 100, "lin")).toBe(0.5);
  expect(awardScore(1000, 10, 1000, "log")).toBe(1);
  expect(awardScore(100, 10, 1000, "log")).toBeCloseTo(0.5);
  expect(awardScore(5000, 10, 1000, "log")).toBe(1);
});

test("swarm awards: earned only at the bar, a repeated headline ranks at half, null below 2", () => {
  expect(pickSwarmAwards({ ...NO_CHAPTERS, steering: 5000 })).toBeNull();
  const awards = pickSwarmAwards({
    ...NO_CHAPTERS,
    steering: 500, // backseat-drivers: score 0.5
    approvals: 19, // gatekeepers: below the bar
    words: { typedWords: 100, typedAsks: 20, writtenWords: 20_000, ratio: 200 }, // chatterbox: 0.5, a headline
    heat: { basis: "tasks", levels: [], peakIndex: 0, streak: { start: 0, days: 40 } },
  });
  expect(awards?.map((a) => a.id)).toEqual(["backseat-drivers", "chatterbox", "unbroken-chain"]);
  expect(awards?.[1]).toMatchObject({ value: 200, threshold: 20 });
  expect(awards?.[1].score).toBeCloseTo(0.5);
});

test("person awards: the persona's award is skipped, at most 3, none below 10 asks", () => {
  const input = {
    directAsks: 50,
    nightPct: 40,
    earlyPct: null,
    weekendPct: 30,
    fanOut: 2,
    agentsReached: 100,
    prLinks: null,
    streakDays: 20,
    steering: 200,
    approvals: null,
    biggestDay: 31,
    biggestDate: "2026-11-09",
    words: 4999,
    listValueUsd: null,
  };
  expect(pickPersonAwards(input, null).map((a) => a.id)).toEqual([
    "night-shift",
    "agent-collector",
    "backseat-driver",
  ]);
  expect(pickPersonAwards(input, "night-owl").map((a) => a.id)).toEqual([
    "agent-collector",
    "backseat-driver",
    "no-days-off",
  ]);
  expect(pickPersonAwards({ ...input, directAsks: 9 }, null)).toEqual([]);
  const awards = pickPersonAwards(input, "night-owl");
  const extras = [
    { id: "steering" as const, value: 200, title: null, source: null, strength: 1 },
    { id: "approvals" as const, value: 9, title: null, source: null, strength: 0.2 },
  ];
  expect(withoutAwarded(extras, awards).map((e) => e.id)).toEqual(["approvals"]);
  // A one-day number keeps its day, and the reason names it.
  const rush = pickPersonAwards(
    { ...input, nightPct: null, agentsReached: null, steering: null },
    null,
  ).find((a) => a.id === "rush-hour");
  expect(rush).toMatchObject({ value: 31, date: "2026-11-09" });
  expect(awardReason(PERSON_AWARD_LABELS["rush-hour"], 31, rush?.date)).toBe("31 asks on Nov 9");
  expect(awardReason(PERSON_AWARD_LABELS["rush-hour"], 31)).toBe("31 asks in a single day");
});

test("award and era words: values by unit, no em dash in any label", () => {
  expect(fmtAwardValue("pct", 31.4)).toBe("31%");
  expect(fmtAwardValue("tokens", 186_500_000_000)).toBe("187B");
  expect(fmtAwardValue("ratio", 3.04)).toBe("3");
  expect(fmtAwardValue("ratio", 481.2)).toBe("481");
  expect(fmtAwardValue("usd", 1228.6)).toBe("$1,229");
  expect(fmtAwardValue("usd", 37_648)).toBe("$38K");
  expect(awardReason(SWARM_AWARD_LABELS["night-shift"], 21.3)).toBe(
    "21% of the work ran between midnight and 6:00",
  );
  expect(fmtMonthSpan(6, 10)).toBe("Jun to Oct");
  expect(fmtMonthSpan(3, 3)).toBe("Mar");
  const era = {
    fromMonth: 5,
    toMonth: 7,
    model: null,
    vendor: null,
    sharePct: 30,
    tokens: 1,
    yearPct: 10,
  };
  expect(eraTitle(era)).toBe("May to Jul, mixed era");
  for (const label of [
    ...Object.values(SWARM_AWARD_LABELS),
    ...Object.values(PERSON_AWARD_LABELS),
  ]) {
    expect(`${label.label} ${label.reason}`).not.toContain("\u2014");
    expect(label.reason).toContain("{value}");
  }
});
