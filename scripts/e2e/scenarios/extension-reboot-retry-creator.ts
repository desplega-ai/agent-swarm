import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { cancelQuietly, claimTask, createAssignedTask, registerWorker } from "./core-helpers";
import { adminToken, grantActiveVersion } from "./extension-helpers";

/**
 * The reboot retry of a task that an extension sent keeps the extension as its creator. A
 * granted principal-mode extension sends a task to a worker, the worker claims it, and the API
 * restarts. The boot sweep fails the task (no live session) and creates its retry: the retry's
 * creator is the extension's actor ID, so the extension does not hear it and its text never
 * becomes memory. The other copies (Lead, HITL and budget follow-ups) are in
 * extension-runtime-ops, which must not restart.
 */

/** A hook that sends one task to `workerId` when a person's task names `mark`. */
function senderHooks(mark: string, workerId: string): string {
  return `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("post.task.created", async (event, ctx) => {
    if (!event.task.task?.includes("${mark} please send")) return;
    await ctx.swarm.task_send({
      task: "e2e reboot retry ${mark} work",
      agentId: "${workerId}",
      routingReason: "skill",
      routingNote: "the reboot retry check",
      allowDuplicate: true,
    });
  });
};

export default extension;
`;
}

/** The boot sweep skips a task claimed within 5 s of the boot (BOOT_EPOCH_SKEW_MS). */
const BOOT_SKEW_MS = 5_000;

export const extensionRebootRetryCreator: Scenario = {
  name: "extension-reboot-retry-creator",
  order: 170.75,
  async run(ctx) {
    const mark = `reboot${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const configIds: string[] = [];
    const taskIds: string[] = [];
    let extensionId: string | undefined;
    let adminUserId: string | undefined;
    try {
      const flag = await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key: "EXTENSION_ALLOW_INLINE_INSTALL", value: "true" },
      });
      expectStatus(flag, [200, 201], "allow inline install");
      configIds.push(String(asRecord(flag.json).id ?? ""));
      const admin = await adminToken(ctx.api, `e2e-reboot-admin-${mark}`);
      adminUserId = admin.userId;
      const workerId = await registerWorker(ctx, `reboot-${mark}`);

      const body = {
        manifest: {
          name: `e2e-reboot-${mark}`,
          description: "Reboot retry creator",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": senderHooks(mark, workerId) },
      };
      // The config write reloads the API's env on a short debounce: retry until it lands.
      let installed = await ctx.api("POST", "/api/extensions/install", { body });
      const deadline = Date.now() + 15_000;
      while (
        installed.status === 400 &&
        asRecord(installed.json).error === "inline_install_disabled" &&
        Date.now() < deadline
      ) {
        await Bun.sleep(500);
        installed = await ctx.api("POST", "/api/extensions/install", { body });
      }
      expectStatus(installed, [200], "install the sender");
      extensionId = asString(asRecord(asRecord(installed.json).extension).id, "extension id");
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable the sender",
      );
      await grantActiveVersion(ctx.api, admin, extensionId, ["send-task", "task-content-read"]);
      const actor = `extension:${extensionId}@1`;

      // The trigger goes to an agent that never polls, so the worker gets only the extension's task.
      const idleId = await registerWorker(ctx, `reboot-idle-${mark}`);
      taskIds.push(await createAssignedTask(ctx, idleId, `e2e reboot ${mark} please send`));
      const sentTask = () =>
        ctx.db.get<{ id: string }>(
          sql`SELECT id FROM agent_tasks WHERE "creatorAgentId" = ${actor} AND "parentTaskId" IS NULL`,
        );
      expect(await pollUntil(() => !!sentTask(), 15_000, 250), "the extension sent no task");
      const original = sentTask()!.id;
      taskIds.push(original);
      await claimTask(ctx, workerId, original);

      // The claim must be older than the new boot, or the sweep keeps the task.
      await Bun.sleep(BOOT_SKEW_MS + 1_000);
      await ctx.restartSut();

      const retry = () =>
        ctx.db.get<{ id: string; creatorAgentId: string | null; tags: string }>(
          sql`SELECT id, "creatorAgentId", tags FROM agent_tasks WHERE "parentTaskId" = ${original}`,
        );
      expect(
        await pollUntil(() => !!retry(), 30_000, 500),
        `the boot sweep created no retry of ${original}`,
      );
      const child = retry()!;
      taskIds.push(child.id);
      const status = ctx.db.get<{ status: string }>(
        sql`SELECT status FROM agent_tasks WHERE id = ${original}`,
      )?.status;
      expect(status === "failed", `the swept task is ${status}, not failed`);
      expect(String(child.tags).includes("reboot-retry"), `not a reboot retry: ${child.tags}`);
      expect(
        child.creatorAgentId === actor,
        `the reboot retry has creator ${child.creatorAgentId}, not ${actor}`,
      );
    } finally {
      for (const taskId of taskIds) await cancelQuietly(ctx, taskId);
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      // People cannot be deleted: leave the extra admin without admin rights.
      if (adminUserId) {
        await ctx.api("PUT", `/api/users/${adminUserId}/roles`, { body: { roles: ["viewer"] } });
      }
      for (const id of configIds) if (id) await ctx.api("DELETE", `/api/config/${id}`);
    }
  },
};
