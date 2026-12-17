import { sql, sqlIdent } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { McpConnection } from "../mcp";
import type { Scenario, ScenarioContext } from "../run";
import { callTool, expectToolOk, registerLead, registerWorker } from "./core-helpers";
import { installedAssetId, installInlineBundle } from "./extensions-asset-kinds";
import { expectRunStatus, outputOf, triggerWorkflow, waitForStep } from "./workflow-helpers";

const kinds = ["script", "schedule", "workflow", "skill", "agent-profile"] as const;
type Kind = (typeof kinds)[number];
type Asset = { kind: Kind; id: string; name: string };
type Fork = Asset & { dependencies: Record<string, unknown>[] };
const source =
  'export default async function run(args: { value: string }) { return { marker: "package", value: args.value }; }';
const independentSource =
  'export default async function run(args: { value: string }, ctx: any) { return { marker: "independent", value: args.value, identity: await ctx.swarm.agent_info({}) }; }';
const guide = (name: string, text: string) =>
  `---\nname: ${name}\ndescription: Fork guide\n---\n${text}\n`;

function path(asset: Asset): string {
  const resource = {
    script: "scripts",
    schedule: "schedules",
    workflow: "workflows",
    skill: "skills",
    "agent-profile": "agent-profiles",
  }[asset.kind];
  return `/api/${resource}/${asset.id}`;
}

async function detail(ctx: ScenarioContext, asset: Asset) {
  const response = await ctx.api("GET", path(asset));
  expectStatus(response, [200], `read ${asset.kind} ${asset.name}`);
  const result = asRecord(response.json);
  return asset.kind === "script" ? asRecord(result.script) : result;
}

function forkResult(value: unknown, original: Asset, name: string): Fork {
  const row = asRecord(value);
  expect(row.kind === original.kind && row.name === name, "fork result changed kind or name");
  const id = asString(row.id, "fork ID");
  expect(id !== original.id, "fork reused the source ID");
  return { kind: original.kind, id, name, dependencies: asRecords(row, "dependencies") };
}

async function forkHttp(ctx: ScenarioContext, original: Asset, name: string, agentId: string) {
  const response = await ctx.api("POST", `/api/assets/${original.kind}/${original.id}/fork`, {
    agentId,
    body: { name },
  });
  expectStatus(response, [201], `fork ${original.kind} over HTTP`);
  return forkResult(response.json, original, name);
}

async function forkMcp(connection: McpConnection, original: Asset, name: string) {
  const result = await expectToolOk(connection, "asset-fork", { ...original, name });
  return forkResult(result.data, original, name);
}

function expectDependency(fork: Fork, target: Asset, extensionId: string, extensionName: string) {
  const dependency = fork.dependencies.find((item) => item.targetId === target.id);
  expect(dependency, `${fork.kind} omitted its package dependency`);
  expect(
    dependency.targetKind === target.kind &&
      dependency.targetName === target.name &&
      dependency.extensionId === extensionId &&
      dependency.extensionName === extensionName &&
      dependency.scope === (target.kind === "script" ? "global" : "swarm") &&
      dependency.scopeId === null &&
      typeof dependency.reference === "string" &&
      dependency.reference.length > 0,
    `incorrect dependency metadata: ${JSON.stringify(dependency)}`,
  );
}

async function files(ctx: ScenarioContext, skill: Asset) {
  const response = await ctx.api("GET", `${path(skill)}/files`);
  expectStatus(response, [200], "read bundled skill paths");
  return asRecords(response.json, "files")
    .map((file) => asString(file.path, "skill path"))
    .sort();
}

async function checkCopy(ctx: ScenarioContext, original: Asset, copy: Fork, creator: string) {
  const before = await detail(ctx, original);
  const row = await detail(ctx, copy);
  expect(
    row.id === copy.id && row.name === copy.name && row.managedBy === null,
    "fork is not independent",
  );
  expect(
    !ctx.db.get(
      sql`SELECT "assetId" FROM extension_assets WHERE kind = ${copy.kind} AND "assetId" = ${copy.id}`,
    ),
    "fork acquired an extension ownership row",
  );
  if (copy.kind === "script") {
    for (const field of [
      "source",
      "description",
      "intent",
      "scope",
      "scopeId",
      "fsMode",
      "executor",
    ])
      expect(row[field] === before[field], `script fork changed ${field}`);
    expect(
      JSON.stringify(row.signature) === JSON.stringify(before.signature),
      "fork changed script signature",
    );
    expect(
      JSON.stringify(row.argsJsonSchema) === JSON.stringify(before.argsJsonSchema),
      "fork changed argument schema",
    );
    expect(
      row.version === 1 && row.createdByAgentId === creator && row.updatedByAgentId === creator,
      "script fork lost initial version or creator",
    );
    const versions = await ctx.api("GET", `${path(copy)}/versions`);
    expectStatus(versions, [200], "read initial script versions");
    expect(
      asRecords(versions.json, "versions").length === 1,
      "script fork duplicated its initial version",
    );
  } else if (copy.kind === "schedule") {
    expect(row.enabled === false && row.nextRunAt == null, "forked schedule can run automatically");
    expect(
      !row.lastRunAt && !row.lastErrorMessage && Number(row.consecutiveErrors ?? 0) === 0,
      "fork inherited schedule history",
    );
    expect(
      row.createdByAgentId === creator && row.key !== before.key,
      "schedule fork lost creator or reused the key",
    );
    for (const field of [
      "targetType",
      "scriptName",
      "workflowId",
      "cronExpression",
      "intervalMs",
      "timezone",
      "priority",
    ])
      expect(row[field] === before[field], `schedule fork changed ${field}`);
    for (const field of ["scriptArgs", "params"])
      expect(
        JSON.stringify(row[field]) === JSON.stringify(before[field]),
        `schedule fork changed ${field}`,
      );
  } else if (copy.kind === "workflow") {
    expect(
      row.enabled === false && row.createdByAgentId === creator,
      "workflow fork lost its pause or creator",
    );
    for (const field of ["definition", "input", "params", "triggers", "cooldown", "description"])
      expect(
        JSON.stringify(row[field]) === JSON.stringify(before[field]),
        `workflow fork changed ${field}`,
      );
    expect(
      !ctx.db.get(sql`SELECT id FROM workflow_runs WHERE "workflowId" = ${copy.id}`),
      "workflow fork inherited runs",
    );
  } else if (copy.kind === "skill") {
    expect(
      row.systemDefault === false && row.createdByAgentId === creator,
      "skill fork retained system lock or lost creator",
    );
    expect(
      row.scope === before.scope && row.ownerAgentId === creator,
      "skill fork changed visibility or lost its owner",
    );
    expect(
      String(row.content).includes(`\nname: ${JSON.stringify(copy.name)}\n`) ||
        String(row.content).includes(`\nname: ${copy.name}\n`),
      "skill frontmatter retains its old name",
    );
    expect(!row.remoteSource && row.type === "personal", "skill fork retained remote provenance");
    expect(
      JSON.stringify(await files(ctx, copy)) === JSON.stringify(await files(ctx, original)),
      "skill file paths changed",
    );
    for (const file of await files(ctx, original)) {
      const read = async (asset: Asset) => {
        const response = await ctx.api("GET", `${path(asset)}/files/${file}`);
        expectStatus(response, [200], "read copied skill file");
        return asRecord(asRecord(response.json).file).content;
      };
      expect((await read(copy)) === (await read(original)), "skill fork changed file content");
    }
  } else {
    expect(
      row.revision === 1 && row.available === true && row.canEdit === true,
      "profile fork is not selectable and editable",
    );
    expect(
      ctx.db.get<{ createdByAgentId: string | null }>(
        sql`SELECT "createdByAgentId" FROM agent_profiles WHERE id = ${copy.id}`,
      )?.createdByAgentId === creator,
      "profile fork did not record its actual creator",
    );
    for (const field of ["sourceTemplateName", "agentDefaults", "files", "hasSetupScript"])
      expect(
        JSON.stringify(row[field]) === JSON.stringify(before[field]),
        `profile fork changed ${field}`,
      );
  }
}

