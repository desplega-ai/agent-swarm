/**
 * An unedited asset of a built-in extension runs with the rules of the same seeded asset that no
 * extension owns (`restrictedAssetOwner` in src/extensions/principal.ts). Without the proof (an
 * edited, replaced or renamed asset, content that no stored version of the extension ships, a
 * disabled extension, another source),
 * the rules of an ordinary extension, or of the user's own content, apply.
 *
 * The script runner is stubbed: it records who each run acts as. Runs on SQLite, and on Postgres
 * under STORAGE_TX_REPLAY when STORAGE_TEST_POSTGRES_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { sql } from "@desplega/storage";
import {
  computeContentHash,
  createAgent,
  createScheduledTask,
  createWorkflow,
  getScheduledTaskByName,
  listWorkflows,
  updateScheduledTask,
  updateWorkflow,
} from "../be/db";
import { isPristine, markAssetReplaced, trackedAssetLive } from "../be/extensions/assets";
import { installExtension } from "../be/extensions/db";
import { getScript, upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { recordSeedState } from "../be/seed/state-db";
import { canonicalJson } from "../be/seed/workflows-seeder";
import appSyncRunSrc from "../be/seed-scripts/catalog/app-sync-run.ts" with { type: "text" };
import jevGateSrc from "../be/seed-scripts/catalog/heartbeat-jev-gate.ts" with { type: "text" };
import { getStorage } from "../be/storage";
import {
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import * as managedRun from "../extensions/managed-run";
import { extensionCredentialBinding } from "../extensions/principal";
import { defaultChecklistGateRunner } from "../heartbeat/heartbeat";
import { dispatchScheduleTarget } from "../scheduler/scheduler";
import * as scriptLoader from "../scripts-runtime/loader";
import * as appSync from "../tools/app-sync";
import type { ExtensionManifest, ScheduledTask, Workflow } from "../types";
import { getExecutorRegistry, initWorkflows, stopRetryPoller } from "../workflows";
import { startWorkflowExecution } from "../workflows/engine";
import { ontologyTriggerSaveError } from "../workflows/ontology-access";
import { postgres, sqlite } from "./resource-test-helpers";

const asText = (value: unknown) => value as string;
const COLLECT = "export default async function collect() {\n  return { ok: true };\n}\n";
const EDITED = "export default async function edited() {\n  return { edited: true };\n}\n";
const YEARLY = "0 3 1 1 *";
const FILES = {
  "scripts/app-sync-run.ts": asText(appSyncRunSrc),
  "scripts/heartbeat-jev-gate.ts": asText(jevGateSrc),
  "scripts/collect.ts": COLLECT,
  "workflows/dreaming.json": JSON.stringify({
    name: "dreaming",
    description: "Collect, then finish",
    definition: {
      nodes: [
        {
          id: "gather",
          type: "swarm-script",
          config: { scriptName: "dreaming-gather", scope: "global" },
        },
      ],
    },
  }),
};

function manifest(version = "1.0.0"): ExtensionManifest {
  return {
    name: "swarm-dreaming",
    description: "Built-in execution probe",
    version,
    runtime: "api",
    assets: {
      scripts: [
        { name: "app-sync-run", file: "scripts/app-sync-run.ts", description: "Sync" },
        { name: "heartbeat-jev-gate", file: "scripts/heartbeat-jev-gate.ts", description: "Gate" },
        { name: "dreaming-gather", file: "scripts/collect.ts", description: "Gather" },
      ],
      workflows: [{ file: "workflows/dreaming.json" }],
      schedules: [
        {
          name: "sync-app",
          script: "app-sync-run",
          args: { appId: "probe" },
          cronExpression: YEARLY,
        },
        { name: "dreaming-daily", workflow: "dreaming", cronExpression: YEARLY },
      ],
    },
  };
}

let leadId: string;
let workerId: string;
let extensionId: string;

const db = () => getStorage().executor;
const schedule = async (name: string) => (await getScheduledTaskByName(name))!;
const workflow = async (): Promise<Workflow> =>
  (await listWorkflows()).find((w) => w.name === "dreaming")!;
const script = async (name: string) => (await getScript({ name, scope: "global" }))!;

type Kind = "script" | "schedule" | "workflow";

/** Every run that `fire` starts: "in-process sync", or who the script runner acted as. */
async function runs(fire: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const runner = spyOn(scriptLoader, "runScript").mockImplementation(async (input) => {
    const extension = await extensionCredentialBinding(input.apiKey ?? null);
    seen.push(extension ? "extension" : input.agentId);
    return {
      result: { quiet: true },
      stdout: "",
      stderr: "",
      truncated: { stdout: false, stderr: false },
      durationMs: 1,
      exitCode: 0,
    } as Awaited<ReturnType<typeof scriptLoader.runScript>>;
  });
  const sync = spyOn(appSync, "syncAppForAgent").mockImplementation(async (agentId) => {
    seen.push(`in-process sync as ${agentId}`);
    return { ok: true, message: "synced" } as Awaited<ReturnType<typeof appSync.syncAppForAgent>>;
  });
  try {
    await fire();
  } finally {
    runner.mockRestore();
    sync.mockRestore();
  }
  return seen;
}

