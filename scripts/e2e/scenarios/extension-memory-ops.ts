import { createHash } from "node:crypto";
import { editDbFixture, sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  adminToken,
  grantActiveVersion,
  installInline,
  legacyExtensionsFixture,
} from "./extension-helpers";
import {
  callTool,
  createPinnedTask,
  ensureLead,
  expectToolError,
  expectToolOk,
  registerAgent,
} from "./knowledge-helpers";
import { expectRunOk, runScript } from "./script-helpers";

/**
 * Memory tools (`memory-store`, `memory-edit`, `memory-delete`, `memory-search`, `memory-get`,
 * and `memory-read-swarm`) for a principal-mode extension, on an isolated API and database with
 * the e2e stub embedding server.
 *
 * Proves:
 * - Without grants, every memory tool is refused (403); `memory_rate` is not grantable (400).
 * - The install scan detects own memory ops, `memory-read-swarm` (for `scope: "swarm"`), and
 *   marks `memory_rate` unsupported.
 * - With own-memory grants only, the extension stores, searches, reads, edits, moves, and deletes
 *   only its own `scope: "agent"` memories (`agent_memory.agentId = "extension:<id>"`, version
 *   rows and events record `"extension:<id>@<version>"`). It cannot write `scope: "swarm"`,
 *   `/longterm`, `/learnings`, or a foreign `taskId`, cannot search/read/edit/delete another
 *   extension's memory, an agent's private memory, or a shared swarm memory, and does not resolve
 *   wikilinks to swarm memories. Its writes skip its own `post.memory.changed` handler and stay
 *   invisible to agent prompt recall. Upgrading to v2 preserves access to v1 memories.
 * - With `memory-read-swarm` alone, the extension searches and reads shared `scope: "swarm"`
 *   memories without bumping `accessCount`, redacts private linked targets, and cannot read its
 *   own private memories, another extension's memories, or an agent's private memories.
 * - With combined own + `memory-read-swarm` grants, `scope: "all"` returns own + swarm memories
 *   and still excludes another extension's and any agent's private memories.
 * - A forced `memory_rate` row in `extension_permissions` still cannot open `memory_rate`.
 */

const OWN_MEMORY_GRANTS = [
  "memory-store",
  "memory-edit",
  "memory-delete",
  "memory-search",
  "memory-get",
];

function memoryHooks(mark: string, versionTag = "v1"): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Answer = { success?: boolean; status?: number; message?: string; data?: Record<string, any> };

function summary(result: unknown) {
  const answer = (result ?? {}) as Answer;
  const data = answer.data ?? {};
  return {
    success: answer.success,
    status: answer.status,
    message: answer.message ?? data.message ?? data.error,
    code: data.code,
    memoryIds: data.memoryIds,
    memory: data.memory
      ? {
          id: data.memory.id,
          agentId: data.memory.agentId,
          scope: data.memory.scope,
          key: data.memory.key,
          name: data.memory.name,
          content: data.memory.content,
          version: data.memory.version,
        }
      : undefined,
    links: Array.isArray(data.links)
      ? data.links.map((l: Record<string, unknown>) => ({
          linkType: l.linkType,
          targetKind: l.targetKind,
          targetId: l.targetId,
          resolved: l.resolved,
          target: l.target,
        }))
      : undefined,
    backlinks: Array.isArray(data.backlinks)
      ? data.backlinks.map((b: Record<string, unknown>) => ({ from: b.from }))
      : undefined,
    resultIds: Array.isArray(data.results)
      ? data.results.map((r: { id: string }) => r.id)
      : undefined,
    version: data.version,
    changed: data.changed,
  };
}

// ${versionTag}
const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-")) return;
    const raw = args.key.slice(${mark.length + 1});
    const slash = raw.indexOf("/");
    const op = slash === -1 ? raw : raw.slice(0, slash);
    const encoded = slash === -1 ? "" : raw.slice(slash + 1).replace(/-/g, "+").replace(/_/g, "/");
    const padded = encoded + "=".repeat((4 - (encoded.length % 4)) % 4);
    const payload = encoded ? JSON.parse(atob(padded)) : {};
    if (typeof payload.repeatChar === "string" && typeof payload.repeatCount === "number") {
      const field = typeof payload.repeatField === "string" ? payload.repeatField : "content";
      payload[field] = payload.repeatChar.repeat(payload.repeatCount);
      delete payload.repeatChar;
      delete payload.repeatCount;
      delete payload.repeatField;
    }
    let result: unknown;
    try {
      if (op === "store") {
        result = await ctx.swarm.memory_store(payload);
      } else if (op === "search") {
        result = await ctx.swarm.memory_search(payload);
      } else if (op === "search-swarm") {
        result = await ctx.swarm.memory_search({ query: payload.query, scope: "swarm" });
      } else if (op === "get") {
        result = await ctx.swarm.memory_get(payload);
      } else if (op === "edit") {
        result = await ctx.swarm.memory_edit(payload);
      } else if (op === "delete") {
        result = await ctx.swarm.memory_delete(payload);
      } else if (op === "rate") {
        result = await ctx.swarm.memory_rate(payload);
      } else if (op === "heard") {
        const value = await ctx.state.get("heard:" + String(payload.id));
        return block(JSON.stringify({ heard: value ?? null }));
      } else {
        return;
      }
    } catch (error) {
      return block(
        JSON.stringify({ threw: error instanceof Error ? error.message : String(error) }),
      );
    }
    return block(JSON.stringify(summary(result)));
  });

  api.on("post.memory.changed", async (event, ctx) => {
    if (event.action === "purged") return;
    await ctx.state.set("heard:" + event.memory.id, event.action);
  });
};

export default extension;
`;
}

function rateHooks(mark: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Answer = { success?: boolean; status?: number; message?: string; data?: Record<string, any> };

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-burst/")) return;
    const encoded = args.key.slice(${mark.length + 7}).replace(/-/g, "+").replace(/_/g, "/");
    const padded = encoded + "=".repeat((4 - (encoded.length % 4)) % 4);
    const payload = encoded ? JSON.parse(atob(padded)) : {};
    let okCount = 0;
    let earlyFailure: unknown = null;
    for (let batch = 0; batch < 6 && !earlyFailure; batch++) {
      const results = (await Promise.all(
        Array.from({ length: 10 }, (_, j) => {
          const i = batch * 10 + j + 1;
          return ctx.swarm.memory_store({
            name: "rate-${mark}-" + i,
            content: "rate budget item " + i,
          });
        }),
      )) as Answer[];
      for (const r of results) {
        if (r?.success === true) okCount++;
        else if (!earlyFailure) earlyFailure = { status: r?.status, message: r?.message ?? r?.data?.error };
      }
    }
    const call61 = (await ctx.swarm.memory_store({
      name: "rate-${mark}-61",
      content: "rate budget item 61",
    })) as Answer;
    const taskRes = (await ctx.swarm.task_send({
      task: "separate budget check ${mark}",
      allowDuplicate: true,
    })) as Answer;
    return block(
      JSON.stringify({
        okCount,
        earlyFailure,
        call61: {
          success: call61?.success,
          status: call61?.status,
          message: call61?.message ?? call61?.data?.message ?? call61?.data?.error,
        },
        taskSend: {
          success: taskRes?.success,
          status: taskRes?.status,
          message: taskRes?.message ?? taskRes?.data?.message ?? taskRes?.data?.error,
        },
      }),
    );
  });
};

export default extension;
`;
}