async function editCopy(
  ctx: ScenarioContext,
  copy: Fork,
  lead: string,
  connection?: McpConnection,
) {
  const changes = {
    script: { name: copy.name, scope: "global", source: independentSource },
    schedule: { description: "Independent schedule content" },
    workflow: {
      name: copy.name,
      definition: {
        nodes: [
          {
            id: "run",
            type: "swarm-script",
            config: {
              scriptName: copy.dependencies[0]?.targetName,
              scope: "global",
              args: { value: "fork" },
            },
          },
        ],
      },
    },
    skill: { content: guide(copy.name, "Independent skill content") },
    "agent-profile": { revision: 1, files: { claudeMd: "Independent Coder {{agent.name}}" } },
  }[copy.kind];
  if (connection) {
    const tool = {
      script: "script-upsert",
      schedule: "update-schedule",
      workflow: "update-workflow",
      skill: "skill-update",
      "agent-profile": "agent-profile-update",
    }[copy.kind];
    await expectToolOk(connection, tool, {
      ...changes,
      ...(copy.kind === "schedule"
        ? { scheduleId: copy.id }
        : copy.kind === "skill"
          ? { skillId: copy.id }
          : { id: copy.id }),
    });
  } else {
    const method =
      copy.kind === "schedule" || copy.kind === "agent-profile"
        ? "PATCH"
        : copy.kind === "script"
          ? "POST"
          : "PUT";
    const response = await ctx.api(
      method,
      copy.kind === "script" ? "/api/scripts/upsert" : path(copy),
      { agentId: lead, body: changes },
    );
    expectStatus(response, [200], `edit forked ${copy.kind} content`);
  }
  const row = await detail(ctx, copy);
  expect(row.managedBy === null, "content edit restored package ownership");
  if (copy.kind === "script")
    expect(row.source === independentSource && row.version === 2, "script edit did not persist");
  if (copy.kind === "schedule")
    expect(row.description === changes.description, "schedule edit did not persist");
  if (copy.kind === "workflow") {
    const nodes = asRecords(row.definition, "nodes");
    const config = asRecord(nodes[0]?.config);
    expect(
      nodes.length === 1 &&
        nodes[0]?.id === "run" &&
        config.scriptName === copy.dependencies[0]?.targetName &&
        config.scope === "global" &&
        asRecord(config.args).value === "fork",
      "workflow edit did not persist",
    );
  }
  if (copy.kind === "skill") expect(row.content === changes.content, "skill edit did not persist");
  if (copy.kind === "agent-profile")
    expect(
      row.revision === 2 && asRecord(row.files).claudeMd === asRecord(changes.files).claudeMd,
      "profile edit did not persist",
    );
}

async function offlinePool(ctx: ScenarioContext) {
  const controller = await ctx.api("POST", "/api/runtime-controllers", {
    body: { name: `fork-controller-${ctx.nonce}`, kind: "docker", placement: "remote" },
  });
  expectStatus(controller, [200], "create offline controller");
  const pool = await ctx.api("POST", "/api/runtime-pools", {
    body: {
      name: `fork-pool-${ctx.nonce}`,
      kind: "docker",
      placements: [asRecord(asRecord(controller.json).controller).id],
      image: "synthetic-never-launched",
      enabled: false,
      maxRuntimes: 10,
    },
  });
  expectStatus(pool, [200], "create disabled runtime pool");
  return asString(asRecord(asRecord(pool.json).pool).id, "runtime pool ID");
}

async function makeWorker(
  ctx: ScenarioContext,
  pool: string,
  profile: Asset,
  suffix: string,
  revision: number,
  includeSetupScript = false,
  apiKey?: string,
) {
  const response = await ctx.api("POST", `/api/runtime-pools/${pool}/agents`, {
    apiKey,
    body: {
      name: `fork-${suffix}-${ctx.nonce}`,
      agentProfile: { id: profile.id, revision, includeSetupScript },
    },
  });
  expectStatus(response, [200], "create offline worker from reviewed profile");
  const row = asRecord(asRecord(response.json).agent);
  expect(
    row.status === "offline" &&
      row.runtimePoolId === pool &&
      row.sourceAgentProfileId === profile.id &&
      row.sourceAgentProfileRevision === revision,
    "worker copy lost its profile revision or pool",
  );
  return row;
}

