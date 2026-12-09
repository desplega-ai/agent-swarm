import { describe, expect, test } from "bun:test";
import {
  type CompositionCall,
  type CompositionManifest,
  deriveCallCompositions,
} from "../../apps/ui/src/lib/request-composition";
import type { CallUsage } from "../../apps/ui/src/logs-parser/types";

const T0 = Date.parse("2026-10-26T10:00:00.000Z");

function manifest(overrides: Partial<CompositionManifest> = {}): CompositionManifest {
  return {
    id: "m-0",
    taskId: "task-1",
    agentId: "agent-1",
    sessionId: "s-1",
    seq: 0,
    provider: "claude",
    model: null,
    source: "worker",
    parts: [
      {
        kind: "system_section",
        id: "system.agent.role",
        label: "role",
        chars: 4000,
        estTokens: 1000,
        fidelity: "exact",
      },
      {
        kind: "persona",
        id: "persona",
        label: "persona",
        chars: 8000,
        estTokens: 2000,
        fidelity: "exact",
      },
      {
        kind: "tool_schemas",
        id: "mcp:agent-swarm",
        label: "tools",
        chars: 40000,
        estTokens: 10000,
        fidelity: "estimate",
      },
      {
        kind: "skills_listing",
        id: "skills_listing",
        label: "skills",
        chars: 4000,
        estTokens: 1000,
        fidelity: "estimate",
      },
      {
        kind: "task_prompt",
        id: "task_prompt",
        label: "task",
        chars: 2000,
        estTokens: 500,
        fidelity: "exact",
      },
      {
        kind: "memories",
        id: "memories",
        label: "memories",
        chars: 2000,
        estTokens: 500,
        fidelity: "exact",
      },
    ],
    staticEstTokens: 15000,
    tokenRatio: 1,
    createdAt: new Date(T0 - 1000).toISOString(),
    ...overrides,
  };
}

function call(
  callId: string,
  promptTokens: number,
  offsetMs: number,
  extra: Partial<CallUsage> = {},
  sessionId = "s-1",
): CompositionCall {
  return {
    sessionId,
    t: T0 + offsetMs,
    usage: {
      callId,
      promptTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: promptTokens,
      outputTokens: 10,
      sidechain: false,
      harness: "claude",
      reportedAt: "start",
      ...extra,
    },
  };
}

function sum(tokens: { tokens: number }[]): number {
  return tokens.reduce((acc, s) => acc + s.tokens, 0);
}

function tokensOf(segments: { group: string; tokens: number }[], group: string): number {
  return segments.find((s) => s.group === group)?.tokens ?? 0;
}

describe("deriveCallCompositions", () => {
  test("segments sum to each call's prompt tokens", () => {
    const { byCall } = deriveCallCompositions(
      [call("c1", 40_000, 0), call("c2", 52_000, 1000), call("c3", 90_000, 2000)],
      [manifest()],
    );
    for (const [id, prompt] of [
      ["c1", 40_000],
      ["c2", 52_000],
      ["c3", 90_000],
    ] as const) {
      const comp = byCall.get(id);
      expect(comp).toBeDefined();
      expect(sum(comp!.segments)).toBeCloseTo(prompt, 6);
      expect(comp!.scaled).toBe(false);
    }
  });

  test("the first main call anchors the harness base; later calls add history", () => {
    const { byCall, anchors } = deriveCallCompositions(
      [call("c1", 40_000, 0), call("c2", 52_000, 1000)],
      [manifest()],
    );
    const first = byCall.get("c1")!;
    expect(tokensOf(first.segments, "harness")).toBe(25_000);
    expect(tokensOf(first.segments, "history")).toBe(0);
    expect(tokensOf(first.segments, "task")).toBe(1000);
    const second = byCall.get("c2")!;
    expect(tokensOf(second.segments, "harness")).toBe(25_000);
    expect(tokensOf(second.segments, "history")).toBe(12_000);
    expect(anchors.get("m-0")).toEqual({
      callId: "c1",
      promptTokens: 40_000,
      residualTokens: 25_000,
    });
  });

  test("each session uses its own manifest; a later seq applies from its write time", () => {
    const s2 = manifest({ id: "m-s2", sessionId: "s-2", parts: manifest().parts.slice(0, 1) });
    const seq1 = manifest({
      id: "m-1",
      seq: 1,
      createdAt: new Date(T0 + 1500).toISOString(),
      parts: manifest().parts.slice(0, 2),
    });
    const { byCall } = deriveCallCompositions(
      [
        call("c1", 40_000, 0),
        call("c2", 41_000, 2000),
        call("d1", 20_000, 0, {}, "s-2"),
        call("x1", 20_000, 0, {}, "s-unknown"),
      ],
      [manifest(), seq1, s2],
    );
    expect(byCall.get("c1")!.manifest.id).toBe("m-0");
    expect(byCall.get("c2")!.manifest.id).toBe("m-1");
    expect(byCall.get("d1")!.manifest.id).toBe("m-s2");
    expect(tokensOf(byCall.get("d1")!.segments, "harness")).toBe(19_000);
    expect(byCall.has("x1")).toBe(false);
    for (const comp of byCall.values())
      expect(sum(comp.segments)).toBeCloseTo(comp.promptTokens, 6);
  });
});
