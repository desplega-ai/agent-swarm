import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AppDefinition } from "../apps/definition";
import { createApp } from "../apps/store";
import { runAppSync } from "../apps/sync";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createWorkflow,
  getAgentSkills,
  getAllAgents,
  getDbClient,
  getScheduledTaskByName,
  initDb,
  installSkill,
  listWorkflows,
  updateScheduledTask,
  updateSkill,
  updateWorkflow,
} from "../be/db";
import {
  type AssetPlan,
  assertAppLocksCover,
  ExtensionAppLocksChangedError,
  ExtensionAssetConflictError,
  isPristine,
  listAssetRows,
  trackedAssetLive,
} from "../be/extensions/assets";
import { getExtensionById, getExtensionByName } from "../be/extensions/db";
import { deleteScript, getScript, upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import * as runSaved from "../be/scripts/run-saved";
import { getStorage } from "../be/storage";
import { dispatchPre, listRegistered } from "../extensions/dispatcher";
import {
  activateVersion,
  disableExtension,
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
  uninstallExtension,
} from "../extensions/lifecycle";
import { extensionCredentialBinding } from "../extensions/principal";
import { dispatchScheduleTarget } from "../scheduler/scheduler";
import * as scriptLoader from "../scripts-runtime/loader";
import type { ExtensionManifest, ScheduledTask } from "../types";
import * as triggers from "../workflows/triggers";

const TEST_DB_PATH = "./test-extensions-assets.sqlite";

const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;
const THROWING_HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", () => {
    throw new Error("digest hook failure");
  });
};
export default extension;
`;
const SCRIPT =
  "export default async function collect(args: any) {\n  return { ok: true, args };\n}\n";
const EDITED_SCRIPT = "export default async function collect() {\n  return { edited: true };\n}\n";

type Bundle = { manifest: ExtensionManifest; files: Record<string, string> };

const WORKFLOW = `name: digest-report
description: Collect on demand
definition:
  nodes:
    - id: collect
      type: swarm-script
      config:
        scriptName: digest-collect
        scope: global
