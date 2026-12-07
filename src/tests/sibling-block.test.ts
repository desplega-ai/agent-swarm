import { describe, expect, test } from "bun:test";
import {
  pickResumeParent,
  prependSiblingBlock,
  type SiblingTaskInfo,
  stripSiblingBlock,
} from "../tasks/sibling-block";

const NOW = Date.parse("2026-04-22T12:00:00.000Z");

function sibling(overrides: Partial<SiblingTaskInfo> = {}): SiblingTaskInfo {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    status: "in_progress",
    agentId: "agent-A",
    agentName: "Picateclas",
    description: "Do the thing",
    updatedAt: new Date(NOW - 60_000).toISOString(),
    createdAt: new Date(NOW - 60_000).toISOString(),
    ...overrides,
  };
}

describe("prependSiblingBlock", () => {
  test("prepends the block with a blank line separator", () => {
    const out = prependSiblingBlock("Original task body", "task:slack:C1:1", [sibling()], NOW);
    expect(out.startsWith("<sibling_tasks_in_progress>")).toBe(true);
    expect(out.endsWith("Original task body")).toBe(true);
    expect(out).toContain("</sibling_tasks_in_progress>\n\nOriginal task body");
  });

  test("returns the description unchanged when there are no siblings", () => {
    expect(prependSiblingBlock("Original", "task:slack:C1:1", [], NOW)).toBe("Original");
  });
});

describe("stripSiblingBlock", () => {
  test("removes a prepended block and its separator", () => {
    const withBlock = prependSiblingBlock("Real body", "task:slack:C1:1", [sibling()], NOW);
    expect(stripSiblingBlock(withBlock)).toBe("Real body");
  });
});

describe("pickResumeParent", () => {
  test("returns null when currentAgentId is missing", () => {
    expect(pickResumeParent([sibling()], null)).toBeNull();
    expect(pickResumeParent([sibling()], undefined)).toBeNull();
  });

  test("returns null when no siblings are on the same agent", () => {
    const out = pickResumeParent([sibling({ agentId: "agent-B" })], "agent-A");
    expect(out).toBeNull();
  });

  test("in_progress beats pending even if pending is more recent", () => {
    const recent_pending = sibling({
      id: "rp",
      status: "pending",
      updatedAt: new Date(NOW).toISOString(),
    });
    const older_in_progress = sibling({
      id: "oip",
      status: "in_progress",
      updatedAt: new Date(NOW - 3600_000).toISOString(),
    });
    const picked = pickResumeParent([recent_pending, older_in_progress], "agent-A");
    expect(picked?.id).toBe("oip");
  });

  test("ordering: in_progress > pending > offered > paused", () => {
    const all = [
      sibling({ id: "p", status: "paused" }),
      sibling({ id: "o", status: "offered" }),
      sibling({ id: "pe", status: "pending" }),
      sibling({ id: "ip", status: "in_progress" }),
    ];
    expect(pickResumeParent(all, "agent-A")?.id).toBe("ip");
    expect(pickResumeParent(all.slice(0, 3), "agent-A")?.id).toBe("pe");
    expect(pickResumeParent(all.slice(0, 2), "agent-A")?.id).toBe("o");
    expect(pickResumeParent(all.slice(0, 1), "agent-A")?.id).toBe("p");
  });
});
