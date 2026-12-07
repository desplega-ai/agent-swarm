import { describe, expect, mock, test } from "bun:test";

// Bun does not read the `@/` alias of tsconfig.app.json: stand in for the session view.
mock.module("@/components/sessions/new-session-view", () => ({ SUGGESTIONS: ["General idea"] }));
const { firstTaskStarters } = await import("./starters");

describe("firstTaskStarters", () => {
  test("no use case falls back to the general suggestions", () => {
    expect(firstTaskStarters(null)).toEqual(["General idea"]);
  });
});
