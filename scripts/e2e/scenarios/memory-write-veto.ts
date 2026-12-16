import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { cancelQuietly, claimTask, createAssignedTask } from "./core-helpers";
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
 *
 * An installation acts under its own identity, with no agent row. An inline
 * extension holds no memory write permission, so a write it tries from its own
 * handler is refused before any hook runs: the hook cannot recurse through it.
 */

const VETO = "e2e-memory-veto";
const THROWER = "e2e-memory-thrower";

/** Blocks marked content or keys, deletes of a marked name; tries a nested memory write on `-recurse`. */
const vetoHooks = (mark: string) => `
import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  // Parks a write in its handler until the scenario sends go-<label>, so another writer can commit meanwhile.
  const hold = async (ctx: { state: { incr(k: string): Promise<number>; get(k: string): Promise<unknown> } }, label: string) => {
    await ctx.state.incr("paused-" + label);
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline && !(await ctx.state.get("go-" + label))) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const pauseLabel = (text: string) => text.match(/${mark}-pause-([a-z]+)/)?.[1];
  api.on("pre.memory.write", async (event, ctx) => {
    const all = (event.content ?? "") + " " + (event.newKey ?? "") + " " + (event.target.name ?? "");
    // Automatic writes must never reach the hook: count any that do.
    if (all.includes("${mark}-auto")) {
      await ctx.state.incr("auto");
      return block("automatic write judged");
    }
    // Only the installation writes its state: a marked store releases a parked write.
    const release = event.operation === "store" ? all.match(/${mark}-go-([a-z]+)/)?.[1] : undefined;
    if (release) {
      await ctx.state.set("go-" + release, true);
      return block("released");
    }
    // Record what the hook sees of a store that carries a secret.
    if (event.operation === "store" && all.includes("${mark}-secret")) {
      await ctx.state.set("secret-" + event.target.scope, {
        name: event.target.name ?? null,
        tags: event.target.tags ?? [],
        content: event.content ?? null,
      });
      return;
    }
    if (event.operation === "delete") {
      const label = pauseLabel(event.target.name ?? "");
      if (label) await hold(ctx, label);
      if ((event.target.name ?? "").includes("${mark}-keep")) return block("kept by policy");
      return;
    }
    const text = (event.content ?? "") + " " + (event.newKey ?? "");
    const label = pauseLabel(text);
    if (label) {
      await hold(ctx, label);
      return;
    }
    // The policy the race tries to slip past: east and red never together.
    if (text.includes("${mark}-east") && text.includes("${mark}-red")) {
      return block(\`policy (\${event.operation} via \${event.writer.origin})\`);
    }
    if (text.includes("${mark}-recurse")) {
      // Its own write carries the block marker. The installation has no memory
      // permission, so the write is refused before it reaches any hook.
      try {
        const result = (await ctx.swarm.memory_store({
          content: "${mark}-block nested write",
          name: "nested write",
          scope: "agent",
        })) as { success?: boolean; status?: number; data?: { error?: unknown } } | undefined;
        await ctx.state.set("nested", {
          outcome: result?.success
            ? "stored"
            : \`refused:\${result?.status ?? "unknown"}:\${String(result?.data?.error ?? "")}\`,
        });
      } catch (error) {
        await ctx.state.set("nested", { outcome: String(error) });
      }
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
): Promise<{ id: string }> {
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
  // An installation acts under its own identity: no agent row stands in for it.
  const row = ctx.db.get<{ agentId: string | null }>(
    sql`SELECT "agentId" FROM extensions WHERE id = ${id}`,
  );
  expect(row !== null && row.agentId === null, `${name} has a legacy agent: ${row?.agentId}`);
  return { id };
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

      // --- Swarm store with a key: blocked over MCP; the run subject includes the swarm key.
      const swarmKey = `/e2e-veto/${mark}-swarm`;
      expectToolError(
        await store(`blocked swarm ${mark}-block`, { scope: "swarm", key: swarmKey }),
        "marked keyed swarm store",
        blocked("store"),
      );
      expect(memoryCount(`blocked swarm ${mark}-block`) === 0, "a vetoed swarm store wrote a row");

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
      // Operator deletes (no X-Agent-ID, and empty X-Agent-ID) never name the stored memory owner.
      for (const [label, opts] of [
        ["operator HTTP delete of a kept memory", undefined],
        ["empty X-Agent-ID HTTP delete of a kept memory", { headers: { "X-Agent-ID": "" } }],
      ] as const) {
        const operatorRefused = await ctx.api("DELETE", `/api/memory/${keptId}`, opts);
        expectStatus(operatorRefused, [409], label);
        const operatorRefusal = asRecord(operatorRefused.json);
        expect(
          String(operatorRefusal.error).includes("blocked this memory delete: kept by policy") &&
            asRecord(operatorRefusal.blockedBy).id === veto.id &&
            asRecord(operatorRefusal.blockedBy).name === VETO,
          `${label}: ${JSON.stringify(operatorRefusal)}`,
        );
      }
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

      // --- Recursion: the probe's own nested write is refused for its identity, never judged by
      // a hook, and the write that triggered it still lands.
      storedId(
        await store(`recursing store ${mark}-recurse`),
        "store that triggers a nested write",
      );
      const nestedOutcome = () => {
        const row = ctx.db.get<{ value: string }>(
          sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${veto.id}`} AND key = ${`ext:${VETO}:nested`}`,
        );
        return row ? String((JSON.parse(row.value) as { outcome: unknown }).outcome) : undefined;
      };
      expect(
        await pollUntil(() => nestedOutcome() !== undefined, 5_000, 50),
        "the probe never tried its nested write",
      );
      expect(
        nestedOutcome()?.startsWith("refused:403:") ?? false,
        `the probe's own nested write was not refused with 403: ${nestedOutcome()}`,
      );
      expect(memoryCount(`${mark}-block nested write`) === 0, "the probe's nested write landed");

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
            sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${veto.id}`} AND key = ${`ext:${VETO}:post-${writer}`}`,
          )?.value ?? 0,
        );
      const reached = await pollUntil(() => postCount() >= 6, 10_000, 100);
      expect(reached, `post.memory.changed count never reached 6: ${postCount()}`);
      await Bun.sleep(1_000);
      expect(postCount() === 6, `expected 6 post events for the writer, got ${postCount()}`);

      // --- The run logs: one block row per veto with caller attribution and agent-scope privacy; two thrower errors.
      const runs = async (id: string) => {
        const response = await ctx.api("GET", `/api/extensions/${id}/runs?limit=200`);
        expectStatus(response, [200], "read probe runs");
        return asRecords(response.json, "runs").filter((row) => row.event === "pre.memory.write");
      };
      const formatRun = (row: Record<string, unknown>) =>
        JSON.stringify({ agentId: row.agentId, subject: row.subject });
      const blocks = (await runs(veto.id))
        .filter((row) => row.action === "block")
        .map(formatRun)
        .sort();
      const expected = [
        { agentId: writer, subject: "memory store agent: new" },
        { agentId: writer, subject: "memory store agent: new" },
        { agentId: writer, subject: "memory store agent: new" },
        { agentId: writer, subject: `memory store swarm: ${swarmKey}` },
        { agentId: writer, subject: `memory edit agent: ${allowedId}` },
        { agentId: writer, subject: `memory move agent: ${allowedId}` },
        { agentId: writer, subject: `memory delete agent: ${keptId}` },
        { agentId: writer, subject: `memory delete agent: ${keptId}` },
        { agentId: writer, subject: `memory delete agent: ${keptId}` },
        { agentId: null, subject: `memory delete agent: ${keptId}` },
        { agentId: null, subject: `memory delete agent: ${keptId}` },
        { agentId: lead, subject: "memory store swarm: new" },
      ]
        .map((entry) => JSON.stringify(entry))
        .sort();
      expect(
        JSON.stringify(blocks) === JSON.stringify(expected),
        `veto blocks: expected ${JSON.stringify(expected)}, got ${JSON.stringify(blocks)}`,
      );
      const errors = (await runs(thrower.id)).filter((row) => row.action === "error");
      expect(errors.length === 2, `expected 2 thrower errors, got ${errors.length}`);
      expect(
        errors.every((row) => row.agentId === writer),
        `thrower error runs must name the writer (${writer}): ${JSON.stringify(errors)}`,
      );

      const stateValue = (key: string): unknown => {
        const row = ctx.db.get<{ value: string }>(
          sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${veto.id}`} AND key = ${`ext:${VETO}:${key}`}`,
        );
        return row ? JSON.parse(row.value) : null;
      };

      // --- A document is judged by its first chunk, whichever chunk the call names: two deletes and a move.
      const longStored = expectToolOk(
        await store(
          Array.from(
            { length: 40 },
            (_, index) =>
              `Paragraph ${index} of the ${mark} handbook covers diet, habitat, migration and the herd.`,
          ).join("\n\n"),
          { name: `${mark}-keep long`, key: `/e2e-veto/${mark}-long` },
        ),
        "store of a long kept document",
      );
      const longIds = (longStored.data.memoryIds as unknown[]).map(String);
      expect(longIds.length > 1, `long content was not chunked: ${longIds.length}`);
      const laterChunk = longIds[1]!;
      expectToolError(
        await callTool(session, "memory-delete", { memoryId: laterChunk }),
        "MCP delete via a later chunk",
        "kept by policy",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/memory/${laterChunk}`, { agentId: writer }),
        [409],
        "HTTP delete via a later chunk",
      );
      expectToolError(
        await callTool(session, "memory-edit", {
          memoryId: laterChunk,
          newKey: `/e2e-veto/${mark}-red-${mark}-east`,
          intent: "e2e veto move via a later chunk",
        }),
        "move via a later chunk",
        blocked("move"),
      );
      const chunkSubjects = (await runs(veto.id))
        .filter((row) => row.action === "block")
        .map((row) => String(row.subject))
        .filter((subject) => longIds.some((id) => subject.endsWith(id)))
        .sort();
      const firstChunkSubjects = [
        `memory delete agent: ${longIds[0]}`,
        `memory delete agent: ${longIds[0]}`,
        `memory move agent: ${longIds[0]}`,
      ].sort();
      expect(
        JSON.stringify(chunkSubjects) === JSON.stringify(firstChunkSubjects),
        `later-chunk writes: expected ${JSON.stringify(firstChunkSubjects)}, got ${JSON.stringify(chunkSubjects)}`,
      );

      // --- The hook sees a store's name and tags scrubbed, as storage stores them.
      const fakeToken = `ghp_${"a1B2".repeat(9)}`;
      storedId(
        await store(`${mark}-secret token ${fakeToken} in a note`, { tags: [`tag-${fakeToken}`] }),
        "store with a secret in the derived name and a tag",
      );
      const secretLeadSession = await ctx.connectMcp(lead);
      try {
        expectToolOk(
          await callTool(secretLeadSession, "inject-learning", {
            agentId: writer,
            learning: `${mark}-secret rotate ${fakeToken} weekly`,
            category: "best-practice",
          }),
          "inject-learning with a secret in the derived name",
        );
      } finally {
        await secretLeadSession.close();
      }
      for (const scope of ["agent", "swarm"]) {
        // A derived name can cut the token short, so look for its prefix, not the whole token.
        const seen = JSON.stringify(stateValue(`secret-${scope}`));
        expect(
          seen !== "null" && !seen.includes("ghp_") && seen.includes("[REDACTED:github_token]"),
          `the ${scope} store hook saw an unscrubbed name, tag or content: ${seen}`,
        );
      }

      // --- A write that commits while the hook runs makes the judged write refuse, never land unjudged.
      const session2 = await ctx.connectMcp(writer);
      const waitPaused = async (label: string) => {
        const paused = await pollUntil(
          () => Number(stateValue(`paused-${label}`) ?? 0) >= 1,
          5_000,
          25,
        );
        expect(paused, `the ${label} write never reached the hook`);
      };
      // Only the installation writes its state: a marked store makes the probe release the write.
      const release = async (label: string) => {
        expectToolError(
          await callTool(session2, "memory-store", {
            content: `${mark}-go-${label}`,
            scope: "agent",
          }),
          `release the ${label} write`,
          `Extension "${VETO}" blocked this memory store: released`,
        );
      };
      const changed = "changed while a pre.memory.write extension judged this write";
      try {
        for (const by of ["key", "id"] as const) {
          const raceKey = `/e2e-veto/${mark}-race-${by}`;
          const raceId = storedId(
            await store(`${mark}-west ${mark}-blue`, { key: raceKey }),
            `${by} race seed`,
          );
          const paused = callTool(session, "memory-edit", {
            ...(by === "key" ? { key: raceKey, scope: "agent" } : { memoryId: raceId }),
            mode: "exact",
            oldString: `${mark}-blue`,
            newString: `${mark}-red ${mark}-pause-${by}`,
            intent: `e2e paused edit by ${by}`,
          });
          await waitPaused(by);
          expectToolOk(
            await callTool(session2, "memory-edit", {
              memoryId: raceId,
              mode: "exact",
              oldString: `${mark}-west`,
              newString: `${mark}-east`,
              intent: "e2e concurrent edit",
            }),
            `concurrent edit during the ${by} race`,
          );
          await release(by);
          expectToolError(await paused, `edit by ${by} judged before a concurrent write`, changed);
          const after = memoryRow(raceId);
          expect(
            after?.content === `${mark}-east ${mark}-blue` && after.version === 2,
            `the ${by} race stored an unjudged result: ${JSON.stringify(after)}`,
          );
          // The same result written directly is what the policy refuses.
          expectToolError(
            await callTool(session, "memory-edit", {
              memoryId: raceId,
              mode: "exact",
              oldString: `${mark}-blue`,
              newString: `${mark}-red`,
              intent: "e2e direct east red",
            }),
            `direct east red after the ${by} race`,
            blocked("edit"),
          );
        }

        // An explicit expectedVersion still decides on its own while the hook is active.
        const versioned = storedId(await store(`versioned ${mark}`), "expectedVersion seed");
        expectToolError(
          await callTool(session, "memory-edit", {
            memoryId: versioned,
            content: `versioned ${mark} stale`,
            expectedVersion: 2,
            intent: "e2e stale expectedVersion",
          }),
          "stale expectedVersion",
          "memory version conflict",
        );
        expectToolOk(
          await callTool(session, "memory-edit", {
            memoryId: versioned,
            content: `versioned ${mark} current`,
            expectedVersion: 1,
            intent: "e2e current expectedVersion",
          }),
          "current expectedVersion",
        );

        // A delete judged before a concurrent edit refuses, over MCP and HTTP; the row stays.
        for (const via of ["mcp", "http"] as const) {
          const label = `del${via}`;
          const doomed = storedId(
            await store(`doomed ${mark} ${via}`, { name: `${mark}-pause-${label}` }),
            `${via} delete race seed`,
          );
          const paused =
            via === "mcp"
              ? callTool(session, "memory-delete", { memoryId: doomed })
              : ctx.api("DELETE", `/api/memory/${doomed}`, { agentId: writer });
          await waitPaused(label);
          expectToolOk(
            await callTool(session2, "memory-edit", {
              memoryId: doomed,
              content: `doomed ${mark} ${via} edited`,
              intent: "e2e edit during a delete",
            }),
            `concurrent edit during the ${via} delete`,
          );
          await release(label);
          const outcome = await paused;
          if (via === "mcp") {
            expectToolError(
              outcome as Awaited<ReturnType<typeof store>>,
              "MCP delete judged before an edit",
              changed,
            );
          } else {
            const response = outcome as Awaited<ReturnType<typeof ctx.api>>;
            expectStatus(response, [409], "HTTP delete judged before an edit");
            const body = asRecord(response.json);
            expect(
              String(body.error).includes(changed) && body.blockedBy === undefined,
              `HTTP delete conflict body: ${JSON.stringify(body)}`,
            );
          }
          expect(
            memoryRow(doomed)?.version === 2,
            `the ${via} delete removed a row it never judged`,
          );
        }
      } finally {
        await session2.close();
      }

      // --- Task completion stores its memory without reaching the hook.
      const taskId = await createAssignedTask(ctx, writer, `veto completion ${ctx.nonce}`);
      try {
        await claimTask(ctx, writer, taskId);
        expectToolOk(
          await callTool(session, "store-progress", {
            taskId,
            status: "completed",
            output: `completion ${mark}-auto done`,
          }),
          "complete a task with the probe active",
        );
        const stored = await pollUntil(
          () =>
            (ctx.db.get<{ n: number }>(
              sql`SELECT count(*) AS n FROM agent_memory WHERE source = 'task_completion' AND content LIKE ${`%completion ${mark}-auto%`}`,
            )?.n ?? 0) > 0,
          15_000,
          200,
        );
        expect(stored, "the task completion memory was not stored with the probe active");
        expect(
          stateValue("auto") === null,
          `the hook judged an automatic write: ${String(stateValue("auto"))}`,
        );
      } finally {
        await cancelQuietly(ctx, taskId);
      }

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
