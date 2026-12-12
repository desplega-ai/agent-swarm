import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { createAssignedTask, registerWorker } from "./core-helpers";

const SHA = "a".repeat(64);

async function listReceipts(ctx: ScenarioContext, agentId: string, query = "") {
  const response = await ctx.api("GET", `/api/agents/${agentId}/profile-sync-receipts${query}`);
  expectStatus(response, [200], `list receipts${query}`);
  return {
    receipts: asRecords(response.json, "receipts"),
    current: String(asRecord(response.json).currentProfileDigest),
  };
}

/**
 * The final profile sync receipt: only the agent records it, the API stamps the
 * runtime and the digest of the profile it holds, and a later profile write
 * makes that digest differ from the current one.
 */
export const profileSyncReceipts: Scenario = {
  name: "profile-sync-receipts",
  order: 207,
  async run(ctx) {
    const agentId = await registerWorker(ctx, "receipts");
    const other = await registerWorker(ctx, "receipts-other");
    const taskId = await createAssignedTask(ctx, agentId, `receipt task ${ctx.nonce}`);
    const path = `/api/agents/${agentId}/profile-sync-receipts`;

    expectStatus(
      await ctx.api("POST", path, {
        agentId: other,
        body: { taskIds: [taskId], status: "synced" },
      }),
      [403],
      "another agent records a receipt",
    );
    expectStatus(
      await ctx.api("POST", path, {
        agentId,
        body: { taskIds: [taskId], status: "synced", fieldDigests: { toolsMd: "not-a-sha" } },
      }),
      [400],
      "receipt with a malformed digest",
    );
    expectStatus(
      await ctx.api("POST", path, {
        agentId,
        body: { taskIds: [taskId], status: "synced", fieldDigests: { notAProfileField: SHA } },
      }),
      [400],
      "receipt with a digest for a field the runner never syncs",
    );
    expectStatus(
      await ctx.api("POST", path, { agentId, body: { taskIds: [], status: "synced" } }),
      [400],
      "receipt with no task",
    );

    const runtimeId = crypto.randomUUID();
    let response = await ctx.api("POST", path, {
      agentId,
      headers: { "X-Runtime-Instance-ID": runtimeId },
      body: { taskIds: [taskId], status: "synced", fieldDigests: { toolsMd: SHA } },
    });
    expectStatus(response, [201], "record a synced receipt");
    const synced = asRecords(response.json, "receipts")[0]!;
    expect(
      synced.taskId === taskId &&
        synced.runtimeInstanceId === runtimeId &&
        asRecord(synced.fieldDigests).toolsMd === SHA,
      "Receipt lacks its task, runtime or field digest",
    );

    let listed = await listReceipts(ctx, agentId, `?taskId=${taskId}`);
    expect(
      listed.receipts.length === 1 && listed.receipts[0]!.profileDigest === listed.current,
      "A receipt recorded with no later write does not match the current profile digest",
    );

    response = await ctx.api("POST", path, {
      agentId,
      body: { taskIds: [taskId], status: "failed", error: "identity sync failed" },
    });
    expectStatus(response, [201], "record a failed receipt");
    listed = await listReceipts(ctx, agentId, `?taskId=${taskId}`);
    expect(
      listed.receipts.length === 2 &&
        listed.receipts[0]!.status === "failed" &&
        listed.receipts[0]!.error === "identity sync failed",
      "The newest receipt is not the failed sync",
    );

    // A profile write after the sync moves the current digest away from the receipt's.
    expectStatus(
      await ctx.api("PUT", `/api/agents/${agentId}/profile`, {
        body: { toolsMd: `Tools written after the sync ${ctx.nonce}` },
      }),
      [200],
      "write the profile after the sync",
    );
    listed = await listReceipts(ctx, agentId);
    expect(
      listed.receipts.every((r) => r.profileDigest !== listed.current),
      "A profile write after the sync left the receipt digest equal to the current one",
    );
    expect(
      (await listReceipts(ctx, agentId, "?limit=1")).receipts.length === 1,
      "limit is not applied",
    );
    expect(
      (await listReceipts(ctx, other)).receipts.length === 0,
      "Another agent lists this agent's receipts",
    );
    // An agent token reads its own receipts but not another agent's.
    const minted = await ctx.api("POST", `/api/agents/${other}/token`, { body: {} });
    expectStatus(minted, [200], "mint the other agent's token");
    const otherToken = String(asRecord(minted.json).plaintext);
    expectStatus(
      await ctx.api("GET", path, { agentId: other, apiKey: otherToken }),
      [403],
      "another agent's token reads the receipts",
    );
    expectStatus(
      await ctx.api("GET", `/api/agents/${other}/profile-sync-receipts`, {
        agentId: other,
        apiKey: otherToken,
      }),
      [200],
      "an agent token reads its own receipts",
    );
    expectStatus(
      await ctx.api(
        "GET",
        "/api/agents/00000000-0000-4000-8000-00000000dead/profile-sync-receipts",
      ),
      [404],
      "receipts of an unknown agent",
    );
  },
};