type Report = {
  success?: unknown;
  status?: unknown;
  message?: unknown;
  code?: unknown;
  threw?: unknown;
  memoryIds?: string[];
  memory?: {
    id: string;
    agentId: string | null;
    scope: string;
    key: string | null;
    name: string;
    content: string;
    version: number;
  };
  links?: Array<{
    linkType: string;
    targetKind: string;
    targetId: string;
    resolved: boolean;
    target?: { id: string; name: string; scope: string };
  }>;
  backlinks?: Array<{ from: { id: string; name: string; scope: string } }>;
  resultIds?: string[];
  version?: number;
  changed?: boolean;
  heard?: string | null;
};

async function waitForEmbedding(ctx: ScenarioContext, memoryId: string): Promise<void> {
  const ready = await pollUntil(
    () =>
      ctx.db.get<{ n: number }>(
        sql`SELECT count(*) AS n FROM agent_memory WHERE id = ${memoryId} AND "embeddingModel" IS NOT NULL`,
      )?.n === 1,
    15_000,
    200,
  );
  expect(ready, `memory ${memoryId} never received an embedding`);
}

export const extensionMemoryOps: Scenario = {
  name: "extension-memory-ops",
  order: 170.73,
  async run(outer) {
    const mark = `emem${outer.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const extAName = `e2e-mem-a-${mark}`;
    const extBName = `e2e-mem-b-${mark}`;
    const forcedId = `forced-mem-${mark}`;
    const forcedToken = `aseext_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
    const seeded = await legacyExtensionsFixture(`extension-memory-ops-seed-${mark}`, [
      {
        id: forcedId,
        name: `e2e-mem-forced-${mark}`,
        manifest: {
          name: `e2e-mem-forced-${mark}`,
          description: "Forced memory_rate grant check",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: {
          "hooks.ts":
            'import type { SwarmExtension } from "swarm-extension";\nconst e: SwarmExtension = () => {};\nexport default e;\n',
        },
        enabled: true,
      },
    ]);
    const now = new Date().toISOString();
    const base = editDbFixture(seeded, `extension-memory-ops-${mark}`, (db) => {
      db.run(`UPDATE extensions SET identityMode = 'principal' WHERE id = ?`, [forcedId]);
      db.run(`UPDATE extension_versions SET identityMode = 'principal' WHERE extensionId = ?`, [
        forcedId,
      ]);
      const contentHash = db.get<{ contentHash: string }>(
        "SELECT contentHash FROM extension_versions WHERE extensionId = ? AND version = 1",
        [forcedId],
      )?.contentHash;
      if (!contentHash) throw new Error("forced memory fixture: version 1 missing");
      db.run(
        `INSERT INTO extension_permissions (extensionId, version, operation, contentHash, createdAt)
         VALUES (?, 1, 'memory_rate', ?, ?)`,
        [forcedId, contentHash, now],
      );
      db.run(
        `INSERT INTO extension_run_credentials (id, tokenHash, extensionId, version, contentHash, expiresAt, createdAt)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
        [
          `${forcedId}-credential`,
          createHash("sha256").update(forcedToken).digest("hex"),
          forcedId,
          contentHash,
          new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          now,
        ],
      );
    }).fixture;
    const sut = await outer.startFixtureSut(base, {
      ...outer.llm.env,
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
      EXTENSION_HANDLER_TIMEOUT_MS: "30000",
    });
    const ctx: ScenarioContext = {
      ...outer,
      api: sut.api,
      db: sut.db,
      connectMcp: sut.connectMcp,
      baseUrl: sut.baseUrl,
    };

    let workerSession: Awaited<ReturnType<ScenarioContext["connectMcp"]>> | undefined;
    let leadSession: Awaited<ReturnType<ScenarioContext["connectMcp"]>> | undefined;
    try {
      const admin = await adminToken(ctx.api, `e2e-mem-admin-${mark}`);
      const workerId = await registerAgent(ctx, `emem-worker-${mark}`);
      const leadId = await ensureLead(ctx);
      const session = await ctx.connectMcp(workerId);
      workerSession = session;
      leadSession = await ctx.connectMcp(leadId);
      const workerTaskId = await createPinnedTask(ctx, workerId, `emem foreign task ${mark}`);

      // Trigger hook via kv-get on workerSession and parse JSON from block reason.
      const invoke = async (
        prefix: string,
        op: string,
        payload: Record<string, unknown>,
      ): Promise<Report> => {
        const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
        const outcome = expectToolError(
          await callTool(session, "kv-get", {
            key: `${prefix}-${op}/${encoded}`,
          }),
          `${prefix} ${op}`,
        );
        return JSON.parse(outcome.message) as Report;
      };

      // ----------------------------------------------------------- Seed agent & swarm memories
      const privateName = `Private agent ${mark}`;
      const privateStored = expectToolOk(
        await callTool(session, "memory-store", {
          name: privateName,
          content: `Worker private note ${mark}: narwhal${mark} eats figs.`,
          scope: "agent",
        }),
        "store worker private memory",
      );
      const agentPrivateId = String((privateStored.data.memoryIds as string[])[0]);
      await waitForEmbedding(ctx, agentPrivateId);

      const swarmTargetName = `Swarm target ${mark}`;
      const swarmTargetStored = expectToolOk(
        await callTool(session, "memory-store", {
          name: swarmTargetName,
          content: `Shared swarm target ${mark}: pangolin${mark} climbs trees.`,
          scope: "swarm",
        }),
        "store swarm target memory",
      );
      const swarmTargetId = String((swarmTargetStored.data.memoryIds as string[])[0]);
      await waitForEmbedding(ctx, swarmTargetId);

      const swarmLinkedStored = expectToolOk(
        await callTool(session, "memory-store", {
          name: `Swarm linked ${mark}`,
          content: `Shared swarm linked ${mark}: see [[${swarmTargetName}]] and [[${privateName}]].`,
          scope: "swarm",
        }),
        "store swarm linked memory",
      );
      const swarmLinkedId = String((swarmLinkedStored.data.memoryIds as string[])[0]);
      await waitForEmbedding(ctx, swarmLinkedId);

      // ----------------------------------------------------------- Install extensions A and B
      const markB = `${mark}b`;
      const installedB = await installInline(ctx.api, {
        manifest: {
          name: extBName,
          description: "Other extension",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": memoryHooks(markB) },
      });
      const extBId = asString(asRecord(installedB.extension).id, "extB id");
      await grantActiveVersion(ctx.api, admin, extBId, ["memory-store", "memory-get"]);
      expectStatus(await ctx.api("POST", `/api/extensions/${extBId}/enable`), [200], "enable extB");
      const bStored = await invoke(markB, "store", {
        name: `ExtB note ${mark}`,
        content: `Extension B private ${mark}: capybara${mark} swims daily.`,
      });
      expect(bStored.success === true, `extB store failed: ${JSON.stringify(bStored)}`);
      const extBMemId = asString(bStored.memoryIds?.[0], "extB memory id");
      await waitForEmbedding(ctx, extBMemId);

      const installedA = await installInline(ctx.api, {
        manifest: {
          name: extAName,
          description: "Memory ops e2e",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": memoryHooks(mark, "v1") },
      });
      const extAId = asString(asRecord(installedA.extension).id, "extA id");
      const opsScan = asRecord(installedA.runtimeOperations);
      expect(
        JSON.stringify(opsScan.used) ===
          JSON.stringify([
            "memory-delete",
            "memory-edit",
            "memory-get",
            "memory-read-swarm",
            "memory-search",
            "memory-store",
          ]),
        `install scan used: ${JSON.stringify(opsScan)}`,
      );
      expect(
        JSON.stringify(opsScan.unsupported) === JSON.stringify(["memory_rate"]),
        `install scan unsupported: ${JSON.stringify(opsScan)}`,
      );

      // Grant API refuses memory_rate with 400.
      const grantsA = asRecord(
        (await ctx.api("GET", `/api/extensions/${extAId}/runtime-grants`)).json,
      );
      expectStatus(
        await ctx.api("PUT", `/api/extensions/${extAId}/runtime-grants`, {
          apiKey: admin.token,
          body: {
            version: grantsA.activeVersion,
            contentHash: grantsA.activeContentHash,
            operations: ["memory_rate"],
          },
        }),
        [400],
        "grant memory_rate must be refused",
      );

      expectStatus(await ctx.api("POST", `/api/extensions/${extAId}/enable`), [200], "enable extA");

      // ----------------------------------------------------------- 1. No grant: every op refused
      for (const [op, payload] of [
        ["store", { content: "blocked", name: "blocked" }],
        ["search", { query: "blocked" }],
        ["get", { id: swarmTargetId }],
        ["edit", { memoryId: swarmTargetId, content: "x", intent: "test" }],
        ["delete", { id: swarmTargetId }],
        ["rate", { id: swarmTargetId, useful: true }],
      ] as const) {
        const res = await invoke(mark, op, payload);
        expect(
          res.success === false && res.status === 403,
          `no-grant ${op} was not 403: ${JSON.stringify(res)}`,
        );
        if (op !== "rate") {
          expect(
            String(res.message).includes("/runtime-grants"),
            `no-grant ${op} missing grant hint: ${JSON.stringify(res)}`,
          );
        }
      }

      // ----------------------------------------------------------- 2. Own-memory grants only
      await grantActiveVersion(ctx.api, admin, extAId, OWN_MEMORY_GRANTS);

      // Store own memory (contains a wikilink to swarmTargetName to test link isolation).
      const stored1 = await invoke(mark, "store", {
        name: `ExtA fact ${mark}`,
        content: `Extension A fact ${mark}: axolotl${mark} regenerates; see [[${swarmTargetName}]].`,
        intent: "store own memory",
      });
      expect(stored1.success === true, `extA store1 failed: ${JSON.stringify(stored1)}`);
      const extAMem1 = asString(stored1.memoryIds?.[0], "extAMem1 id");
      await waitForEmbedding(ctx, extAMem1);

      const mem1Row = ctx.db.get<{ agentId: string; scope: string; source: string }>(
        sql`SELECT "agentId", scope, source FROM agent_memory WHERE id = ${extAMem1}`,
      );
      expect(
        mem1Row?.agentId === `extension:${extAId}` &&
          mem1Row.scope === "agent" &&
          mem1Row.source === "manual",
        `extAMem1 DB row: ${JSON.stringify(mem1Row)}`,
      );
      const v1Row = ctx.db.get<{ changedByAgentId: string; operation: string }>(
        sql`SELECT "changedByAgentId", operation FROM agent_memory_version WHERE memory_id = ${extAMem1} AND version = 1`,
      );
      expect(
        v1Row?.changedByAgentId === `extension:${extAId}@1` && v1Row.operation === "create",
        `extAMem1 v1 audit row: ${JSON.stringify(v1Row)}`,
      );

      // Store a keyed memory in a custom namespace.
      const keyedKey = `/notes/ext-${mark}`;
      const storedKeyed = await invoke(mark, "store", {
        name: `ExtA keyed ${mark}`,
        content: `Extension A keyed ${mark}: quetzal${mark} nests high.`,
        key: keyedKey,
      });
      expect(storedKeyed.success === true, `extA keyed store: ${JSON.stringify(storedKeyed)}`);
      const extAKeyed = asString(storedKeyed.memoryIds?.[0], "extAKeyed id");
      await waitForEmbedding(ctx, extAKeyed);

      // Store refusals: swarm scope, /longterm key or name, /learnings key, foreign taskId.
      for (const [label, payload] of [
        ["swarm scope", { name: "bad", content: "bad", scope: "swarm" }],
        ["/longterm key", { name: "bad", content: "bad", key: "/longterm/facts/bad" }],
        ["/learnings key", { name: "bad", content: "bad", key: "/learnings/bad" }],
        ["/longterm name", { name: "/longterm/facts/badname", content: "bad" }],
        ["foreign taskId", { name: "bad", content: "bad", taskId: workerTaskId }],
      ] as const) {
        const res = await invoke(mark, "store", payload);
        expect(
          res.success === false && res.code === "forbidden",
          `store refusal (${label}): ${JSON.stringify(res)}`,
        );
      }

      // 16 KB size cap on memory-store and memory-edit for extension callers; agents unchanged.
      const exactMaxStored = await invoke(mark, "store", {
        name: `ExtA max16k ${mark}`,
        repeatChar: "a",
        repeatCount: 16 * 1024,
      });
      expect(
        exactMaxStored.success === true,
        `16 KB exact store should succeed: ${JSON.stringify(exactMaxStored)}`,
      );
      const overMaxAscii = await invoke(mark, "store", {
        name: `ExtA over16k ${mark}`,
        repeatChar: "a",
        repeatCount: 16 * 1024 + 1,
      });
      expect(
        overMaxAscii.success === false &&
          overMaxAscii.code === "forbidden" &&
          String(overMaxAscii.message).includes("16 KB"),
        `16 KB + 1 store must be refused: ${JSON.stringify(overMaxAscii)}`,
      );
      // Multi-byte UTF-8: 8193 * 2 = 16386 bytes > 16384 even though character count is 8193.
      const overMaxUtf8 = await invoke(mark, "store", {
        name: `ExtA over16k utf8 ${mark}`,
        repeatChar: "é",
        repeatCount: 8193,
      });
      expect(
        overMaxUtf8.success === false && overMaxUtf8.code === "forbidden",
        `multi-byte >16 KB store must be refused: ${JSON.stringify(overMaxUtf8)}`,
      );
      // Agent caller is NOT subject to the 16 KB extension cap.
      expectToolOk(
        await callTool(session, "memory-store", {
          name: `Worker large ${mark}`,
          content: "w".repeat(17 * 1024),
          scope: "agent",
        }),
        "agent >16 KB memory-store must still succeed",
      );

      // Lead MCP memory-search, REST list, REST keys, and dreaming-memtax plan all exclude extension memories.
      for (const scope of ["all", "agent"] as const) {
        const leadSearch = expectToolOk(
          await callTool(leadSession, "memory-search", {
            query: `axolotl${mark}`,
            scope,
            limit: 10,
          }),
          `lead memory-search (${scope})`,
        );
        const leadResultIds = ((leadSearch.data.results as Array<{ id: string }>) ?? []).map(
          (r) => r.id,
        );
        expect(
          !leadResultIds.includes(extAMem1) && !leadResultIds.includes(extBMemId),
          `lead memory-search (${scope}) leaked extension memory: ${JSON.stringify(leadResultIds)}`,
        );
      }
      // Control: Lead still recalls an agent's private memory.
      const leadControl = expectToolOk(
        await callTool(leadSession, "memory-search", {
          query: `narwhal${mark}`,
          scope: "all",
          limit: 10,
        }),
        "lead memory-search control",
      );
      expect(
        ((leadControl.data.results as Array<{ id: string }>) ?? []).some(
          (r) => r.id === agentPrivateId,
        ),
        `lead memory-search control missed agent private memory: ${JSON.stringify(leadControl.data)}`,
      );

      // REST list (plain + semantic) and keys browser exclude extension memories for Lead/operator.
      for (const body of [
        { scope: "all", limit: 100 },
        { query: `axolotl${mark}`, scope: "all", limit: 20 },
      ]) {
        const listed = await ctx.api("POST", "/api/memory/list", { agentId: leadId, body });
        expectStatus(listed, [200], "lead POST /api/memory/list");
        const ids = ((asRecord(listed.json).results as Array<{ id: string }>) ?? []).map(
          (r) => r.id,
        );
        expect(
          !ids.includes(extAMem1) && !ids.includes(extBMemId),
          `POST /api/memory/list leaked extension memory: ${JSON.stringify(ids)}`,
        );
      }
      const listedKeys = await ctx.api("GET", "/api/memory/keys?prefix=/notes/", {
        agentId: leadId,
      });
      expectStatus(listedKeys, [200], "lead GET /api/memory/keys");
      const keyList = ((asRecord(listedKeys.json).keys as Array<{ key: string }>) ?? []).map(
        (k) => k.key,
      );
      expect(
        !keyList.includes(keyedKey),
        `GET /api/memory/keys leaked extension key: ${JSON.stringify(keyList)}`,
      );

      // dreaming-memtax plan with an extension memory in the 24h window never lists it (control: worker swarm memory is listed).
      const memtaxPlan = await runScript(
        ctx,
        leadId,
        { name: "dreaming-memtax", scope: "global", args: { mode: "plan", dryRun: true } },
        "dreaming-memtax plan",
      );
      expectRunOk(memtaxPlan, "dreaming-memtax plan");
      const planResult = asRecord(memtaxPlan.result);
      const planDocIds = ((planResult.batches as Array<{ docs?: Array<{ id: string }> }>) ?? [])
        .flatMap((b) => b.docs ?? [])
        .map((d) => d.id);
      expect(
        planDocIds.includes(swarmTargetId),
        `dreaming-memtax plan control missed swarmTargetId: ${JSON.stringify(planDocIds)}`,
      );
      expect(
        !planDocIds.includes(extAMem1) && !planDocIds.includes(extBMemId),
        `dreaming-memtax plan included extension memory: ${JSON.stringify(planDocIds)}`,
      );

      // Defense in depth: dreaming-memtax-create plan drops extension memories even if supplied in classifyPlan.
      const createPlan = await runScript(
        ctx,
        leadId,
        {
          name: "dreaming-memtax-create",
          scope: "global",
          args: {
            mode: "plan",
            dryRun: true,
            leadAgentId: leadId,
            classifyPlan: {
              batches: [
                {
                  batchId: "b1",
                  docs: [
                    { id: extAMem1, name: `ExtA fact ${mark}`, text: `axolotl${mark}` },
                    { id: extBMemId, name: `ExtB note ${mark}`, text: `capybara${mark}` },
                  ],
                },
              ],
            },
            classify: {
              results: [
                {
                  status: "completed",
                  output: {
                    taskOutput: JSON.stringify({
                      classifications: [
                        {
                          id: extAMem1,
                          path: `/longterm/workstreams/active/ext-${mark}`,
                          action: "keep",
                          reason: "r1",
                        },
                        {
                          id: extBMemId,
                          path: `/longterm/workstreams/active/ext-${mark}`,
                          action: "keep",
                          reason: "r2",
                        },
                      ],
                    }),
                  },
                },
              ],
            },
          },
        },
        "dreaming-memtax-create plan",
      );
      expectRunOk(createPlan, "dreaming-memtax-create plan");
      const createPlanResult = asRecord(createPlan.result);
      expect(
        Array.isArray(createPlanResult.jobs) &&
          createPlanResult.jobs.length === 0 &&
          Array.isArray(createPlanResult.skillRoutes) &&
          createPlanResult.skillRoutes.length === 0,
        `dreaming-memtax-create plan did not drop extension memories: ${JSON.stringify(createPlanResult)}`,
      );

      // Forged extension: owner refused on POST /api/memory/index (operator and lead) and inject-learning.
      const forgedName = `forged-owner-${mark}`;
      for (const [label, agentId] of [
        ["shared api key", undefined],
        ["lead", leadId],
      ] as const) {
        const forged = await ctx.api("POST", "/api/memory/index", {
          ...(agentId ? { agentId } : {}),
          body: {
            agentId: `extension:${extAId}`,
            scope: "agent",
            name: forgedName,
            content: `Forged extension memory ${mark}`,
            source: "manual",
          },
        });
        expectStatus(forged, [403], `forged extension owner on POST /api/memory/index (${label})`);
      }
      expect(
        ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM agent_memory WHERE name = ${forgedName}`,
        )?.n === 0,
        "forged extension memory row was written",
      );
      expectToolError(
        await callTool(leadSession, "inject-learning", {
          agentId: `extension:${extAId}`,
          learning: `forged learning ${mark}`,
          category: "preference",
        }),
        "inject-learning with extension: target must fail",
      );

      // Search with own grant only: omitted scope and scope="agent" return own memories only.
      const searchOwn = await invoke(mark, "search", { query: `axolotl${mark}` });
      expect(
        searchOwn.success === true && (searchOwn.resultIds ?? []).includes(extAMem1),
        `own search missed extAMem1: ${JSON.stringify(searchOwn)}`,
      );
      for (const forbidden of [extBMemId, agentPrivateId, swarmTargetId, swarmLinkedId]) {
        expect(
          !(searchOwn.resultIds ?? []).includes(forbidden),
          `own search leaked ${forbidden}: ${JSON.stringify(searchOwn)}`,
        );
      }
      // Searching for another extension's or agent's or swarm's unique token returns none of them.
      for (const [label, token] of [
        ["extB", `capybara${mark}`],
        ["worker private", `narwhal${mark}`],
        ["swarm", `pangolin${mark}`],
      ] as const) {
        const res = await invoke(mark, "search", { query: token, scope: "agent" });
        expect(res.success === true, `search agent (${label}): ${JSON.stringify(res)}`);
        for (const forbidden of [extBMemId, agentPrivateId, swarmTargetId, swarmLinkedId]) {
          expect(
            !(res.resultIds ?? []).includes(forbidden),
            `search agent (${label}) leaked ${forbidden}`,
          );
        }
      }
      // Explicit scope="swarm" or "all" without memory-read-swarm is refused.
      for (const badScope of ["swarm", "all"] as const) {
        const res = await invoke(mark, "search", { query: `pangolin${mark}`, scope: badScope });
        expect(
          res.success === false && res.code === "forbidden",
          `search scope=${badScope} without swarm grant: ${JSON.stringify(res)}`,
        );
      }

      // memory-get: own succeeds and redacts swarm wikilink; foreign/swarm/unknown all refused identically.
      const gotOwn = await invoke(mark, "get", { id: extAMem1 });
      expect(
        gotOwn.success === true && gotOwn.memory?.id === extAMem1,
        `get own failed: ${JSON.stringify(gotOwn)}`,
      );
      const swarmLinkOnOwn = (gotOwn.links ?? []).find((l) => l.linkType === "wikilink");
      expect(
        swarmLinkOnOwn !== undefined && swarmLinkOnOwn.resolved === false && !swarmLinkOnOwn.target,
        `wikilink leaked swarm target without memory-read-swarm: ${JSON.stringify(gotOwn.links)}`,
      );
      const unknownId = crypto.randomUUID();
      for (const [label, id] of [
        ["extB", extBMemId],
        ["worker private", agentPrivateId],
        ["swarm", swarmTargetId],
        ["unknown", unknownId],
      ] as const) {
        const res = await invoke(mark, "get", { id });
        expect(
          res.success === false && res.code === "forbidden",
          `get (${label}) was not forbidden: ${JSON.stringify(res)}`,
        );
      }

      // memory-edit: edit own by id, edit+move own by key+scope; refuse foreign, swarm, /longterm.
      const edited1 = await invoke(mark, "edit", {
        memoryId: extAMem1,
        mode: "exact",
        oldString: "regenerates",
        newString: "regenerates limbs",
        intent: "refine own memory",
      });
      expect(
        edited1.success === true && edited1.version === 2,
        `edit own by id: ${JSON.stringify(edited1)}`,
      );
      const v2Row = ctx.db.get<{ changedByAgentId: string }>(
        sql`SELECT "changedByAgentId" FROM agent_memory_version WHERE memory_id = ${extAMem1} AND version = 2`,
      );
      expect(
        v2Row?.changedByAgentId === `extension:${extAId}@1`,
        `edit v2 actor: ${JSON.stringify(v2Row)}`,
      );

      const movedKey = `/notes/ext-moved-${mark}`;
      const moved = await invoke(mark, "edit", {
        key: keyedKey,
        scope: "agent",
        newKey: movedKey,
        intent: "move own keyed memory",
      });
      expect(
        moved.success === true && moved.memory?.key === movedKey,
        `move own by key: ${JSON.stringify(moved)}`,
      );

      for (const [label, payload] of [
        [
          "move to /longterm",
          { memoryId: extAMem1, newKey: "/longterm/facts/nope", intent: "bad" },
        ],
        ["move to /learnings", { memoryId: extAMem1, newKey: "/learnings/nope", intent: "bad" }],
        ["edit swarm scope", { key: movedKey, scope: "swarm", content: "x", intent: "bad" }],
        ["edit extB", { memoryId: extBMemId, content: "x", intent: "bad" }],
        ["edit worker private", { memoryId: agentPrivateId, content: "x", intent: "bad" }],
        ["edit swarm by id", { memoryId: swarmTargetId, content: "x", intent: "bad" }],
        [
          "edit replace >16 KB",
          {
            memoryId: extAMem1,
            mode: "replace",
            repeatChar: "x",
            repeatCount: 16 * 1024 + 1,
            intent: "too big",
          },
        ],
        [
          "edit exact resulting content >16 KB",
          {
            memoryId: extAMem1,
            mode: "exact",
            oldString: "limbs",
            repeatField: "newString",
            repeatChar: "y",
            repeatCount: 16 * 1024,
            intent: "exact too big",
          },
        ],
      ] as const) {
        const res = await invoke(mark, "edit", payload);
        expect(
          res.success === false && res.code === "forbidden",
          `edit refusal (${label}): ${JSON.stringify(res)}`,
        );
      }

      // memory-delete: refuse foreign/swarm, delete own keyed memory via { id }.
      for (const [label, id] of [
        ["extB", extBMemId],
        ["worker private", agentPrivateId],
        ["swarm", swarmTargetId],
      ] as const) {
        const res = await invoke(mark, "delete", { id });
        expect(
          res.success === false && res.code === "forbidden",
          `delete refusal (${label}): ${JSON.stringify(res)}`,
        );
      }
      const deleted = await invoke(mark, "delete", { id: extAKeyed });
      expect(deleted.success === true, `delete own failed: ${JSON.stringify(deleted)}`);
      expect(
        ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM agent_memory WHERE id = ${extAKeyed}`,
        )?.n === 0,
        "deleted own memory still exists in DB",
      );

      // Self-skip on post.memory.changed: extA heard worker's new write, never its own.
      const heardSwarm = expectToolOk(
        await callTool(session, "memory-store", {
          name: `Worker heard check ${mark}`,
          content: `Worker heard check ${mark}: platypus${mark}.`,
          scope: "swarm",
        }),
        "store memory to verify post.memory.changed",
      );
      const heardSwarmId = String((heardSwarm.data.memoryIds as string[])[0]);
      const sawWorkerWrite = await pollUntil(
        async () => (await invoke(mark, "heard", { id: heardSwarmId })).heard === "stored",
        5_000,
        200,
      );
      expect(sawWorkerWrite, "extA did not hear worker's memory write");
      expect(
        (await invoke(mark, "heard", { id: extAMem1 })).heard === null,
        "extA heard its own memory store/edit",
      );
      expect(
        (await invoke(mark, "heard", { id: extAKeyed })).heard === null,
        "extA heard its own memory delete",
      );

      // Agent prompt recall (POST /api/memory/search) never returns extension memories.
      for (const [label, agentId] of [
        ["worker", workerId],
        ["lead", leadId],
      ] as const) {
        const recall = await ctx.api("POST", "/api/memory/search", {
          agentId,
          body: { query: `axolotl${mark}`, scope: "all", limit: 10 },
        });
        expectStatus(recall, [200], `prompt recall as ${label}`);
        const ids = ((asRecord(recall.json).results as Array<{ id: string }>) ?? []).map(
          (r) => r.id,
        );
        expect(
          !ids.includes(extAMem1),
          `prompt recall (${label}) leaked extension memory: ${JSON.stringify(ids)}`,
        );
      }

      // ----------------------------------------------------------- 3. Version upgrade keeps own memories
      const installedV2 = await installInline(ctx.api, {
        manifest: {
          name: extAName,
          description: "Memory ops e2e v2",
          version: "2.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": memoryHooks(mark, "v2") },
      });
      const v2Hash = asString(asRecord(installedV2.runtimeOperations).contentHash, "v2 hash");
      expectStatus(
        await ctx.api("PUT", `/api/extensions/${extAId}/runtime-grants`, {
          apiKey: admin.token,
          body: { version: 2, contentHash: v2Hash, operations: OWN_MEMORY_GRANTS },
        }),
        [200],
        "grant v2 own memory ops",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extAId}/activate-version`, {
          body: { version: 2, force: true },
        }),
        [200],
        "activate v2",
      );
      const v2Edit = await invoke(mark, "edit", {
        memoryId: extAMem1,
        mode: "exact",
        oldString: "regenerates limbs",
        newString: "regenerates limbs cleanly",
        intent: "v2 edit of v1 memory",
      });
      expect(
        v2Edit.success === true && v2Edit.version === 3,
        `v2 could not edit v1 memory: ${JSON.stringify(v2Edit)}`,
      );
      const v3Row = ctx.db.get<{ changedByAgentId: string }>(
        sql`SELECT "changedByAgentId" FROM agent_memory_version WHERE memory_id = ${extAMem1} AND version = 3`,
      );
      expect(
        v3Row?.changedByAgentId === `extension:${extAId}@2`,
        `v2 edit actor row: ${JSON.stringify(v3Row)}`,
      );

      // Rollback back to v1 keeps the memories (re-grant v1 since activation clears prior grants), then return to v2.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extAId}/activate-version`, {
          body: { version: 1, force: true },
        }),
        [200],
        "rollback to v1",
      );
      expect(
        ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM agent_memory WHERE id = ${extAMem1}`,
        )?.n === 1,
        "rollback to v1 deleted extension memory row",
      );
      await grantActiveVersion(ctx.api, admin, extAId, ["memory-get"]);
      const v1AfterRollback = await invoke(mark, "get", { id: extAMem1 });
      expect(
        v1AfterRollback.success === true && v1AfterRollback.memory?.id === extAMem1,
        `rollback to v1 could not read extension memory: ${JSON.stringify(v1AfterRollback)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extAId}/activate-version`, {
          body: { version: 2, force: true },
        }),
        [200],
        "re-activate v2",
      );

      // ----------------------------------------------------------- 4. memory-read-swarm ALONE
      await grantActiveVersion(ctx.api, admin, extAId, ["memory-read-swarm"]);

      const swarmSearch = await invoke(mark, "search-swarm", { query: `pangolin${mark}` });
      expect(
        swarmSearch.success === true && (swarmSearch.resultIds ?? []).includes(swarmTargetId),
        `swarm-only search missed swarmTargetId: ${JSON.stringify(swarmSearch)}`,
      );
      for (const forbidden of [extAMem1, extBMemId, agentPrivateId]) {
        expect(
          !(swarmSearch.resultIds ?? []).includes(forbidden),
          `swarm-only search leaked ${forbidden}`,
        );
      }
      // Omitted scope defaults to swarm when only memory-read-swarm is granted.
      const swarmDefault = await invoke(mark, "search", { query: `pangolin${mark}` });
      expect(
        swarmDefault.success === true && (swarmDefault.resultIds ?? []).includes(swarmTargetId),
        `swarm-only omitted-scope search: ${JSON.stringify(swarmDefault)}`,
      );
      // Explicit scope="agent" or "all" without memory-search is refused.
      for (const badScope of ["agent", "all"] as const) {
        const res = await invoke(mark, "search", { query: `axolotl${mark}`, scope: badScope });
        expect(
          res.success === false && res.code === "forbidden",
          `swarm-only search scope=${badScope}: ${JSON.stringify(res)}`,
        );
      }

      // memory-get on shared swarm memory works, resolves swarm links, redacts private links, and does not bump accessCount.
      const beforeAccess =
        ctx.db.get<{ accessCount: number }>(
          sql`SELECT "accessCount" FROM agent_memory WHERE id = ${swarmLinkedId}`,
        )?.accessCount ?? 0;
      const gotSwarm = await invoke(mark, "get", { id: swarmLinkedId });
      expect(
        gotSwarm.success === true && gotSwarm.memory?.id === swarmLinkedId,
        `swarm-only get failed: ${JSON.stringify(gotSwarm)}`,
      );
      const afterAccess =
        ctx.db.get<{ accessCount: number }>(
          sql`SELECT "accessCount" FROM agent_memory WHERE id = ${swarmLinkedId}`,
        )?.accessCount ?? 0;
      expect(
        afterAccess === beforeAccess,
        `extension read bumped shared swarm accessCount: ${beforeAccess} -> ${afterAccess}`,
      );
      const swarmTargetLink = (gotSwarm.links ?? []).find((l) => l.target?.id === swarmTargetId);
      const privateLink = (gotSwarm.links ?? []).find((l) => l.targetId === privateName);
      expect(
        swarmTargetLink?.resolved === true,
        `swarm link not resolved: ${JSON.stringify(gotSwarm.links)}`,
      );
      expect(
        privateLink !== undefined && privateLink.resolved === false && !privateLink.target,
        `private link leaked: ${JSON.stringify(gotSwarm.links)}`,
      );
      // Private memories (even extA's own without memory-get!) are refused.
      for (const [label, id] of [
        ["own without memory-get", extAMem1],
        ["extB", extBMemId],
        ["worker private", agentPrivateId],
      ] as const) {
        const res = await invoke(mark, "get", { id });
        expect(
          res.success === false && res.code === "forbidden",
          `swarm-only get (${label}): ${JSON.stringify(res)}`,
        );
      }

      // ----------------------------------------------------------- 5. Combined own + swarm read
      await grantActiveVersion(ctx.api, admin, extAId, [
        "memory-search",
        "memory-get",
        "memory-read-swarm",
      ]);
      const combinedOwn = await invoke(mark, "search", { query: `axolotl${mark}`, scope: "all" });
      const combinedSwarm = await invoke(mark, "search", {
        query: `pangolin${mark}`,
        scope: "all",
      });
      expect(
        combinedOwn.success === true && (combinedOwn.resultIds ?? []).includes(extAMem1),
        `combined search missed own: ${JSON.stringify(combinedOwn)}`,
      );
      expect(
        combinedSwarm.success === true && (combinedSwarm.resultIds ?? []).includes(swarmTargetId),
        `combined search missed swarm: ${JSON.stringify(combinedSwarm)}`,
      );
      for (const ids of [combinedOwn.resultIds ?? [], combinedSwarm.resultIds ?? []]) {
        expect(!ids.includes(extBMemId) && !ids.includes(agentPrivateId), "combined search leaked");
      }
      expect(
        (await invoke(mark, "get", { id: extAMem1 })).success === true &&
          (await invoke(mark, "get", { id: swarmTargetId })).success === true,
        "combined get failed on own or swarm",
      );
      expect(
        (await invoke(mark, "get", { id: extBMemId })).code === "forbidden" &&
          (await invoke(mark, "get", { id: agentPrivateId })).code === "forbidden",
        "combined get leaked foreign or private memory",
      );

      // ----------------------------------------------------------- 6. Forced DB grant for memory_rate
      const forcedRate = await ctx.api("POST", "/api/mcp-bridge", {
        apiKey: forcedToken,
        body: { tool: "memory_rate", args: { id: swarmTargetId, useful: true } },
      });
      expect(
        forcedRate.status === 403 &&
          String(asRecord(forcedRate.json).error).includes('no runtime grant for "memory_rate"'),
        `forced memory_rate row opened the tool: HTTP ${forcedRate.status} ${forcedRate.text.slice(0, 300)}`,
      );

      // ----------------------------------------------------------- 7. Per-installation 60/min write budget (separate from send-task)
      const markRate = `${mark}r`;
      const installedRate = await installInline(ctx.api, {
        manifest: {
          name: `e2e-mem-rate-${mark}`,
          description: "Memory write rate-limit check",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": rateHooks(markRate) },
      });
      const extRateId = asString(asRecord(installedRate.extension).id, "extRate id");
      await grantActiveVersion(ctx.api, admin, extRateId, ["memory-store", "send-task"]);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extRateId}/enable`),
        [200],
        "enable extRate",
      );
      const rateEncoded = Buffer.from(JSON.stringify({ workerId }), "utf8").toString("base64url");
      const burstOutcome = expectToolError(
        await callTool(session, "kv-get", { key: `${markRate}-burst/${rateEncoded}` }),
        "extRate burst-store",
      );
      const burst = JSON.parse(burstOutcome.message) as {
        okCount: number;
        earlyFailure: unknown;
        call61: { success?: boolean; status?: number; message?: string };
        taskSend: { success?: boolean; status?: number; message?: string };
      };
      expect(
        burst.okCount === 60 && burst.earlyFailure === null,
        `first 60 memory_store calls did not all succeed: ${JSON.stringify(burst)}`,
      );
      expect(
        burst.call61.success === false &&
          burst.call61.status === 429 &&
          String(burst.call61.message).includes("memory-store, memory-edit, memory-delete"),
        `61st memory_store was not refused with 429 memory-write message: ${JSON.stringify(burst)}`,
      );
      expect(
        burst.taskSend.success === true,
        `send-task in same window was refused (budgets must be separate): ${JSON.stringify(burst)}`,
      );

      // ----------------------------------------------------------- 8. Uninstall deletes extension memories, versions, links, and search indexes
      expect(
        (ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM agent_memory WHERE "agentId" = ${`extension:${extAId}`}`,
        )?.n ?? 0) >= 2,
        "expected extA memories before uninstall",
      );
      expect(
        (ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM agent_memory_version WHERE memory_id = ${extAMem1}`,
        )?.n ?? 0) >= 3,
        "expected extAMem1 version rows before uninstall",
      );
      expect(
        (ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM memory_link WHERE from_memory_id = ${extAMem1}`,
        )?.n ?? 0) >= 1,
        "expected extAMem1 link rows before uninstall",
      );
      expect(
        (ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM memory_fts WHERE memory_id = ${extAMem1}`,
        )?.n ?? 0) >= 1,
        "expected extAMem1 FTS row before uninstall",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extAId}/disable`),
        [200],
        "disable extA before uninstall",
      );
      expectStatus(await ctx.api("DELETE", `/api/extensions/${extAId}`), [200], "uninstall extA");
      expect(
        ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM agent_memory WHERE "agentId" = ${`extension:${extAId}`}`,
        )?.n === 0,
        "uninstall left extA agent_memory rows behind",
      );
      expect(
        ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM agent_memory_version WHERE memory_id = ${extAMem1}`,
        )?.n === 0,
        "uninstall left extAMem1 agent_memory_version rows behind",
      );
      expect(
        ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM memory_link WHERE from_memory_id = ${extAMem1} OR ("targetKind" = 'memory' AND "targetId" = ${extAMem1})`,
        )?.n === 0,
        "uninstall left extAMem1 memory_link rows behind",
      );
      expect(
        ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM memory_fts WHERE memory_id = ${extAMem1}`,
        )?.n === 0,
        "uninstall left extAMem1 memory_fts rows behind",
      );
      if (ctx.db.engine === "postgres") {
        expect(
          ctx.db.get<{ n: number }>(
            sql`SELECT count(*) AS n FROM memory_vec WHERE memory_id = ${extAMem1}`,
          )?.n === 0,
          "uninstall left extAMem1 memory_vec rows behind",
        );
      }
      // Verify through the API (which loads sqlite-vec / pgvector) that uninstall left zero extra vector rows.
      const healthAfterUninstall = await ctx.api("GET", "/api/memory/health");
      expectStatus(healthAfterUninstall, [200], "GET /api/memory/health after uninstall");
      const healthCounts = asRecord(asRecord(healthAfterUninstall.json).counts);
      expect(
        healthCounts.extraInVec === 0,
        `uninstall left orphan rows in memory_vec: ${JSON.stringify(healthCounts)}`,
      );
      // Other extensions' and agents' memories are untouched by extA's uninstall.
      for (const [label, id] of [
        ["extB", extBMemId],
        ["worker private", agentPrivateId],
        ["swarm target", swarmTargetId],
      ] as const) {
        expect(
          ctx.db.get<{ n: number }>(sql`SELECT count(*) AS n FROM agent_memory WHERE id = ${id}`)
            ?.n === 1,
          `extA uninstall deleted ${label} memory`,
        );
      }
      // Uninstall extRate too and confirm its 60 burst memories are removed.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extRateId}/disable`),
        [200],
        "disable extRate before uninstall",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/extensions/${extRateId}`),
        [200],
        "uninstall extRate",
      );
      expect(
        ctx.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM agent_memory WHERE "agentId" = ${`extension:${extRateId}`}`,
        )?.n === 0,
        "extRate uninstall left burst memories behind",
      );

      // ----------------------------------------------------------- 9. Seeded memory-reader gate
      const memtaxPristine = ctx.db.get<{
        source: string;
        description: string;
        intent: string;
      }>(
        sql`SELECT source, description, intent FROM scripts WHERE name = 'dreaming-memtax' AND scope = 'global'`,
      );
      expect(memtaxPristine !== null, "dreaming-memtax global script missing in SUT");

      const noopBundle = (name: string, version = "1.0.0") => ({
        manifest: {
          name,
          description: "Noop v1 for gate test",
          version,
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: {
          "hooks.ts":
            'import type { SwarmExtension } from "swarm-extension";\nconst e: SwarmExtension = () => {};\nexport default e;\n',
        },
      });
      const storeBundle = (name: string, version: string, tag: string) => ({
        manifest: {
          name,
          description: `Memory gate ${tag}`,
          version,
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: {
          "hooks.ts": `import type { SwarmExtension } from "swarm-extension";\n// ${tag}\nconst e: SwarmExtension = (api) => {\n  api.on("pre.task.create", async (_event, ctx) => {\n    await ctx.swarm.memory_store({ name: "${tag}", content: "${tag}" });\n    return { action: "continue" };\n  });\n};\nexport default e;\n`,
        },
      });
      const gateCleanupIds: string[] = [];

      // Setup while dreaming-memtax is pristine:
      // 1) gateCarried: v1 enabled, v2 staged with pre-granted memory-store.
      const carriedName = `e2e-mem-gate-carried-${mark}`;
      const carriedV1 = await installInline(ctx.api, noopBundle(carriedName));
      const carriedId = asString(asRecord(carriedV1.extension).id, "gateCarried id");
      gateCleanupIds.push(carriedId);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${carriedId}/enable`),
        [200],
        "enable gateCarried",
      );
      const carriedV2Bundle = storeBundle(carriedName, "2.0.0", `carried-${mark}`);
      const carriedV2 = await installInline(ctx.api, carriedV2Bundle);
      const carriedV2Hash = asString(
        asRecord(carriedV2.runtimeOperations).contentHash,
        "carriedV2 hash",
      );
      expectStatus(
        await ctx.api("PUT", `/api/extensions/${carriedId}/runtime-grants`, {
          apiKey: admin.token,
          body: { version: 2, contentHash: carriedV2Hash, operations: ["memory-store"] },
        }),
        [200],
        "pre-grant memory-store on staged v2 while pristine",
      );

      // 2) gateUpg: v1 enabled, ready for an admin upgrade while dreaming-memtax is edited.
      const upgName = `e2e-mem-gate-upg-${mark}`;
      const upgV1 = await installInline(ctx.api, noopBundle(upgName));
      const upgId = asString(asRecord(upgV1.extension).id, "gateUpg id");
      gateCleanupIds.push(upgId);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${upgId}/enable`),
        [200],
        "enable gateUpg",
      );

      // 3) gateApi: disabled extension for PUT/PATCH checks.
      const apiName = `e2e-mem-gate-api-${mark}`;
      const apiV1 = await installInline(ctx.api, noopBundle(apiName));
      const apiId = asString(asRecord(apiV1.extension).id, "gateApi id");
      const apiHash = asString(asRecord(apiV1.runtimeOperations).contentHash, "gateApi hash");
      gateCleanupIds.push(apiId);

      // Edit dreaming-memtax so its live copy is user-modified, and always restore in finally.
      expectStatus(
        await ctx.api("POST", "/api/scripts/upsert", {
          agentId: leadId,
          body: {
            name: "dreaming-memtax",
            scope: "global",
            source: `${memtaxPristine!.source}\n// operator edit ${mark}\n`,
            description: memtaxPristine!.description,
            intent: memtaxPristine!.intent,
          },
        }),
        [200],
        "edit dreaming-memtax global script",
      );

      try {
        const expectGateMessage = (text: string, label: string) => {
          expect(
            text.includes("dreaming-memtax") && text.includes("Restore the seeded version"),
            `${label} missing script name or restore hint: ${text}`,
          );
        };

        // 9a. Admin grant API: PUT and PATCH refuse memory-store and memory-edit with 409.
        for (const op of ["memory-store", "memory-edit"] as const) {
          const putRefused = await ctx.api("PUT", `/api/extensions/${apiId}/runtime-grants`, {
            apiKey: admin.token,
            body: { version: 1, contentHash: apiHash, operations: [op] },
          });
          expectStatus(putRefused, [409], `PUT ${op} must be refused while script is edited`);
          expectGateMessage(String(asRecord(putRefused.json).error), `PUT ${op}`);

          const patchRefused = await ctx.api("PATCH", `/api/extensions/${apiId}/runtime-grants`, {
            apiKey: admin.token,
            body: { version: 1, contentHash: apiHash, add: [op] },
          });
          expectStatus(
            patchRefused,
            [409],
            `PATCH add ${op} must be refused while script is edited`,
          );
          expectGateMessage(String(asRecord(patchRefused.json).error), `PATCH ${op}`);
        }

        // Ungated memory operations are NOT blocked while dreaming-memtax is edited.
        expectStatus(
          await ctx.api("PUT", `/api/extensions/${apiId}/runtime-grants`, {
            apiKey: admin.token,
            body: {
              version: 1,
              contentHash: apiHash,
              operations: ["memory-delete", "memory-get", "memory-read-swarm", "memory-search"],
            },
          }),
          [200],
          "ungated memory ops must still grant while script is edited",
        );

        // 9b. Install-is-consent (fresh admin install): grants nothing and names dreaming-memtax.
        const freshRes = await ctx.api("POST", "/api/extensions/install", {
          apiKey: admin.token,
          body: storeBundle(`e2e-mem-gate-fresh-${mark}`, "1.0.0", `fresh-${mark}`),
        });
        expectStatus(freshRes, [200], "fresh admin install while script is edited");
        const freshJson = asRecord(freshRes.json);
        gateCleanupIds.push(asString(asRecord(freshJson.extension).id, "gateFresh id"));
        expect(
          JSON.stringify(freshJson.autoGranted) === "[]" &&
            JSON.stringify(asRecord(freshJson.runtimeOperations).granted) === "[]" &&
            ((asRecord(freshJson.runtimeOperations).ungranted as string[]) ?? []).includes(
              "memory-store",
            ),
          `fresh admin install granted memory-store while edited: ${JSON.stringify(freshJson)}`,
        );
        expectGateMessage(String(freshJson.autoGrantSkipped), "fresh admin install");

        // 9c. Install-is-consent (admin upgrade of enabled extension): stays staged with no grants.
        const upgV2Res = await ctx.api("POST", "/api/extensions/install", {
          apiKey: admin.token,
          body: storeBundle(upgName, "2.0.0", `upg-${mark}`),
        });
        expectStatus(upgV2Res, [200], "admin upgrade install while script is edited");
        const upgV2Json = asRecord(upgV2Res.json);
        expect(
          asRecord(upgV2Json.extension).version === 2 &&
            asRecord(upgV2Json.extension).activeVersion === 1 &&
            JSON.stringify(upgV2Json.autoGranted) === "[]" &&
            JSON.stringify(asRecord(upgV2Json.runtimeOperations).granted) === "[]",
          `admin upgrade activated or granted while edited: ${JSON.stringify(upgV2Json)}`,
        );
        expectGateMessage(String(upgV2Json.autoGrantSkipped), "admin upgrade install");

        // 9d. Activate staged v2 (planned grant) as admin: 409 runtime_grants_missing naming script.
        const upgActivateRefused = await ctx.api(
          "POST",
          `/api/extensions/${upgId}/activate-version`,
          { apiKey: admin.token, body: { version: 2 } },
        );
        expectStatus(
          upgActivateRefused,
          [409],
          "activate-version (planned grant) must be refused while script is edited",
        );
        const upgActJson = asRecord(upgActivateRefused.json);
        expect(
          upgActJson.error === "runtime_grants_missing" &&
            ((upgActJson.operations as string[]) ?? []).includes("memory-store"),
          `activate-version planned refusal shape: ${JSON.stringify(upgActJson)}`,
        );
        expectGateMessage(String(upgActJson.message), "activate-version planned");

        // 9e. Activate carried-grant staged v2 (both normal and force: true) and deduplicated re-install: all refused/staged.
        for (const force of [false, true]) {
          const carriedActRefused = await ctx.api(
            "POST",
            `/api/extensions/${carriedId}/activate-version`,
            { apiKey: admin.token, body: force ? { version: 2, force: true } : { version: 2 } },
          );
          expectStatus(
            carriedActRefused,
            [409],
            `activate-version carried grant (force=${force}) must be refused while script is edited`,
          );
          expectGateMessage(
            String(asRecord(carriedActRefused.json).error),
            `activate-version carried (force=${force})`,
          );
        }
        const dedupedCarried = await ctx.api("POST", "/api/extensions/install", {
          apiKey: admin.token,
          body: carriedV2Bundle,
        });
        expectStatus(dedupedCarried, [200], "deduplicated reinstall of carried v2 while edited");
        const dedupedJson = asRecord(dedupedCarried.json);
        expect(
          dedupedJson.contentDeduped === true &&
            asRecord(dedupedJson.extension).activeVersion === 1,
          `deduplicated reinstall auto-activated carried v2 while edited: ${JSON.stringify(dedupedJson)}`,
        );
        expectGateMessage(String(dedupedJson.autoGrantSkipped), "deduplicated carried reinstall");
      } finally {
        // Always restore dreaming-memtax back to its pristine seeded source.
        expectStatus(
          await ctx.api("POST", "/api/scripts/upsert", {
            agentId: leadId,
            body: {
              name: "dreaming-memtax",
              scope: "global",
              source: memtaxPristine!.source,
              description: memtaxPristine!.description,
              intent: memtaxPristine!.intent,
            },
          }),
          [200],
          "restore dreaming-memtax global script",
        );
      }

      // With dreaming-memtax restored to pristine, every grant path succeeds again.
      expectStatus(
        await ctx.api("PUT", `/api/extensions/${apiId}/runtime-grants`, {
          apiKey: admin.token,
          body: { version: 1, contentHash: apiHash, operations: ["memory-store", "memory-edit"] },
        }),
        [200],
        "PUT memory-store + memory-edit after restore",
      );
      expectStatus(
        await ctx.api("PUT", `/api/extensions/${apiId}/runtime-grants`, {
          apiKey: admin.token,
          body: { version: 1, contentHash: apiHash, operations: [] },
        }),
        [200],
        "clear gateApi grants",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/extensions/${apiId}/runtime-grants`, {
          apiKey: admin.token,
          body: { version: 1, contentHash: apiHash, add: ["memory-store"] },
        }),
        [200],
        "PATCH add memory-store after restore",
      );

      const pristineInstall = await ctx.api("POST", "/api/extensions/install", {
        apiKey: admin.token,
        body: storeBundle(`e2e-mem-gate-pristine-${mark}`, "1.0.0", `pristine-${mark}`),
      });
      expectStatus(pristineInstall, [200], "fresh admin install after restore");
      const pristineJson = asRecord(pristineInstall.json);
      gateCleanupIds.push(asString(asRecord(pristineJson.extension).id, "gatePristine id"));
      expect(
        JSON.stringify(pristineJson.autoGranted) === JSON.stringify(["memory-store"]) &&
          pristineJson.autoGrantSkipped === null,
        `fresh admin install after restore failed to grant: ${JSON.stringify(pristineJson)}`,
      );

      const upgActivated = await ctx.api("POST", `/api/extensions/${upgId}/activate-version`, {
        apiKey: admin.token,
        body: { version: 2 },
      });
      expectStatus(upgActivated, [200], "activate staged v2 (planned grant) after restore");
      const upgActivatedJson = asRecord(upgActivated.json);
      expect(
        asRecord(upgActivatedJson.extension).activeVersion === 2 &&
          JSON.stringify(upgActivatedJson.autoGranted) === JSON.stringify(["memory-store"]),
        `activate planned v2 after restore: ${JSON.stringify(upgActivatedJson)}`,
      );

      const carriedActivated = await ctx.api(
        "POST",
        `/api/extensions/${carriedId}/activate-version`,
        { apiKey: admin.token, body: { version: 2 } },
      );
      expectStatus(carriedActivated, [200], "activate staged v2 (carried grant) after restore");
      expect(
        asRecord(asRecord(carriedActivated.json).extension).activeVersion === 2,
        `activate carried v2 after restore: ${JSON.stringify(carriedActivated.json)}`,
      );

      for (const id of gateCleanupIds) {
        const ext = asRecord(
          asRecord((await ctx.api("GET", `/api/extensions/${id}`)).json).extension,
        );
        if (ext.enabled === true) {
          expectStatus(
            await ctx.api("POST", `/api/extensions/${id}/disable`),
            [200],
            `disable gate helper ${id}`,
          );
        }
        expectStatus(
          await ctx.api("DELETE", `/api/extensions/${id}`),
          [200],
          `delete gate helper ${id}`,
        );
      }
    } finally {
      await leadSession?.close().catch(() => {});
      await workerSession?.close().catch(() => {});
      await sut.stop();
    }
  },
};
