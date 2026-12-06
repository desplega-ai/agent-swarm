import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  expectToolOk,
  registerWorker,
  withMcp,
} from "./core-helpers";
import { expectRunOk, runScript } from "./script-helpers";

function toolUseLine(name: string, input: Record<string, unknown>, index: number): string {
  return JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: `tu-${index}`, name, input }] },
  });
}

async function completeAs(ctx: ScenarioContext, agentId: string, taskId: string) {
  await claimTask(ctx, agentId, taskId);
  await withMcp(ctx, agentId, (conn) =>
    expectToolOk(conn, "store-progress", { taskId, status: "completed", output: "done" }),
  );
}

type Cluster = Record<string, unknown> & { samples?: { id: string }[] };

/**
 * Flow `script-procmem-mine`: the seeded `procmem-mine` script clusters completed tasks by
 * the tool calls in their session logs, and the seeded `dreaming` workflow runs it between
 * the report merge and the Lead synthesis, handing the top clusters to synthesis.
 */
export const scriptProcmemMine: Scenario = {
  name: "script-procmem-mine",
  order: 508,
  async run(ctx) {
    // ── wiring: reports-merge -> procmem -> synthesize, top clusters as `procedures` ──
    const list = await ctx.api("GET", "/api/workflows?fields=full&limit=500");
    expectStatus(list, [200], "list workflows");
    const dreaming = (Array.isArray(list.json) ? list.json.map(asRecord) : []).find(
      (w) => w.name === "dreaming",
    );
    expect(dreaming !== undefined, "the seeded dreaming workflow is missing");
    const nodes = asRecords(asRecord(dreaming.definition), "nodes");
    const node = (id: string) => {
      const found = nodes.find((n) => n.id === id);
      expect(found !== undefined, `dreaming has no ${id} node`);
      return found;
    };
    const procmem = node("procmem");
    const config = asRecord(procmem.config);
    expect(
      procmem.type === "swarm-script" &&
        config.scriptName === "procmem-mine" &&
        config.scope === "global" &&
        JSON.stringify(config.args) === JSON.stringify({ days: 7, top: 10 }),
      `procmem runs procmem-mine globally over 7 days, got ${JSON.stringify(procmem)}`,
    );
    expect(node("reports-merge").next === "procmem", "reports-merge hands off to procmem");
    expect(procmem.next === "synthesize", "procmem hands off to synthesize");
    const synthesize = node("synthesize");
    const inputs = asRecord(synthesize.inputs);
    expect(
      inputs.procedures === "procmem.result.top" && inputs.proceduresOk === "procmem.result.ok",
      `synthesize reads the clusters and the ok flag, got ${JSON.stringify(inputs)}`,
    );
    const template = String(asRecord(synthesize.config).template);
    expect(
      template.includes("{{procedures}}") &&
        template.includes("count >= 5 and scriptedShare < 0.5"),
      "the synthesis prompt shows the clusters and the scriptify threshold",
    );

    // ── the miner itself ─────────────────────────────────────────────────────────────
    const agentId = await registerWorker(ctx, "procmem");
    const steps = [
      ["mcp__agent-swarm__script-run", { name: `e2e-pm-fetch-${ctx.nonce}` }],
      ["mcp__agent-swarm__db-query", { sql: "SELECT 1" }],
      ["mcp__agent-swarm__script-run", { name: `e2e-pm-post-${ctx.nonce}` }],
    ] as const;
    const repeated: string[] = [];
    const tasks: string[] = [];
    try {
      for (let i = 0; i < 4; i++) {
        const taskId = await createAssignedTask(ctx, agentId, `procmem ${i} ${ctx.nonce}`);
        tasks.push(taskId);
        // The fourth task has no session logs: it counts but joins no cluster.
        if (i < 3) {
          const stored = await ctx.api("POST", "/api/session-logs", {
            body: {
              sessionId: `procmem-${i}-${ctx.nonce}`,
              iteration: 1,
              taskId,
              cli: "claude",
              lines: steps.map(([name, input], n) => toolUseLine(name, input, n)),
            },
          });
          expectStatus(stored, [201], `store session logs ${i}`);
          repeated.push(taskId);
        }
        await completeAs(ctx, agentId, taskId);
      }

      const mine = async (args: Record<string, unknown>, label: string) => {
        const run = await runScript(
          ctx,
          agentId,
          { name: "procmem-mine", scope: "global", args },
          label,
        );
        expectRunOk(run, label);
        return asRecord(run.result);
      };
      const ours = (clusters: unknown) =>
        ((clusters ?? []) as Cluster[]).find((c) => c.samples?.some((s) => tasks.includes(s.id)));

      const probe = await ctx.api("POST", "/api/db-query", { body: { sql: "SELECT 1 AS one" } });
      expectStatus(probe, [200], "db-query probe");
      if (asRecord(probe.json).dialect !== "postgres") {
        const result = await mine({ days: 1 }, "procmem-mine on sqlite");
        expect(
          result.ok === false && Array.isArray(result.top) && result.top.length === 0,
          `procmem-mine refuses SQLite with an empty top, got ${JSON.stringify(result).slice(0, 300)}`,
        );
        return;
      }

      const result = await mine({ days: 1, top: 25 }, "procmem-mine");
      expect(result.ok === true, `procmem-mine ok, got ${JSON.stringify(result).slice(0, 300)}`);
      const cluster = ours(result.top);
      expect(
        cluster !== undefined,
        `the repeated procedure is a top cluster, got ${JSON.stringify(result.top).slice(0, 500)}`,
      );
      expect(
        cluster.count === 3,
        `the cluster holds the 3 logged tasks, got ${String(cluster.count)}`,
      );
      expect(
        cluster.samples?.every((s) => repeated.includes(s.id)),
        "samples are logged tasks only, never the task without logs",
      );
      expect(
        cluster.scriptedShare === 0.67 && cluster.verdict === "already script-backed",
        `2 of 3 core steps are script runs, got ${String(cluster.scriptedShare)} ${String(cluster.verdict)}`,
      );

      const excluded = await mine(
        { days: 1, top: 25, excludeAgentIds: [agentId] },
        "procmem-mine excluded",
      );
      expect(ours(excluded.top) !== undefined, "excludeAgentIds keeps the all-agents ranking");
      expect(
        ours(excluded.workersTop) === undefined,
        "excludeAgentIds drops the agent from workersTop",
      );
    } finally {
      for (const taskId of tasks) await cancelQuietly(ctx, taskId);
    }
  },
};
