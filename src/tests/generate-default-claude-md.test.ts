import { describe, expect, test } from "bun:test";
import {
  generateDefaultClaudeMd,
  generateDefaultIdentityMd,
  matchesDefaultClaudeMd,
  matchesDefaultIdentityMd,
} from "../prompts/defaults";

// The base prompt injects CLAUDE.md and IDENTITY.md only when the agent edited
// them, so "unedited" must cover the current default and the pre-v2 default.
const AGENT = {
  name: "TestAgent",
  description: "A helpful test agent",
  role: "worker",
  capabilities: ["typescript"],
};

describe("matchesDefaultClaudeMd", () => {
  test("matches the current generated default", () => {
    expect(matchesDefaultClaudeMd(generateDefaultClaudeMd(AGENT), AGENT)).toBe(true);
  });

  test("does not match after a one-word edit", () => {
    const edited = generateDefaultClaudeMd(AGENT).replace("Learnings", "Lessons");
    expect(matchesDefaultClaudeMd(edited, AGENT)).toBe(false);
  });
});

describe("matchesDefaultIdentityMd", () => {
  test("matches the current generated default", () => {
    expect(matchesDefaultIdentityMd(generateDefaultIdentityMd(AGENT), AGENT)).toBe(true);
  });

  test("does not match after a one-word edit", () => {
    const edited = generateDefaultIdentityMd(AGENT).replace("Quirks", "Habits");
    expect(matchesDefaultIdentityMd(edited, AGENT)).toBe(false);
  });
});