`;
const SKILL =
  "---\nname: digest-guide\ndescription: How to read the digest\n---\n\n# Digest guide\n";

function bundle(
  opts: {
    schedule?: boolean;
    weekly?: boolean;
    hooks?: string;
    script?: string;
    version?: string;
    workflow?: string | false;
    skill?: string | false;
    scheduleDescription?: string;
    /** An agent-task schedule `digest-ask`. */
    taskSchedule?: boolean;
  } = {},
): Bundle {
  const files: Record<string, string> = {
    "hooks.ts": opts.hooks ?? HOOKS,
    "scripts/collect.ts": opts.script ?? SCRIPT,
  };
  if (opts.taskSchedule) files["prompts/ask.md"] = "Summarize the digest.\n";
  if (opts.workflow) files["workflows/report.yaml"] = opts.workflow;
  if (opts.skill) {
    files["skills/digest-guide/SKILL.md"] = opts.skill;
    files["skills/digest-guide/files/sample.json"] = '{"completed": 1}';
  }
  return {
    manifest: {
      name: "digest",
      description: "Digest",
      version: opts.version ?? "1.0.0",
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: "digest-collect", file: "scripts/collect.ts", description: "Collect" }],
        ...(opts.schedule === false
          ? {}
          : {
              schedules: [
                {
                  name: "digest-daily",
                  ...(opts.scheduleDescription ? { description: opts.scheduleDescription } : {}),
                  script: "digest-collect",
                  cronExpression: "0 9 * * *",
                  args: { hours: 24 },
                },
                ...(opts.taskSchedule
                  ? [{ name: "digest-ask", task: "prompts/ask.md", cronExpression: "0 9 * * *" }]
                  : []),
                ...(opts.weekly
                  ? [
                      {
                        name: "digest-weekly",
                        script: "digest-collect",
                        cronExpression: "0 9 * * 1",
                      },
                    ]
                  : []),
              ],
            }),
        ...(opts.workflow ? { workflows: [{ file: "workflows/report.yaml" }] } : {}),
        ...(opts.skill ? { skills: [{ dir: "skills/digest-guide" }] } : {}),
      },
    },
    files,
  };
}

async function install(b: Bundle = bundle(), activate = false) {
  return await installExtensionWithAssets({ ...b, activate });
}

async function assetRows() {
  return await getDbClient().query<{ kind: string; name: string; enabledBefore: number | null }>(
    "SELECT kind, name, enabledBefore FROM extension_assets ORDER BY kind, name",
  );
}

async function extAgentId(): Promise<string | undefined> {
  return (await getAllAgents({ includeExtensions: true })).find(
    (agent) => agent.name === "ext:digest",
  )?.id;
}

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await Bun.file(TEST_DB_PATH + suffix)
      .delete()
      .catch(() => {});
  }
}

describe("extension assets", () => {
  beforeAll(async () => {
    await removeDbFiles();
    initDb(TEST_DB_PATH);
    setScriptEmbeddingProviderForTests({
      name: "test/noop-extension-assets",
      dimensions: 1,
      async embed() {
        return null;
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => null);
      },
    });
  });

  afterAll(async () => {
    await stopExtensionRuntime();
    setScriptEmbeddingProviderForTests(null);
    closeDb();
    await removeDbFiles();
  });

  beforeEach(async () => {
    await stopExtensionRuntime();
    const client = getDbClient();
    await client.run("DELETE FROM extensions");
    await client.run("DELETE FROM scheduled_tasks");
    await client.run("DELETE FROM scripts");
    await client.run("DELETE FROM workflows");
    await client.run("DELETE FROM skills");
    await client.run("DELETE FROM agents WHERE name LIKE 'ext:%'");
  });

  test("install creates the script and a disabled schedule, and no extension agent", async () => {
    const result = await install();
    expect(result.assets?.created).toEqual([
      { kind: "script", name: "digest-collect" },
      { kind: "schedule", name: "digest-daily" },
    ]);
    // A new install runs as the extension itself: no `ext:` agent, and its assets name none.
    expect(result.extension.identityMode).toBe("principal");
    expect(await extAgentId()).toBeUndefined();
    // Its version row records the same mode.
    expect(
      await getDbClient().get<{ identityMode: string }>(
        'SELECT "identityMode" FROM extension_versions WHERE "extensionId" = ? AND version = 1',
        [result.extension.id],
      ),
    ).toEqual({ identityMode: "principal" });

    const script = await getScript({ name: "digest-collect", scope: "global" });
    expect(script).toMatchObject({ createdByAgentId: null, typeChecked: true });
    const schedule = await getScheduledTaskByName("digest-daily");
    expect(schedule).toMatchObject({
      enabled: false,
      targetType: "script",
      scriptName: "digest-collect",
      scriptArgs: { hours: 24 },
      timezone: "UTC",
    });
    expect(schedule?.createdByAgentId).toBeUndefined();
    expect(schedule?.nextRunAt).toBeUndefined();
    expect(await assetRows()).toEqual([
      { kind: "schedule", name: "digest-daily", enabledBefore: 1 },
      { kind: "script", name: "digest-collect", enabledBefore: null },
    ]);

    // Reinstalling the same content is a no-op for assets.
    const again = await install();
    expect(again.contentDeduped).toBe(true);
    expect(again.assets).toMatchObject({ created: [], updated: [], skipped: [] });
  });

  test("a script that fails its typecheck writes nothing", async () => {
    await expect(
      install(
        bundle({
          script: "export default async function collect(): Promise<number> { return 'x'; }\n",
        }),
      ),
    ).rejects.toThrow("script digest-collect");
    expect(await getExtensionByName("digest")).toBeNull();
    expect(await getScript({ name: "digest-collect", scope: "global" })).toBeNull();
    expect(await assetRows()).toEqual([]);
  });

  test("a name collision with a foreign schedule fails and writes nothing", async () => {
    await createScheduledTask({
      name: "digest-daily",
      intervalMs: 60_000,
      taskTemplate: "someone else's",
    });
    await expect(install()).rejects.toThrow(
      'schedule "digest-daily" already exists and does not belong to this extension',
    );
    expect(await getExtensionByName("digest")).toBeNull();
    expect(await getScript({ name: "digest-collect", scope: "global" })).toBeNull();
    expect(await extAgentId()).toBeUndefined();
  });

  test("enable turns the schedule on, disable pauses it, and a user's choice survives", async () => {
    const { extension } = await install();
    await enableExtension(extension.id);
    let schedule = await getScheduledTaskByName("digest-daily");
    expect(schedule?.enabled).toBe(true);
    expect(schedule?.nextRunAt).toBeString();

    await disableExtension(extension.id);
    schedule = await getScheduledTaskByName("digest-daily");
    expect(schedule?.enabled).toBe(false);
    expect(schedule?.nextRunAt).toBeUndefined();

    // Enable, then the user turns the schedule off while the extension runs.
    await enableExtension(extension.id);
    await updateScheduledTask(schedule!.id, { enabled: false, nextRunAt: null });
    await disableExtension(extension.id);
    await enableExtension(extension.id);
    expect((await getScheduledTaskByName("digest-daily"))?.enabled).toBe(false);

    // Re-enabling an already enabled extension (boot, reload) leaves live state alone.
    await updateScheduledTask(schedule!.id, { enabled: true });
    await enableExtension(extension.id);
    expect((await getScheduledTaskByName("digest-daily"))?.enabled).toBe(true);
  });

  test("the scheduled script runs as the extension itself", async () => {
    const { extension } = await install();
    await enableExtension(extension.id);
    // The credential is stored (as a hash), so any API replica resolves it while the run lasts.
    let duringRun: unknown;
    const runScript = spyOn(scriptLoader, "runScript").mockImplementation(async (input) => {
      duringRun = await extensionCredentialBinding(input.apiKey ?? null);
      return { exitCode: 0, stdout: "", stderr: "" } as Awaited<
        ReturnType<typeof scriptLoader.runScript>
      >;
    });
    try {
      await dispatchScheduleTarget((await getScheduledTaskByName("digest-daily"))!);
      expect(runScript).toHaveBeenCalledTimes(1);
      const scheduleRun = await getDbClient().get<{ id: string }>(
        "SELECT id FROM script_runs WHERE scheduleId = ?",
        [(await getScheduledTaskByName("digest-daily"))!.id],
      );
      // Rows that its calls create point back at the schedule's script run.
      expect(duringRun).toMatchObject({
        extensionId: extension.id,
        version: 1,
        provenance: { sourceScriptRunId: scheduleRun?.id },
      });
      const input = runScript.mock.calls[0]?.[0];
      // No agent, no operator key and no deployment credentials: an extension credential.
      expect(input).toMatchObject({
        agentId: "",
        args: { hours: 24 },
        source: SCRIPT,
        egressSecrets: [],
        apiConnections: [],
        mcpConnections: [],
      });
      expect(input?.apiKey).toStartWith("aseext_");
      // Released when the run ends.
      expect(await extensionCredentialBinding(input?.apiKey ?? null)).toBeNull();
      expect(
        await getDbClient().get<{ agentId: string }>(
          "SELECT agentId FROM script_runs WHERE scheduleId = ?",
          [(await getScheduledTaskByName("digest-daily"))!.id],
        ),
      ).toEqual({ agentId: `extension:${extension.id}@1` });

      // A script that differs from the package never runs with the extension identity.
      await upsertScriptByName({
        name: "digest-collect",
        scope: "global",
        source: EDITED_SCRIPT,
        description: "Collect",
        intent: "Collect",
        signatureJson: "{}",
        embeddingMode: "skip",
      });
      await expect(
        dispatchScheduleTarget((await getScheduledTaskByName("digest-daily"))!),
      ).rejects.toThrow('the script "digest-collect" differs from the installed package');
      expect(runScript).toHaveBeenCalledTimes(1);
    } finally {
      runScript.mockRestore();
    }
  });

  test("uninstall deletes pristine assets and detaches edited ones", async () => {
    const { extension } = await install();
    await upsertScriptByName({
      name: "digest-collect",
      scope: "global",
      source: EDITED_SCRIPT,
      description: "Collect",
      intent: "Collect",
      signatureJson: "{}",
      embeddingMode: "skip",
    });
    expect(await uninstallExtension(extension.id)).toEqual({
      deleted: [{ kind: "schedule", name: "digest-daily" }],
      detached: [{ kind: "script", name: "digest-collect" }],
    });
    expect(await getExtensionByName("digest")).toBeNull();
    expect(await getScheduledTaskByName("digest-daily")).toBeNull();
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.source).toBe(
      EDITED_SCRIPT,
    );
    expect(await assetRows()).toEqual([]);
    // A principal-mode install never had an extension agent.
    expect(await extAgentId()).toBeUndefined();
  });

  test("upgrades update pristine assets and keep edited ones", async () => {
    const { extension } = await install();
    const updatedScript = SCRIPT.replace("ok: true", "ok: 1");
    const staged = await install(bundle({ script: updatedScript, version: "1.1.0" }));
    expect(staged.assets).toBeNull();
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.source).toBe(SCRIPT);

    await activateVersion(extension.id, 2);
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.source).toBe(
      updatedScript,
    );

    // A user edit is never overwritten by the next upgrade.
    await upsertScriptByName({
      name: "digest-collect",
      scope: "global",
      source: EDITED_SCRIPT,
      description: "Collect",
      intent: "Collect",
      signatureJson: "{}",
      embeddingMode: "skip",
    });
    const result = await install(bundle({ script: SCRIPT, version: "1.2.0" }), true);
    expect(result.assets?.skipped).toEqual([{ kind: "script", name: "digest-collect" }]);
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.source).toBe(
      EDITED_SCRIPT,
    );
  });

  test("a script edited only in its metadata is kept on upgrade and uninstall", async () => {
    const { extension } = await install();
    const installed = (await getScript({ name: "digest-collect", scope: "global" }))!;
    await upsertScriptByName({
      name: "digest-collect",
      scope: "global",
      source: installed.source,
      description: "My own description",
      intent: installed.intent,
      signatureJson: installed.signatureJson,
      argsJsonSchema: installed.argsJsonSchema,
      embeddingMode: "skip",
    });

    const upgrade = await install(bundle({ version: "2.0.0" }), true);
    expect(upgrade.assets?.skipped).toEqual([{ kind: "script", name: "digest-collect" }]);
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.description).toBe(
      "My own description",
    );

    expect(await uninstallExtension(extension.id)).toEqual({
      deleted: [{ kind: "schedule", name: "digest-daily" }],
      detached: [{ kind: "script", name: "digest-collect" }],
    });
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.description).toBe(
      "My own description",
    );
  });

  test("a script deleted and recreated under the same name is not the extension's", async () => {
    const { extension } = await install();
    const installed = (await getScript({ name: "digest-collect", scope: "global" }))!;
    await deleteScript({ name: "digest-collect", scope: "global" });
    // Same name, source and metadata: only the id differs.
    const { script: replacement } = await upsertScriptByName({
      name: "digest-collect",
      scope: "global",
      source: installed.source,
      description: installed.description,
      intent: installed.intent,
      signatureJson: installed.signatureJson,
      argsJsonSchema: installed.argsJsonSchema,
      embeddingMode: "skip",
    });
    expect(replacement.id).not.toBe(installed.id);

    // An upgrade must not adopt it.
    await expect(install(bundle({ version: "2.0.0" }), true)).rejects.toThrow(
      'script "digest-collect" already exists and does not belong to this extension',
    );

    // Uninstall must not delete it.
    expect(await uninstallExtension(extension.id)).toEqual({
      deleted: [{ kind: "schedule", name: "digest-daily" }],
      detached: [],
    });
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.id).toBe(replacement.id);
  });

  test("a schedule pointed at another target is kept on uninstall", async () => {
    const { extension } = await install();
    const schedule = (await getScheduledTaskByName("digest-daily"))!;
    // scriptName stays stored; only the target changes.
    await updateScheduledTask(schedule.id, {
      targetType: "agent-task",
      taskTemplate: "Summarize yesterday",
    });
    expect((await getScheduledTaskByName("digest-daily"))?.scriptName).toBe("digest-collect");

    expect(await uninstallExtension(extension.id)).toEqual({
      deleted: [{ kind: "script", name: "digest-collect" }],
      detached: [{ kind: "schedule", name: "digest-daily" }],
    });
    expect(await getScheduledTaskByName("digest-daily")).toMatchObject({
      id: schedule.id,
      targetType: "agent-task",
    });
  });

  test("dropping a schedule description keeps the schedule pristine", async () => {
    const { extension } = await install(bundle({ scheduleDescription: "Daily digest" }));
    await install(bundle({ version: "2.0.0" }));
    await activateVersion(extension.id, 2);
    expect((await getScheduledTaskByName("digest-daily"))?.description).toBe("");

    // The update wrote "" for the missing description: still the extension's own write.
    const again = await install(bundle({ version: "3.0.0" }), true);
    expect(again.assets).toMatchObject({ updated: [], skipped: [] });
    expect(await uninstallExtension(extension.id)).toMatchObject({
      deleted: [
        { kind: "schedule", name: "digest-daily" },
        { kind: "script", name: "digest-collect" },
      ],
      detached: [],
    });
  });

  test("activating a version without the schedule deletes it", async () => {
    const { extension } = await install();
    await install(bundle({ schedule: false, version: "2.0.0" }));
    expect(await getScheduledTaskByName("digest-daily")).not.toBeNull();

    await activateVersion(extension.id, 2);
    expect(await getScheduledTaskByName("digest-daily")).toBeNull();
    expect(await assetRows()).toEqual([
      { kind: "script", name: "digest-collect", enabledBefore: null },
    ]);
  });

  test("workflows and skills are created disabled and follow the extension's enabled state", async () => {
    const { extension, assets } = await install(bundle({ workflow: WORKFLOW, skill: SKILL }));
    // Workflows before schedules: a schedule can target a workflow of the same package.
    expect(assets?.created).toEqual([
      { kind: "script", name: "digest-collect" },
      { kind: "workflow", name: "digest-report" },
      { kind: "schedule", name: "digest-daily" },
      { kind: "skill", name: "digest-guide" },
    ]);
    const workflow = (await listWorkflows()).find((w) => w.name === "digest-report");
    expect(workflow).toMatchObject({ enabled: false });
    expect(workflow?.createdByAgentId).toBeUndefined();
    expect((await listWorkflows({ enabled: true })).map((w) => w.name)).not.toContain(
      "digest-report",
    );

    const skill = await getDbClient().get<{
      id: string;
      scope: string;
      ownerAgentId: string | null;
      isEnabled: number;
      systemDefault: number;
      isComplex: number;
    }>(
      "SELECT id, scope, ownerAgentId, isEnabled, systemDefault, isComplex FROM skills WHERE name = ?",
      ["digest-guide"],
    );
    // Complex, or a worker refresh skips its bundled files.
    expect(skill).toMatchObject({
      scope: "global",
      ownerAgentId: null,
      isEnabled: 0,
      systemDefault: 0,
      isComplex: 1,
    });
    const files = await getDbClient().query<{ path: string }>(
      "SELECT path FROM skill_files WHERE skillId = ?",
      [skill!.id],
    );
    expect(files.map((file) => file.path)).toEqual(["sample.json"]);

    // Installed on an agent, a disabled extension skill still does not resolve.
    const reader = await createAgent({ name: "digest-reader", isLead: false, status: "idle" });
    await installSkill(reader.id, skill!.id);
    const names = async () => (await getAgentSkills(reader.id)).map((s) => s.name);
    expect(await names()).not.toContain("digest-guide");

    await enableExtension(extension.id);
    expect((await listWorkflows({ enabled: true })).map((w) => w.name)).toContain("digest-report");
    expect(await names()).toContain("digest-guide");

    await disableExtension(extension.id);
    expect((await listWorkflows({ enabled: true })).map((w) => w.name)).not.toContain(
      "digest-report",
    );
    expect(await names()).not.toContain("digest-guide");

    // All four kinds survive disable -> enable, and a user's choice sticks.
    await enableExtension(extension.id);
    await updateSkill(skill!.id, { isEnabled: false });
    await disableExtension(extension.id);
    await enableExtension(extension.id);
    expect(await names()).not.toContain("digest-guide");
    expect((await listWorkflows({ enabled: true })).map((w) => w.name)).toContain("digest-report");
    expect((await getScheduledTaskByName("digest-daily"))?.enabled).toBe(true);
    await disableExtension(extension.id);

    // Reinstalling the same bundle leaves every asset alone.
    const again = await install(bundle({ workflow: WORKFLOW, skill: SKILL }));
    expect(again.assets).toMatchObject({ created: [], updated: [], skipped: [] });

    expect(await uninstallExtension(extension.id)).toEqual({
      // Dependents first: a schedule goes before the workflow it can target.
      deleted: [
        { kind: "skill", name: "digest-guide" },
        { kind: "schedule", name: "digest-daily" },
        { kind: "workflow", name: "digest-report" },
        { kind: "script", name: "digest-collect" },
      ],
      detached: [],
    });
    expect((await listWorkflows()).map((w) => w.name)).not.toContain("digest-report");
    expect(await getDbClient().get("SELECT id FROM skills WHERE name = 'digest-guide'")).toBeNull();
  });

  test.each([
    ["description", { description: "edited by a user" }],
    ["scope", { scope: "swarm" as const }],
    ["model", { model: "opus" }],
  ])("a skill whose %s a user edited is kept on upgrade and detached on uninstall", async (_field, edit) => {
    const { extension } = await install(bundle({ skill: SKILL }));
    const skill = await getDbClient().get<{ id: string }>(
      "SELECT id FROM skills WHERE name = 'digest-guide'",
    );
    await updateSkill(skill!.id, edit);

    const upgraded = await install(
      bundle({ skill: SKILL.replace("# Digest guide", "# Digest guide v2"), version: "2.0.0" }),
      true,
    );
    expect(upgraded.assets?.skipped).toEqual([{ kind: "skill", name: "digest-guide" }]);
    expect(await uninstallExtension(extension.id)).toMatchObject({
      detached: [{ kind: "skill", name: "digest-guide" }],
    });
    expect(
      await getDbClient().get("SELECT content FROM skills WHERE name = 'digest-guide'"),
    ).toEqual({ content: SKILL });
  });

  test("an upgrade clears skill metadata the new version drops", async () => {
    const withModel = SKILL.replace("description:", "model: opus\ndescription:");
    const { extension } = await install(bundle({ skill: withModel }));
    await install(bundle({ skill: SKILL, version: "2.0.0" }));
    await activateVersion(extension.id, 2);
    expect(await getDbClient().get("SELECT model FROM skills WHERE name = 'digest-guide'")).toEqual(
      {
        model: null,
      },
    );
    const again = await install(bundle({ skill: SKILL, version: "3.0.0" }), true);
    expect(again.assets).toMatchObject({ updated: [], skipped: [] });
  });

  test("uninstall detaches an edited workflow and keeps it", async () => {
    const { extension } = await install(bundle({ workflow: WORKFLOW }));
    const workflow = (await listWorkflows()).find((w) => w.name === "digest-report")!;
    await updateWorkflow(workflow.id, { description: "edited by a user" });
    expect(await uninstallExtension(extension.id)).toMatchObject({
      detached: [{ kind: "workflow", name: "digest-report" }],
    });
    expect((await listWorkflows()).find((w) => w.name === "digest-report")?.description).toBe(
      "edited by a user",
    );
  });

  test("a skill name used anywhere else is a collision", async () => {
    await getDbClient().run(
      `INSERT INTO skills (id, name, description, content, type, scope, createdAt, lastUpdatedAt)
       VALUES (?, 'digest-guide', 'someone else', '---', 'personal', 'swarm', datetime('now'), datetime('now'))`,
      [crypto.randomUUID()],
    );
    await expect(install(bundle({ skill: SKILL }))).rejects.toThrow(
      'skill "digest-guide" already exists and does not belong to this extension',
    );
    expect(await getExtensionByName("digest")).toBeNull();
  });

  async function extensionAssetState() {
    // The extension's own rows: a foreign one with the same name is not tracked.
    const tracked = async (kind: string) =>
      (
        await getDbClient().get<{ assetId: string }>(
          "SELECT assetId FROM extension_assets WHERE kind = ?",
          [kind],
        )
      )?.assetId ?? "";
    const workflowId = await tracked("workflow");
    const workflow = (await listWorkflows()).find((w) => w.id === workflowId);
    const skill = await getDbClient().get<{ isEnabled: number }>(
      "SELECT isEnabled FROM skills WHERE id = ?",
      [await tracked("skill")],
    );
    const schedule = await getScheduledTaskByName("digest-daily");
    return {
      schedule: schedule ? { enabled: schedule.enabled, nextRunAt: schedule.nextRunAt } : null,
      workflow: workflow ? workflow.enabled : null,
      skill: skill ? skill.isEnabled === 1 : null,
    };
  }

  test.each([
    "schedule",
    "workflow",
    "skill",
  ] as const)("a %s conflict on activation keeps an enabled extension on its old version", async (kind) => {
    const { extension } = await install(
      bundle({
        workflow: kind === "workflow" ? false : WORKFLOW,
        skill: kind === "skill" ? false : SKILL,
      }),
    );
    await enableExtension(extension.id);
    await install(
      bundle({ weekly: kind === "schedule", workflow: WORKFLOW, skill: SKILL, version: "2.0.0" }),
    );
    if (kind === "schedule") {
      await createScheduledTask({
        name: "digest-weekly",
        intervalMs: 60_000,
        taskTemplate: "someone else's",
      });
    } else if (kind === "workflow") {
      await createWorkflow({
        name: "digest-report",
        description: "someone else's",
        definition: { nodes: [] },
      });
    } else {
      await getDbClient().run(
        `INSERT INTO skills (id, name, description, content, type, scope, createdAt, lastUpdatedAt)
           VALUES (?, 'digest-guide', 'someone else', '---', 'personal', 'swarm', datetime('now'), datetime('now'))`,
        [crypto.randomUUID()],
      );
    }
    const before = await extensionAssetState();
    expect(before).toEqual({
      schedule: { enabled: true, nextRunAt: expect.any(String) },
      workflow: kind === "workflow" ? null : true,
      skill: kind === "skill" ? null : true,
    });

    await expect(activateVersion(extension.id, 2)).rejects.toBeInstanceOf(
      ExtensionAssetConflictError,
    );

    expect(await getExtensionById(extension.id)).toMatchObject({
      enabled: true,
      status: "enabled",
      activeVersion: 1,
    });
    expect(listRegistered().map((loaded) => loaded.record.id)).toEqual([extension.id]);
    expect(await extensionAssetState()).toEqual(before);
    expect((await assetRows()).every((row) => row.enabledBefore === null)).toBe(true);
    // The foreign asset is untouched.
    if (kind === "schedule") {
      expect((await getScheduledTaskByName("digest-weekly"))?.taskTemplate).toBe("someone else's");
    } else if (kind === "workflow") {
      expect(
        (await listWorkflows()).filter((w) => w.name === "digest-report").map((w) => w.description),
      ).toEqual(["someone else's"]);
    } else {
      expect(
        await getDbClient().get("SELECT description FROM skills WHERE name = 'digest-guide'"),
      ).toEqual({ description: "someone else" });
    }
  });

  test("auto-disable pauses schedules, workflows and skills and a later enable restores them", async () => {
    const saved = process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES;
    process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES = "3";
    try {
      const { extension } = await install(
        bundle({ hooks: THROWING_HOOKS, workflow: WORKFLOW, skill: SKILL }),
      );
      await enableExtension(extension.id);
      expect(await extensionAssetState()).toEqual({
        schedule: { enabled: true, nextRunAt: expect.any(String) },
        workflow: true,
        skill: true,
      });

      for (let attempt = 0; attempt < 3; attempt++) {
        await dispatchPre("pre.task.create", {
          options: {},
          description: "start",
          origin: "rest",
        });
      }

      expect(await getExtensionById(extension.id)).toMatchObject({
        enabled: false,
        status: "auto-disabled",
      });
      expect(await extensionAssetState()).toEqual({
        schedule: { enabled: false, nextRunAt: undefined },
        workflow: false,
        skill: false,
      });

      await enableExtension(extension.id);
      expect(await extensionAssetState()).toEqual({
        schedule: { enabled: true, nextRunAt: expect.any(String) },
        workflow: true,
        skill: true,
      });
    } finally {
      if (saved === undefined) delete process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES;
      else process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES = saved;
    }
  });
  test("a script-target schedule with a task type from before the managed lock stays pristine", async () => {
    await install();
    const schedule = (await getScheduledTaskByName("digest-daily"))!;
    // The managed lock refuses this write (taskType is a package field), so only a row written
    // before the lock holds it. A script target never hashes a task type.
    await updateScheduledTask(schedule.id, { taskType: "ops-review" });

    const upgraded = await install(
      bundle({ script: SCRIPT.replace("ok: true", "ok: 2"), version: "2.0.0" }),
      true,
    );
    expect(upgraded.assets).toMatchObject({ skipped: [] });
    expect((await getScheduledTaskByName("digest-daily"))?.taskType).toBe("ops-review");
    expect(
      await getDbClient().get<{ state: string }>(
        "SELECT state FROM extension_assets WHERE kind = 'schedule'",
      ),
    ).toEqual({ state: "managed" });
  });

  test("a workflow bound to an agent-task schedule never runs as a legacy ext: agent", async () => {
    const { extension } = await install(bundle({ taskSchedule: true }));
    await enableExtension(extension.id);
    const schedule = (await getScheduledTaskByName("digest-ask"))!;
    // A schedule that a legacy installation wrote keeps its `ext:` agent after the switch to
    // principal mode. Legacy versions declare script targets only, so only a planted row is an
    // agent-task schedule with that creator.
    const extAgent = await createAgent({ name: "ext:digest", isLead: false, status: "idle" });
    await getDbClient().run("UPDATE scheduled_tasks SET createdByAgentId = ? WHERE id = ?", [
      extAgent.id,
      schedule.id,
    ]);
    let bound: ScheduledTask | undefined;
    const trigger = spyOn(triggers, "handleScheduleTrigger").mockImplementation(
      async (_id, binding) => {
        bound = binding;
        return [];
      },
    );
    try {
      const fired = await dispatchScheduleTarget((await getScheduledTaskByName("digest-ask"))!);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(bound?.createdByAgentId).toBeUndefined();
      // No bound workflow: the extension creates the task as itself, not as the `ext:` agent.
      expect(fired.task?.creatorAgentId).toBe(`extension:${extension.id}@1`);
    } finally {
      trigger.mockRestore();
    }
  });
  // The lock set of a lifecycle call is read before its locks and its transaction. Another
  // install, upgrade or uninstall can commit in between; e2e cannot order two such calls, so
  // this calls the in-transaction check with stale sets.
  test("the app lock re-check refuses a lock set that misses an app or a model", async () => {
    const definition = {
      models: { notes: { columns: { text: { kind: "string" } } } },
      queries: {},
      actions: {},
      pages: {
        main: { root: "root", elements: { root: { type: "Stack", props: {}, children: [] } } },
      },
      defaultPage: "main",
    };
    const app = JSON.stringify({
      format: "swarm-app-bundle/v1",
      app: { id: crypto.randomUUID(), name: "applock-board", definition },
      rows: {},
      scripts: [],
    });
    const { extension } = await install({
      manifest: {
        name: "applock",
        description: "App lock probe",
        version: "1.0.0",
        runtime: "api",
        assets: { apps: [{ file: "apps/board.json" }] },
      },
      files: { "apps/board.json": app },
    });
    const appId = (
      await getDbClient().get<{ assetId: string }>(
        "SELECT assetId FROM extension_assets WHERE extensionId = ? AND kind = 'app'",
        [extension.id],
      )
    )?.assetId;
    expect(appId).toBeString();
    const full = new Map([[appId!, new Set(["notes"])]]);
    await assertAppLocksCover(extension.id, null, full);
    await expect(assertAppLocksCover(extension.id, null, new Map())).rejects.toBeInstanceOf(
      ExtensionAppLocksChangedError,
    );
    await expect(
      assertAppLocksCover(extension.id, null, new Map([[appId!, new Set<string>()]])),
    ).rejects.toBeInstanceOf(ExtensionAppLocksChangedError);
    // A plan model the locks miss: an upgrade that adds a model must lock it too.
    const plan = { apps: [{ name: "applock-board", definition: { models: { tags: {} } } }] };
    await expect(
      assertAppLocksCover(extension.id, plan as unknown as AssetPlan, full),
    ).rejects.toBeInstanceOf(ExtensionAppLocksChangedError);
  });

  // The e2e sees the 400 of each door; only a spy sees that the engine runs no package code under
  // any identity (the Lead is the fallback run-as identity of an owner-less script).
  test("a sync of a principal package script source refuses before any run", async () => {
    const { extension } = await install();
    expect(extension.identityMode).toBe("principal");
    await createAgent({ name: "sync-lead", isLead: true, status: "idle" });
    const script = (await getScript({ name: "digest-collect", scope: "global" }))!;
    const app = await createApp({
      name: "user-feed",
      definition: {
        models: {
          feed: {
            columns: { key: { kind: "string" } },
            sources: { pull: { connector: "script", scriptId: script.id, joinKey: "key" } },
          },
        },
        queries: {},
        actions: {},
        pages: {
          main: { root: "root", elements: { root: { type: "Stack", props: {}, children: [] } } },
        },
        defaultPage: "main",
      } as unknown as AppDefinition,
    });
    const run = spyOn(runSaved, "runSavedScriptAsAgent");
    try {
      // The engine itself, below the doors that answer 400: the pass fails before any run.
      const result = await runAppSync({ appId: app.id });
      expect(result.ok).toBe(false);
      expect(result.passes[0]?.error).toContain("extension_script_not_runnable");
      expect(run).not.toHaveBeenCalled();
    } finally {
      run.mockRestore();
    }
  });
  // PostgreSQL stores apps.definition as jsonb, which reorders object keys (shorter first, then
  // bytewise). SQLite keeps them, so this rewrites the stored row the way jsonb would.
  test("an app read back in jsonb key order stays pristine, unchanged and deletable", async () => {
    const jsonbOrder = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(jsonbOrder);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, nested]) => [key, jsonbOrder(nested)]),
      );
    };
    const page = (title: string) => ({
      title,
      root: "root",
      elements: { root: { type: "Stack", props: {}, children: [] } },
    });
    const definition = {
      models: { notes: { columns: { title: { kind: "string" }, id2: { kind: "string" } } } },
      queries: {},
      actions: {},
      pages: { overview: page("Overview"), a: page("A") },
      defaultPage: "overview",
    };
    const app = JSON.stringify({
      format: "swarm-app-bundle/v1",
      app: { id: crypto.randomUUID(), name: "jsonb-board", definition },
      rows: {},
      scripts: [],
    });
    const packaged: Bundle = {
      manifest: {
        name: "jsonb",
        description: "jsonb probe",
        version: "1.0.0",
        runtime: "api",
        assets: { apps: [{ file: "apps/board.json" }] },
      },
      files: { "apps/board.json": app },
    };
    const { extension } = await install(packaged);
    const client = getDbClient();
    const stored = (await client.get<{ id: string; definition: string }>(
      "SELECT a.id, a.definition FROM apps a JOIN extension_assets e ON e.assetId = a.id WHERE e.extensionId = ?",
      [extension.id],
    ))!;
    const reordered = JSON.stringify(jsonbOrder(JSON.parse(stored.definition)));
    expect(reordered).not.toBe(stored.definition);
    await client.run("UPDATE apps SET definition = ? WHERE id = ?", [reordered, stored.id]);

    const row = (await listAssetRows(extension.id)).find((asset) => asset.kind === "app")!;
    const live = await trackedAssetLive(row);
    expect(live && isPristine(row, live)).toBe(true);
    const again = await install(packaged);
    expect(again.assets?.updated ?? []).toEqual([]);
    const removed = await uninstallExtension(extension.id);
    expect(removed.deleted).toContainEqual({ kind: "app", name: "jsonb-board" });
  });

  // The re-check runs only if each lifecycle call wires it into its transaction: a managed app
  // row committed after the lock set was read must refuse install, activation and uninstall.
  test("install, activation and uninstall re-check the app locks in their transaction", async () => {
    const { extension } = await install();
    const storage = getStorage();
    const extensions = storage.repos.extensions;
    const transaction = storage.transaction.bind(storage);
    const listAssets = extensions.listAssets.bind(extensions);
    let listed = false;
    let inject = false;
    const injected: string[] = [];
    const listSpy = spyOn(extensions, "listAssets").mockImplementation(async (id) => {
      listed = true;
      return listAssets(id);
    });
    const txSpy = spyOn(storage, "transaction").mockImplementation(async (fn, opts) => {
      if (inject && listed && !storage.inTransaction()) {
        inject = false;
        const id = crypto.randomUUID();
        injected.push(id);
        await transaction(() =>
          extensions.upsertAsset({
            id,
            extensionId: extension.id,
            kind: "app",
            assetId: crypto.randomUUID(),
            name: `digest-race-${injected.length}`,
            seededHash: "x",
            state: "managed",
            enabledBefore: null,
            actor: null,
            now: new Date().toISOString(),
          }),
        );
      }
      return transaction(fn, opts);
    });
    const race = async (call: () => Promise<unknown>) => {
      listed = false;
      inject = true;
      await expect(call()).rejects.toBeInstanceOf(ExtensionAppLocksChangedError);
      await getDbClient().run("DELETE FROM extension_assets WHERE id = ?", [injected.at(-1)!]);
    };
    try {
      await race(() =>
        installExtensionWithAssets({ ...bundle({ version: "1.1.0" }), activate: true }),
      );
      await race(() => activateVersion(extension.id, 1));
      await race(() => uninstallExtension(extension.id));
    } finally {
      txSpy.mockRestore();
      listSpy.mockRestore();
    }
    expect(injected).toHaveLength(3);
  });
});
