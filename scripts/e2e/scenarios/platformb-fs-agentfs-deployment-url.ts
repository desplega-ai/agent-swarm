import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { putConfig, reloadConfig } from "./platform-helpers";
import { Cleanup } from "./platformb-helpers";

/** A stand-in agent-fs that records every request the API sends it. */
function startAgentFs(nonce: string) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const post = request.method === "POST";
      requests.push(`${request.method} ${path}`);
      if (path === "/auth/register") return Response.json({ apiKey: `af_url_${nonce}` });
      if (path === "/auth/me") return Response.json({ userId: "svc" });
      if (path === "/orgs") return Response.json(post ? { id: "org-url" } : { orgs: [] });
      if (path === "/orgs/org-url/drives")
        return Response.json(post ? { id: "drive-url" } : { drives: [] });
      if (request.method === "PUT" && path.endsWith("/raw")) {
        await request.arrayBuffer();
        return Response.json({ version: 1, contentHash: `hash-${crypto.randomUUID()}` });
      }
      return Response.json({ error: "NOT_FOUND" }, { status: 404 });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    requests,
    uploads: () => requests.filter((entry) => entry.startsWith("PUT ")).length,
    stop: () => server.stop(true),
  };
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
 * The agent-fs server that the deployment env names stays in use when a global config row
 * names another one, after a reload and after a restart. Without a deployment value, the
 * stored row selects the server.
 */
export const platformbFsAgentFsDeploymentUrl: Scenario = {
  name: "platformb-fs-agentfs-deployment-url",
  order: 683.7,
  async run(ctx) {
    const cleanup = new Cleanup();
    const before = new Set((await agentFsConfigIds(ctx)).keys());
    const deployed = startAgentFs(ctx.nonce);
    const stored = startAgentFs(ctx.nonce);
    cleanup.add("stop agent-fs stubs", () => {
      deployed.stop();
      stored.stop();
    });
    cleanup.add("drop agent-fs config and restart without agent-fs", async () => {
      for (const [id, key] of await agentFsConfigIds(ctx)) {
        if (before.has(id)) continue;
        expectStatus(await ctx.api("DELETE", `/api/config/${id}`), [200], `remove ${key}`);
      }
      await ctx.restartSut();
    });

    await cleanup.around(async () => {
      const env = { AGENT_FS_API_URL: deployed.origin };
      await ctx.restartSut({ env });
      const created = await ctx.api("POST", "/api/tasks", {
        body: { task: `agent-fs deployment URL ${ctx.nonce}`, source: "api" },
      });
      expectStatus(created, [201], "create a task for attachments");
      const taskId = asString(asRecord(created.json).id, "task id");
      cleanup.add("cancel task", async () => {
        await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} });
      });
      const upload = async (name: string) => {
        const response = await ctx.api("POST", `/api/fs/tasks/${taskId}/files?name=${name}.txt`, {
          rawBody: new Blob([`${name} ${ctx.nonce}`], { type: "text/plain" }),
        });
        expectStatus(response, [201], `upload ${name}`);
      };

      // --- no stored row: the deployment's server takes the upload
      await upload("deployed");
      expect(deployed.uploads() === 1, `deployment uploads: ${deployed.requests.join(", ")}`);

      // --- a stored row names another server: neither a reload nor a restart uses it
      await putConfig(ctx, { key: "AGENT_FS_API_URL", value: stored.origin });
      const updated = (await reloadConfig(ctx)).keysUpdated;
      expect(
        Array.isArray(updated) && !updated.includes("AGENT_FS_API_URL"),
        `the reload applied the stored row: ${JSON.stringify(updated)}`,
      );
      await upload("after-reload");
      await ctx.restartSut({ env });
      await upload("after-restart");
      expect(deployed.uploads() === 3, `deployment uploads: ${deployed.requests.join(", ")}`);
      expect(
        stored.requests.length === 0,
        `the stored server got requests: ${stored.requests.join(", ")}`,
      );

      // --- no deployment value: the stored row selects the server
      await ctx.restartSut();
      await upload("stored");
      expect(stored.uploads() === 1, `stored server uploads: ${stored.requests.join(", ")}`);
      expect(deployed.uploads() === 3, "the deployment's server got the last upload");
    });
  },
};
