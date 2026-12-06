import { expect, test } from "bun:test";
import { wrappedWindow } from "./series";
import { askHeadline } from "./text";
import { buildTokens, READING_WPM, TOKENS_PER_NOVEL, WORDS_PER_TOKEN } from "./tokens";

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