const fireSync = async () => dispatchScheduleTarget(await schedule("sync-app"));
const fireDreaming = async () => dispatchScheduleTarget(await schedule("dreaming-daily"));
const fireGate = () =>
  defaultChecklistGateRunner("heartbeat-jev-gate", leadId, new AbortController().signal, {
    probe: async () => null,
  });
/** Start `dreaming` directly, as the trigger routes do for `agentId`. */
const trigger = async (agentId?: string) =>
  startWorkflowExecution(await workflow(), {}, getExecutorRegistry(), {
    triggeredByAgentId: agentId,
  });

/** The step error of the newest run, or null when it completed. */
async function lastRunError(): Promise<string | null> {
  const step = await db().get<{ error: string | null }>(
    sql`SELECT error FROM workflow_run_steps ORDER BY "startedAt" DESC LIMIT 1`,
  );
  return step?.error ?? null;
}

/** Everything the seeded assets do today, by who runs each part. */
async function observe() {
  return {
    sync: await runs(fireSync),
    gate: await runs(fireGate),
    scheduledWorkflow: await runs(fireDreaming),
    workerTrigger: await runs(() => trigger(workerId)),
    agentlessTrigger: await runs(() => trigger()),
    rowEvents: await ontologyTriggerSaveError(await workflow(), {
      type: "event",
      eventName: "swarm:task.updated",
    }),
    userApp: await managedRun.appScriptBinding(
      "user-app",
      await script("dreaming-gather"),
      "app action",
    ),
  };
}

async function setSource(name: string, source: string) {
  await db().run(
    sql`UPDATE scripts SET source = ${source}, "contentHash" = ${computeContentHash(source)} WHERE name = ${name}`,
  );
}

async function markReplaced(kind: Kind, name: string) {
  const rows = await getStorage().repos.extensions.listAssets(extensionId);
  await markAssetReplaced(rows.find((row) => row.kind === kind && row.name === name)!, null);
}

/** Version 2 of the package, with other content for each asset. */
function otherVersion() {
  const other = JSON.parse(FILES["workflows/dreaming.json"]);
  other.definition.nodes[0].id = "gather-v2";
  const next = manifest("2.0.0");
  next.assets.schedules![0]!.args = { appId: "other" };
  return {
    manifest: next,
    files: {
      "scripts/app-sync-run.ts": EDITED,
      "scripts/heartbeat-jev-gate.ts": EDITED,
      "scripts/collect.ts": EDITED,
      "workflows/dreaming.json": JSON.stringify(other),
    },
    source: "builtin" as const,
    activate: true,
  };
}

