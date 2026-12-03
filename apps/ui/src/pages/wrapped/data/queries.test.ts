import { expect, test } from "bun:test";
import {
  ALL_QUERIES,
  costByMonth,
  num,
  numOrNull,
  personStats,
  rowObjects,
  taskStats,
} from "./queries";

test("values parse from numbers and from PostgreSQL bigint text", () => {
  expect(num("81750")).toBe(81750);
  expect(num(null)).toBe(0);
  expect(numOrNull("")).toBeNull();
  expect(numOrNull("abc")).toBeNull();
  expect(numOrNull("1.5")).toBe(1.5);
});

test("rows parse by column name", () => {
  const [row] = rowObjects(
    ["people", "failed", "longestHours", "repos", "slackThreads", "biggestCrew"],
    [["16", 2130, null, "51", 2660, "35"]],
  );
  expect(taskStats.parse(row)).toEqual({
    people: 16,
    failed: 2130,
    longestHours: null,
    repos: 51,
    slackThreads: 2660,
    biggestCrew: 35,
  });
  const [stats] = rowObjects(["totalTasks", "topSource"], [[10, ""]]);
  expect(personStats.parse(stats).topSource).toBeNull();
  const [month] = rowObjects(["month", "costUsd", "turns"], [["11", "12.5", null]]);
  expect(costByMonth.parse(month)).toMatchObject({ month: 11, costUsd: 12.5, turns: null });
});

test("each dialect uses exactly the params the query lists", () => {
  for (const query of ALL_QUERIES) {
    const n = query.params.length;
    const sqlite = new Set([...query.sql.sqlite.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
    const postgres = new Set([...query.sql.postgres.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    const expected = new Set(Array.from({ length: n }, (_, i) => i + 1));
    expect({ name: query.name, params: sqlite }).toEqual({ name: query.name, params: expected });
    expect({ name: query.name, params: postgres }).toEqual({ name: query.name, params: expected });
    expect(query.sql.sqlite).not.toContain("$");
    expect(query.sql.postgres).not.toMatch(/\?\d/);
  }
});
