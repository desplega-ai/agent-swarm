import { expect, test } from "bun:test";
import { isWrappedSeason, wrappedYear } from "./season";

test("the season runs from December 1 through January 7, local time", () => {
  expect(isWrappedSeason(new Date(2026, 10, 30, 23, 59))).toBe(false);
  expect(isWrappedSeason(new Date(2026, 11, 1, 0, 0))).toBe(true);
  expect(isWrappedSeason(new Date(2026, 11, 31, 23, 59))).toBe(true);
  expect(isWrappedSeason(new Date(2027, 0, 7, 23, 59))).toBe(true);
  expect(isWrappedSeason(new Date(2027, 0, 8, 0, 0))).toBe(false);
  expect(isWrappedSeason(new Date(2027, 5, 15))).toBe(false);
});

test("the reviewed year is the current one in December, the previous one otherwise", () => {
  expect(wrappedYear(new Date(2026, 11, 3))).toBe(2026);
  expect(wrappedYear(new Date(2027, 0, 5))).toBe(2026);
  expect(wrappedYear(new Date(2027, 6, 1))).toBe(2026);
});