async function checkStaleProfile(ctx: ScenarioContext, copy: Fork, connection: McpConnection) {
  const before = await detail(ctx, copy);
  const stale = { revision: 1, files: { claudeMd: "Stale overwrite" } };
  expectStatus(
    await ctx.api("PATCH", path(copy), { body: stale }),
    [409],
    "reject stale profile edit over HTTP",
  );
  const result = await callTool(connection, "agent-profile-update", { id: copy.id, ...stale });
  expect(result.isError && /revision/i.test(result.text), "MCP accepted a stale profile revision");
  expect(
    JSON.stringify(await detail(ctx, copy)) === JSON.stringify(before),
    "stale profile edit changed content",
  );
}

async function checkDenials(
  ctx: ScenarioContext,
  global: Asset,
  skill: Asset,
  profile: Asset,
  schedule: Asset,
  workflow: Asset,
  worker: string,
  lead: string,
) {
  const privateName = `fork-private-${ctx.nonce}`;
  const saved = await ctx.api("POST", "/api/scripts/upsert", {
    agentId: worker,
    body: { name: privateName, scope: "agent", source },
  });
  expectStatus(saved, [200], "create private source");
  const listing = await ctx.api("GET", "/api/scripts?scope=agent");
  expectStatus(listing, [200], "find private source");
  const privateRow = asRecords(listing.json, "scripts").find(
    (row) => row.name === privateName && row.scopeId === worker,
  );
  expect(privateRow, "private source is missing");
  const other = await registerWorker(ctx, "fork-other");
  const privateAsset: Asset = {
    kind: "script",
    id: asString(privateRow.id, "private ID"),
    name: privateName,
  };
  for (const [asset, caller, label] of [
    [privateAsset, other, "private"],
    [global, worker, "global"],
    [skill, worker, "swarm-skill"],
    [profile, worker, "profile-write"],
    [schedule, worker, "schedule-write"],
    [workflow, worker, "workflow-write"],
  ] as const) {
    const name = `fork-denied-${label}-${ctx.nonce}`;
    const before = JSON.stringify(await detail(ctx, asset));
    const response = await ctx.api("POST", `/api/assets/${asset.kind}/${asset.id}/fork`, {
      agentId: caller,
      body: { name },
    });
    expectStatus(response, [403], `deny ${label} fork over HTTP`);
    const connection = await ctx.connectMcp(caller);
    try {
      const denied = await callTool(connection, "asset-fork", {
        kind: asset.kind,
        id: asset.id,
        name,
      });
      expect(denied.isError && denied.data.success === false, `MCP accepted ${label} fork`);
    } finally {
      await connection.close();
    }
    expect(JSON.stringify(await detail(ctx, asset)) === before, "denied fork changed its source");
    const table = {
      script: "scripts",
      schedule: "scheduled_tasks",
      workflow: "workflows",
      skill: "skills",
      "agent-profile": "agent_profiles",
    }[asset.kind];
    expect(
      !ctx.db.get(sql`SELECT id FROM ${sqlIdent(table)} WHERE name = ${name}`),
      "denied fork left a destination",
    );
  }
  const ownerCopy = await forkHttp(ctx, privateAsset, `fork-own-private-${ctx.nonce}`, worker);
  const ownerRow = await detail(ctx, ownerCopy);
  expect(
    ownerRow.scope === "agent" &&
      ownerRow.scopeId === worker &&
      ownerRow.createdByAgentId === worker,
    "private fork transferred scope or creator",
  );
  const run = await ctx.api("POST", "/api/scripts/run", {
    agentId: worker,
    body: { name: ownerCopy.name, scope: "agent", args: { value: "private" } },
  });
  expectStatus(run, [200], "run private fork as its owner");
  expect(
    asRecord(run.json).exitCode === 0 && asRecord(asRecord(run.json).result).value === "private",
    "private fork failed",
  );
  const unknown = await ctx.api("POST", `/api/assets/script/${global.id}/fork`, {
    agentId: crypto.randomUUID(),
    body: { name: `fork-unknown-${ctx.nonce}` },
  });
  expectStatus(unknown, [403], "unknown caller cannot become an operator");
  expect(
    !ctx.db.get(sql`SELECT id FROM scripts WHERE name = ${`fork-unknown-${ctx.nonce}`}`),
    "unknown caller created a fork",
  );
  const noAuth = await ctx.api("POST", `/api/assets/script/${global.id}/fork`, {
    apiKey: null,
    body: { name: `fork-anonymous-${ctx.nonce}` },
  });
  expectStatus(noAuth, [401], "anonymous caller cannot fork");
  const missing = await ctx.api("POST", `/api/assets/script/${crypto.randomUUID()}/fork`, {
    agentId: lead,
    body: { name: `fork-missing-${ctx.nonce}` },
  });
  expectStatus(missing, [404], "missing source cannot fork");
}

async function raceForks(ctx: ScenarioContext, originals: Asset[], lead: string) {
  const other = await registerLead(ctx, "fork-race");
  for (const original of originals) {
    const name = `fork-race-${original.kind}-${ctx.nonce}`;
    const results = await Promise.all(
      [lead, other].map(async (agentId) => ({
        agentId,
        response: await ctx.api("POST", `/api/assets/${original.kind}/${original.id}/fork`, {
          agentId,
          body: { name },
        }),
      })),
    );
    expect(
      results
        .map((result) => result.response.status)
        .sort()
        .join() === "201,409",
      `concurrent ${original.kind} forks did not select one winner: ${JSON.stringify(results.map(({ response }) => ({ status: response.status, text: response.text.slice(0, 300) })))}`,
    );
    const winner = results.find((result) => result.response.status === 201)!;
    const fork = forkResult(winner.response.json, original, name);
    await checkCopy(ctx, original, fork, winner.agentId);
    const table = {
      script: "scripts",
      schedule: "scheduled_tasks",
      workflow: "workflows",
      skill: "skills",
      "agent-profile": "agent_profiles",
    }[original.kind];
    expect(
      ctx.db.query(sql`SELECT id FROM ${sqlIdent(table)} WHERE name = ${name}`).length === 1,
      "concurrent forks created duplicate destinations",
    );
    const before = JSON.stringify(await detail(ctx, fork));
    const collision = await ctx.api("POST", `/api/assets/${original.kind}/${original.id}/fork`, {
      agentId: winner.agentId,
      body: { name },
    });
    expectStatus(collision, [409], "insert-only fork preserves its destination");
    expect(
      JSON.stringify(await detail(ctx, fork)) === before,
      "collision changed the winning fork",
    );
  }
}

