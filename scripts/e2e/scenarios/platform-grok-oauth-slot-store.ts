import { randomUUID } from "node:crypto";
import { sql } from "../db";
import { type ApiResponse, asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { claimTask, createAssignedTask } from "./core-helpers";
import { Cleanup, retireAgent } from "./platformb-helpers";

const SLOT = 96;
const KEY = `grok_oauth_${SLOT}`;
const SLOT_PATH = `/api/grok-oauth/slots/${SLOT}/credentials`;
const LOCK_PATH = `/api/oauth/refresh-locks/grok:${SLOT}`;

function tokenOf(minted: ApiResponse): string {
  return asString(asRecord(minted.json).plaintext, "minted token");
}

function cookiePair(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0] ?? "")
    .filter((pair) => pair.includes("=") && !pair.endsWith("="))
    .join("; ");
}

async function registerWorkerWithToken(
  ctx: ScenarioContext,
): Promise<{ id: string; token: string }> {
  const created = await ctx.api("POST", "/api/agents", {
    body: { name: `zz-grok-slot-${ctx.nonce}`, role: "worker", status: "online" },
  });
  expectStatus(created, [201], "register worker");
  const id = asString(asRecord(created.json).id, "worker id");
  const minted = await ctx.api("POST", `/api/agents/${id}/token`, { body: {} });
  expectStatus(minted, [200], "mint worker token");
  return { id, token: asString(asRecord(minted.json).plaintext, "worker token") };
}

/**
 * Verifies atomic slot allocation (`POST /api/grok-oauth/slots`) and the
 * worker-writable refresh route (`PUT /api/grok-oauth/slots/{slot}/credentials`)
 * including auth refusals, lock ownership, and atomic version/deletion checks.
 */
