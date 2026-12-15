import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "../db";
import { type ApiClient, asRecord, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";
import { callTool, registerLead, withMcp } from "./core-helpers";
import {
  allowInlineBundles,
  installedAssetId,
  installInlineBundle,
} from "./extensions-asset-kinds";

const source = "export default async function run() { return 1; }";
const edit = "export default async function run() { return 2; }";
const guide = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: Guide\n---\n${body}\n`;

async function checkWorker(api: ApiClient, id: string) {
  const controller = await api("POST", "/api/runtime-controllers", {
    body: { name: "lock-controller", kind: "docker", placement: "remote" },
  });
  expectStatus(controller, [200], "create offline controller");
  const pool = await api("POST", "/api/runtime-pools", {
    body: {
      name: "lock-pool",
      kind: "docker",
      placements: [asRecord(asRecord(controller.json).controller).id],
      image: "e2e-api-only",
      lifecycle: "per-task",
      maxRuntimes: 1,
    },
  });
  expectStatus(pool, [200], "create offline pool");
  const poolId = asString(asRecord(asRecord(pool.json).pool).id, "pool ID");
  const worker = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
    body: { name: "lock-worker", agentProfile: { id, revision: 1 } },
  });
  expectStatus(worker, [200], "copy managed profile");
  const workerId = asString(asRecord(asRecord(worker.json).agent).id, "worker ID");
  const path = `/api/agents/${workerId}/profile`;
  expectStatus(
    await api("PUT", path, { body: { claudeMd: "Local instructions" } }),
    [200],
    "edit independent worker",
  );
  return workerId;
}

async function checkImports(fixture: FixtureSut, name: string) {
  const path = await mkdtemp(join(tmpdir(), "e2e-managed-import-"));
  const { db } = fixture;
  const id = "lock-import";
  try {
    await Bun.write(
      join(path, "swarm-import.yaml"),
      JSON.stringify({
        scripts: [{ name: `${name}-run`, file: "run.ts", description: "Unrelated import" }],
        skills: [
          { id: "guide", dir: "guide" },
          { id: "control", dir: "control" },
        ],
        workflows: [{ id: "flow", file: "flow.json" }],
      }),
    );
    await Bun.write(join(path, "run.ts"), edit);
    await Bun.write(join(path, "guide/SKILL.md"), guide(`${name}-guide`, "Import"));
    await Bun.write(
      join(path, "flow.json"),
      JSON.stringify({
        name: `${name}-flow`,
        definition: {
          nodes: [{ id: "changed", type: "agent-task", config: { template: "Import" } }],
        },
      }),
    );
    for (const revision of [1, 2]) {
      await Bun.write(
        join(path, "control/SKILL.md"),
        guide(`${name}-control`, `Control ${revision}`),
      );
      await fixture.restart({
        env: {
          SWARM_IMPORT_SOURCES: JSON.stringify([
            { id, type: "dir", path, onConflict: "overwrite" },
          ]),
        },
      });
      const log = await fixture.log();
      for (const kind of ["script", "skill", "workflow"])
        expect(
          log.includes(`[import:${id}] conflict ${kind} `),
          `missing ${kind} conflict on import ${revision}`,
        );
      const claims = db.query<{ itemKey: string }>(
        sql`SELECT "itemKey" FROM import_items WHERE "sourceId" = ${id}`,
      );
      expect(
        claims.length === 1 && claims[0]?.itemKey === "control",
        "overwrite claimed a managed asset",
      );
      expect(
        db
          .get<{ content: string }>(
            sql`SELECT content FROM skills WHERE name = ${`${name}-control`}`,
          )
          ?.content.includes(`Control ${revision}`),
        "ordinary import failed",
      );
      expect(
        db.get<{ source: string }>(
          sql`SELECT source FROM scripts WHERE name = ${`${name}-run`} AND scope = 'global'`,
        )?.source === source,
        "import changed the global script",
      );
      expect(
        db
          .get<{ content: string }>(sql`SELECT content FROM skills WHERE name = ${`${name}-guide`}`)
          ?.content.includes("Original"),
        "import changed the managed guide",
      );
      expect(
        db
          .get<{ definition: string }>(
            sql`SELECT definition FROM workflows WHERE name = ${`${name}-flow`}`,
          )
          ?.definition.includes("swarm-script"),
        "import changed the managed workflow",
      );
    }
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

async function checkIndependentWrites(fixture: FixtureSut, name: string, profileId: string) {
  const { api } = fixture;
  const local = `${name}-local`;
  const workflow = await api("POST", "/api/workflows", {
    body: {
      name: local,
      enabled: false,
      definition: {
        nodes: [{ id: "wait", type: "wait", config: { mode: "time", durationMs: 1 } }],
      },
    },
  });
  expectStatus(workflow, [201], "create independent workflow");
  const workflowId = asString(asRecord(workflow.json).id, "local workflow ID");
  expectStatus(
    await api("PUT", `/api/workflows/${workflowId}`, { body: { name: `${local}-changed` } }),
    [200],
    "rename unowned workflow",
  );
  const schedule = await api("POST", "/api/schedules", {
    body: {
      name: local,
      targetType: "workflow",
      workflowId,
      enabled: false,
      cronExpression: "0 3 * * *",
    },
  });
  expectStatus(schedule, [201], "create independent schedule");
  const scheduleId = asString(asRecord(schedule.json).id, "local schedule ID");
  const saved = await api("PUT", `/api/schedules/${scheduleId}`, {
    body: { description: "Edited", enabled: true, cronExpression: "0 4 * * *" },
  });
  expectStatus(saved, [200], "edit an independent schedule that targets a disabled workflow");
  const row = asRecord(saved.json);
  expect(
    row.description === "Edited" && row.enabled === true && row.cronExpression === "0 4 * * *",
    "independent schedule lost local settings",
  );
  expectStatus(
    await api("DELETE", `/api/schedules/${scheduleId}`),
    [200],
    "delete independent schedule",
  );

  const skill = await api("POST", "/api/skills", {
    body: { scope: "global", content: guide(local, "Original") },
  });
  expectStatus(skill, [201], "create independent skill");
  const skillId = asString(asRecord(asRecord(skill.json).skill).id, "local skill ID");
  expectStatus(
    await api("PUT", `/api/skills/${skillId}`, { body: { content: guide(local, "Edited") } }),
    [200],
    "edit independent skill content",
  );
  const id = crypto.randomUUID();
  await fixture.restart({
    offline: [
      sql`INSERT INTO agent_profiles (id,name,description,payload,revision,"createdAt","updatedAt")
    SELECT ${id},${local},description,payload,1,"createdAt","updatedAt" FROM agent_profiles WHERE id = ${profileId}`,
    ],
  });
  const edited = await api("PATCH", `/api/agent-profiles/${id}`, {
    body: { revision: 1, description: "Edited" },
  });
  expectStatus(edited, [200], "edit independent profile");
  expect(asRecord(edited.json).revision === 2, "independent profile revision did not advance");
  return workflowId;
}

// Reproduce the full PUT from the schedule edit dialog, including absent text and target defaults.
function dashboardSave(row: Record<string, unknown>, cronExpression: string) {
  return {
    name: row.name,
    targetType: row.targetType,
    taskTemplate: "",
    workflowId: null,
    scriptName: row.scriptName,
    scriptArgs: row.scriptArgs ?? null,
    cronExpression,
    intervalMs: null,
    description: row.description ?? "",
    taskType: row.taskType ?? "",
    tags: row.tags,
    priority: row.priority,
    targetAgentId: null,
    timezone: row.timezone,
    model: null,
    modelTier: null,
    params: row.params ?? {},
  };
}

export const extensionsManagedLock: Scenario = {
  name: "extensions-managed-lock",
  order: 174.8,
  async run(parent) {
    const fixture = await parent.startFixtureSut("base-db", {
      ...parent.llm.env,
      RUNTIME_POOLS_ENABLED: "true",
    });
    try {
      await exercise({ ...parent, ...fixture }, fixture);
    } finally {
      await fixture.stop();
    }
  },
};

async function exercise(ctx: ScenarioContext, fixture: FixtureSut) {
  const { api, db } = fixture;
  const name = `lock-${ctx.nonce}`;
  const lead = await registerLead(ctx, "lock");
  await allowInlineBundles(ctx);
  const scriptName = `${name}-run`;
  const skillName = `${name}-guide`;
  const manifest = {
    name,
    description: "Managed asset checks",
    version: "1.0.0",
    runtime: "api",
    assets: {
      scripts: [{ name: scriptName, file: "run.ts", description: "Run" }],
      schedules: [
        {
          name: `${name}-daily`,
          script: scriptName,
          cronExpression: "0 5 * * *",
          args: { revision: 1 },
        },
      ],
      workflows: [{ file: "flow.json" }],
      skills: [{ dir: "guide" }],
      agentProfiles: [{ name: `${name}-worker`, dir: "worker" }],
    },
  };
  const config = { scriptName, scope: "global" };
  const files = {
    "run.ts": source,
    "flow.json": JSON.stringify({
      name: `${name}-flow`,
      definition: { nodes: [{ id: "run", type: "swarm-script", config }] },
    }),
    "guide/SKILL.md": guide(skillName, "Original"),
    "guide/files/guide.md": "Original file",
    "worker/config.json": JSON.stringify({
      name: "fixture-worker",
      displayName: "Worker",
      description: "Inert profile",
      version: "1.0.0",
      category: "community",
      icon: "code",
      author: "Fixture",
      createdAt: "2026-12-15",
      lastUpdatedAt: "2026-12-15",
      agentDefaults: { role: "worker", capabilities: [], maxTasks: 1 },
      files: {},
    }),
  };
  const id = asString((await installInlineBundle(ctx, manifest, files)).id, "installation ID");
  const extension = `/api/extensions/${id}`;
  const [scriptId, scheduleId, workflowId, skillId, profileId] = (
    ["script", "schedule", "workflow", "skill", "agent-profile"] as const
  ).map((kind) => installedAssetId(ctx, id, kind));
  const schedule = `/api/schedules/${scheduleId}`;
  const workflow = `/api/workflows/${workflowId}`;
  const skill = `/api/skills/${skillId}`;
  const profile = `/api/agent-profiles/${profileId}`;
  const script = `/api/scripts/${scriptName}?scope=global`;
  const get = async (path: string) => {
    const response = await api("GET", path, { agentId: lead });
    expectStatus(response, [200], `read ${path}`);
    return asRecord(response.json);
  };
  const refuse = async (method: string, path: string, body?: object) => {
    const result = await api(method, path, { agentId: lead, body });
    expectStatus(result, [403], `refuse ${method} ${path}`);
    const value = asRecord(result.json);
    expect(
      value.code === "managed_by_extension" &&
        value.extensionId === id &&
        value.extensionName === name &&
        typeof value.error === "string",
      `incorrect managed refusal for ${method} ${path}: ${result.text.slice(0, 200)}`,
    );
  };
  expectStatus(await api("POST", `${extension}/enable`), [200], "enable package");
  const fields = asRecord((await get(profile)).managedBy).operatorFields;
  expect(Array.isArray(fields) && !fields.length, "managed profiles have no operator fields");
  const workerId = await checkWorker(api, profileId!);
  const denied = await api("POST", "/api/scripts/upsert", {
    agentId: workerId,
    body: { name: scriptName, scope: "global", source: edit },
  });
  expectStatus(denied, [403], "reject a worker before exposing ownership");
  expect(
    !Object.hasOwn(asRecord(denied.json), "extensionId") && !denied.text.includes(name),
    "an unauthorized response exposed ownership",
  );
  expectStatus(
    await api("POST", "/api/scripts/upsert", {
      agentId: lead,
      body: { name: scriptName, scope: "global", source, description: "Run", intent: "Run" },
    }),
    [200],
    "allow unchanged global script metadata",
  );
  const original = await get(schedule);
  const save = dashboardSave(original, "0 8 * * *");
  expectStatus(
    await api("PUT", schedule, { body: save }),
    [200],
    "save cron through dashboard payload",
  );
  await refuse("PUT", schedule, { ...save, description: "Overwrite", cronExpression: "0 9 * * *" });
  const after = await get(schedule);
  expect(
    after.cronExpression === save.cronExpression && after.description === original.description,
    "mixed save changed stored fields",
  );
  expectStatus(
    await api("PATCH", schedule, { body: { params: { report: "weekly" } } }),
    [200],
    "set schedule params",
  );
  expectStatus(
    await api("PUT", workflow, { body: { input: { report: "weekly" }, enabled: false } }),
    [200],
    "change workflow input and enablement",
  );
  expectStatus(await api("PUT", skill, { body: { isEnabled: false } }), [200], "disable skill");
  expectStatus(
    await api("PATCH", `/api/assets/script/${scriptId}/key`, { body: { key: "shared/lock/" } }),
    [200],
    "change script key",
  );
  const scriptChange = { name: scriptName, scope: "global", source: edit };
  const skillChange = { content: guide(skillName, "Edited") };
  const node = { config: { ...config, args: { changed: true } } };
  const patch = { update: [{ nodeId: "run", node }] };
  const profileChange = { revision: 1, description: "Edited" };
  await refuse("POST", "/api/scripts/upsert", scriptChange);
  await refuse("PATCH", schedule, { description: "Edited" });
  await refuse("PUT", workflow, { name: `${name}-changed` });
  await refuse("PATCH", workflow, patch);
  await refuse("PATCH", `${workflow}/nodes/run`, node);
  await refuse("PUT", skill, { ...skillChange, isEnabled: true });
  await refuse("POST", `${skill}/files`, { files: [{ path: "guide.md", content: "Changed" }] });
  await refuse("PUT", `${skill}/files/guide.md`, { content: "Changed" });
  await refuse("DELETE", `${skill}/files/guide.md`);
  await refuse("POST", "/api/skills/sync-remote", { skillId, force: true });
  await refuse("PATCH", profile, profileChange);
  expectStatus(
    await api("PUT", skill, { body: { unknown: true } }),
    [400],
    "reject unknown skill fields",
  );
  for (const path of [script, schedule, workflow, skill, profile]) {
    await refuse("DELETE", path, path === profile ? { revision: 1 } : undefined);
    await get(path === script ? `/api/scripts/${scriptId}` : path);
  }
  await withMcp(ctx, lead, async (connection) => {
    const cases: [string, Record<string, unknown>][] = [
      ["script-upsert", scriptChange],
      ["script-delete", { name: scriptName, scope: "global" }],
      ["update-schedule", { scheduleId, description: "Changed" }],
      ["patch-schedule", { scheduleId, description: "Changed" }],
      ["delete-schedule", { scheduleId }],
      ["update-workflow", { id: workflowId, name: `${name}-changed` }],
      ["patch-workflow", { id: workflowId, ...patch }],
      ["patch-workflow-node", { id: workflowId, nodeId: "run", ...node }],
      ["delete-workflow", { id: workflowId }],
      ["skill-update", { skillId, ...skillChange }],
      ["skill-delete", { skillId }],
      ["skill-sync-remote", { skillId, force: true }],
      ["agent-profile-update", { id: profileId, ...profileChange }],
      ["agent-profile-delete", { id: profileId, revision: 1 }],
    ];
    for (const [tool, args] of cases) {
      const result = await callTool(connection, tool, args);
      expect(
        result.isError &&
          result.data.reason === "managed_by_extension" &&
          result.data.forkTool === "asset-fork" &&
          result.data.extensionId === id &&
          result.data.extensionName === name &&
          String(result.data.nudge).includes("asset-fork"),
        `${tool} missed the lock: ${result.text.slice(0, 240)}`,
      );
    }
  });
  expect(
    (await get(skill)).isEnabled === false &&
      asRecord((await get(`${skill}/files/guide.md`)).file).content === "Original file",
    "skill write was not atomic",
  );
  expect(
    asRecord((await get(workflow)).input).report === "weekly" &&
      (await get(workflow)).enabled === false,
    "workflow settings changed",
  );
  expect(asRecord((await get(schedule)).params).report === "weekly", "schedule params changed");
  expectStatus(await api("POST", `${schedule}/run`), [200], "run schedule");
  expect((await get(schedule)).lastRunAt !== original.lastRunAt, "system did not record the run");
  expectStatus(
    await api("POST", "/api/scripts/upsert", {
      agentId: lead,
      body: { ...scriptChange, scope: "agent" },
    }),
    [200],
    "allow same-name private script",
  );
  expectStatus(
    await api("POST", "/api/scripts/upsert", {
      agentId: lead,
      body: { ...scriptChange, scope: "agent", source },
    }),
    [200],
    "allow independent script edit",
  );
  const independentId = await checkIndependentWrites(fixture, name, profileId!);
  await checkImports(fixture, name);
  const changed = {
    ...manifest,
    version: "2.0.0",
    assets: {
      ...manifest.assets,
      workflows: [...manifest.assets.workflows, { file: "parent.json" }],
      schedules: manifest.assets.schedules.map((s) => ({ ...s, args: { revision: 2 } })),
    },
  };
  // An upgrade can refer to an existing sibling by its installed ID.
  const parentName = `${name}-parent`;
  const nested = (body: object) =>
    JSON.stringify({
      name: parentName,
      definition: {
        nodes: [
          {
            id: "fan",
            type: "foreach",
            config: { over: [{ id: "one" }], itemKey: "id", concurrency: 1, body },
          },
        ],
      },
    });
  await installInlineBundle(ctx, changed, {
    ...files,
    "parent.json": nested({ type: "sub-workflow", config: { workflowId } }),
  });
  const parentPath = `/api/workflows/${installedAssetId(ctx, id, "workflow", parentName)}`;
  const toggleParent = (enabled: boolean) => api("PUT", parentPath, { body: { enabled } });
  expectStatus(await toggleParent(false), [200], "disable parent workflow");
  const unavailable = await toggleParent(true);
  expectStatus(unavailable, [400], "check disabled child in foreach");
  expect(unavailable.text.includes(`${name}-flow`), "missing child diagnostic");
  expectStatus(await api("PUT", workflow, { body: { enabled: true } }), [200], "enable child");
  expectStatus(await toggleParent(true), [200], "accept installed sibling in foreach");
  expectStatus(await toggleParent(false), [200], "disable before changing dependency");
  await installInlineBundle(
    ctx,
    { ...changed, version: "3.0.0" },
    {
      ...files,
      "parent.json": nested({
        type: "swarm-script",
        config: { scriptName: `${name}-missing`, scope: "global" },
      }),
    },
  );
  const missing = await toggleParent(true);
  expectStatus(missing, [400], "check missing script in foreach");
  expect(missing.text.includes(`${name}-missing`), "missing nested script diagnostic");
  expectStatus(
    await api("PUT", `/api/workflows/${independentId}`, { body: { enabled: true } }),
    [200],
    "enable independent child",
  );
  await installInlineBundle(
    ctx,
    { ...changed, version: "4.0.0" },
    {
      ...files,
      "parent.json": nested({ type: "sub-workflow", config: { workflowId: independentId } }),
    },
  );
  const unrelated = await toggleParent(true);
  expectStatus(unrelated, [400], "reject an independent child inside foreach");
  expect(unrelated.text.includes("same active installation"), "wrong child identity diagnostic");
  await refuse("PUT", schedule, { ...save, cronExpression: "0 11 * * *" });
  const updated = await get(schedule);
  expect(
    asRecord(updated.scriptArgs).revision === 2 && updated.cronExpression === save.cronExpression,
    "stale form changed the upgrade",
  );
  expectStatus(await api("POST", `${extension}/disable`), [200], "disable package");
  for (const path of [schedule, workflow])
    expectStatus(
      await api("PUT", path, { body: { enabled: true } }),
      [400],
      "refuse disabled parent",
    );
  expectStatus(await api("POST", `${schedule}/run`), [400], "reject manual schedule");
  expectStatus(
    await api("POST", `${workflow}/trigger`, { body: {} }),
    [400],
    "reject manual trigger",
  );
  expectStatus(await api("DELETE", extension), [200], "remove managed assets");
  expect(
    db.get<{ source: string }>(
      sql`SELECT source FROM scripts WHERE name=${scriptName} AND scope='agent' AND "scopeId"=${lead}`,
    )?.source === source,
    "uninstall changed the private script with the same name",
  );
  for (const path of [`/api/scripts/${scriptId}`, schedule, workflow, skill, profile])
    expectStatus(await api("GET", path, { agentId: lead }), [404], `remove ${path}`);
  expect(
    db.get<{ claudeMd: string }>(sql`SELECT "claudeMd" FROM agents WHERE id = ${workerId}`)
      ?.claudeMd === "Local instructions",
    "uninstall changed worker instructions",
  );
}
