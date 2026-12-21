import {
  bundleContentHash,
  canonicalFiles,
  computeContentHash,
  scheduleHash,
  scriptHash,
  workflowHash,
} from "@desplega/extensions/hashes";
import { editDbFixture, type FixtureEditor, loadDbFixture, sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerLead } from "./core-helpers";
import {
  createWorkflow,
  expectRunStatus,
  registerWorker,
  triggerWorkflow,
} from "./workflow-helpers";

/**
 * An unedited asset of a built-in extension runs with the rules of a seeded asset. No route can
 * install a built-in extension, so the fixture holds three installations with the same assets:
 * - `builtin`, unedited: its creator-less schedule runs its workflow as the Lead, the inline
 *   script node of that workflow included, and a worker's workflow runs its script as the worker.
 *   Workflow parameters end the Lead run until they are cleared, and a disabled extension ends
 *   all of it;
 * - `edited`, built-in too, with an edited script and workflow: its schedule does not fire, and
 *   no other workflow runs its script;
 * - `ordinary`, from the catalog: its workflow runs as the extension, never as the Lead.
 */

// 03:00 on 1 January: never due while the suite runs, so only run-now fires these.
const YEARLY = "0 3 1 1 *";
const NOW = "2026-12-22T00:00:00.000Z";
const script = (label: string) =>
  `export default async function gather() {\n  return { from: ${JSON.stringify(label)} };\n}\n`;

type Planted = { extensionId: string; scheduleId: string; workflowId: string; script: string };

