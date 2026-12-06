import { createHash } from "node:crypto";
import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { cancelQuietly, createAssignedTask, registerWorker } from "./core-helpers";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function status(ctx: ScenarioContext): Promise<Record<string, unknown>> {
  const response = await ctx.api("GET", "/api/maintenance");
  expectStatus(response, [200], "maintenance status");
  return asRecord(response.json);
}

function blockersOf(body: Record<string, unknown>, agentId: string): string[] {
  return asRecords(body, "syncBlockers")
    .filter((b) => b.agentId === agentId)
    .map((b) => String(b.reason));
}

async function soulOf(ctx: ScenarioContext, agentId: string): Promise<string> {
  const response = await ctx.api("GET", `/api/agents/${agentId}`);
  expectStatus(response, [200], "read agent");
  return String(asRecord(response.json).soulMd);
}

/**
 * The operator flow of issue #3656: pause, wait until the worker's final sync
 * is in and its session is gone, change the profile, resume. The pause holds
 * across an API restart, blocks dispatch, and the change survives the worker's
 * stale copy coming back after the restart.
 */
export const maintenancePause: Scenario = {
  name: "maintenance-pause",
  order: 208,
  async run(ctx) {
    const worker = await registerWorker(ctx, "pause");
    const oldSoul = `Soul before the pause ${ctx.nonce} `.padEnd(300, "o");
    const newSoul = `Soul set during the pause ${ctx.nonce} `.padEnd(300, "n");
    expectStatus(
      await ctx.api("PUT", `/api/agents/${worker}/profile`, { body: { soulMd: oldSoul } }),
      [200],
      "seed the profile",
    );
    const running = await createAssignedTask(ctx, worker, `running ${ctx.nonce}`);
    const waiting = await createAssignedTask(ctx, worker, `waiting ${ctx.nonce}`);
    let response = await ctx.api("POST", "/api/active-sessions", {
      agentId: worker,
      body: { agentId: worker, taskId: running, triggerType: "task_assigned" },
    });
    expectStatus(response, [201], "open the running session");

    const minted = await ctx.api("POST", `/api/agents/${worker}/token`, { body: {} });
    expectStatus(minted, [200], "mint a worker token");
    const workerToken = String(asRecord(minted.json).plaintext);
    try {
      for (const action of ["pause", "resume"])
        expectStatus(
          await ctx.api("POST", `/api/maintenance/${action}`, {
            agentId: worker,
            apiKey: workerToken,
            body: {},
          }),
          [403],
          `a worker token calls ${action}`,
        );
      expectStatus(
        await ctx.api("GET", "/api/maintenance", { agentId: worker, apiKey: workerToken }),
        [403],
        "a worker token reads swarm-wide sessions",
      );
      expect((await status(ctx)).pause === null, "A refused pause paused the swarm");
      response = await ctx.api("POST", "/api/maintenance/pause", {
        body: { reason: "profile batch" },
      });
      expectStatus(response, [200], "pause");
      let body = asRecord(response.json);
      expect(asRecord(body.pause).reason === "profile batch", "Pause lacks its reason");
      expect(
        body.ready === false &&
          asRecords(body, "activeSessions").some((s) => s.taskId === running),
        "A live session does not block readiness",
      );

      // No dispatch while paused: the waiting task stays with the worker, unclaimed.
      response = await ctx.api("GET", "/api/poll", { agentId: worker });
      expectStatus(response, [200], "poll while paused");
      expect(asRecord(response.json).trigger === null, "A paused swarm dispatched work");

      // The worker's final sync: a receipt, then the session goes.
      expectStatus(
        await ctx.api("POST", `/api/agents/${worker}/profile-sync-receipts`, {
          agentId: worker,
          body: { taskIds: [running], status: "synced", fieldDigests: { soulMd: sha256(oldSoul) } },
        }),
        [201],
        "final sync receipt",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/active-sessions/by-task/${running}`, { agentId: worker }),
        [200],
        "remove the session",
      );
      body = await status(ctx);
      expect(
        !asRecords(body, "activeSessions").some((s) => s.agentId === worker) &&
          blockersOf(body, worker).length === 0,
        "The worker still blocks readiness after its final sync",
      );

      // A worker write after its receipt is a late sync-back and blocks readiness.
      expectStatus(
        await ctx.api("PUT", `/api/agents/${worker}/profile`, {
          agentId: worker,
          body: { soulMd: `${oldSoul} late`, changeSource: "session_sync" },
        }),
        [200],
        "late worker sync-back",
      );
      body = await status(ctx);
      expect(
        blockersOf(body, worker).includes("late-write") && body.ready === false,
        "A late worker write after the final sync is not reported",
      );
      expectStatus(
        await ctx.api("POST", `/api/agents/${worker}/profile-sync-receipts`, {
          agentId: worker,
          body: { taskIds: [running], status: "synced" },
        }),
        [201],
        "a new final receipt covers the late write",
      );
      expect(blockersOf(await status(ctx), worker).length === 0, "The new receipt did not count");

      // The operator applies the change; the profile PUT works while paused.
      expectStatus(
        await ctx.api("PUT", `/api/agents/${worker}/profile`, {
          body: { soulMd: newSoul, changeSource: "api" },
        }),
        [200],
        "profile change during the pause",
      );
      expect(
        blockersOf(await status(ctx), worker).length === 0,
        "An operator write counts as a worker sync-back",
      );

      // The pause is persistent: it holds across an API restart.
      await ctx.restartSut();
      body = await status(ctx);
      expect(body.pause !== null, "The pause did not survive an API restart");
      response = await ctx.api("GET", "/api/poll", { agentId: worker });
      expectStatus(response, [200], "poll after restart");
      expect(asRecord(response.json).trigger === null, "A restarted API dispatched while paused");
    } finally {
      response = await ctx.api("POST", "/api/maintenance/resume");
      expectStatus(response, [200], "resume");
    }
    expect(asRecord(response.json).resumed === true, "Resume did not lift the pause");
    expect((await status(ctx)).pause === null, "Status still shows the pause");

    // The restarted worker syncs its stale pre-pause copy against its old baseline:
    // the API drops it, so the change made during the pause survives.
    expectStatus(
      await ctx.api("PUT", `/api/agents/${worker}/profile`, {
        agentId: worker,
        body: {
          soulMd: `${oldSoul} stale`,
          changeSource: "session_sync",
          expectedHashes: { soulMd: sha256(oldSoul) },
        },
      }),
      [200],
      "stale sync-back after resume",
    );
    expect((await soulOf(ctx, worker)) === newSoul, "The change made during the pause was lost");

    await cancelQuietly(ctx, running);
    await cancelQuietly(ctx, waiting);
  },
};
