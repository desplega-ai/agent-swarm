import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  callTool,
  ensureLead,
  expectToolError,
  expectToolOk,
  registerAgent,
} from "./knowledge-helpers";
import { expectRunOk, runScript } from "./script-helpers";

/**
 * `pre.memory.write` through real inline extensions. A veto probe blocks marked
 * stores, edits, moves and deletes over MCP, HTTP and the script SDK, and lead
 * `inject-learning`: nothing is written and no `post.memory.changed` fires. A
 * throwing probe runs first and fails open. A write the veto probe makes from its
 * own handler is not judged by it, so the hook cannot recurse. Every probe acts
 * only on this run's marker, so other scenarios' memories pass untouched.
 */

const VETO = "e2e-memory-veto";
const THROWER = "e2e-memory-thrower";

/** Blocks marked content or keys, deletes of a marked name; writes a nested memory on `-recurse`. */
const vetoHooks = (mark: string) => `
import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.memory.write", async (event, ctx) => {
    if (event.operation === "delete") {
      if ((event.target.name ?? "").includes("${mark}-keep")) return block("kept by policy");
      return;
    }
    const text = (event.content ?? "") + " " + (event.newKey ?? "");
    if (text.includes("${mark}-recurse")) {
      // Its own write carries the block marker: only the skip lets it through.
      await ctx.swarm.memory_store({
        content: "${mark}-block nested write",
        name: "nested write",
        scope: "agent",
      });
      return;
    }
    if (text.includes("${mark}-block")) {
      return block(\`policy (\${event.operation} via \${event.writer.origin})\`);
    }
  });
  api.on("post.memory.changed", async (event, ctx) => {
    if (event.action === "purged" || !event.actorAgentId) return;
    await ctx.state.incr(\`post-\${event.actorAgentId}\`);
  });
};

export default extension;
`;

const throwerHooks = (mark: string) => `
import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.memory.write", (event) => {
    if ((event.content ?? "").includes("${mark}-throw")) throw new Error("probe failure");
  });
};

export default extension;
`;

async function installProbe(
  ctx: ScenarioContext,
  name: string,
  hooks: string,
): Promise<{ id: string; agentId: string }> {
  const install = () =>
    ctx.api("POST", "/api/extensions/install", {
      body: {
        manifest: {
          name,
          description: "e2e pre.memory.write probe",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": hooks },
      },
    });
  // The config write reloads the API's env on a short debounce: retry the install until it lands.
  let installed = await install();
  const deadline = Date.now() + 15_000;
  while (installed.status === 400 && Date.now() < deadline) {
    await Bun.sleep(500);
    installed = await install();
  }
  expectStatus(installed, [200], `install ${name}`);
  const id = asString(asRecord(asRecord(installed.json).extension).id, `${name} id`);
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], `enable ${name}`);
  const row = ctx.db.get<{ agentId: string | null }>(
    sql`SELECT "agentId" FROM extensions WHERE id = ${id}`,
  );
  return { id, agentId: asString(row?.agentId, `${name} agent id`) };
}

