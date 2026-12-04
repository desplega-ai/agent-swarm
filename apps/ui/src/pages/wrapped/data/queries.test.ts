import { expect, test } from "bun:test";
import {
  ALL_QUERIES,
  costByMonth,
  longestSessions,
  num,
  numOrNull,
  personAttachments,
  rowObjects,
  shipTasks,
  taskStats,
} from "./queries";
import {
  dreamingLedger,
  EXTRA_QUERIES,
  memoryFacts,
  modelsByMonth,
  swarmTallies,
  taskRecords,
  threadsTogether,
  tokenDays,
} from "./queries-extra";

test("values parse from numbers and from PostgreSQL bigint text", () => {
  expect(num("81750")).toBe(81750);
  expect(num(null)).toBe(0);
  expect(numOrNull("")).toBeNull();
  expect(numOrNull("abc")).toBeNull();
  expect(numOrNull("1.5")).toBe(1.5);
});

test("rows parse by column name", () => {
  const [row] = rowObjects(
    ["people", "longestHours", "repos", "slackThreads", "biggestCrew"],
    [["16", null, "51", 2660, "35"]],
  );
  expect(taskStats.parse(row)).toEqual({
    people: 16,
    longestHours: null,
    repos: 51,
    slackThreads: 2660,
    biggestCrew: 35,
  });
  const [attached] = rowObjects(["prLinks", "delivered"], [["12", null]]);
  expect(personAttachments.parse(attached)).toEqual({ prLinks: 12, delivered: 0 });
  const [ship] = rowObjects(["emails", "reviews"], [["3", "40"]]);
  expect(shipTasks.parse(ship)).toMatchObject({ emails: 3, reviews: 40, bugs: 0 });
  const [month] = rowObjects(["month", "costUsd", "turns"], [["11", "12.5", null]]);
  expect(costByMonth.parse(month)).toMatchObject({ month: 11, costUsd: 12.5, turns: null });
});

test("each dialect uses exactly the params the query lists", () => {
  for (const query of [...ALL_QUERIES, ...EXTRA_QUERIES]) {
    const n = query.params.length;
    const sqlite = new Set([...query.sql.sqlite.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
    const postgres = new Set([...query.sql.postgres.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    const expected = new Set(Array.from({ length: n }, (_, i) => i + 1));
    expect({ name: query.name, params: sqlite }).toEqual({ name: query.name, params: expected });
    expect({ name: query.name, params: postgres }).toEqual({ name: query.name, params: expected });
    // `$` alone is a JSON path (`$.models`); `$1` would be a PostgreSQL param.
    expect(query.sql.sqlite).not.toMatch(/\$\d/);
    expect(query.sql.postgres).not.toMatch(/\?\d/);
  }
});

test("a session row keeps a real title and never a negative duration", () => {
  const [blank, clock] = rowObjects(
    ["title", "memberTitle", "head", "source", "tasks", "hours"],
    [
      ["   ", null, "hi there", "slack", "41", "2.5"],
      [" Ship it ", "Later title", null, "", 7, -0.01],
    ],
  );
  expect(longestSessions.parse(blank)).toEqual({
    title: null,
    memberTitle: null,
    head: "hi there",
    source: "slack",
    tasks: 41,
    hours: 2.5,
  });
  expect(longestSessions.parse(clock)).toEqual({
    title: "Ship it",
    memberTitle: "Later title",
    head: null,
    source: null,
    tasks: 7,
    hours: 0,
  });
});

test("the later chapter rows parse from PostgreSQL text and nulls", () => {
  const [thread] = rowObjects(
    ["threads", "shared", "people", "tasks", "users", "title", "head"],
    [["120", "9", null, null, null, " ", null]],
  );
  expect(threadsTogether.parse(thread)).toEqual({
    threads: 120,
    shared: 9,
    people: null,
    tasks: null,
    users: null,
    title: null,
    head: null,
  });
  const [record] = rowObjects(
    ["kind", "title", "head", "source", "value", "detail"],
    [["costliest-task", null, "Fix it", "slack", "12.5", "3"]],
  );
  expect(taskRecords.parse(record)).toEqual({
    kind: "costliest-task",
    title: null,
    head: "Fix it",
    source: "slack",
    value: 12.5,
    detail: 3,
  });
  const [fact] = rowObjects(
    ["kind", "title", "value", "extra", "extra2"],
    [["stats", null, "40", "12", null]],
  );
  expect(memoryFacts.parse(fact)).toEqual({
    kind: "stats",
    title: null,
    value: 40,
    extra: 12,
    extra2: null,
  });
  const [night] = rowObjects(
    ["kind", "changes", "charsCut", "charsAdded", "nights"],
    [["identity", "4", "-120.5", "30", "5"]],
  );
  expect(dreamingLedger.parse(night)).toEqual({
    kind: "identity",
    changes: 4,
    charsCut: -120.5,
    charsAdded: 30,
    nights: 5,
  });
});

test("UNION arms type their NULLs, so PostgreSQL can resolve each column", () => {
  for (const query of EXTRA_QUERIES) {
    if (!query.sql.postgres.includes("UNION ALL")) continue;
    expect({ name: query.name, bare: /, NULL AS /.test(query.sql.postgres) }).toEqual({
      name: query.name,
      bare: false,
    });
  }
});

test("the token rows parse from PostgreSQL text, and the month gives the quarter", () => {
  const [month] = rowObjects(
    ["month", "model", "sessions", "tokens"],
    [["11", "claude-opus-5-5", "3", "9000"]],
  );
  expect(modelsByMonth.parse(month)).toEqual({
    month: 11,
    quarter: 4,
    model: "claude-opus-5-5",
    sessions: 3,
    tokens: 9000,
  });
  const [day] = rowObjects(["kind", "day", "model", "tokens"], [["day", "2026-03-01", null, "12"]]);
  expect(tokenDays.parse(day)).toEqual({ kind: "day", day: "2026-03-01", model: null, tokens: 12 });
  const [tally] = rowObjects(
    [
      "typedAsks",
      "typedWords",
      "writtenTokens",
      "finishedTasks",
      "medianTaskTokens",
      "steering",
      "approvals",
    ],
    [["40", "1000", "200000", "0", null, "6", null]],
  );
  expect(swarmTallies.parse(tally)).toEqual({
    typedAsks: 40,
    typedWords: 1000,
    writtenTokens: 200_000,
    finishedTasks: 0,
    medianTaskTokens: null,
    steering: 6,
    approvals: 0,
  });
});

test("typed words skip the page feedback template and never read Slack asks", () => {
  for (const query of [swarmTallies]) {
    for (const sql of Object.values(query.sql)) {
      expect(sql).toContain(`task NOT LIKE 'Feedback on the page "%'`);
      expect(sql).toContain("source IN ('ui', 'chat')");
    }
  }
});
