import { expect, test } from "bun:test";
import { favoriteHref } from "./home-favorites";

test("each favorite type opens its own route", () => {
  expect(favoriteHref("key", "shared/po-qa/")).toBe("/sessions?view=shared%2Fpo-qa%2F");
  expect(favoriteHref("page", "p1")).toBe("/pages/p1");
  expect(favoriteHref("workflow", "w1")).toBe("/workflows/w1");
  expect(favoriteHref("schedule", "s1")).toBe("/schedules/s1");
  expect(favoriteHref("agent-fs-path", "org/drive/shared/po-qa/report.md")).toBe(
    "/file/~/org/drive/shared/po-qa/report.md",
  );
  expect(favoriteHref("agent-fs-path", "not-a-pin")).toBeNull();
});
