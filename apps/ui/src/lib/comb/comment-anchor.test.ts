import { describe, expect, test } from "bun:test";
import {
  type AnchorDiffChange,
  anchorNeedsDiff,
  commentAnchorInput,
  resolveAnchor,
  sourceTextSpace,
} from "./comment-anchor";

const COMMENT = {
  quote: { exact: "Second paragraph.", prefix: "First paragraph.\n\n", suffix: "\n" },
  lineStart: 5,
  lineEnd: 5,
  fileVersion: 1,
};

function resolveAt(text: string, currentVersion: number, changes?: AnchorDiffChange[]) {
  const entry = commentAnchorInput(COMMENT, currentVersion);
  if (!entry) throw new Error("expected an anchored comment");
  return resolveAnchor(sourceTextSpace(text), { ...entry.input, changes });
}

describe("comment-anchor (copied from live/)", () => {
  test("moves through the diff when the quoted text itself changed", () => {
    const v2 = "Intro A\nIntro B\n# QA\n\nFirst paragraph.\n\nSecond paragraph, revised.\n";
    const changes: AnchorDiffChange[] = [
      { type: "add", newLine: 1 },
      { type: "add", newLine: 2 },
      { type: "context", oldLine: 1, newLine: 3 },
      { type: "context", oldLine: 2, newLine: 4 },
      { type: "context", oldLine: 3, newLine: 5 },
      { type: "context", oldLine: 4, newLine: 6 },
      { type: "remove", oldLine: 5 },
      { type: "add", newLine: 7 },
    ];
    // Without the diff the quote alone cannot place it.
    expect(anchorNeedsDiff(resolveAt(v2, 2))).toBe(true);
    const r = resolveAt(v2, 2, changes);
    expect(r.status).toBe("moved");
    expect(r.method).toBe("lines");
    expect(r.lineStart).toBe(7);
    expect(v2.slice(r.start, r.end)).toBe("Second paragraph, revised.");
  });
});
