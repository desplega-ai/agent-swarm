import { expect, test } from "bun:test";
import * as z from "zod";

// The action schema before typed params (src/apps/definition.ts, ontology Phase 3): plain
// z.objects. A revert of that phase parses stored actions with this shape.
const PreParamsActionDefSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("script"),
    scriptId: z.string().uuid(),
    args: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({ kind: z.literal("task"), prompt: z.string().min(1), agentId: z.string().optional() }),
  z.object({
    kind: z.literal("sync"),
    model: z.string().optional(),
    source: z.string().optional(),
  }),
]);

test("a revert silently strips params and validate, so the rollback step removes those actions", () => {
  const stored = {
    kind: "task",
    prompt: "Close the issue.",
    params: { reason: { kind: "string", required: true } },
    validate: { "input.reason": "stale" },
  };
  const parsed = PreParamsActionDefSchema.parse(stored);
  expect(parsed).toEqual({ kind: "task", prompt: "Close the issue." });
  expect("params" in parsed).toBe(false);
  expect("validate" in parsed).toBe(false);
});
