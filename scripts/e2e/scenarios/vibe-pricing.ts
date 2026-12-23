import { asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { claimTask, createAssignedTask, registerWorker, retireAgent } from "./core-helpers";

/**
 * Vibe reports no USD cost, so a vibe cost row is priced from the seeded vibe rates:
 * Mistral's published prices, keyed by the ids Vibe reports (models.dev lists Large 4
 * as `mistral-large-4` at about twice the price).
 */
export const vibePricing: Scenario = {
  name: "vibe-pricing",
  order: 612.5,
  async run(ctx) {
    const agentId = await registerWorker(ctx, "vibe-pricing");
    try {
      const taskId = await createAssignedTask(ctx, agentId, `Vibe pricing ${ctx.nonce}`);
      await claimTask(ctx, agentId, taskId);
      const response = await ctx.api("POST", "/api/session-costs", {
        body: {
          sessionId: `vibe-pricing-${ctx.nonce}`,
          agentId,
          taskId,
          totalCostUsd: 0,
          provider: "vibe",
          harness: "vibe",
          model: "mistral-large-4-0",
          inputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 1_000_000,
          durationMs: 1000,
          numTurns: 1,
        },
      });
      expectStatus(response, [201], "store a vibe cost row");
      const cost = asRecord(asRecord(response.json).cost);
      // Large 4: $0.70 input, $0.07 cache read, $2.10 output per 1M tokens.
      expect(
        cost.costSource === "pricing-table" && Math.abs(Number(cost.totalCostUsd) - 2.87) < 1e-9,
        `a vibe row is priced at Mistral's Large 4 rates: ${JSON.stringify(cost)}`,
      );
    } finally {
      await retireAgent(ctx, agentId);
    }
  },
};
