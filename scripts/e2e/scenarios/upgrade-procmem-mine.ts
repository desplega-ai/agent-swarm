import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  createWorkflow,
  registerWorker,
  triggerWorkflow,
  type WorkflowNodeDef,
  waitForStep,
} from "./workflow-helpers";

// A legacy prototype digest alone cannot prove the live bytes or their metadata.
const PROTOTYPE_HASH = "804886dd92fd88b60ef9f9e82e1fc3ebabb366dbd239146d69f78511787e6437";
// This stand-in returns the prototype shape but deliberately has different bytes.
const PROTOTYPE_SOURCE = "export default async function () {\n  return { top: [] };\n}\n";

async function liveHash(db: ScenarioContext["db"]): Promise<string | undefined> {
  return db.get<{ contentHash: string }>(
    sql`SELECT "contentHash" FROM scripts WHERE name = 'procmem-mine' AND scope = 'global'`,
  )?.contentHash;
}

// Verify both conservative preservation and in-place adoption of the unchanged released seed.
export const upgradeProcmemMine: Scenario = {
  name: "upgrade-procmem-mine",
  order: 9_158,
  async run(ctx) {
    const catalogHash = await liveHash(ctx.db);
    expect(catalogHash !== undefined, "the main API seeded procmem-mine");

    const list = await ctx.api("GET", "/api/workflows?fields=full&limit=500");
    expectStatus(list, [200], "list workflows");
    const dreaming = (Array.isArray(list.json) ? list.json.map(asRecord) : []).find(
      (w) => w.name === "dreaming",
    );
    expect(dreaming !== undefined, "the seeded dreaming workflow is missing");
    const nodes = asRecords(asRecord(dreaming.definition), "nodes");
    const procmem = nodes.find((n) => n.id === "procmem");
    const synthesize = nodes.find((n) => n.id === "synthesize");
    expect(procmem && synthesize, "dreaming has procmem and synthesize nodes");
    const synthInputs = asRecord(synthesize.inputs);
    const paragraph = /Measured procedures[^\n]*\n\{\{procedures\}\}/.exec(
      String(asRecord(synthesize.config).template),
    )?.[0];
    expect(paragraph !== undefined, "the synthesis prompt has the measured procedures paragraph");

    const edited = editDbFixture(await loadDbFixture("base-db"), "procmem-prototype", (db) => {
      const base = db.get<Record<string, unknown>>(
        "SELECT * FROM scripts WHERE name = 'dreaming-gather' AND scope = 'global'",
      );
      expect(base, "base fixture: no global dreaming-gather row to copy");
      const id = crypto.randomUUID();
      const row: Record<string, unknown> = {
        ...base,
        id,
        key: `shared/script:${id}/`,
        name: "procmem-mine",
        source: PROTOTYPE_SOURCE,
        contentHash: PROTOTYPE_HASH,
        description: "procmem prototype",
        version: 1,
      };
      const keys = Object.keys(row);
      db.run(
        `INSERT INTO scripts (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
        Object.values(row) as never[],
      );
      db.run("DELETE FROM seed_state WHERE kind = 'script' AND key = 'procmem-mine'");
    });

    const prototype = await ctx.startFixtureSut(edited.fixture);
    try {
      const row = prototype.db.get<{
        source: string;
        state: string;
      }>(sql`SELECT s.source, a.state FROM scripts s
        JOIN extension_assets a ON a."assetId"=s.id AND a.kind='script'
        WHERE s.name='procmem-mine' AND s.scope='global'`);
      expect(
        row?.state === "replaced" &&
          row.source === PROTOTYPE_SOURCE &&
          (await liveHash(prototype.db)) === PROTOTYPE_HASH,
        "An unverified prototype was overwritten",
      );
    } finally {
      await prototype.stop();
    }

    let originalId: string | undefined;
    const fixture = await ctx.startFixtureSut(
      "seeded-db",
      {},
      {
        beforeStart(db) {
          originalId = db.get<{ id: string }>(sql`SELECT s.id FROM scripts s JOIN seed_state b
          ON b.key=s.name AND b.kind='script' AND b."seededHash"=s."contentHash"
          WHERE s.name='procmem-mine' AND s.scope='global'`)?.id;
          expect(originalId, "No released procmem-mine baseline");
        },
      },
    );
    try {
      expect(
        originalId &&
          fixture.db.get(sql`SELECT 1 FROM extension_assets WHERE kind='script' AND name='procmem-mine'
        AND "assetId"=${originalId} AND state='managed'`),
        "The released script lost its identity",
      );
      const fctx: ScenarioContext = { ...ctx, api: fixture.api, db: fixture.db };
      const workerId = await registerWorker(fctx, "procmem-upgrade");
      const workflowId = await createWorkflow(
        fctx,
        "procmem-upgrade",
        {
          nodes: [
            { ...(procmem as WorkflowNodeDef), next: "synthesize" },
            {
              id: "synthesize",
              type: "agent-task",
              config: { agentId: workerId, template: paragraph },
              inputs: {
                procedures: String(synthInputs.procedures),
                proceduresOk: String(synthInputs.proceduresOk),
              },
            },
          ],
        },
        {},
        workerId,
      );
      const run = await triggerWorkflow(fctx, workflowId, {}, { agentId: workerId });
      const step = await waitForStep(fctx, run.runId, "synthesize", "waiting", 120_000);
      const task = fixture.db.get<{ task: string }>(
        sql`SELECT task FROM agent_tasks WHERE "workflowRunStepId" = ${String(step.id)}`,
      );
      expect(task, "synthesize created its task");

      const probe = await fixture.api("POST", "/api/db-query", {
        body: { sql: "SELECT 1 AS one" },
      });
      expectStatus(probe, [200], "db-query probe");
      const want = asRecord(probe.json).dialect === "postgres" ? "ok = true," : "ok = false,";
      expect(
        task.task.includes(want),
        `the synthesis prompt reads "${want}", got ${task.task.slice(0, 400)}`,
      );
      expect(
        (await liveHash(fixture.db)) === catalogHash,
        `the verified seed must match the catalog, live hash ${String(await liveHash(fixture.db))}`,
      );
    } finally {
      await fixture.stop();
    }
  },
};
