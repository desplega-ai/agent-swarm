import { expect, test } from "bun:test";
import {
  ALL_QUERIES,
  costByMonth,
  num,
  numOrNull,
  personAttachments,
  rowObjects,
  shipTasks,
  taskStats,
} from "./queries";
import { EXTRA_QUERIES } from "./queries-extra";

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

test("UNION arms type their NULLs, so PostgreSQL can resolve each column", () => {
  for (const query of EXTRA_QUERIES) {
    if (!query.sql.postgres.includes("UNION ALL")) continue;
    expect({ name: query.name, bare: /, NULL AS /.test(query.sql.postgres) }).toEqual({
      name: query.name,
      bare: false,
    });
  }
});