/** Each binding of a shared child keeps its own pin, and the expanded graph has a total bound. */
async function checkSharedChild(ctx: ScenarioContext, script: Asset, lead: string) {
  const name = `fork-shared-${ctx.nonce}`;
  const chain = (nodes: Record<string, unknown>[]) =>
    nodes.map((node, index) => ({ ...node, next: nodes[index + 1]?.id }));
  const scripts = (count: number) =>
    chain(
      Array.from({ length: count }, (_, index) => ({
        id: `s${index}`,
        type: "swarm-script",
        config: { scriptName: script.name, scope: "global", args: { value: String(index) } },
      })),
    );
  const calls = (child: Asset, count: number) =>
    chain(
      Array.from({ length: count }, (_, index) => ({
        id: `c${index}`,
        type: "sub-workflow",
        config: { workflowId: child.id },
      })),
    );
  const workflow = async (suffix: string, nodes: Record<string, unknown>[]): Promise<Asset> => {
    const created = await ctx.api("POST", "/api/workflows", {
      agentId: lead,
      body: { name: `${name}-${suffix}`, definition: { nodes } },
    });
    expectStatus(created, [201], `create ${suffix} workflow`);
    return {
      kind: "workflow",
      id: asString(asRecord(created.json).id, `${suffix} workflow ID`),
      name: `${name}-${suffix}`,
    };
  };
  const child = await workflow("child", scripts(1));
  const copy = await forkHttp(ctx, await workflow("parent", calls(child, 2)), `${name}-copy`, lead);
  expect(
    JSON.stringify(copy.dependencies.map((row) => [row.reference, row.targetId])) ===
      JSON.stringify(
        ["c0", "c1"].map((id) => [`nodes.${id}.workflowId/nodes.s0.scriptName`, script.id]),
      ),
    `a shared child lost a binding: ${JSON.stringify(copy.dependencies)}`,
  );
  // 16 bindings of one child with 16 script nodes expand to 16 + 256 references.
  const wide = await workflow("wide", scripts(16));
  const over = await workflow("over", calls(wide, 16));
  const refused = await ctx.api("POST", `/api/assets/workflow/${over.id}/fork`, {
    agentId: lead,
    body: { name: `${name}-over-copy` },
  });
  expectStatus(refused, [422], "refuse a fork over the reference bound");
  expect(
    refused.text.includes("exceeds 256 references"),
    `reference bound error changed: ${refused.text.slice(0, 200)}`,
  );
  expect(
    !ctx.db.get(sql`SELECT id FROM workflows WHERE name = ${`${name}-over-copy`}`),
    "refused fork left a copy",
  );
}

async function runSchedule(ctx: ScenarioContext, schedule: Asset, lead: string, marker: string) {
  const before = ctx.db
    .query<{ id: string }>(sql`SELECT id FROM script_runs WHERE "scheduleId" = ${schedule.id}`)
    .map((row) => row.id);
  const response = await ctx.api("POST", `${path(schedule)}/run`, { agentId: lead });
  expectStatus(response, [200], "run forked script schedule");
  let run: Record<string, unknown> | undefined;
  expect(
    await pollUntil(
      async () => {
        const rows = ctx.db.query<{ id: string; status: string }>(
          sql`SELECT id, status FROM script_runs WHERE "scheduleId" = ${schedule.id}`,
        );
        const row = rows.find(
          (item) => !before.includes(item.id) && ["completed", "failed"].includes(item.status),
        );
        if (!row) return false;
        const read = await ctx.api("GET", `/api/script-runs/${row.id}`);
        expectStatus(read, [200], "read schedule script execution");
        run = asRecord(asRecord(read.json).run);
        return true;
      },
      20_000,
      50,
    ),
    "schedule did not persist a terminal script execution",
  );
  expect(
    run?.status === "completed" && run.agentId === lead && JSON.stringify(run).includes(marker),
    `schedule fork failed or lost its caller: ${JSON.stringify(run).slice(0, 500)}`,
  );
  if (marker === "independent")
    expect(
      asRecord(asRecord(asRecord(run!.output).identity).data).id === lead,
      "schedule script credentials do not belong to the verified caller",
    );
  expect(
    !Object.hasOwn(run!, "extensionId") || run!.extensionId == null,
    "schedule fork acquired extension authority",
  );
}

async function runWorkflow(ctx: ScenarioContext, workflow: Asset, lead: string, marker: string) {
  const { runId } = await triggerWorkflow(ctx, workflow.id, {}, { agentId: lead });
  const result = await expectRunStatus(ctx, runId, "completed");
  expect(
    asRecord(outputOf(result, "run").result).marker === marker,
    "workflow ran the wrong script content",
  );
  if (marker === "independent")
    expect(
      asRecord(asRecord(asRecord(outputOf(result, "run").result).identity).data).id === lead,
      "workflow script credentials do not belong to the verified caller",
    );
  const principal = ctx.db.get<{ principal: string }>(
    sql`SELECT principal FROM workflow_runs WHERE id = ${runId}`,
  )?.principal;
  expect(
    principal && !principal.includes('"kind":"extension"') && principal.includes(lead),
    "workflow fork acquired extension authority or lost its real caller",
  );
}

