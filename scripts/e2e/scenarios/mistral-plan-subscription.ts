import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { claimTask, createAssignedTask, registerWorker, retireAgent } from "./core-helpers";

/**
 * MISTRAL_API_KEY holds a Vibe CLI key (on a Mistral plan) or a Studio key (per token).
 * A key whose plan quota was read (the `mistral:plan` window) counts as subscription;
 * another Mistral key in the same pool stays pay-as-you-go, in the per-key rows and in
 * the totals alike.
 */
export const mistralPlanSubscription: Scenario = {
  name: "mistral-plan-subscription",
  order: 612.6,
  async run(ctx) {
    const keyType = "MISTRAL_API_KEY";
    const planned = `m${ctx.nonce.slice(0, 8)}`;
    const unplanned = `n${ctx.nonce.slice(0, 8)}`;
    const agentId = await registerWorker(ctx, "mistral-plan");
    try {
      for (const [keyIndex, keySuffix] of [planned, unplanned].entries()) {
        const reported = await ctx.api("POST", "/api/keys/report-usage", {
          body: { keyType, keySuffix, keyIndex: 90 + keyIndex },
        });
        expectStatus(reported, [200], `report Mistral key ${keySuffix}`);
      }
      expectStatus(
        await ctx.api("POST", "/api/keys/report-rate-limit-windows", {
          body: {
            keyType,
            keySuffix: planned,
            keyIndex: 90,
            windows: {
              "mistral:plan": {
                source: "mistral",
                status: "allowed",
                utilization: 0.4,
                lastSeenAt: new Date().toISOString(),
              },
            },
          },
        }),
        [200],
        "record the plan window of one Mistral key",
      );
      const taskId = await createAssignedTask(ctx, agentId, `Mistral plan ${ctx.nonce}`);
      await claimTask(ctx, agentId, taskId);
      for (const [keySuffix, costUsd] of [
        [planned, 2],
        [unplanned, 3],
      ] as const) {
        expectStatus(
          await ctx.api("POST", "/api/session-costs", {
            body: {
              sessionId: `mistral-plan-${keySuffix}`,
              agentId,
              taskId,
              totalCostUsd: costUsd,
              harnessCostBilled: true,
              provider: "vibe",
              harness: "vibe",
              model: "mistral-large-4-0",
              credentialKeyType: keyType,
              credentialKeySuffix: keySuffix,
              inputTokens: 100,
              outputTokens: 10,
              durationMs: 1000,
              numTurns: 1,
            },
          }),
          [201],
          `store a cost row on ${keySuffix}`,
        );
      }
      const response = await ctx.api(
        "GET",
        `/api/session-costs/summary?groupBy=both&agentId=${agentId}`,
      );
      expectStatus(response, [200], "read the usage summary");
      const body = asRecord(response.json);
      const rows = asRecords(body, "byCredential");
      const row = (suffix: string) => rows.find((r) => r.keySuffix === suffix);
      expect(
        row(planned)?.subscription === true,
        `a Mistral key on a plan is a subscription: ${JSON.stringify(rows)}`,
      );
      expect(
        row(unplanned)?.subscription === false,
        `a Mistral key in the same pool without a plan stays pay-as-you-go: ${JSON.stringify(rows)}`,
      );
      const totals = asRecord(body.totals);
      expect(
        totals.totalCostUsd === 5 && totals.subscriptionCostUsd === 2,
        `the totals count only the plan key as subscription: ${JSON.stringify(totals)}`,
      );
    } finally {
      await retireAgent(ctx, agentId);
    }
  },
};