export const platformGrokOAuthSlotStore: Scenario = {
  name: "platform-grok-oauth-slot-store",
  order: 635.6,
  async run(ctx) {
    const cleanup = new Cleanup();
    let worker: { id: string; token: string } | undefined;
    const allocatedKeys: string[] = [];

    cleanup.add("retire worker", async () => {
      if (!worker) return;
      await ctx.api("DELETE", `/api/agents/${worker.id}/token`).catch(() => undefined);
      await retireAgent(ctx, worker.id);
    });
    cleanup.add(`delete ${KEY} and allocated slots`, async () => {
      for (const k of [KEY, ...allocatedKeys]) {
        const rows = ctx.db.query<{ id: string }>(
          sql`SELECT id FROM swarm_config WHERE key = ${k} AND scope = 'global'`,
        );
        for (const row of rows) await ctx.api("DELETE", `/api/config/${row.id}`);
      }
    });

    await cleanup.around(async () => {
      const original = {
        access_token: `e2e-grok-at-old-${ctx.nonce}`,
        refresh_token: `e2e-grok-rt-old-${ctx.nonce}`,
      };
      const refreshed = {
        access_token: `e2e-grok-at-new-${ctx.nonce}`,
        refresh_token: `e2e-grok-rt-new-${ctx.nonce}`,
      };
      const storedRow = async () => {
        const listed = await ctx.api(
          "GET",
          `/api/config?scope=global&includeSecrets=true&key=${KEY}`,
        );
        expectStatus(listed, [200], "operator reads global grok slot");
        const configs = asRecord(listed.json).configs as Array<{
          id: string;
          value: string;
          lastUpdatedAt: string;
        }>;
        return configs[0] ?? null;
      };

      // Seed the slot as operator.
      expectStatus(
        await ctx.api("PUT", "/api/config", {
          body: { scope: "global", key: KEY, value: JSON.stringify(original), isSecret: true },
        }),
        [200],
        "operator seeds grok slot",
      );
      const seededRow = await storedRow();
      expect(Boolean(seededRow), "seeded grok slot row exists");

      worker = await registerWorkerWithToken(ctx);
      const asWorker = { apiKey: worker.token };

      // Worker cannot allocate slots via POST /api/grok-oauth/slots.
      expectStatus(
        await ctx.api("POST", "/api/grok-oauth/slots", { ...asWorker, body: { auth: original } }),
        [403],
        "worker refused from atomic slot allocation",
      );

      // Operator atomic allocation yields distinct slots.
      const alloc1 = await ctx.api("POST", "/api/grok-oauth/slots", {
        body: { auth: { access_token: `e2e-alloc-1-${ctx.nonce}` } },
      });
      expectStatus(alloc1, [200], "operator allocates first grok slot");
      const alloc1Key = asString(asRecord(alloc1.json).key, "allocated key 1");
      allocatedKeys.push(alloc1Key);

      const alloc2 = await ctx.api("POST", "/api/grok-oauth/slots", {
        body: { auth: { access_token: `e2e-alloc-2-${ctx.nonce}` } },
      });
      expectStatus(alloc2, [200], "operator allocates second grok slot");
      const alloc2Key = asString(asRecord(alloc2.json).key, "allocated key 2");
      allocatedKeys.push(alloc2Key);
      expect(alloc1Key !== alloc2Key, "atomic allocation returns distinct slots");

      // Auth, validation, and lock preconditions on PUT.
      const body = (lockOwner: string) => ({
        lockOwner,
        auth: refreshed,
        expectedUpdatedAt: seededRow!.lastUpdatedAt,
        expectedAuth: original,
      });
      expectStatus(
        await ctx.api("PUT", SLOT_PATH, { apiKey: null, body: body("x") }),
        [401],
        "store unauth",
      );
      expectStatus(
        await ctx.api("PUT", "/api/grok-oauth/slots/101/credentials", {
          ...asWorker,
          body: body("x"),
        }),
        [400],
        "slot above pool maximum",
      );
      expectStatus(
        await ctx.api("PUT", SLOT_PATH, { ...asWorker, body: body("no-lock") }),
        [409],
        "store without holding lock",
      );

      // Take the lock and verify refused caller principals.
      const lock = await ctx.api("POST", LOCK_PATH, { ...asWorker, body: { ttlMs: 60_000 } });
      expectStatus(lock, [200], "worker acquires grok slot lock");
      const owner = asString(asRecord(lock.json).owner, "lock owner");

      const task = await createAssignedTask(ctx, worker.id, `grok slot store ${ctx.nonce}`);
      await claimTask(ctx, worker.id, task);
      const taskToken = await ctx.api("POST", "/api/sessions/tokens", {
        body: { agentId: worker.id, taskId: task, ttlMs: 120_000 },
      });
      expectStatus(taskToken, [200], "mint task token");
      const ghostToken = await ctx.api("POST", "/api/sessions/tokens", {
        body: { agentId: randomUUID(), runtimeId: randomUUID(), ttlMs: 120_000 },
      });
      expectStatus(ghostToken, [200], "mint unregistered agent token");
      const page = await ctx.api("POST", "/api/pages", {
        agentId: worker.id,
        body: {
          slug: `grok-slot-page-${ctx.nonce}`,
          title: "Grok slot page",
          body: "<p>hi</p>",
          contentType: "text/html",
          authMode: "authed",
        },
      });
      expectStatus(page, [201], "worker creates page");
      const pageId = asString(asRecord(page.json).id, "page id");
      cleanup.add("delete page", async () => {
        await ctx.api("DELETE", `/api/pages/${pageId}`, { agentId: worker?.id });
      });
      const launch = await ctx.api("POST", `/api/pages/${pageId}/launch`, { agentId: worker.id });
      expectStatus(launch, [204], "launch page session");

      for (const caller of [
        { label: "task token", path: SLOT_PATH, apiKey: tokenOf(taskToken) },
        { label: "unregistered agent", path: SLOT_PATH, apiKey: tokenOf(ghostToken) },
        {
          label: "page session",
          path: `/@swarm${SLOT_PATH}`,
          apiKey: null,
          headers: { Cookie: cookiePair(launch.headers), "X-Swarm-Page-Id": pageId },
        },
      ]) {
        expectStatus(
          await ctx.api("PUT", caller.path, { ...caller, body: body(owner) }),
          [403],
          `${caller.label} refused on grok slot store`,
        );
      }

      // Wrong lock owner refused.
      expectStatus(
        await ctx.api("PUT", SLOT_PATH, { ...asWorker, body: body("other-owner") }),
        [409],
        "wrong lock owner refused",
      );

      // Valid locked + version-matched refresh succeeds.
      const ok = await ctx.api("PUT", SLOT_PATH, { ...asWorker, body: body(owner) });
      expectStatus(ok, [200], "worker stores refreshed grok slot");
      expect(
        asRecord(ok.json).key === KEY && !ok.text.includes(refreshed.access_token),
        "response names key and leaks no token",
      );

      // Stale version after refresh is rejected with 409.
      expectStatus(
        await ctx.api("PUT", SLOT_PATH, { ...asWorker, body: body(owner) }),
        [409],
        "stale expectedUpdatedAt/expectedAuth rejected",
      );
    });
  },
};
