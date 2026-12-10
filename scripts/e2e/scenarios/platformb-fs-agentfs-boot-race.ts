import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { Cleanup } from "./platformb-helpers";

async function providerId(ctx: ScenarioContext): Promise<unknown> {
  const response = await ctx.api("GET", "/api/fs/capabilities");
  expectStatus(response, [200], "read fs capabilities");
  return asRecord(response.json).providerId;
}

async function agentFsConfigIds(ctx: ScenarioContext): Promise<Map<string, string>> {
  const response = await ctx.api("GET", "/api/config?scope=global");
  expectStatus(response, [200], "list global config");
  return new Map(
    asRecords(response.json, "configs")
      .filter((config) => /^(API_)?AGENT_FS_/.test(asString(config.key, "config key")))
      .map((config) => [asString(config.id, "config id"), asString(config.key, "config key")]),
  );
}

/**
 * A co-deployed agent-fs that is not answering yet when the API boots (#4087). The boot
 * seeder fails, so the API starts on local-fs. Uploads must refuse instead of recording
 * local-fs rows that 404 once agent-fs is active, and the next fs request after agent-fs
 * answers must provision it without a restart. A half-hydrated env (key, no org or drive)
 * must fall back to local-fs instead of failing every fs route.
 */
export const platformbFsAgentFsBootRace: Scenario = {
  name: "platformb-fs-agentfs-boot-race",
  order: 683.6,
  async run(ctx) {
    const cleanup = new Cleanup();
    const before = new Set((await agentFsConfigIds(ctx)).keys());
    let up = false;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (!up) return new Response("starting", { status: 503 });
        const path = new URL(request.url).pathname;
        const post = request.method === "POST";
        if (path === "/auth/register") return Response.json({ apiKey: `af_race_${ctx.nonce}` });
        if (path === "/auth/me") return Response.json({ id: "svc" });
        if (path === "/orgs") return Response.json(post ? { id: "org-race" } : { orgs: [] });
        if (path === "/orgs/org-race/drives")
          return Response.json(post ? { id: "drive-race" } : { drives: [] });
        return Response.json({ error: "NOT_FOUND" }, { status: 404 });
      },
    });
    const apiUrl = `http://127.0.0.1:${upstream.port}`;
    cleanup.add("stop fake agent-fs", () => upstream.stop(true));
    cleanup.add("drop provisioned config and restart without agent-fs", async () => {
      for (const [id, key] of await agentFsConfigIds(ctx)) {
        if (before.has(id)) continue;
        expectStatus(await ctx.api("DELETE", `/api/config/${id}`), [200], `remove ${key}`);
      }
      await ctx.restartSut();
      expect((await providerId(ctx)) === "local-fs", "The API did not return to local-fs");
    });

    await cleanup.around(async () => {
      // --- boot with the deployment's AGENT_FS_API_URL while agent-fs still answers 503
      await ctx.restartSut({ env: { AGENT_FS_API_URL: apiUrl } });
      const created = await ctx.api("POST", "/api/tasks", {
        body: { task: `agent-fs boot race ${ctx.nonce}`, source: "api" },
      });
      expectStatus(created, [201], "create a task for attachments");
      const taskId = asString(asRecord(created.json).id, "task id");
      cleanup.add("cancel task", async () => {
        await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} });
      });

      const upload = await ctx.api("POST", `/api/fs/tasks/${taskId}/files?name=early.txt`, {
        rawBody: new Blob([`early ${ctx.nonce}`], { type: "text/plain" }),
      });
      expectStatus(upload, [503], "refuse an upload before agent-fs is provisioned");
      const files = await ctx.api("GET", `/api/fs/tasks/${taskId}/files`);
      expectStatus(files, [200], "list task files");
      expect(
        asRecords(files.json, "attachments").length === 0,
        `A refused upload left a row: ${files.text}`,
      );
      expect((await providerId(ctx)) === "local-fs", "agent-fs is down, local-fs stays selected");

      // --- agent-fs comes up: a later fs request provisions it, no restart
      up = true;
      const healed = await pollUntil(async () => (await providerId(ctx)) === "agent-fs", 20_000, 500);
      expect(healed, "The API never switched to agent-fs after agent-fs came up");

      // --- half-hydrated env: a key but no org or drive, agent-fs down again
      up = false;
      for (const [id, key] of await agentFsConfigIds(ctx)) {
        if (before.has(id)) continue;
        expectStatus(await ctx.api("DELETE", `/api/config/${id}`), [200], `remove ${key}`);
      }
      await ctx.restartSut({
        env: { AGENT_FS_API_URL: apiUrl, API_AGENT_FS_API_KEY: `af_partial_${ctx.nonce}` },
      });
      expect((await providerId(ctx)) === "local-fs", "A half-hydrated env did not fall back");
    });
  },
};