export const memoryWriteVeto: Scenario = {
  name: "memory-write-veto",
  order: 511,
  async run(ctx) {
    const mark = `veto${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const extensionIds: string[] = [];
    let configId: string | undefined;

    const memoryCount = (pattern: string) =>
      ctx.db.get<{ n: number }>(
        sql`SELECT count(*) AS n FROM agent_memory WHERE content LIKE ${`%${pattern}%`}`,
      )?.n ?? 0;
    const memoryRow = (id: string) =>
      ctx.db.get<{ content: string; version: number; key: string | null }>(
        sql`SELECT content, version, key FROM agent_memory WHERE id = ${id}`,
      );

    try {
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configId = String(asRecord(flag.json).id ?? "");
      const veto = await installProbe(ctx, VETO, vetoHooks(mark));
      extensionIds.push(veto.id);
      const thrower = await installProbe(ctx, THROWER, throwerHooks(mark));
      extensionIds.push(thrower.id);

      const writer = await registerAgent(ctx, "veto-writer");
      const session = await ctx.connectMcp(writer);
      const blocked = (operation: string) =>
        `Extension "${VETO}" blocked this memory ${operation}: policy`;
      const store = async (content: string, extra: Record<string, unknown> = {}) =>
        callTool(session, "memory-store", { content, scope: "agent", ...extra });
      const storedId = (outcome: Awaited<ReturnType<typeof store>>, label: string) =>
        String((expectToolOk(outcome, label).data.memoryIds as unknown[])[0]);

      // --- Allow: an unmarked store goes through.
      const allowedId = storedId(await store(`allowed memory ${mark}`), "unmarked store");

      // --- Store: blocked over MCP, nothing written.
      expectToolError(await store(`blocked store ${mark}-block`), "marked store", blocked("store"));
      expect(memoryCount(`blocked store ${mark}-block`) === 0, "a vetoed store wrote a row");

      // --- Edit: the hook judges the text after an exact edit; the row keeps its version.
      expectToolError(
        await callTool(session, "memory-edit", {
          memoryId: allowedId,
          mode: "exact",
          oldString: "allowed memory",
          newString: `${mark}-block`,
          intent: "e2e veto edit",
        }),
        "marked exact edit",
        blocked("edit"),
      );
      expect(memoryRow(allowedId)?.version === 1, "a vetoed edit bumped the version");
      expectToolOk(
        await callTool(session, "memory-edit", {
          memoryId: allowedId,
          content: `edited memory ${mark}`,
          intent: "e2e allowed edit",
        }),
        "unmarked edit",
      );
      expect(memoryRow(allowedId)?.version === 2, "the allowed edit did not land");

      // --- Move: blocked on the destination key, the key stays.
      const keyBefore = memoryRow(allowedId)?.key;
      expectToolError(
        await callTool(session, "memory-edit", {
          memoryId: allowedId,
          newKey: `/e2e-veto/${mark}-block`,
          intent: "e2e veto move",
        }),
        "marked move",
        blocked("move"),
      );
      expect(memoryRow(allowedId)?.key === keyBefore, "a vetoed move changed the key");

      // --- Delete: blocked over MCP and HTTP (409), the row stays; an unmarked delete goes through.
      const keptId = storedId(
        await store(`kept memory ${mark}`, { name: `${mark}-keep` }),
        "store of a kept memory",
      );
      expectToolError(
        await callTool(session, "memory-delete", { memoryId: keptId }),
        "MCP delete of a kept memory",
        `Extension "${VETO}" blocked this memory delete: kept by policy`,
      );
      const refused = await ctx.api("DELETE", `/api/memory/${keptId}`, { agentId: writer });
      expectStatus(refused, [409], "HTTP delete of a kept memory");
      const refusal = asRecord(refused.json);
      expect(
        String(refusal.error).includes(`blocked this memory delete: kept by policy`) &&
          asRecord(refusal.blockedBy).id === veto.id &&
          asRecord(refusal.blockedBy).name === VETO,
        `409 names the extension and reason: ${JSON.stringify(refusal)}`,
      );
      expect(memoryRow(keptId) !== null, "a vetoed delete removed the row");
      expectToolOk(
        await callTool(session, "memory-delete", { memoryId: allowedId }),
        "unmarked delete",
      );
      expect(memoryRow(allowedId) === null, "the allowed delete did not land");

      // --- Handler failure: a throw fails open, and the next handler still runs and can block.
      storedId(await store(`thrown store ${mark}-throw`), "store past a throwing handler");
      expectToolError(
        await store(`thrown and blocked ${mark}-throw ${mark}-block`),
        "throw then block",
        blocked("store"),
      );

      // --- Recursion: the probe's own nested write skips the probe, so it lands despite its marker.
      storedId(
        await store(`recursing store ${mark}-recurse`),
        "store that triggers a nested write",
      );
      const nested = ctx.db.get<{ agentId: string }>(
        sql`SELECT "agentId" FROM agent_memory WHERE content = ${`${mark}-block nested write`}`,
      );
      expect(nested?.agentId === veto.agentId, "the probe's own nested write was not stored");

      // --- inject-learning: the lead's swarm write is judged too.
      const lead = await ensureLead(ctx);
      const leadSession = await ctx.connectMcp(lead);
      try {
        expectToolError(
          await callTool(leadSession, "inject-learning", {
            agentId: writer,
            learning: `injected ${mark}-block`,
            category: "best-practice",
          }),
          "marked inject-learning",
          blocked("store"),
        );
      } finally {
        await leadSession.close();
      }
      expect(memoryCount(`injected ${mark}-block`) === 0, "a vetoed injection wrote a row");

      // --- Script SDK: memory_store (MCP bridge) and memory_delete (HTTP route) are refused.
      const run = await runScript(ctx, writer, {
        source: `export default async function (args: { mark: string; keptId: string }, ctx: any) {
  const attempt = async (fn: () => Promise<unknown>) => {
    try { return JSON.stringify(await fn()); } catch (error) { return String(error); }
  };
  return {
    store: await attempt(() => ctx.swarm.memory_store({ content: "script " + args.mark + "-block", scope: "agent" })),
    del: await attempt(() => ctx.swarm.memory_delete({ id: args.keptId })),
  };
}`,
        args: { mark, keptId },
        intent: `e2e memory veto via script sdk ${ctx.nonce}`,
      });
      expectRunOk(run, "script sdk veto run");
      const scripted = asRecord(run.result);
      expect(
        String(scripted.store).includes("blocked this memory store: policy (store via script-sdk)"),
        `script memory_store was not vetoed: ${String(scripted.store).slice(0, 300)}`,
      );
      expect(
        String(scripted.del).includes("kept by policy"),
        `script memory_delete was not vetoed: ${String(scripted.del).slice(0, 300)}`,
      );
      expect(memoryCount(`script ${mark}-block`) === 0, "a vetoed script store wrote a row");
      expect(memoryRow(keptId) !== null, "a vetoed script delete removed the row");

      // --- No post event for a veto: exactly the writer's 6 committed writes were announced.
      const postCount = () =>
        Number(
          ctx.db.get<{ value: string }>(
            sql`SELECT value FROM kv_entries WHERE namespace = ${`task:agent:${veto.agentId}`} AND key = ${`ext:${VETO}:post-${writer}`}`,
          )?.value ?? 0,
        );
      const reached = await pollUntil(() => postCount() >= 6, 10_000, 100);
      expect(reached, `post.memory.changed count never reached 6: ${postCount()}`);
      await Bun.sleep(1_000);
      expect(postCount() === 6, `expected 6 post events for the writer, got ${postCount()}`);

      // --- The run logs: one block row per veto, ids only for agent scope; two thrower errors.
      const runs = async (id: string) => {
        const response = await ctx.api("GET", `/api/extensions/${id}/runs?limit=200`);
        expectStatus(response, [200], "read probe runs");
        return asRecords(response.json, "runs").filter((row) => row.event === "pre.memory.write");
      };
      const blocks = (await runs(veto.id))
        .filter((row) => row.action === "block")
        .map((row) => String(row.subject))
        .sort();
      const expected = [
        "memory store agent: new",
        "memory store agent: new",
        "memory store agent: new",
        `memory edit agent: ${allowedId}`,
        `memory move agent: ${allowedId}`,
        `memory delete agent: ${keptId}`,
        `memory delete agent: ${keptId}`,
        `memory delete agent: ${keptId}`,
        "memory store swarm: new",
      ].sort();
      expect(
        JSON.stringify(blocks) === JSON.stringify(expected),
        `veto blocks: expected ${JSON.stringify(expected)}, got ${JSON.stringify(blocks)}`,
      );
      const errors = (await runs(thrower.id)).filter((row) => row.action === "error");
      expect(errors.length === 2, `expected 2 thrower errors, got ${errors.length}`);

      // --- Control: with the probes gone, a marked store goes through again.
      for (const id of extensionIds.splice(0)) {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      }
      storedId(await store(`after uninstall ${mark}-block`), "marked store without the probe");
      await session.close();
    } finally {
      for (const id of extensionIds) {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      }
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
    }
  },
};