/** One enabled installation with a script, a workflow and a schedule, as the installer writes it. */
function plant(
  db: FixtureEditor,
  name: string,
  options: { source: "builtin" | "catalog"; inline?: boolean; edited?: boolean },
): Planted {
  const ids = {
    extensionId: crypto.randomUUID(),
    scheduleId: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    script: `${name}-gather`,
  };
  const scriptId = crypto.randomUUID();
  const gather = {
    id: "gather",
    type: "swarm-script",
    config: { scriptName: ids.script, scope: "global" },
  };
  const shell = {
    id: "shell",
    type: "script",
    config: { runtime: "bash", script: "echo inline" },
    next: "gather",
  };
  const definition = {
    nodes: options.inline ? [shell, gather] : [gather],
    onNodeFailure: "fail",
  };
  const manifest = {
    name,
    description: "Built-in execution probe",
    version: "1.0.0",
    runtime: "api" as const,
    assets: {
      scripts: [{ name: ids.script, file: "scripts/gather.ts", description: "Gather" }],
      workflows: [{ file: "workflows/flow.json" }],
      schedules: [{ name: `${name}-daily`, workflow: `${name}-flow`, cronExpression: YEARLY }],
    },
  };
  const files = canonicalFiles({
    "scripts/gather.ts": script(name),
    "workflows/flow.json": JSON.stringify({ name: `${name}-flow`, definition }),
  });
  const hash = bundleContentHash(manifest, files);
  db.run(
    `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, identityMode, source, createdAt, updatedAt)
     VALUES (?, ?, ?, 'api', ?, ?, 1, 1, 1, 100, '{}', 'enabled', 0, 'principal', ?, ?, ?)`,
    [
      ids.extensionId,
      name,
      manifest.description,
      JSON.stringify(manifest),
      hash,
      options.source,
      NOW,
      NOW,
    ],
  );
  db.run(
    `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode)
     VALUES (?, ?, 1, ?, ?, ?, ?, 'principal')`,
    [
      `${ids.extensionId}-v1`,
      ids.extensionId,
      JSON.stringify(manifest),
      JSON.stringify(files),
      hash,
      NOW,
    ],
  );
  for (const [path, content] of Object.entries(files)) {
    db.run(
      `INSERT INTO extension_files (id, extensionId, path, content, contentHash) VALUES (?, ?, ?, ?, ?)`,
      [`${ids.extensionId}-${path}`, ids.extensionId, path, content, computeContentHash(content)],
    );
  }

  const source = options.edited ? script("edited") : script(name);
  db.run(
    `INSERT INTO scripts (id, key, name, scope, source, description, intent, signatureJson, contentHash, version, typeChecked)
     VALUES (?, ?, ?, 'global', ?, 'Gather', 'Gather', '{}', ?, 1, 1)`,
    [scriptId, `shared/script:${scriptId}/`, ids.script, source, computeContentHash(source)],
  );
  const live = options.edited
    ? { ...definition, nodes: definition.nodes.map((node) => ({ ...node, label: "Edited" })) }
    : definition;
  db.run(
    `INSERT INTO workflows (id, name, enabled, definition, triggers, createdAt, lastUpdatedAt)
     VALUES (?, ?, 1, ?, '[]', ?, ?)`,
    [ids.workflowId, `${name}-flow`, JSON.stringify(live), NOW, NOW],
  );
  db.run(
    `INSERT INTO scheduled_tasks (id, name, cronExpression, taskTemplate, targetType, workflowId, enabled, timezone, createdAt, lastUpdatedAt)
     VALUES (?, ?, ?, NULL, 'workflow', ?, 1, 'UTC', ?, ?)`,
    [ids.scheduleId, `${name}-daily`, YEARLY, ids.workflowId, NOW, NOW],
  );
  const assets: [string, string, string, string][] = [
    [
      "script",
      scriptId,
      ids.script,
      scriptHash({
        source: script(name),
        description: "Gather",
        intent: "Gather",
        signatureJson: "{}",
        argsJsonSchema: null,
        fsMode: "none",
      }),
    ],
    [
      "workflow",
      ids.workflowId,
      `${name}-flow`,
      workflowHash({ name: `${name}-flow`, definition, triggerSchema: null }),
    ],
    [
      "schedule",
      ids.scheduleId,
      `${name}-daily`,
      scheduleHash({
        name: `${name}-daily`,
        description: null,
        targetType: "workflow",
        workflowId: null,
        taskTemplate: null,
        scriptName: "",
        cronExpression: YEARLY,
        intervalMs: null,
        timezone: "UTC",
        scriptArgs: {},
        workflowName: `${name}-flow`,
      }),
    ],
  ];
  for (const [kind, assetId, assetName, seededHash] of assets) {
    db.run(
      `INSERT INTO extension_assets (id, extensionId, kind, assetId, name, seededHash, state, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, 'managed', ?, ?)`,
      [crypto.randomUUID(), ids.extensionId, kind, assetId, assetName, seededHash, NOW, NOW],
    );
  }
  return ids;
}