for (const engine of [sqlite(), postgres()])
  describe.skipIf(engine.skip)(`execution of built-in extension assets, on ${engine.name}`, () => {
    beforeAll(async () => {
      await engine.open();
      await initWorkflows();
      setScriptEmbeddingProviderForTests({
        name: "test/noop-extension-builtin-execution",
        dimensions: 1,
        async embed() {
          return null;
        },
        async embedBatch(texts: string[]) {
          return texts.map(() => null);
        },
      });
    }, 60_000);

    afterAll(async () => {
      await stopExtensionRuntime();
      stopRetryPoller();
      setScriptEmbeddingProviderForTests(null);
      await engine.close();
    });

    beforeEach(async () => {
      await stopExtensionRuntime();
      const executor = db();
      await executor.run(sql`DELETE FROM extensions`);
      await executor.run(sql`DELETE FROM scheduled_tasks`);
      await executor.run(sql`DELETE FROM scripts`);
      await executor.run(sql`DELETE FROM workflows`);
      await executor.run(sql`DELETE FROM seed_state`);
      await executor.run(sql`DELETE FROM agents`);
      leadId = (await createAgent({ name: "lead", isLead: true, status: "idle" })).id;
      workerId = (await createAgent({ name: "worker", isLead: false, status: "idle" })).id;
      const { extension } = await installExtensionWithAssets({
        manifest: manifest(),
        files: FILES,
        source: "builtin",
      });
      extensionId = extension.id;
      await enableExtension(extensionId);
      await updateWorkflow((await workflow()).id, { enabled: true });
    }, 60_000);

    test("unedited assets run exactly as the same seeded assets that no extension owns", async () => {
      const builtin = await observe();
      expect(builtin).toEqual({
        sync: ["in-process sync as schedule"],
        gate: [leadId],
        scheduledWorkflow: [leadId],
        workerTrigger: [workerId],
        agentlessTrigger: ["workflow"],
        rowEvents: null,
        userApp: null,
      });

      // The same rows on a swarm of today: no extension, and the seeder recorded the workflow.
      await db().run(sql`DELETE FROM extensions`);
      const seeded = await workflow();
      await recordSeedState(
        "workflow",
        seeded.name,
        computeContentHash(
          canonicalJson({
            name: seeded.name,
            description: seeded.description ?? "",
            enabled: seeded.enabled,
            definition: seeded.definition,
            triggers: seeded.triggers,
            cooldown: seeded.cooldown,
            input: seeded.input,
            triggerSchema: seeded.triggerSchema,
            params: {},
            requiredParams: [],
            requires: [],
          }),
        ),
      );
      expect(await observe()).toEqual(builtin);
      const agents = await db().query<{ name: string }>(sql`SELECT name FROM agents ORDER BY name`);
      expect(agents.map((agent) => agent.name)).toEqual(["lead", "worker"]);
    }, 60_000);

    test("operator settings keep the rules, and workflow params end only the Lead run", async () => {
      await updateScheduledTask((await schedule("sync-app")).id, { cronExpression: "0 5 1 1 *" });
      await updateWorkflow((await workflow()).id, {
        description: "Operator text",
        input: { depth: "2" },
      });
      expect(await runs(fireSync)).toEqual(["in-process sync as schedule"]);
      expect(await runs(fireDreaming)).toEqual([leadId]);

      await updateWorkflow((await workflow()).id, { params: { DEPTH: "2" } });
      await expect(runs(fireDreaming)).rejects.toThrow("will not run as the lead");
      expect(await runs(() => trigger(workerId))).toEqual([workerId]);
    }, 60_000);

    test("no Lead: a scheduled built-in workflow does not run", async () => {
      await db().run(sql`DELETE FROM agents WHERE id = ${leadId}`);
      await expect(runs(fireDreaming)).rejects.toThrow("no lead to run its workflow as");
    }, 60_000);

    /** No script of the built-in extension runs with another identity than the extension. */
    async function expectRestricted() {
      await expect(runs(fireGate)).rejects.toThrow('built-in extension "swarm-dreaming"');
      await expect(runs(fireDreaming)).rejects.toThrow();
      expect(await runs(() => trigger(leadId))).toEqual([]);
      expect(await lastRunError()).toContain("did not run its script");
      expect(
        await managedRun.appScriptBinding(
          "user-app",
          await script("dreaming-gather"),
          "app action",
        ),
      ).toMatchObject({ refusal: expect.stringContaining("belongs to extension") });
      expect(
        await ontologyTriggerSaveError(await workflow(), {
          type: "event",
          eventName: "swarm:task.updated",
        }),
      ).toContain("swarm:task.updated");
    }

    test("edited scripts, schedules and workflows that are still managed are refused", async () => {
      for (const name of ["app-sync-run", "heartbeat-jev-gate", "dreaming-gather"]) {
        await setSource(name, EDITED);
      }
      const edited = await workflow();
      edited.definition.nodes[0]!.name = "Edited";
      await updateWorkflow(edited.id, { definition: edited.definition });
      // A seed hash that matches the edited row must not give it the Lead.
      const { name, description, enabled, definition, triggers } = await workflow();
      await recordSeedState(
        "workflow",
        name,
        computeContentHash(
          canonicalJson({
            name,
            description: description ?? "",
            enabled,
            definition,
            triggers,
            params: {},
            requiredParams: [],
            requires: [],
          }),
        ),
      );
      await expectRestricted();
      await expect(runs(fireDreaming)).rejects.toThrow("will not run as the lead");
      await expect(runs(fireSync)).rejects.toThrow('built-in extension "swarm-dreaming"');
    }, 60_000);

    test("a caller that holds an edited read of an unedited workflow gets no built-in rules", async () => {
      const read = await workflow();
      read.definition.nodes[0]!.name = "Edited";
      expect(await managedRun.builtinWorkflowRunsAsLead(await workflow())).toBe(true);
      expect(await managedRun.builtinWorkflowRunsAsLead(read)).toBe(false);
      const start = () =>
        startWorkflowExecution(read, {}, getExecutorRegistry(), { triggeredByAgentId: leadId });
      expect(await runs(start)).toEqual(["extension"]);
    }, 60_000);

    test("an edited schedule is refused, although its script and workflow are unedited", async () => {
      await updateScheduledTask((await schedule("sync-app")).id, { scriptArgs: { appId: "x" } });
      await updateScheduledTask((await schedule("dreaming-daily")).id, { description: "Edited" });
      await expect(runs(fireSync)).rejects.toThrow("differs from the installed package");
      await expect(runs(fireDreaming)).rejects.toThrow("differs from the installed package");
    }, 60_000);

    test("unedited content of an older stored version keeps the built-in rules", async () => {
      const before = await observe();
      // Version 2 is active, and none of its assets is written.
      await installExtension(otherVersion());
      expect(await observe()).toEqual(before);
    }, 60_000);

    test.each([
      ["scripts", "script", ["workflow", "schedule"]],
      ["workflows", "workflow", ["script", "schedule"]],
    ] as const)(
      "an upgrade with the %s switched off keeps them running",
      async (_, off, on) => {
        const hashes = async () => ({
          script: (await script("dreaming-gather")).contentHash,
          workflow: JSON.stringify((await workflow()).definition),
        });
        const before = await hashes();
        const { extension } = await installExtensionWithAssets({
          ...otherVersion(),
          builtinMeta: { enabledKinds: new Set(on) },
        });
        expect(extension.activeVersion).toBe(2);
        const after = await hashes();
        expect(after[off]).toBe(before[off]);
        const other = off === "script" ? "workflow" : "script";
        expect(after[other]).not.toBe(before[other]);

        expect(await runs(fireGate)).toEqual([leadId]);
        expect(await runs(fireDreaming)).toEqual([leadId]);
        expect(await runs(() => trigger(workerId))).toEqual([workerId]);
        expect(await runs(fireSync)).toEqual([
          off === "script" ? "in-process sync as schedule" : "schedule",
        ]);
      },
      60_000,
    );

    test("content that only another built-in extension ships proves nothing", async () => {
      const foreign = otherVersion();
      foreign.manifest.name = "swarm-other";
      await installExtension(foreign);
      // Even with a tracking row that matches the live content.
      for (const name of ["app-sync-run", "heartbeat-jev-gate", "dreaming-gather"]) {
        await setSource(name, EDITED);
        const row = (await getStorage().repos.extensions.listAssets(extensionId)).find(
          (asset) => asset.kind === "script" && asset.name === name,
        )!;
        const live = (await trackedAssetLive(row))!;
        await db().run(
          sql`UPDATE extension_assets SET "seededHash" = ${live.hash} WHERE "assetId" = ${row.assetId}`,
        );
        expect(isPristine({ ...row, seededHash: live.hash }, live)).toBe(true);
      }
      await expect(runs(fireGate)).rejects.toThrow('built-in extension "swarm-dreaming"');
      await expect(runs(fireSync)).rejects.toThrow('built-in extension "swarm-dreaming"');
      await installExtension(otherVersion());
      expect(await runs(fireGate)).toEqual([leadId]);
    }, 60_000);

    test("a disabled built-in extension proves nothing", async () => {
      await db().run(sql`UPDATE extensions SET enabled = (1 = 0)`);
      await expectRestricted();
      await expect(runs(fireSync)).rejects.toThrow("the extension is disabled");
    }, 60_000);

    test.each([
      "legacy",
      "catalog",
      "inline",
      "registry",
    ])("an ordinary extension (source %s) with the same names and content keeps its own rules", async (source) => {
      await db().run(sql`UPDATE extensions SET source = ${source}`);
      expect(await runs(fireSync)).toEqual(["extension"]);
      expect(await runs(fireDreaming)).toEqual(["extension"]);
      expect(await runs(() => trigger(leadId))).toEqual(["extension"]);
      await expect(runs(fireGate)).rejects.toThrow("runs only as that extension");
    }, 60_000);

    test("replaced assets run as the user's own content, and never as the Lead", async () => {
      await setSource("app-sync-run", EDITED);
      for (const [kind, name] of [
        ["script", "app-sync-run"],
        ["schedule", "sync-app"],
        ["schedule", "dreaming-daily"],
        ["workflow", "dreaming"],
      ] as const) {
        await markReplaced(kind, name);
      }
      expect(await runs(fireSync)).toEqual(["schedule"]);
      expect(await runs(fireDreaming)).toEqual(["workflow"]);
    }, 60_000);

    test("a built-in schedule never fires a replaced target with the operator key", async () => {
      await markReplaced("workflow", "dreaming");
      await expect(runs(fireDreaming)).rejects.toThrow("not a workflow that the extension manages");
      const edited = await workflow();
      edited.definition.nodes[0]!.name = "Edited by a worker";
      await updateWorkflow(edited.id, { definition: edited.definition }, workerId);
      await expect(runs(fireDreaming)).rejects.toThrow("not a workflow that the extension manages");
      // A workflow with a creator runs as that agent, never with the operator key.
      await db().run(sql`UPDATE workflows SET "createdByAgentId" = ${workerId}`);
      expect(await runs(fireDreaming)).toEqual([workerId]);

      await setSource("app-sync-run", EDITED);
      await markReplaced("script", "app-sync-run");
      await expect(runs(fireSync)).rejects.toThrow("not a script that the extension manages");
    }, 60_000);

    test("a renamed asset and a same-name copy get no built-in rules", async () => {
      await db().run(
        sql`UPDATE scripts SET name = 'renamed-gate' WHERE name = 'heartbeat-jev-gate'`,
      );
      const signal = new AbortController().signal;
      const gate = (name: string) =>
        runs(() => defaultChecklistGateRunner(name, leadId, signal, { probe: async () => null }));
      await expect(gate("renamed-gate")).rejects.toThrow('built-in extension "swarm-dreaming"');
      // The copy under the old name is a new row that the extension does not track.
      await upsertScriptByName({
        name: "heartbeat-jev-gate",
        scope: "global",
        source: asText(jevGateSrc),
        description: "Gate",
        intent: "Gate",
        signatureJson: "{}",
        agentId: workerId,
        typeChecked: true,
      });
      expect(await gate("heartbeat-jev-gate")).toEqual([leadId]);
    }, 60_000);

    test("a person's workflow runs the active built-in script, not a pinned older version", async () => {
      const fire = async (pinHash?: string) => {
        const { id } = await createWorkflow({
          name: `person-${crypto.randomUUID().slice(0, 8)}`,
          definition: {
            nodes: [
              {
                id: "call",
                type: "swarm-script",
                config: { scriptName: "dreaming-gather", scope: "global", pinHash },
              },
            ],
          },
          createdByAgentId: workerId,
        });
        const target: ScheduledTask = await createScheduledTask({
          name: `person-fire-${id.slice(0, 8)}`,
          cronExpression: YEARLY,
          targetType: "workflow",
          workflowId: id,
        });
        return await runs(() => dispatchScheduleTarget(target));
      };
      const { id } = await script("dreaming-gather");
      await db().run(
        sql`INSERT INTO script_versions (id, "scriptId", version, source, description, intent, "signatureJson", "contentHash", "changedAt")
            VALUES (${crypto.randomUUID()}, ${id}, 99, ${EDITED}, '', '', '{}', ${computeContentHash(EDITED)}, ${new Date().toISOString()})`,
      );
      expect(await fire()).toEqual([workerId]);
      expect(await fire(computeContentHash(COLLECT))).toEqual([workerId]);
      expect(await fire(computeContentHash(EDITED))).toEqual([]);
      expect(await lastRunError()).toContain('built-in extension "swarm-dreaming"');
    }, 60_000);
  });
