import { describe, expect, test } from "bun:test";
import { planAllowsModelFamily } from "../utils/subscription-plans";

describe("planAllowsModelFamily", () => {
  test("claude_team_standard cannot run fable", () => {
    expect(planAllowsModelFamily("claude_team_standard", "fable")).toBe(false);
  });

  test("a null plan fails open", () => {
    expect(planAllowsModelFamily(null, "fable")).toBe(true);
  });
});