async function expectBlocked(
  ctx: ScenarioContext,
  asset: Asset,
  lead: string,
  targetName: string,
  diagnosticRequired = true,
) {
  const before = await detail(ctx, asset);
  const missingNames = [
    targetName,
    ...("dependencies" in asset
      ? (asset as Fork).dependencies.flatMap((item) => [
          String(item.targetName),
          String(item.targetId),
        ])
      : []),
  ];
  const identifiesTarget = (value: unknown) =>
    missingNames.some((name) => String(value).includes(name));
  expect(
    before.enabled === false && (!diagnosticRequired || identifiesTarget(before.dependencyError)),
    `${asset.name} omitted its missing-dependency diagnostic: ${JSON.stringify({ enabled: before.enabled, dependencyError: before.dependencyError, lastErrorMessage: before.lastErrorMessage })}`,
  );
  if (asset.kind === "schedule")
    expect(
      before.nextRunAt == null &&
        (!diagnosticRequired || identifiesTarget(before.lastErrorMessage)),
      "broken schedule retained its timing or omitted its error",
    );
  const counts = () => ({
    scripts: ctx.db.query(sql`SELECT id FROM script_runs`).length,
    workflows: ctx.db.query(sql`SELECT id FROM workflow_runs`).length,
  });
  const initial = counts();
  for (const operation of ["enable", "run"]) {
    const response =
      operation === "enable"
        ? await ctx.api("PUT", path(asset), { agentId: lead, body: { enabled: true } })
        : await ctx.api("POST", `${path(asset)}/${asset.kind === "schedule" ? "run" : "trigger"}`, {
            agentId: lead,
            body: {},
          });
    expectStatus(response, [400], `refuse broken fork ${operation}`);
    expect(
      identifiesTarget(response.text) || (operation === "run" && /disabled/i.test(response.text)),
      `${asset.name} ${operation} refusal did not identify its target: ${response.text}`,
    );
  }
  expect(JSON.stringify(counts()) === JSON.stringify(initial), "broken fork dispatched work");
  expect((await detail(ctx, asset)).enabled === false, "failed enablement persisted");
}

export const assetFork: Scenario = {
  name: "asset-fork",
  order: 174.95,
  async run(parent) {
    const fixture = await parent.startFixtureSut("base-db", {
      ...parent.llm.env,
      // Retain legacy defaults so this fixture covers the separate system-default lock.
      SEED_SKILLS_ENABLED: "false",
      RUNTIME_POOLS_ENABLED: "true",
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "admin",
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
      RESTRICT_WORKER_WRITES: "true",
    });
    try {
      await exercise({
        ...parent,
        ...fixture,
        restartSut: async (options) => fixture.restart(options),
      });
    } finally {
      await fixture.stop();
    }
  },
};

