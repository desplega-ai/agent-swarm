import { describe, expect, test } from "bun:test";
import { linkTaskIds } from "./task-links";

const CHILD = "ef3a67a9-7255-42a0-bb5d-5e6ffc056cdb";
const PARENT = "a173a469-0e39-4c4f-8a1d-d8ce6e8158ed";
const IDS = [CHILD, PARENT];

describe("linkTaskIds", () => {
  test("ids the page does not know, and ambiguous prefixes, stay as text", () => {
    expect(linkTaskIds("Unknown deadbeef here", IDS)).toBe("Unknown deadbeef here");
    const twins = ["abcdef12-0000-4000-8000-000000000001", "abcdef12-0000-4000-8000-000000000002"];
    expect(linkTaskIds("`abcdef12`", twins)).toBe("`abcdef12`");
  });
});
