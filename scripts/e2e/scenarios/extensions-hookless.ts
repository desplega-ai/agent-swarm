import { sql } from "../db";

type ExtensionManifest = {
  name: string;
  description: string;
  version: string;
  runtime: "api";
  assets: {
    hooks?: string;
    scripts?: Array<{ name: string; description: string; file: string }>;
    schedules?: Array<{ name: string; script: string; intervalMs: number }>;
    workflows?: Array<{ file: string }>;
    skills?: Array<{ dir: string }>;
    agentProfiles?: Array<{ name: string; dir: string }>;
  };
};

import {
  type ApiClient,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { callTool } from "./platformb-helpers";
import { withIndependentProfile } from "./profile-fixture";
import { registerLead, registerWorker } from "./slack-helpers";
import { expectRunStatus, triggerWorkflow, waitForRun } from "./workflow-helpers";

const SCRIPT = `import type { ScriptContext } from "swarm-sdk";
export default async function run(_args: unknown, ctx: ScriptContext) {
  if ((_args as { retryProbe?: boolean }).retryProbe) {
    const attempt = await ctx.swarm.kv_incr({ key: "retry-attempt" }) as { data?: { entry?: { value?: number } } };
    if (Number(attempt.data?.entry?.value) === 1) throw new Error("synthetic first attempt");
  }
  const state = await ctx.swarm.kv_incr({ key: "runs" });
  const tasks = await ctx.swarm.task_list({ limit: 1 });
  return { state, tasks };
}`;

// Keep the first installation's context in the API process across uninstall.
const CAPTURE_HOOK = `import type { ApiCtx, SwarmExtension } from "swarm-extension";
import { z } from "zod";
export const config = z.object({ label: z.string().optional() });
const extension: SwarmExtension = (api) => {
  const saved = globalThis as { __priorHookContext?: ApiCtx };
  api.on("post.task.created", async ({ task }, ctx) => {
    if (task.task === "Capture the installation context") {
      saved.__priorHookContext = ctx;
      await ctx.state.incr("captured");
    }
    if (task.task === "Check the previous installation" && saved.__priorHookContext) {
      const previous = saved.__priorHookContext;
      delete saved.__priorHookContext;
      try {
        await previous.state.incr("stale");
      } catch (error) {
        if (error instanceof Error && error.name === "ExtensionAbortedError") {
          await ctx.state.incr("refused");
        }
      }
    }
  });
};
export default extension;`;

function skill(name: string): string {
  return `---\nname: ${name}-guide\ndescription: Synthetic extension guide\n---\n# Guide\nUse the bundled script.\n`;
}

async function install(
  ctx: ScenarioContext,
  manifest: ExtensionManifest,
  files: Record<string, string>,
  agentId?: string,
) {
  const response = await ctx.api("POST", "/api/extensions/install", {
    agentId,
    body: { manifest, files },
  });
  expectStatus(response, [200], `install ${manifest.name}`);
  const extension = asRecord(asRecord(response.json).extension);
  expect(extension.source === "inline", "inline installation has the wrong source");
  return extension;
}

async function action(ctx: ScenarioContext, id: string, operation: string, body?: unknown) {
  const response = await ctx.api("POST", `/api/extensions/${id}/${operation}`, { body });
  expectStatus(response, [200], `${operation} extension`);
  return asRecord(asRecord(response.json).extension);
}

function inventory(ctx: ScenarioContext): string {
  return JSON.stringify(
    ctx.db.query(
      sql`SELECT id, name, role, "isLead", "maxTasks", capabilities FROM agents ORDER BY id`,
    ),
  );
}

function assetId(ctx: ScenarioContext, extensionId: string, kind: string, name?: string): string {
  const rows = ctx.db.query<{ assetId: string; name: string }>(
    sql`SELECT "assetId", name FROM extension_assets WHERE "extensionId" = ${extensionId} AND kind = ${kind}`,
  );
  const row = name ? rows.find((row) => row.name === name) : rows[0];
  expect(row, `missing managed ${kind}`);
  return row.assetId;
}

const assetCollections = {
  script: "scripts",
  schedule: "schedules",
  workflow: "workflows",
  skill: "skills",
  "agent-profile": "agent-profiles",
} as const;

type AssetKind = keyof typeof assetCollections;

function expectManagedBy(
  row: Record<string, unknown>,
  kind: AssetKind,
  extensionId?: string,
  extensionName?: string,
) {
  if (kind !== "agent-profile")
    expect(row.replaces === null, `${kind} must expose null replacement`);
  else expect(row.replaces == null, "agent profiles cannot replace seeded assets");
  if (!extensionId) {
    expect(row.managedBy === null, `${kind} must expose null ownership`);
    return;
  }
  const owner = asRecord(row.managedBy);
  expect(
    owner.extensionId === extensionId && owner.extensionName === extensionName,
    `${kind} ownership differs`,
  );
  expect(Array.isArray(owner.operatorFields), `${kind} has no operator fields`);
  const fields = owner.operatorFields as string[];
  expect(
    kind === "agent-profile"
      ? fields.length === 0
      : fields.includes(
          { script: "key", schedule: "params", workflow: "input", skill: "isEnabled" }[kind],
        ),
    `${kind} operator fields differ`,
  );
}

async function checkExternalInputs(
  ctx: ScenarioContext,
  leadId: string,
  manifest: ExtensionManifest,
  files: Record<string, string>,
) {
  const state = () =>
    JSON.stringify([
      ctx.db.query(sql`SELECT * FROM extensions ORDER BY id`),
      ctx.db.query(sql`SELECT * FROM extension_versions ORDER BY id`),
      ctx.db.query(sql`SELECT * FROM extension_assets ORDER BY id`),
      ctx.db.query(sql`SELECT * FROM extension_files ORDER BY "extensionId", path`),
      ctx.db.query(
        sql`SELECT * FROM extension_permissions ORDER BY "extensionId", version, operation`,
      ),
    ]);
  const installed = ctx.db.get<{ id: string }>(
    sql`SELECT id FROM extensions WHERE name = ${manifest.name}`,
  )!;
  const connection = await ctx.connectMcp(leadId);
  try {
    const allowed = await callTool(connection, "extension-install", { manifest, files });
    expect(
      !allowed.isError && allowed.data.success === true,
      "the Lead cannot install an ordinary manifest through MCP",
    );
    const before = state();
    const reject = async (body: Record<string, unknown>, label: string) => {
      expectStatus(await ctx.api("POST", "/api/extensions/install", { body }), [400], label);
      const tool = await callTool(connection, "extension-install", body);
      expect(tool.isError, `${label}: MCP accepted the input`);
      expect(state() === before, `${label}: refusal changed the installation`);
    };
    for (const source of ["legacy", "inline", "catalog", "builtin"]) {
      await reject({ manifest, files, source }, `reject inline source override ${source}`);
      await reject(
        { template: "worker-profiles", source },
        `reject catalog source override ${source}`,
      );
      await reject(
        { manifest: { ...manifest, source }, files },
        `reject manifest source override ${source}`,
      );
      expectStatus(
        await ctx.api("PATCH", `/api/extensions/${installed.id}`, { body: { source } }),
        [400],
        `reject source metadata override ${source}`,
      );
      expect(state() === before, "source metadata override changed the installation");
    }
    for (const [field, value] of Object.entries({
      systemDefault: true,
      userInvocable: true,
      autoEnableCandidate: true,
      adoptHashes: ["0".repeat(64)],
      retired: [{ kind: "script", name: `${manifest.name}-run` }],
    })) {
      await reject(
        { manifest: { ...manifest, [field]: value }, files },
        `reject trusted manifest field ${field}`,
      );
    }
    for (const [kind, field, value] of [
      ["scripts", "adoptHashes", ["0".repeat(64)]],
      ["schedules", "autoEnableCandidate", true],
      ["skills", "systemDefault", true],
      ["skills", "userInvocable", true],
    ] as const) {
      await reject(
        {
          manifest: {
            ...manifest,
            assets: {
              ...manifest.assets,
              [kind]: [{ ...manifest.assets[kind]![0], [field]: value }],
            },
          },
          files,
        },
        `reject trusted ${kind} field ${field}`,
      );
    }
    const unprefixed = `unprefixed-${ctx.nonce}`;
    for (const kind of ["scripts", "schedules", "agentProfiles"] as const) {
      await reject(
        {
          manifest: {
            ...manifest,
            assets: {
              ...manifest.assets,
              [kind]: [{ ...manifest.assets[kind]![0], name: unprefixed }],
              ...(kind === "scripts" ? { schedules: [] } : {}),
            },
          },
          files,
        },
        `reject unprefixed ordinary ${kind}`,
      );
    }
    const workflowPath = manifest.assets.workflows![0]!.file;
    await reject(
      {
        manifest,
        files: {
          ...files,
          [workflowPath]: JSON.stringify({ ...JSON.parse(files[workflowPath]!), name: unprefixed }),
        },
      },
      "reject an unprefixed ordinary workflow",
    );
    const skillPath = `${manifest.assets.skills![0]!.dir}/SKILL.md`;
    await reject(
      { manifest, files: { ...files, [skillPath]: skill(unprefixed) } },
      "reject an unprefixed ordinary skill",
    );
  } finally {
    await connection.close();
  }
}

async function checkReservedSources(ctx: ScenarioContext) {
  // Prepare an installation from before the name reservation. Enable the
  // content kinds only after the two ordinary parent records exist.
  const kinds = (value: string) => ({
    SEED_SCRIPTS_ENABLED: value,
    SEED_SKILLS_ENABLED: value,
    SEED_WORKFLOWS_ENABLED: value,
    SEED_SCHEDULES_ENABLED: value,
  });
  const fixture = await ctx.startFixtureSut("empty", {
    ...ctx.llm.env,
    ...kinds("false"),
    EXTENSION_ALLOW_INLINE_INSTALL: "true",
  });
  let connection: Awaited<ReturnType<ScenarioContext["connectMcp"]>> | undefined;
  try {
    const files = { "hooks.ts": "export default () => {};" };
    const manifest = (name: string) => ({
      name,
      description: "Reserved source conflict fixture",
      version: "1.0.0",
      runtime: "api",
      assets: { hooks: "hooks.ts" },
    });
    const conflicts: Array<{ id: string; name: string; source: string }> = [];
    for (const [name, source] of [
      ["swarm-core", "inline"],
      ["swarm-reports", "legacy"],
    ] as const) {
      const response = await fixture.api("POST", "/api/extensions/install", {
        body: { manifest: manifest(`conflict-${source}-${ctx.nonce}`), files },
      });
      expectStatus(response, [200], "prepare an ordinary installation before reserving its name");
      conflicts.push({
        id: asString(asRecord(asRecord(response.json).extension).id, "conflict ID"),
        name,
        source,
      });
    }
    const jsonColumn = (value: unknown) =>
      fixture.db.engine === "postgres"
        ? sql`${JSON.stringify(value)}::text::jsonb`
        : sql`${JSON.stringify(value)}`;
    await fixture.restart({
      offline: conflicts.flatMap((row) => {
        const historical = manifest(row.name);
        // Recreate the historical ordinary snapshot with its original digest format.
        const digest = new Bun.CryptoHasher("sha256")
          .update(JSON.stringify({ manifest: historical, files }))
          .digest("hex");
        return [
          sql`UPDATE extensions SET name = ${row.name}, source = ${row.source}, "manifestJson" = ${jsonColumn(historical)}, "contentHash" = ${digest} WHERE id = ${row.id}`,
          sql`UPDATE extension_versions SET "manifestJson" = ${jsonColumn(historical)}, "contentHash" = ${digest} WHERE "extensionId" = ${row.id}`,
          sql`UPDATE extension_permissions SET "contentHash" = ${digest} WHERE "extensionId" = ${row.id}`,
        ];
      }),
    });
    const catalog = await fixture.api("POST", "/api/extensions/install", {
      body: { template: "worker-profiles" },
    });
    expectStatus(catalog, [200], "install a catalog package beside historical conflicts");
    const catalogRow = asRecord(asRecord(catalog.json).extension);
    expect(catalogRow.source === "catalog", "the catalog package has the wrong source");
    const sources = [
      ...conflicts,
      {
        id: asString(catalogRow.id, "catalog ID"),
        name: "worker-profiles",
        source: "catalog",
      },
    ];
    const leadId = await registerLead({ ...ctx, api: fixture.api }, `reserved-source-${ctx.nonce}`);
    connection = await fixture.connectMcp(leadId);
    const state = () =>
      JSON.stringify([
        fixture.db.query(sql`SELECT * FROM extensions ORDER BY id`),
        fixture.db.query(sql`SELECT * FROM extension_versions ORDER BY id`),
        fixture.db.query(sql`SELECT * FROM extension_files ORDER BY "extensionId", path`),
        fixture.db.query(
          sql`SELECT * FROM extension_permissions ORDER BY "extensionId", version, operation`,
        ),
      ]);
    const before = state();
    for (const name of [
      "swarm-core",
      "swarm-dev-workflow",
      "swarm-dreaming",
      "swarm-reports",
      "swarm-github",
      "swarm-integrations",
    ]) {
      for (const body of [{ manifest: manifest(name), files }, { template: name }]) {
        expectStatus(
          await fixture.api("POST", "/api/extensions/install", { body }),
          [409],
          `refuse reserved installation ${name}`,
        );
        const tool = await callTool(connection, "extension-install", body);
        expect(
          tool.isError && tool.text.includes("reserved"),
          `MCP did not refuse reserved installation ${name}`,
        );
        expect(state() === before, "reserved installation changed existing content or provenance");
      }
    }
    expectStatus(
      await fixture.api("POST", "/api/extensions/install", {
        body: { template: `unknown-${ctx.nonce}` },
      }),
      [404],
      "unknown ordinary catalog names remain missing",
    );
    for (const row of sources) {
      const read = await fixture.api("GET", `/api/extensions/${row.id}`);
      expectStatus(read, [200], "read the preserved reserved conflict");
      const extension = asRecord(asRecord(read.json).extension);
      expect(
        extension.name === row.name && extension.source === row.source,
        "reserved conflict changed identity or source",
      );
      expectStatus(
        await fixture.api("PATCH", `/api/extensions/${row.id}`, { body: { priority: 17 } }),
        [200],
        "edit ordinary conflict metadata",
      );
    }
    await connection.close();
    connection = undefined;
    await fixture.restart({ env: kinds("true") });
    const stats = await fixture.api("GET", "/api/stats");
    expectStatus(stats, [200], "read readiness after a reserved name conflict");
    const status = asRecord(asRecord(stats.json).builtinExtensions);
    expect(
      status.enabled === true &&
        status.degraded === true &&
        JSON.stringify(status.requiredFailures) === '["swarm-core"]',
      "a conflicting required installation did not degrade readiness",
    );
    expect(
      fixture.db.get(
        sql`SELECT id FROM extensions WHERE name = 'swarm-dev-workflow' AND source = 'builtin'`,
      ),
      "the name conflict blocked an independent group",
    );
    for (const conflict of conflicts) {
      expect(
        !fixture.db.get(sql`SELECT id FROM extension_assets WHERE "extensionId" = ${conflict.id}`),
        "a reserved name granted ownership to an ordinary installation",
      );
    }
    const listed = await fixture.api("GET", "/api/extensions");
    expectStatus(listed, [200], "list sources after restart");
    for (const conflict of sources) {
      const row = asRecords(listed.json, "extensions").find((row) => row.id === conflict.id);
      expect(
        row?.source === conflict.source &&
          row.priority === 17 &&
          row.required === false &&
          row.activeVersion === 1,
        "metadata edit or restart changed ordinary provenance",
      );
    }
  } finally {
    await connection?.close();
    await fixture.stop();
  }
}

async function checkAssetOwnership(
  api: ApiClient,
  kind: AssetKind,
  id: string,
  extensionId?: string,
  extensionName?: string,
) {
  const collection = assetCollections[kind];
  for (const fields of ["slim", "full"]) {
    const listed = await api("GET", `/api/${collection}?fields=${fields}`);
    expectStatus(listed, [200], `list ${kind} ${fields}`);
    const rows =
      kind === "workflow"
        ? (listed.json as unknown[]).map(asRecord)
        : asRecords(listed.json, kind === "agent-profile" ? "profiles" : collection);
    const row = rows.find((row) => row.id === id);
    expect(row, `${kind} is absent from the ${fields} list`);
    expectManagedBy(row, kind, extensionId, extensionName);
    if (kind === "schedule") {
      const dashboard = await api("GET", `/api/scheduled-tasks?fields=${fields}`);
      expectStatus(dashboard, [200], `dashboard schedule list ${fields}`);
      const schedule = asRecords(dashboard.json, "scheduledTasks").find((item) => item.id === id);
      expect(schedule, `schedule is absent from the dashboard ${fields} list`);
      expectManagedBy(schedule, kind, extensionId, extensionName);
    }
    const content = {
      script: "source",
      schedule: "taskTemplate",
      workflow: "definition",
      skill: "content",
      "agent-profile": "files",
    }[kind];
    if (fields === "slim" && kind === "skill")
      expect(row.content === "", "slim skill list exposes content");
    else if (fields === "slim" || kind === "script" || kind === "agent-profile")
      expect(!Object.hasOwn(row, content), `${kind} list exposes ${content}`);
  }
  const detail = await api("GET", `/api/${collection}/${id}`);
  expectStatus(detail, [200], `resolve ${kind} detail link`);
  const row = kind === "script" ? asRecord(asRecord(detail.json).script) : asRecord(detail.json);
  expect(row.id === id, `${kind} detail link resolves to a different ID`);
  expectManagedBy(row, kind, extensionId, extensionName);
}

async function checkIndependentAssets(ctx: ScenarioContext, leadId: string) {
  const name = `e2e-independent-${ctx.nonce}`;
  const cleanup: Array<[string, string]> = [];
  try {
    const script = await ctx.api("POST", "/api/scripts/upsert", {
      agentId: leadId,
      body: { name, scope: "global", source: "export default function run() { return 1; }" },
    });
    expectStatus(script, [200], "create independent script");
    cleanup.push([`/api/scripts/${name}?scope=global`, leadId]);
    const scripts = await ctx.api("GET", "/api/scripts?scope=global");
    expectStatus(scripts, [200], "find independent script");
    const scriptId = asString(
      asRecords(scripts.json, "scripts").find((row) => row.name === name)?.id,
      "independent script ID",
    );
    await checkAssetOwnership(ctx.api, "script", scriptId);
    const schedule = await ctx.api("POST", "/api/schedules", {
      agentId: leadId,
      body: {
        name,
        targetType: "script",
        scriptName: name,
        intervalMs: 86_400_000,
        enabled: false,
      },
    });
    expectStatus(schedule, [201], "create independent schedule");
    expectManagedBy(asRecord(schedule.json), "schedule");
    const scheduleId = asString(asRecord(schedule.json).id, "independent schedule ID");
    cleanup.push([`/api/schedules/${scheduleId}`, leadId]);
    await checkAssetOwnership(ctx.api, "schedule", scheduleId);
    const workflowBody = {
      name,
      enabled: false,
      definition: {
        nodes: [{ id: "wait", type: "wait", config: { mode: "time", durationMs: 1 } }],
      },
    };
    const workflow = await ctx.api("POST", "/api/workflows", {
      body: workflowBody,
      headers: { "Idempotency-Key": `${name}-create` },
    });
    expectStatus(workflow, [201], "create independent workflow");
    expectManagedBy(asRecord(workflow.json), "workflow");
    const workflowId = asString(asRecord(workflow.json).id, "independent workflow ID");
    cleanup.push([`/api/workflows/${workflowId}`, leadId]);
    const replay = await ctx.api("POST", "/api/workflows", {
      body: workflowBody,
      headers: { "Idempotency-Key": `${name}-create` },
    });
    expectStatus(replay, [201], "replay independent workflow create");
    expectManagedBy(asRecord(replay.json), "workflow");
    await checkAssetOwnership(ctx.api, "workflow", workflowId);
    const createdSkill = await ctx.api("POST", "/api/skills", {
      body: { content: skill(name), scope: "global" },
    });
    expectStatus(createdSkill, [201], "create independent skill");
    const skillRow = asRecord(asRecord(createdSkill.json).skill);
    expectManagedBy(skillRow, "skill");
    const skillId = asString(skillRow.id, "independent skill ID");
    cleanup.push([`/api/skills/${skillId}`, leadId]);
    await checkAssetOwnership(ctx.api, "skill", skillId);
    await withIndependentProfile(ctx, async (api, id) =>
      checkAssetOwnership(api, "agent-profile", id),
    );
  } finally {
    for (const [path, agentId] of cleanup.reverse())
      expectStatus(
        await ctx.api("DELETE", path, { agentId }),
        [200, 204],
        "delete independent asset",
      );
  }
}

async function latestScheduleOutput(
  ctx: ScenarioContext,
  scheduleId: string,
): Promise<Record<string, unknown>> {
  const executed = await ctx.api("POST", `/api/schedules/${scheduleId}/run`);
  expectStatus(executed, [200], "run managed schedule");
  expect(
    Object.hasOwn(asRecord(asRecord(executed.json).schedule), "managedBy"),
    "run response omits ownership",
  );
  const listed = await ctx.api("GET", `/api/script-runs?scheduleId=${scheduleId}&limit=1`);
  expectStatus(listed, [200], "read schedule runs");
  const row = asRecords(listed.json, "runs")[0]!;
  const detail = await ctx.api("GET", `/api/script-runs/${String(row.id)}`);
  expectStatus(detail, [200], "read scheduled result");
  const run = asRecord(asRecord(detail.json).run);
  expect(run.status === "completed", `scheduled run failed: ${String(run.error)}`);
  return asRecord(run.output);
}

export const extensionsHookless: Scenario = {
  name: "extensions-hookless",
  order: 174,
  async run(ctx) {
    const ids = new Set<string>();
    const taskIds: string[] = [];
    let flagId: string | undefined;
    const leadId = await registerLead(ctx, `e2e-hookless-lead-${ctx.nonce}`);
    const workerId = await registerWorker(ctx, `ext:e2e-hookless-${ctx.nonce}`);
    const before = inventory(ctx);
    const name = `e2e-hookless-${ctx.nonce}`;
    const base: ExtensionManifest = {
      name,
      description: "Synthetic hookless package",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [
          {
            name: `${name}-run`,
            description: "Synthetic runtime permission probe",
            file: "scripts/run.ts",
          },
        ],
        schedules: [{ name: `${name}-daily`, script: `${name}-run`, intervalMs: 86_400_000 }],
        workflows: [{ file: "workflows/child.yaml" }],
        skills: [{ dir: `skills/${name}-guide` }],
        agentProfiles: [{ name: `${name}-worker`, dir: "profiles/worker" }],
      },
    };
    let files = {
      "profiles/worker/config.json": JSON.stringify({
        name: "fixture-worker",
        displayName: "Worker",
        description: "Inert fixture",
        version: "1.0.0",
        category: "community",
        icon: "code",
        author: "Fixture",
        createdAt: "2026-12-15",
        lastUpdatedAt: "2026-12-15",
        agentDefaults: { role: "worker", capabilities: [], maxTasks: 1 },
        files: {},
      }),
      "scripts/run.ts": SCRIPT,
      "workflows/child.yaml": JSON.stringify({
        name: `${name}-child`,
        definition: {
          nodes: [
            {
              id: "run",
              type: "swarm-script",
              config: { scriptName: `${name}-run`, scope: "global", args: { retryProbe: true } },
            },
          ],
        },
      }),
      [`skills/${name}-guide/SKILL.md`]: skill(name),
    } as Record<string, string>;
    try {
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow synthetic inline packages");
      flagId = String(asRecord(flag.json).id);
      expect(
        await pollUntil(
          async () => {
            const probe = await ctx.api("POST", "/api/extensions/install", {
              agentId: leadId,
              body: { manifest: base, files },
            });
            if (probe.status === 200)
              ids.add(asString(asRecord(asRecord(probe.json).extension).id, "probe id"));
            return probe.status === 200;
          },
          15_000,
          250,
        ),
        "inline flag did not reload",
      );
      expectStatus(
        await ctx.api("POST", "/api/extensions/install", {
          body: { manifest: { ...base, assets: {} }, files: {} },
        }),
        [400],
        "reject empty package",
      );
      expectStatus(
        await ctx.api("POST", "/api/extensions/install", {
          body: { manifest: base, files, config: { unexpected: true } },
        }),
        [400],
        "reject hookless configuration",
      );
      const installed = await install(ctx, base, files, leadId);
      const id = asString(installed.id, "installation id");
      ids.add(id);
      await checkExternalInputs(ctx, leadId, base, files);
      await checkReservedSources(ctx);
      expect(
        installed.agentId === null && installed.createdByAgentId === leadId,
        "installer and runtime identity are distinct",
      );
      expect(inventory(ctx) === before, "installation changed the complete agent inventory");
      expect(!!assetId(ctx, id, "agent-profile"), "mixed package has no reusable profile");
      const scheduleId = assetId(ctx, id, "schedule");
      const childId = assetId(ctx, id, "workflow");
      const skillRow = ctx.db.get<{ scope: string; ownerAgentId: string | null }>(
        sql`SELECT scope, "ownerAgentId" FROM skills WHERE id = ${assetId(ctx, id, "skill")}`,
      );
      expect(
        skillRow?.scope === "global" && skillRow.ownerAgentId === null,
        "package skill visibility broadened or acquired an artificial owner",
      );
      await action(ctx, id, "enable");
      const ownership = await ctx.api("GET", `/api/extensions/${id}`);
      expectStatus(ownership, [200], "read active managed asset links");
      expect(
        asRecord(asRecord(ownership.json).extension).source === "inline",
        "enabling changed inline provenance",
      );
      const links = asRecords(ownership.json, "assets");
      expect(
        links.length === 5 && new Set(links.map((link) => link.kind)).size === 5,
        "mixed package needs five active asset links",
      );
      for (const link of links) {
        const kind = asString(link.kind, "asset kind") as AssetKind;
        await checkAssetOwnership(ctx.api, kind, asString(link.id, "linked asset ID"), id, name);
        if (kind === "script")
          expect(
            link.scope === "global" && link.scopeId === null && link.name === `${name}-run`,
            "script link lost its name or scope",
          );
      }
      await checkIndependentAssets(ctx, leadId);
      for (const [kind, method, targetId, body] of [
        ["schedule", "PATCH", scheduleId, { priority: 51 }],
        ["workflow", "PATCH", childId, { description: "Synthetic operator description" }],
        ["skill", "PUT", assetId(ctx, id, "skill"), { isEnabled: true }],
      ] as const) {
        const changed = await ctx.api(method, `/api/${assetCollections[kind]}/${targetId}`, {
          body,
        });
        expectStatus(changed, [200], `change managed ${kind} operator setting`);
        expectManagedBy(
          kind === "skill" ? asRecord(asRecord(changed.json).skill) : asRecord(changed.json),
          kind,
          id,
          name,
        );
      }
      const catalog = await ctx.api("GET", "/api/extensions/catalog");
      expectStatus(catalog, [200], "read catalog counts");
      const profiles = asRecords(catalog.json, "extensions").find(
        (row) => row.name === "worker-profiles",
      );
      expect(
        profiles && asRecord(profiles.assets).agentProfiles === 1,
        "catalog omits the agent profile count",
      );
      const minted = await ctx.api("POST", "/api/sessions/tokens", {
        body: { agentId: workerId, runtimeId: `synthetic-runtime-${ctx.nonce}` },
      });
      expectStatus(minted, [200], "mint real worker credential");
      try {
        expectStatus(
          await ctx.api("POST", `/api/schedules/${scheduleId}/run`, {
            apiKey: asString(asRecord(minted.json).plaintext, "worker credential"),
          }),
          [403],
          "manual caller cannot borrow extension activation authority",
        );
      } finally {
        await ctx.api("DELETE", `/api/sessions/tokens/${String(asRecord(minted.json).tokenId)}`);
      }
      expectStatus(
        await ctx.api("PATCH", `/api/extensions/${id}`, { body: { config: { unexpected: true } } }),
        [400],
        "reject hookless config edit",
      );
      const result = await latestScheduleOutput(ctx, scheduleId);
      expect(
        asRecord(result.state).success === true && asRecord(result.tasks).status === 403,
        "inline runtime must update state and refuse task reads",
      );
      expectStatus(
        await ctx.api("PUT", `/api/kv/_/extension:${id}/runs`, {
          agentId: workerId,
          body: { value: 100 },
        }),
        [403],
        "worker writes cannot modify the installation state",
      );
      const direct = await ctx.api("POST", "/api/scripts/run", {
        agentId: workerId,
        body: { name: `${name}-run`, scope: "global", args: {} },
      });
      expectStatus(direct, [200], "direct script keeps the real caller");
      const directResult = asRecord(asRecord(direct.json).result);
      expect(
        asRecord(directResult.tasks).success === true &&
          asRecord(asRecord(directResult.state).data).namespace === `task:agent:${workerId}`,
        "direct invocation lost the actual caller",
      );
      const copy = await ctx.api("POST", "/api/schedules", {
        agentId: leadId,
        body: {
          name: `${name}-copy`,
          targetType: "script",
          scriptName: `${name}-run`,
          intervalMs: 86_400_000,
        },
      });
      expectStatus(copy, [201], "create independent schedule copy");
      const copyId = asString(asRecord(copy.json).id, "copy id");
      try {
        const copiedOutput = await latestScheduleOutput(ctx, copyId);
        expect(
          asRecord(copiedOutput.tasks).success === true &&
            asRecord(asRecord(copiedOutput.state).data).namespace === `task:agent:${leadId}`,
          "schedule copy inherited the package identity",
        );
        expect(
          !ctx.db.get(sql`SELECT 1 FROM extension_assets WHERE "assetId" = ${copyId}`),
          "schedule copy acquired a package relationship",
        );
      } finally {
        await ctx.api("DELETE", `/api/schedules/${copyId}`, { agentId: leadId });
      }
      expect(
        await pollUntil(
          async () =>
            !!ctx.db.get(
              sql`SELECT 1 FROM permission_audit WHERE "principalType" = 'extension' AND "principalId" = ${id} AND "extensionVersion" = 1 AND decision = 'deny'`,
            ),
          8_000,
          100,
        ),
        "extension denial was not audited with its version",
      );

      // Another installation forces the timestamp poll to synchronize hookless packages.
      const skillName = `${name}-only`;
      const onlyManifest: ExtensionManifest = {
        ...base,
        name: skillName,
        assets: { skills: [{ dir: `skills/${skillName}-guide` }] },
      };
      const onlyFiles = { [`skills/${skillName}-guide/SKILL.md`]: skill(skillName) };
      const only = await install(ctx, onlyManifest, onlyFiles);
      const onlyId = asString(only.id, "skill-only id");
      ids.add(onlyId);
      const stable = ctx.db.get<{ updatedAt: string }>(
        sql`SELECT "updatedAt" FROM extensions WHERE id = ${id}`,
      )!.updatedAt;
      const lifecycleCount = Number(
        ctx.db.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM extension_runs WHERE "extensionId" = ${id} AND event LIKE 'lifecycle.%'`,
        )!.n,
      );
      await action(ctx, onlyId, "enable");
      await Bun.sleep(31_000);
      expect(
        ctx.db.get<{ updatedAt: string }>(sql`SELECT "updatedAt" FROM extensions WHERE id = ${id}`)!
          .updatedAt === stable,
        "hookless poll rewrote the installation timestamp",
      );
      expect(
        Number(
          ctx.db.get<{ n: number }>(
            sql`SELECT COUNT(*) AS n FROM extension_runs WHERE "extensionId" = ${id} AND event LIKE 'lifecycle.%'`,
          )!.n,
        ) === lifecycleCount,
        "hookless poll repeated lifecycle work",
      );

      const captureManifest = {
        ...onlyManifest,
        version: "1.1.0",
        assets: { ...onlyManifest.assets, hooks: "hooks.ts" },
      };
      const captureFiles = { ...onlyFiles, "hooks.ts": CAPTURE_HOOK };
      const draftOnly = await install(
        ctx,
        { ...captureManifest, name: `${name}-inert`, assets: { hooks: "hooks.ts" } },
        { "hooks.ts": `${CAPTURE_HOOK}\nthrow new Error("disabled module imported");` },
      );
      const inertId = asString(draftOnly.id, "inert draft id");
      ids.add(inertId);
      expectStatus(
        await ctx.api("PATCH", `/api/extensions/${inertId}`, {
          body: { config: { label: "draft" } },
        }),
        [200],
        "editing a disabled draft must not import its module",
      );

      await install(ctx, captureManifest, captureFiles);
      await install(ctx, { ...captureManifest, version: "1.2.0" }, captureFiles);
      await action(ctx, onlyId, "activate-version", { version: 2 });
      const again = await ctx.api("POST", "/api/extensions/install", {
        body: {
          manifest: captureManifest,
          files: captureFiles,
          priority: 12,
          config: { label: "operator" },
        },
      });
      expectStatus(again, [200], "reinstall active content after rollback");
      const selected = asRecord(asRecord(again.json).extension);
      expect(
        selected.activeVersion === 2 &&
          selected.version === 3 &&
          selected.priority === 12 &&
          JSON.parse(asString(selected.configJson, "operator configuration")).label === "operator",
        "deduplication reactivated the rolled-back version or discarded operator settings",
      );
      expectStatus(
        await ctx.api("POST", "/api/extensions/install", {
          body: {
            manifest: captureManifest,
            files: captureFiles,
            priority: 18,
            config: { label: 123 },
          },
        }),
        [400],
        "validate operator settings before committing a reinstall",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/extensions/${onlyId}`, {
          body: { config: { label: 123 } },
        }),
        [400],
        "validate PATCH against the active schema",
      );
      const unchanged = asRecord(
        asRecord((await ctx.api("GET", `/api/extensions/${onlyId}`)).json).extension,
      );
      expect(
        unchanged.priority === 12 && unchanged.configJson === selected.configJson,
        "an invalid edit changed priority or configuration",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/extensions/${onlyId}`, {
          body: { config: { label: "keep me" } },
        }),
        [200],
        "configure the running hook",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${onlyId}/activate-version`, {
          body: { version: 1 },
        }),
        [400],
        "removing hooks requires explicit resolution of existing settings",
      );
      const preserved = asRecord(
        asRecord((await ctx.api("GET", `/api/extensions/${onlyId}`)).json).extension,
      );
      expect(
        preserved.enabled === true &&
          preserved.activeVersion === 2 &&
          JSON.parse(asString(preserved.configJson, "configuration")).label === "keep me",
        "refused hook removal changed the active version or configuration",
      );
      async function checkContext(extensionId: string, task: string, key: string) {
        const probe = await ctx.api("POST", "/api/tasks", { body: { task } });
        expectStatus(probe, [201], task);
        taskIds.push(asString(asRecord(probe.json).id, "context probe task"));
        expect(
          await pollUntil(
            async () =>
              !!ctx.db.get(
                sql`SELECT 1 FROM kv_entries WHERE namespace = ${`extension:${extensionId}`} AND key = ${`ext:${skillName}:${key}`}`,
              ),
            8_000,
            100,
          ),
          `missing hook context result: ${key}`,
        );
      }
      await checkContext(onlyId, "Capture the installation context", "captured");
      await action(ctx, onlyId, "disable");
      expectStatus(await ctx.api("DELETE", `/api/extensions/${onlyId}`), [200], "remove original");
      ids.delete(onlyId);
      const next = await install(ctx, captureManifest, captureFiles);
      const nextId = asString(next.id, "new installation");
      ids.add(nextId);
      expect(nextId !== onlyId, "the new package reused the old installation");
      await action(ctx, nextId, "enable");
      await checkContext(nextId, "Check the previous installation", "refused");
      expectStatus(
        await ctx.api("PATCH", `/api/extensions/${nextId}`, {
          body: { config: { label: "clear on reinstall" } },
        }),
        [200],
        "set configuration before hook removal",
      );
      expectStatus(
        await ctx.api("POST", "/api/extensions/install", {
          body: { manifest: onlyManifest, files: onlyFiles },
        }),
        [400],
        "reinstall cannot discard configuration implicitly",
      );
      const cleared = await ctx.api("POST", "/api/extensions/install", {
        body: { manifest: onlyManifest, files: onlyFiles, config: {} },
      });
      expectStatus(cleared, [200], "explicitly clear settings while removing hooks");
      const hookless = asRecord(asRecord(cleared.json).extension);
      expect(
        hookless.activeVersion === 2 && hookless.configJson === "{}",
        "explicit hook removal did not clear the configuration atomically",
      );
      await action(ctx, nextId, "disable");

      // Pin the same installation through child execution, retry and durable wait recovery.
      const parentFile = "workflows/parent.yaml";
      files = {
        ...files,
        [parentFile]: JSON.stringify({
          name: `${name}-parent`,
          definition: {
            nodes: [
              {
                id: "pause",
                type: "wait",
                config: { mode: "time", durationMs: 5_000 },
                next: "child",
              },
              {
                id: "child",
                type: "sub-workflow",
                config: { workflowId: childId },
                retry: { maxRetries: 1, strategy: "static", baseDelayMs: 1 },
              },
            ],
          },
        }),
      };
      const withParent: ExtensionManifest = {
        ...base,
        version: "1.1.0",
        assets: { ...base.assets, workflows: [...base.assets.workflows!, { file: parentFile }] },
      };
      const updated = await install(ctx, withParent, files);
      expect(
        updated.activeVersion === 2,
        "operator update with unchanged permissions did not activate",
      );
      const parentId = assetId(ctx, id, "workflow", `${name}-parent`);
      const firstRun = await triggerWorkflow(ctx, parentId, {}, { wait: false, agentId: leadId });
      await waitForRun(ctx, firstRun.runId, "waiting");
      const pinned = ctx.db.get<{ principal: string }>(
        sql`SELECT principal FROM workflow_runs WHERE id = ${firstRun.runId}`,
      )!;
      expect(
        JSON.parse(pinned.principal).kind === "extension" &&
          JSON.parse(pinned.principal).version === 2 &&
          !Object.hasOwn(JSON.parse(pinned.principal), "ok"),
        "stored identity is unsafe for an old reader",
      );
      await ctx.restartSut();
      const restarted = await ctx.api("GET", "/api/extensions");
      expectStatus(restarted, [200], "list inline sources after restart");
      expect(
        asRecords(restarted.json, "extensions").find((row) => row.id === id)?.source === "inline",
        "restart changed inline provenance",
      );
      await expectRunStatus(ctx, firstRun.runId, "completed");
      const childRun = ctx.db.get<{ principal: string }>(
        sql`SELECT c.principal FROM workflow_runs c JOIN workflow_run_steps s ON c."parentStepId" = s.id WHERE s."runId" = ${firstRun.runId}`,
      );
      expect(
        childRun && JSON.parse(childRun.principal).extensionId === id,
        "child lost the pinned installation",
      );
      expect(
        Number(
          ctx.db.get<{ retryCount: number }>(
            sql`SELECT "retryCount" FROM workflow_run_steps WHERE "runId" = ${firstRun.runId} AND "nodeId" = 'child'`,
          )?.retryCount,
        ) === 1,
        "workflow did not retry its failed child",
      );
      const staleRun = await triggerWorkflow(ctx, parentId, {}, { wait: false });
      await waitForRun(ctx, staleRun.runId, "waiting");
      await action(ctx, id, "disable");
      await expectRunStatus(ctx, staleRun.runId, "failed");
      await action(ctx, id, "enable");

      // Hook changes preserve assets, execution rights and the active configuration.
      const hooks = `import type { SwarmExtension } from "swarm-extension"; export default ((api) => { api.on("post.task.created", async (_event, ctx) => { await ctx.state.incr("events"); }); }) satisfies SwarmExtension;`;
      const hooked: ExtensionManifest = {
        ...withParent,
        version: "1.2.0",
        assets: { ...withParent.assets, hooks: "hooks.ts" },
      };
      await install(ctx, hooked, { ...files, "hooks.ts": hooks });
      expect(assetId(ctx, id, "schedule") === scheduleId, "hook change replaced the schedule");
      const hookCount = () =>
        Number(
          ctx.db.get<{ value: string }>(
            sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${id}`} AND key = ${`ext:${name}:events`}`,
          )?.value ?? 0,
        );
      async function probeHook(expected: number) {
        const response = await ctx.api("POST", "/api/tasks", {
          body: { task: `Synthetic hook delivery ${ctx.nonce}` },
        });
        expectStatus(response, [201], "create hook probe task");
        taskIds.push(asString(asRecord(response.json).id, "probe task"));
        const delivered = await pollUntil(async () => hookCount() === expected, 8_000, 100);
        expect(
          delivered,
          `hook delivery count changed: expected ${expected}, found ${hookCount()}; ${JSON.stringify(ctx.db.query(sql`SELECT event, action, message FROM extension_runs WHERE "extensionId" = ${id} ORDER BY "createdAt" DESC LIMIT 5`))}; ${JSON.stringify(ctx.db.query(sql`SELECT namespace, key, value FROM kv_entries WHERE namespace = ${`extension:${id}`}`))}`,
        );
      }
      await probeHook(1);
      // Routing assigned the operator's task to a Lead. The run names no initiating agent.
      let createdRun: Record<string, unknown> | undefined;
      await pollUntil(
        async () => {
          const runs = await ctx.api("GET", `/api/extensions/${id}/runs`);
          expectStatus(runs, [200], "read the hook run");
          createdRun = asRecords(runs.json, "runs").find(
            (run) => run.event === "post.task.created",
          );
          return Boolean(createdRun);
        },
        8_000,
        100,
      );
      expect(
        createdRun && createdRun.version === 3 && createdRun.agentId === null,
        `post.task.created run is ${JSON.stringify(createdRun)}`,
      );
      const draft = await install(
        ctx,
        {
          ...hooked,
          version: "1.2.1",
          assets: { ...hooked.assets, workflows: base.assets.workflows },
        },
        {
          ...Object.fromEntries(Object.entries(files).filter(([path]) => path !== parentFile)),
          "hooks.ts": `${hooks}\n// Synthetic inactive draft`,
        },
        leadId,
      );
      expect(
        draft.activeVersion === 3 && draft.version === 4,
        "agent draft changed the active runtime",
      );
      const draftDetail = await ctx.api("GET", `/api/extensions/${id}`);
      expectStatus(draftDetail, [200], "read staged extension links");
      const activeLinks = asRecords(draftDetail.json, "assets");
      const stagedWorkflows = asRecord(
        asRecord(asRecord(draftDetail.json).manifest).assets,
      ).workflows;
      expect(
        Array.isArray(stagedWorkflows) &&
          stagedWorkflows.length === 1 &&
          activeLinks.length === 6 &&
          activeLinks.some((link) => link.id === parentId),
        "staged bundle changed the active asset links",
      );
      await probeHook(2);
      const failed: ExtensionManifest = { ...hooked, version: "1.3.0" };
      const invalid = await ctx.api("POST", "/api/extensions/install", {
        body: {
          manifest: failed,
          files: {
            ...files,
            "hooks.ts": `${hooks}\nthrow new Error("synthetic activation failure");`,
          },
        },
      });
      expectStatus(invalid, [500], "failed activation reports its import error");
      const restored = asRecord(
        asRecord((await ctx.api("GET", `/api/extensions/${id}`)).json).extension,
      );
      expect(
        restored.activeVersion === 3 && restored.enabled === true && restored.version === 4,
        "failed activation changed the running snapshot",
      );
      await probeHook(3);
      const upgradedRun = await triggerWorkflow(ctx, parentId, {}, { wait: false });
      await waitForRun(ctx, upgradedRun.runId, "waiting");
      await install(ctx, { ...withParent, version: "1.4.0" }, files);
      await expectRunStatus(ctx, upgradedRun.runId, "failed");
      await ctx.restartSut();
      const stateAfterRestart = hookCount();
      const noHookTask = await ctx.api("POST", "/api/tasks", {
        body: { task: `Synthetic removed hook ${ctx.nonce}` },
      });
      expectStatus(noHookTask, [201], "create task after hook removal");
      taskIds.push(asString(asRecord(noHookTask.json).id, "removed-hook task"));
      await Bun.sleep(200);
      expect(
        hookCount() === stateAfterRestart && stateAfterRestart === 3,
        "hook removal lost state or delivered another hook",
      );
      expect(inventory(ctx) === before, "hook swaps or restart changed the agent inventory");
      expect(
        asRecord((await latestScheduleOutput(ctx, scheduleId)).tasks).status === 403,
        "hook removal changed runtime permissions",
      );

      // Real catalog content receives its documented task-read permission with or without hooks.
      const sourceInstall = await ctx.api("POST", "/api/extensions/install", {
        body: { template: "task-digest" },
      });
      expectStatus(sourceInstall, [200], "install catalog source for the fixture");
      expect(
        asRecord(asRecord(sourceInstall.json).extension).source === "catalog",
        "catalog installation has the wrong source",
      );
      const sourceId = asString(asRecord(asRecord(sourceInstall.json).extension).id, "source id");
      ids.add(sourceId);
      const sourceBundle = await ctx.api("GET", `/api/extensions/${sourceId}`);
      expectStatus(sourceBundle, [200], "read actual installed catalog content");
      expect(
        asRecord(asRecord(sourceBundle.json).extension).source === "catalog",
        "catalog detail lost its source",
      );
      const catalogEdit = await ctx.api("PATCH", `/api/extensions/${sourceId}`, {
        body: { priority: 13 },
      });
      expectStatus(catalogEdit, [200], "edit catalog installation metadata");
      expect(
        asRecord(asRecord(catalogEdit.json).extension).source === "catalog",
        "metadata edit changed catalog provenance",
      );
      const digest = asRecord(sourceBundle.json) as unknown as {
        manifest: ExtensionManifest;
        files: Record<string, string>;
      };
      expectStatus(
        await ctx.api("DELETE", `/api/extensions/${sourceId}`),
        [200],
        "remove source installation",
      );
      ids.delete(sourceId);
      const noHookDigest = {
        ...digest.manifest,
        assets: { ...digest.manifest.assets, hooks: undefined },
      };
      const digestFiles = Object.fromEntries(
        Object.entries(digest.files).filter(([path]) => path !== digest.manifest.assets.hooks),
      );
      const untrustedDigest = {
        ...noHookDigest,
        description: "Synthetic copy without trusted task access",
      };
      const digestRow = await install(ctx, untrustedDigest, digestFiles);
      const digestId = asString(digestRow.id, "digest id");
      ids.add(digestId);
      await action(ctx, digestId, "enable");
      const stagedDigest = await install(ctx, noHookDigest, digestFiles);
      expect(
        stagedDigest.activeVersion === 1 && stagedDigest.version === 2,
        "an update silently expanded runtime permissions",
      );
      const review = await ctx.api("GET", `/api/extensions/${digestId}`);
      expect(
        Array.isArray(asRecord(review.json).operations) &&
          (asRecord(review.json).operations as string[]).includes("get-tasks") &&
          !(asRecord(review.json).activeOperations as string[]).includes("get-tasks"),
        "the activator cannot inspect the additional operation",
      );
      const refusedDigest = await ctx.api(
        "POST",
        `/api/schedules/${assetId(ctx, digestId, "schedule")}/run`,
      );
      expectStatus(refusedDigest, [500], "staged permissions remain unavailable");
      await action(ctx, digestId, "activate-version", { version: 2 });
      expectStatus(
        await ctx.api("POST", "/api/mcp-bridge", {
          agentId: leadId,
          body: { tool: "get-tasks", args: { limit: 500 } },
        }),
        [400],
        "ordinary MCP callers retain their public limit",
      );
      expect(
        (await latestScheduleOutput(ctx, assetId(ctx, digestId, "schedule"))).ok === true,
        "trusted hookless digest could not read tasks",
      );
      await install(ctx, digest.manifest, digest.files);
      const completedTask = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `Synthetic digest event ${ctx.nonce}`,
          agentId: workerId,
          routingReason: "human_pinned",
          source: "api",
        },
      });
      expectStatus(completedTask, [201], "create task for the real digest hook");
      const completedId = asString(asRecord(completedTask.json).id, "digest task id");
      taskIds.push(completedId);
      expectStatus(
        await ctx.api("GET", "/api/poll", { agentId: workerId }),
        [200],
        "claim digest task",
      );
      expectStatus(
        await ctx.api("POST", "/api/mcp-bridge", {
          agentId: workerId,
          body: {
            tool: "store-progress",
            args: { taskId: completedId, status: "completed", output: "Synthetic completion" },
          },
        }),
        [200],
        "complete digest task",
      );
      const completedCount = () =>
        Number(
          ctx.db.get<{ value: string }>(
            sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${digestId}`} AND key = 'ext:task-digest:completed'`,
          )?.value ?? 0,
        );
      expect(
        await pollUntil(async () => completedCount() === 1, 8_000, 100),
        "real digest hook did not update its state",
      );
      await Bun.sleep(200);
      expect(completedCount() === 1, "digest hook received duplicate completion events");
      const digestResult = await latestScheduleOutput(ctx, assetId(ctx, digestId, "schedule"));
      expect(
        digestResult.ok === true &&
          Number(asRecord(asRecord(digestResult.byAgent)[workerId]).completed) === 1,
        "trusted digest did not count the completed task for its real worker",
      );
      expect(
        await pollUntil(
          async () =>
            !!ctx.db.get(
              sql`SELECT 1 FROM permission_audit WHERE "principalId" = ${digestId} AND "resourceId" = 'get-tasks' AND decision = 'allow'`,
            ),
          8_000,
          100,
        ),
        "trusted task reads lack an extension audit row",
      );

      const sqlPackage = await ctx.api("POST", "/api/extensions/install", {
        body: { template: "sql-admin-only" },
      });
      expectStatus(sqlPackage, [200], "install real SQL template");
      const sqlId = asString(asRecord(asRecord(sqlPackage.json).extension).id, "SQL template id");
      ids.add(sqlId);
      await action(ctx, sqlId, "enable");
      const sqlCaller = await ctx.connectMcp(leadId, {
        headers: { "X-Source-Task-ID": taskIds[0]! },
      });
      try {
        const lookup = asRecord(
          await sqlCaller.callTool("db-query", { sql: "SELECT 1 AS synthetic" }),
        );
        expect(lookup.isError !== true, "real SQL template refused the synthetic task creator");
      } finally {
        await sqlCaller.close();
      }
      expect(
        await pollUntil(
          async () =>
            !!ctx.db.get(
              sql`SELECT 1 FROM permission_audit WHERE "principalType" = 'extension' AND "principalId" = ${sqlId} AND "resourceId" = 'db-query' AND decision = 'allow'`,
            ),
          8_000,
          100,
        ),
        "SQL template did not exercise its permitted database read",
      );

      await action(ctx, id, "disable");
      expectStatus(
        await ctx.api("DELETE", `/api/extensions/${id}`),
        [200],
        "uninstall synthetic package",
      );
      ids.delete(id);
      const reinstalled = await install(
        ctx,
        base,
        Object.fromEntries(Object.entries(files).filter(([path]) => path !== parentFile)),
      );
      ids.add(asString(reinstalled.id, "reinstalled id"));
      expect(reinstalled.id !== id, "reinstall reused the retired installation identity");
      expect(
        !!ctx.db.get(sql`SELECT 1 FROM permission_audit WHERE "principalId" = ${id}`),
        "uninstall erased permission history",
      );
      expect(inventory(ctx) === before, "uninstall or reinstall changed the agent inventory");
    } finally {
      for (const id of ids) {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      }
      if (flagId) await ctx.api("DELETE", `/api/config/${flagId}`);
      for (const taskId of taskIds)
        await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} });
    }
  },
};