async function exercise(ctx: ScenarioContext) {
  const name = `fork-${ctx.nonce}`;
  const lead = await registerLead(ctx, "fork");
  const worker = await registerWorker(ctx, "fork");
  const connection = await ctx.connectMcp(lead);
  try {
    const manifest = {
      name,
      description: "Fork dependency fixture",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [
          {
            name: `${name}-run`,
            file: "run.ts",
            description: "Return marker and argument",
            intent: "Check fork identity",
          },
        ],
        schedules: [
          {
            name: `${name}-daily`,
            script: `${name}-run`,
            args: { value: "schedule" },
            cronExpression: "0 5 1 1 *",
            timezone: "Europe/Madrid",
          },
          { name: `${name}-workflow`, workflow: `${name}-flow`, cronExpression: "0 5 1 1 *" },
        ],
        workflows: [{ file: "flow.json" }],
        skills: [{ dir: "guide" }],
      },
    };
    const bundleFiles = {
      "run.ts": source,
      "flow.json": JSON.stringify({
        name: `${name}-flow`,
        description: "Packaged flow",
        input: { value: "workflow" },
        definition: {
          nodes: [
            {
              id: "run",
              type: "swarm-script",
              config: { scriptName: `${name}-run`, scope: "global", args: { value: "workflow" } },
            },
          ],
        },
      }),
      "guide/SKILL.md": guide(`${name}-guide`, "Packaged content"),
      "guide/files/guide.md": "Packaged guide file",
      "guide/files/nested/example.json": '{"example":true}',
    };
    const extension = await installInlineBundle(ctx, manifest, bundleFiles);
    const extensionId = asString(extension.id, "mixed package ID");
    expectStatus(
      await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
      [200],
      "enable fork fixture",
    );
    const assets: Asset[] = [
      { kind: "script", name: `${name}-run`, id: installedAssetId(ctx, extensionId, "script") },
      {
        kind: "schedule",
        name: `${name}-daily`,
        id: installedAssetId(ctx, extensionId, "schedule", `${name}-daily`),
      },
      {
        kind: "workflow",
        name: `${name}-flow`,
        id: installedAssetId(ctx, extensionId, "workflow"),
      },
      { kind: "skill", name: `${name}-guide`, id: installedAssetId(ctx, extensionId, "skill") },
    ];
    const inventory = JSON.stringify(ctx.db.query(sql`SELECT id FROM agents ORDER BY id`));
    const installed = await ctx.api("POST", "/api/extensions/install", {
      body: { template: "worker-profiles" },
    });
    expectStatus(installed, [200], "install real Coder package");
    const coderExtension = asString(
      asRecord(asRecord(installed.json).extension).id,
      "Coder package ID",
    );
    expectStatus(
      await ctx.api("POST", `/api/extensions/${coderExtension}/enable`),
      [200],
      "enable real Coder package",
    );
    expect(
      JSON.stringify(ctx.db.query(sql`SELECT id FROM agents ORDER BY id`)) === inventory,
      "Coder install created a worker",
    );
    const coder: Asset = {
      kind: "agent-profile",
      id: installedAssetId(ctx, coderExtension, "agent-profile"),
      name: "worker-profiles-coder",
    };
    const coderPreview = await detail(ctx, coder);
    coder.name = asString(coderPreview.name, "Coder profile name");
    expect(
      coderPreview.sourceTemplateName === "coder" && coderPreview.hasSetupScript === true,
      "fixture did not install real Coder content",
    );
    assets.push(coder);
    const pool = await offlinePool(ctx);
    const priorWorker = await makeWorker(ctx, pool, coder, "prior", 1);
    expect(
      priorWorker.setupScript === "" &&
        String(priorWorker.claudeMd).includes(String(priorWorker.name)),
      "Coder setup ran by default or instructions did not render",
    );
    expectStatus(
      await ctx.api("POST", `${path(assets[1]!)}/run`, { agentId: lead }),
      [200],
      "record managed schedule history before copying",
    );
    expect((await detail(ctx, assets[1]!)).lastRunAt, "source schedule did not record its run");
    const sourceRun = await triggerWorkflow(ctx, assets[2]!.id, {}, { agentId: lead });
    await expectRunStatus(ctx, sourceRun.runId, "completed");
    const sourceSnapshots = new Map(assets.map((asset) => [asset.id, ""]));
    for (const asset of assets)
      sourceSnapshots.set(asset.id, JSON.stringify(await detail(ctx, asset)));
    const http = new Map<Kind, Fork>();
    const mcp = new Map<Kind, Fork>();
    for (const asset of assets) {
      expect(
        asRecord((await detail(ctx, asset)).managedBy).extensionName ===
          (asset.kind === "agent-profile" ? "worker-profiles" : name),
        "source is not managed",
      );
      for (const transport of ["http", "mcp"] as const) {
        const copyName = `${name}-${transport}-${asset.kind}`;
        const copy =
          transport === "http"
            ? await forkHttp(ctx, asset, copyName, lead)
            : await forkMcp(connection, asset, copyName);
        (transport === "http" ? http : mcp).set(asset.kind, copy);
        await checkCopy(ctx, asset, copy, lead);
        if (asset.kind === "schedule" || asset.kind === "workflow")
          expectDependency(copy, assets[0]!, extensionId, name);
        else expect(copy.dependencies.length === 0, "independent content acquired a dependency");
        await editCopy(ctx, copy, lead, transport === "mcp" ? connection : undefined);
        if (asset.kind === "agent-profile") await checkStaleProfile(ctx, copy, connection);
      }
      expect(
        JSON.stringify(await detail(ctx, asset)) === sourceSnapshots.get(asset.id),
        "fork or edit changed managed source content",
      );
    }
    await checkDenials(ctx, assets[0]!, assets[3]!, coder, assets[1]!, assets[2]!, worker, lead);
    await raceForks(ctx, assets, lead);
    await checkSharedChild(ctx, assets[0]!, lead);
    ctx.log(
      "forks: all five kinds copied and edited through HTTP and MCP; concurrent writes, scope denials, and shared child bindings checked",
    );

    const listing = await ctx.api("GET", "/api/skills");
    expectStatus(listing, [200], "find system-default skill");
    const system = asRecords(listing.json, "skills").find(
      (row) => row.systemDefault === true && row.managedBy === null,
    );
    expect(system, "no independent system-default skill exists");
    const systemAsset: Asset = {
      kind: "skill",
      id: asString(system.id, "system skill ID"),
      name: asString(system.name, "system skill name"),
    };
    const systemBefore = JSON.stringify(await detail(ctx, systemAsset));
    for (const transport of ["http", "mcp"] as const) {
      const copyName = `${name}-system-${transport}`;
      const copy =
        transport === "http"
          ? await forkHttp(ctx, systemAsset, copyName, lead)
          : await forkMcp(connection, systemAsset, copyName);
      await checkCopy(ctx, systemAsset, copy, lead);
      await editCopy(ctx, copy, lead, transport === "mcp" ? connection : undefined);
    }
    const locked = await ctx.api("PUT", path(systemAsset), {
      agentId: lead,
      body: { content: guide(systemAsset.name, "Forbidden") },
    });
    expectStatus(locked, [403], "system-default source stays locked");
    expect(locked.text.includes("asset-fork"), "system lock does not name the fork tool");
    expect(
      JSON.stringify(await detail(ctx, systemAsset)) === systemBefore,
      "fork changed the system-default source",
    );

    const managerRole = `${name}-manager`;
    expectStatus(
      await ctx.api("POST", "/api/rbac/roles", {
        body: { name: managerRole, areas: { "agents-runtime": "manage" } },
      }),
      [201],
      "create worker manager role",
    );
    const admin = await ctx.api("POST", "/api/users", {
      body: { name: `${name}-admin`, status: "active" },
    });
    expectStatus(admin, [200], "retain an administrator before creating the manager");
    const user = await ctx.api("POST", "/api/users", {
      body: { name: `${name}-manager`, status: "active" },
    });
    expectStatus(user, [200], "create worker manager");
    const userId = asString(asRecord(asRecord(user.json).user).id, "manager user ID");
    expectStatus(
      await ctx.api("PUT", `/api/users/${userId}/roles`, { body: { roles: [managerRole] } }),
      [200],
      "assign manager role",
    );
    const token = await ctx.api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
    expectStatus(token, [200], "mint manager token");
    const managerKey = asString(asRecord(token.json).plaintext, "manager token");
    const selected = http.get("agent-profile")!;
    const deniedSetupName = `${name}-setup-denied`;
    const deniedSetup = await ctx.api("POST", `/api/runtime-pools/${pool}/agents`, {
      apiKey: managerKey,
      body: {
        name: deniedSetupName,
        agentProfile: { id: selected.id, revision: 2, includeSetupScript: true },
      },
    });
    expectStatus(deniedSetup, [403], "forked setup still requires explicit authority");
    expect(
      !ctx.db.get(sql`SELECT id FROM agents WHERE name = ${deniedSetupName}`),
      "denied setup left a worker",
    );
    const priorForkWorker = await makeWorker(
      ctx,
      pool,
      selected,
      "fork-prior",
      2,
      false,
      managerKey,
    );
    expect(
      priorForkWorker.setupScript === "" &&
        priorForkWorker.claudeMd === `Independent Coder ${priorForkWorker.name}`,
      "fork worker did not render independent instructions",
    );
    expectStatus(
      await ctx.api("PATCH", path(selected), {
        body: { revision: 2, files: { claudeMd: "Later Coder {{agent.name}}" } },
      }),
      [200],
      "edit fork after worker creation",
    );
    expectStatus(
      await ctx.api("POST", `/api/extensions/${coderExtension}/disable`),
      [200],
      "disable Coder parent",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/extensions/${coderExtension}`),
      [200],
      "uninstall Coder parent",
    );
    expectStatus(await ctx.api("GET", path(coder)), [404], "managed Coder profile was removed");
    const later = await makeWorker(ctx, pool, selected, "after-uninstall", 3, false, managerKey);
    expect(
      later.setupScript === "" && later.claudeMd === `Later Coder ${later.name}`,
      "fork is unavailable after uninstall",
    );
    const approved = await makeWorker(
      ctx,
      pool,
      mcp.get("agent-profile")!,
      "approved-setup",
      2,
      true,
    );
    expect(
      approved.setupScript === asRecord(coderPreview.files).setupScript,
      "approved setup differs from reviewed Coder script",
    );
    for (const previous of [priorWorker, priorForkWorker]) {
      const read = await ctx.api("GET", `/api/agents/${previous.id}`);
      expectStatus(read, [200], "read prior worker after uninstall");
      expect(
        asRecord(read.json).claudeMd === previous.claudeMd &&
          asRecord(read.json).setupScript === "",
        "profile edit or uninstall rewrote a prior worker",
      );
    }
    expect(
      ctx.db.query(sql`SELECT id FROM runtime_instances WHERE pool_id = ${pool}`).length === 0,
      "offline worker checks launched a runtime",
    );
    ctx.log(
      "Coder: actual package, inert setup, independent revisions, stale edits, authorized setup, and workers after uninstall checked",
    );

    const schedule = http.get("schedule")!;
    const workflow = http.get("workflow")!;
    for (const asset of [schedule, workflow])
      expectStatus(
        await ctx.api("PUT", path(asset), { agentId: lead, body: { enabled: true } }),
        [200],
        "enable ordinary fork as its real creator",
      );
    await runSchedule(ctx, schedule, lead, "package");
    await runWorkflow(ctx, workflow, lead, "package");
    const workflowScheduleSource: Asset = {
      kind: "schedule",
      id: installedAssetId(ctx, extensionId, "schedule", `${name}-workflow`),
      name: `${name}-workflow`,
    };
    const workflowSchedule = await forkHttp(
      ctx,
      workflowScheduleSource,
      `${name}-workflow-target-copy`,
      lead,
    );
    expectDependency(workflowSchedule, assets[2]!, extensionId, name);
    const deniedWorkflowTarget = await ctx.api("PUT", path(workflowSchedule), {
      agentId: lead,
      body: { enabled: true },
    });
    expectStatus(deniedWorkflowTarget, [400], "fork cannot dispatch a managed workflow");
    const blockedRun = await ctx.api("POST", `${path(workflowSchedule)}/run`, { agentId: lead });
    expectStatus(blockedRun, [400], "fork cannot borrow a managed workflow identity");
    expect(
      deniedWorkflowTarget.text.includes(assets[2]!.name),
      "managed workflow refusal omitted its target",
    );

    const twoTargets = mcp.get("workflow")!;
    expectStatus(
      await ctx.api("PUT", path(twoTargets), {
        agentId: lead,
        body: {
          enabled: true,
          definition: {
            nodes: [
              {
                id: "hold",
                type: "wait",
                config: { mode: "event", eventName: `fork.hold.${ctx.nonce}` },
                next: "first",
              },
              ...["first", "second"].map((id) => ({
                id,
                type: "swarm-script",
                next: id === "first" ? "second" : undefined,
                config: { scriptName: assets[0]!.name, scope: "global", args: { value: id } },
              })),
            ],
          },
        },
      }),
      [200],
      "add two package references to the independent workflow",
    );
    // These runs wait while their pinned script is removed and the fork is repaired.
    const held: string[] = [];
    for (let index = 0; index < 2; index++) {
      const { runId } = await triggerWorkflow(ctx, twoTargets.id, {}, { agentId: lead });
      await waitForStep(ctx, runId, "hold", "waiting");
      held.push(runId);
    }
    expectStatus(
      await ctx.api("POST", `/api/extensions/${extensionId}/disable`),
      [200],
      "disable mixed parent",
    );
    const preview = await ctx.api("GET", `/api/extensions/${extensionId}`);
    expectStatus(preview, [200], "preview affected copies before removal");
    const affected = asRecords(preview.json, "dependentCopies");
    expect(
      new Set(affected.map((copy) => copy.id)).size === affected.length,
      "duplicate dependent copy",
    );
    for (const copy of [schedule, workflow, workflowSchedule, twoTargets]) {
      expect(
        affected.some(
          (row) => row.id === copy.id && row.name === copy.name && row.kind === copy.kind,
        ),
        `missing removal warning for ${copy.name}`,
      );
    }
    expectStatus(
      await ctx.api("DELETE", `/api/extensions/${extensionId}`),
      [200],
      "uninstall mixed parent",
    );
    for (const asset of assets.filter((item) => item.kind !== "agent-profile")) {
      expectStatus(await ctx.api("GET", path(asset)), [404], "managed source was removed");
      for (const copies of [http, mcp]) {
        const copy = copies.get(asset.kind)!;
        const row = await detail(ctx, copy);
        expect(
          row.managedBy === null && row.name === copy.name,
          "uninstall changed an independent copy",
        );
        if (copy.kind === "skill")
          expect((await files(ctx, copy)).length === 2, "uninstall removed copied skill files");
      }
    }
    await expectBlocked(ctx, schedule, lead, assets[0]!.name);
    await expectBlocked(ctx, workflow, lead, assets[0]!.name);
    await expectBlocked(ctx, workflowSchedule, lead, assets[2]!.name);
    // A missing target stops execution. The creator can still stop the run, and nobody else can.
    const foreignCancel = await ctx.api("POST", `/api/workflow-runs/${held[0]}/cancel`, {
      body: {},
    });
    expectStatus(foreignCancel, [403], "refuse the operator's cancel of a broken fork run");
    expect(
      foreignCancel.text.includes("authenticated creator"),
      `broken fork cancel skipped the creator check: ${foreignCancel.text.slice(0, 200)}`,
    );
    const creatorRetry = await ctx.api("POST", `/api/workflow-runs/${held[0]}/retry`, {
      agentId: lead,
      body: {},
    });
    expectStatus(creatorRetry, [400], "a retry still needs an executable fork");
    expect(
      creatorRetry.text.includes(assets[0]!.name),
      `retry passed the missing-target check: ${creatorRetry.text.slice(0, 200)}`,
    );
    expectStatus(
      await ctx.api("POST", `/api/workflow-runs/${held[0]}/cancel`, { agentId: lead, body: {} }),
      [200],
      "cancel a fork run with a missing target as its creator",
    );
    await expectRunStatus(ctx, held[0]!, "cancelled");
    const unrelated = http.get("script")!;
    expectStatus(
      await ctx.api("PATCH", `${path(twoTargets)}/nodes/second`, {
        agentId: lead,
        body: { config: { scriptName: unrelated.name, scope: "global", args: { value: "local" } } },
      }),
      [200],
      "repair one of two missing workflow targets",
    );
    const partial = await detail(ctx, twoTargets);
    expect(
      partial.enabled === false &&
        String(partial.dependencyError).includes(assets[0]!.name) &&
        String(partial.dependencyError).includes("nodes.first"),
      "partial repair hid the remaining missing workflow target",
    );
    // The repair changed the fork revision of the other waiting run.
    await expectToolOk(connection, "cancel-workflow-run", { runId: held[1] });
    await expectRunStatus(ctx, held[1]!, "cancelled");
    const direct = await ctx.api("POST", "/api/scripts/run", {
      agentId: lead,
      body: { name: unrelated.name, scope: "global", args: { value: "still works" } },
    });
    expectStatus(direct, [200], "unrelated script fork survives uninstall");
    expect(
      asRecord(direct.json).exitCode === 0 &&
        asRecord(asRecord(direct.json).result).marker === "independent",
      "unrelated fork stopped working",
    );

    const replacementSource = independentSource.replace('"independent"', '"replacement"');
    const replacement = await ctx.api("POST", "/api/scripts/upsert", {
      agentId: lead,
      body: { name: assets[0]!.name, scope: "global", source: replacementSource },
    });
    expectStatus(replacement, [200], "create same-name script replacement");
    const replacementFlow = await ctx.api("POST", "/api/workflows", {
      agentId: lead,
      body: {
        name: assets[2]!.name,
        enabled: true,
        definition: {
          nodes: [
            {
              id: "run",
              type: "swarm-script",
              config: {
                scriptName: unrelated.name,
                scope: "global",
                args: { value: "replacement" },
              },
            },
          ],
        },
      },
    });
    expectStatus(replacementFlow, [201], "create same-name workflow replacement");
    expect(
      asRecord(replacementFlow.json).id !== assets[2]!.id,
      "replacement reused removed workflow ID",
    );
    for (const asset of [schedule, workflow])
      await expectBlocked(ctx, asset, lead, assets[0]!.name);
    await expectBlocked(ctx, workflowSchedule, lead, assets[2]!.name);
    for (const original of [schedule, workflow, workflowSchedule]) {
      const copy = await forkMcp(connection, original, `${name}-refork-${original.id.slice(0, 8)}`);
      expect(
        copy.dependencies.some(
          (dependency) =>
            dependency.targetId ===
            (original.id === workflowSchedule.id ? assets[2]!.id : assets[0]!.id),
        ),
        "re-fork lost its original dependency pin",
      );
      await expectBlocked(
        ctx,
        copy,
        lead,
        original.id === workflowSchedule.id ? assets[2]!.name : assets[0]!.name,
        false,
      );
    }

    expectStatus(
      await ctx.api("PATCH", path(schedule), {
        agentId: lead,
        body: { scriptName: unrelated.name, enabled: true },
      }),
      [200],
      "repair schedule script target",
    );
    expectStatus(
      await ctx.api("PATCH", `${path(workflow)}/nodes/run`, {
        agentId: lead,
        body: {
          config: { scriptName: unrelated.name, scope: "global", args: { value: "repaired" } },
        },
      }),
      [200],
      "repair workflow script reference",
    );
    expectStatus(
      await ctx.api("PUT", path(workflow), { agentId: lead, body: { enabled: true } }),
      [200],
      "enable repaired workflow",
    );
    expectStatus(
      await ctx.api("PATCH", path(workflowSchedule), {
        agentId: lead,
        body: { workflowId: workflow.id, enabled: true },
      }),
      [200],
      "repair schedule workflow target",
    );
    for (const asset of [schedule, workflow, workflowSchedule]) {
      const row = await detail(ctx, asset);
      expect(
        row.enabled === true && !row.dependencyError,
        "repair did not clear dependency diagnostic",
      );
      if (asset.kind === "schedule")
        expect(!row.lastErrorMessage, "schedule repair retained its missing-target error");
    }
    await runSchedule(ctx, schedule, lead, "independent");
    await runWorkflow(ctx, workflow, lead, "independent");
    const repairedRun = await ctx.api("POST", `${path(workflowSchedule)}/run`, { agentId: lead });
    expectStatus(repairedRun, [200], "run repaired workflow schedule");
    const runs = asRecord(repairedRun.json).workflowRunIds;
    expect(
      Array.isArray(runs) && runs.length === 1,
      "workflow schedule did not dispatch one independent workflow",
    );
    const result = await expectRunStatus(ctx, String(runs[0]), "completed");
    expect(
      asRecord(outputOf(result, "run").result).marker === "independent",
      "repaired workflow schedule ran replacement content",
    );
    ctx.log(
      "dependencies: real runs, removal, identity pins, same-name replacement, broken re-forks, and explicit script/workflow repair checked",
    );
  } finally {
    await connection.close();
  }
}
