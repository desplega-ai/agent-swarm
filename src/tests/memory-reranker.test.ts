import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { computeScore, recencyDecay, rerank, usefulness } from "../be/memory/reranker";
import type { MemoryCandidate } from "../be/memory/types";

function makeCandidate(
  overrides: Partial<MemoryCandidate> & { similarity: number },
): MemoryCandidate {
  return {
    id: crypto.randomUUID(),
    agentId: "00000000-0000-0000-0000-000000000001",
    scope: "agent",
    name: "test",
    content: "test content",
    summary: null,
    source: "manual",
    sourceTaskId: null,
    sourcePath: null,
    chunkIndex: 0,
    totalChunks: 1,
    tags: [],
    createdAt: new Date().toISOString(),
    accessedAt: new Date().toISOString(),
    accessCount: 0,
    expiresAt: null,
    embeddingModel: null,
    alpha: 1.0,
    beta: 1.0,
    ...overrides,
  };
}

describe("recencyDecay", () => {
  const now = new Date("2026-04-12T12:00:00Z");

  test("task_completion at half-life (14d) → ~0.5", () => {
    const created = new Date(now.getTime() - 14 * 86400000).toISOString();
    const decay = recencyDecay(created, now, "task_completion");
    expect(decay).toBeCloseTo(0.5, 2);
  });
});

describe("computeScore path weight", () => {
  const now = new Date("2026-04-12T12:00:00Z");
  const base = { similarity: 0.8, createdAt: now.toISOString(), accessedAt: now.toISOString() };
  const unkeyed = computeScore(makeCandidate({ ...base, key: null }), now);

  // Multiplier on the score of an otherwise identical candidate with no key.
  test.each([
    ["/longterm/company-story", [], 1.4],
    ["/longterm/decisions/2026-10-01-pick-x", ["superseded"], 0.3],
    // Only a decision is demoted by the tag; other roots keep their own weight.
    ["/longterm/facts/memory/slug", ["superseded"], 1.2],
    // Inbox material: keys outside /longterm score as before, even when the
    // path looks like a taxonomy root.
    ["swarm/manual/0b6c6d1e", [], 1.0],
    // A root-lookalike is not under the root.
    ["/longterm/entities-archive/old", [], 1.0],
  ] as const)("key %s with tags %j scales the score by %p", (key, tags, multiplier) => {
    const score = computeScore(makeCandidate({ ...base, key, tags: [...tags] }), now);

    expect(score / unkeyed).toBeCloseTo(multiplier, 6);
  });
});

describe("rerank", () => {
  const now = new Date("2026-04-12T12:00:00Z");

  test("sorts by final score descending", () => {
    const candidates = [
      makeCandidate({
        similarity: 0.6,
        createdAt: now.toISOString(),
      }),
      makeCandidate({
        similarity: 0.9,
        createdAt: now.toISOString(),
      }),
      makeCandidate({
        similarity: 0.3,
        createdAt: now.toISOString(),
      }),
    ];
    const result = rerank(candidates, { limit: 10, now });
    expect(result[0]!.similarity).toBeGreaterThan(result[1]!.similarity);
    expect(result[1]!.similarity).toBeGreaterThan(result[2]!.similarity);
  });
});

describe("usefulness", () => {
  let originalFloor: string | undefined;
  beforeEach(() => {
    originalFloor = process.env.MEMORY_DEMOTION_FLOOR;
    delete process.env.MEMORY_DEMOTION_FLOOR;
  });
  afterEach(() => {
    if (originalFloor === undefined) {
      delete process.env.MEMORY_DEMOTION_FLOOR;
    } else {
      process.env.MEMORY_DEMOTION_FLOOR = originalFloor;
    }
  });

  test("Beta(1,10) with no rating evidence → 1.0 (off-topic votes never demote)", () => {
    expect(usefulness(1, 10)).toBe(1.0);
  });

  const noEvidence = { selfAlpha: 0, selfBeta: 0, llmAlpha: 0, llmBeta: 0, llmCount: 0 };

  test("explicit-self net-negative demotes to the 0.5 default floor", () => {
    expect(usefulness(1, 10, { ...noEvidence, selfBeta: 1 })).toBe(0.5);
    // Above the floor the pooled score is kept: 2 * 3/5 = 1.2 is not demoted,
    // 2 * 2/5 = 0.8 is.
    expect(usefulness(2, 3, { ...noEvidence, selfBeta: 1 })).toBeCloseTo(0.8, 10);
  });

  test("explicit-self net-positive vetoes LLM-driven demotion", () => {
    expect(usefulness(1, 10, { ...noEvidence, selfAlpha: 1, llmBeta: 20, llmCount: 30 })).toBe(1.0);
  });

  test("LLM-only negatives demote only with enough ratings and a mean below 0.25", () => {
    const strong = { ...noEvidence, llmBeta: 8, llmAlpha: 0, llmCount: 10 };
    expect(usefulness(1, 10, strong)).toBe(0.5);
    // 9 ratings: not enough evidence.
    expect(usefulness(1, 10, { ...strong, llmCount: 9 })).toBe(1.0);
    // LLM mean (1+2)/(2+2+8) = 0.25: not clearly negative.
    expect(usefulness(1, 10, { ...strong, llmAlpha: 2 })).toBe(1.0);
  });

  test("a positive pooled posterior is never demoted, whatever the evidence", () => {
    expect(usefulness(10, 1, { ...noEvidence, selfBeta: 5 })).toBeCloseTo((2 * 10) / 11, 10);
    expect(usefulness(1, 1, { ...noEvidence, selfBeta: 5 })).toBe(1.0);
  });
});

describe("source-aware scoring: manual memories survive age penalty", () => {
  const now = new Date("2026-06-08T12:00:00Z");

  test("76-day-old manual memory scores higher than 1-day-old noise task_completion", () => {
    // The root-cause scenario from Taras's report: a 76-day-old manual memory
    // with raw similarity 0.8 was being outscored by a 1-day-old noise result
    // with raw similarity 0.05. The old reranker gave the noise result a HIGHER
    // composite score because the flat 14d half-life crushed the old manual
    // memory by 2^(-76/14) = 0.023. Now manual has no decay.
    const oldManual = makeCandidate({
      similarity: 0.8,
      source: "manual",
      createdAt: new Date(now.getTime() - 76 * 86400000).toISOString(),
      accessedAt: new Date(now.getTime() - 76 * 86400000).toISOString(),
      accessCount: 0,
    });
    const freshNoise = makeCandidate({
      similarity: 0.05,
      source: "task_completion",
      createdAt: new Date(now.getTime() - 1 * 86400000).toISOString(),
      accessedAt: new Date(now.getTime() - 1 * 86400000).toISOString(),
      accessCount: 0,
    });

    const ranked = rerank([freshNoise, oldManual], { limit: 2, now });
    expect(ranked[0]!.source).toBe("manual");
    expect(ranked[0]!.rawSimilarity).toBe(0.8);
  });
});