export const extensionBuiltinExecution: Scenario = {
  name: "extension-builtin-execution",
  order: 170.85,
  async run(ctx) {
    const mark = `bx${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const { fixture, result: planted } = editDbFixture(
      await loadDbFixture("base-db"),
      `extension-builtin-execution-${mark}`,
      (db) => {
        // The one-time hash conversion ran on every swarm since migration 461. Here it would turn
        // the edited assets into the user's own (`replaced`) before the scenario reads them.
        db.run(
          `INSERT OR REPLACE INTO seed_state (kind, key, seededHash) VALUES ('maintenance', 'extension-asset-hash-v2', 'complete')`,
        );
        return {
          builtin: plant(db, `${mark}-core`, { source: "builtin", inline: true }),
          edited: plant(db, `${mark}-edited`, { source: "builtin", edited: true }),
          ordinary: plant(db, `${mark}-ordinary`, { source: "catalog" }),
        };
      },
      { migrate: true },
    );
    const { builtin, edited, ordinary } = planted;
    const sut = await ctx.startFixtureSut(fixture);
    const fctx: ScenarioContext = {
      ...ctx,
      api: sut.api,
      connectMcp: sut.connectMcp,
      baseUrl: sut.baseUrl,
      db: sut.db,
    };
    try {
      await registerLead(fctx, "ext-builtin-exec");
      const workerId = await registerWorker(fctx, "ext-builtin-exec");
      const fire = (target: Planted) =>
        sut.api("POST", `/api/schedules/${target.scheduleId}/run`, { body: {} });
      /** Fire the schedule, wait for its run, and return who its script node ran as. */
      const actorOf = async (runId: string) => {
        await expectRunStatus(fctx, runId, "completed");
        const row = sut.db.get<{ agentId: string }>(
          sql`SELECT "agentId" FROM script_runs WHERE "workflowRunId" = ${runId}`,
        );
        return asString(row?.agentId, `script run of ${runId}`);
      };
      const firedActor = async (target: Planted, label: string) => {
        const fired = await fire(target);
        expectStatus(fired, [200], label);
        const runIds = asRecord(fired.json).workflowRunIds as string[] | undefined;
        return actorOf(asString(runIds?.[0], `${label} run id`));
      };
      const isLead = (agentId: string) =>
        Boolean(
          sut.db.get<{ isLead: unknown }>(sql`SELECT "isLead" FROM agents WHERE id = ${agentId}`)
            ?.isLead,
        );
      const setParams = async (params: Record<string, unknown>) =>
        expectStatus(
          await sut.api("PUT", `/api/workflows/${builtin.workflowId}`, { body: { params } }),
          [200],
          `set the workflow params to ${JSON.stringify(params)}`,
        );
      const expectNotFired = async (target: Planted, label: string) => {
        const refused = await fire(target);
        expect(
          refused.status === 500 && refused.text.includes("will not run as the lead"),
          `${label}: ${refused.status} ${refused.text.slice(0, 400)}`,
        );
      };
      /** A worker's own workflow that runs the script of an extension. */
      const callFromWorker = async (name: string, scriptName: string) => {
        const id = await createWorkflow(
          fctx,
          name,
          {
            nodes: [{ id: "call", type: "swarm-script", config: { scriptName, scope: "global" } }],
          },
          {},
          workerId,
        );
        return async () => (await triggerWorkflow(fctx, id, {}, { agentId: workerId })).runId;
      };

      // ---------------------------------------------------------------- unedited built-in content
      const lead = await firedActor(builtin, "fire the built-in schedule");
      expect(isLead(lead), `the built-in workflow ran as ${lead}, not as the Lead`);
      const runBuiltinScript = await callFromWorker("use-builtin", builtin.script);
      const asWorker = await actorOf(await runBuiltinScript());
      expect(asWorker === workerId, `the worker's workflow ran the built-in script as ${asWorker}`);

      // ---------------------------------------------------------------- params end the Lead run
      await setParams({ DEPTH: "2" });
      await expectNotFired(builtin, "a built-in workflow with params");
      await setParams({});
      expect(isLead(await firedActor(builtin, "fire after a params reset")), "params reset");

      // ---------------------------------------------------------------- edited copies
      await expectNotFired(edited, "an edited built-in workflow");
      const runEditedScript = await callFromWorker("use-edited", edited.script);
      const refused = await expectRunStatus(fctx, await runEditedScript(), "failed");
      expect(
        JSON.stringify(refused.steps).includes("differs from the active version of built-in"),
        `the edited built-in script: ${JSON.stringify(refused.steps).slice(0, 600)}`,
      );

      // ---------------------------------------------------------------- an ordinary extension
      const actor = await firedActor(ordinary, "fire the ordinary extension's schedule");
      expect(
        actor === `extension:${ordinary.extensionId}@1`,
        `the ordinary extension's workflow ran as ${actor}`,
      );

      // ---------------------------------------------------------------- a disabled built-in
      expectStatus(
        await sut.api("POST", `/api/extensions/${builtin.extensionId}/disable`),
        [200],
        "disable the built-in extension",
      );
      await expectRunStatus(fctx, await runBuiltinScript(), "failed");
      const agents = sut.db.get<{ n: number }>(
        sql`SELECT COUNT(*) AS n FROM agents WHERE name LIKE 'ext:%'`,
      );
      expect(Number(agents?.n) === 0, `built-in runs left ${agents?.n} ext: agents`);
    } finally {
      await sut.stop();
    }
  },
};
