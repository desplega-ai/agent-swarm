import { sql } from "../db";
import { type ApiClient, asRecord, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";
import { cancelQuietly, createAssignedTask } from "./core-helpers";
import { adminToken, grantActiveVersion, legacyExtensionsFixture } from "./extension-helpers";
import { callTool, expectToolError, expectToolOk } from "./knowledge-helpers";
import { pointLayaAtMock } from "./workflow-helpers";

/**
 * The extension principal (extensions stack, step 6a), through the running API.
 *
 * A new install runs as the extension itself: no `ext:` agent, and only the runtime operations
 * an admin grants to its active version. Without a grant its `ctx.swarm.db_query` is denied:
 * - a gate that refuses when it cannot check keeps blocking, records the denial and never
 *   counts it, so it stays enabled past the auto-disable limit;
 * - a gate that throws after the denial fails open for that event, and counts nothing either;
 * - a hook that ignores the denial fails its run, and five such runs auto-disable it;
 * - the denials leave a permission audit row that names the extension and its version.
 * After an admin grants `db-query` to that version, the same call works. Its own KV state
 * needs no grant, each state call writes one audit row, and no other worker can write that
 * namespace. A new package with a schedule or a workflow installs as a legacy installation,
 * because this release cannot run them as the extension yet.
 *
 * Through its credential, a hook's REST-routed calls answer the REST shapes (the KV entry, an
 * empty 204 for a delete, null for a missing key, the `kv_list`, `db_query` and `config_get`
 * bodies, `{ error }` with 403 for a refusal), `ttlSeconds` sets the expiry, and `task_list`
 * filters by `createdAfter` with a `get-tasks` grant. `kv_list` reads its own state namespace
 * and is refused on another extension's. `config_get` with `includeSecrets` gets masked values.
 * `slack_post` posts only with its grant, under the installation name, recorded as the
 * extension. `systemOne_decide` charges a task's assignee and records no cost on a task without
 * one.
 *
 * A legacy install (from before migration 463, prepared in a fixture) behaves as before: it
 * acts through its `ext:` agent with Lead equivalence and only records denials.
 */

type Json = Record<string, unknown>;

function hooks(mark: string, label: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Rows = { success?: boolean; data?: { rows?: unknown[] } };

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (args.key === "${mark}-gate") {
      // A gate that refuses when it cannot check.
      const result = (await ctx.swarm.db_query({ sql: "SELECT 1 AS one" })) as Rows;
      if (result?.success !== true) return block("${label}: cannot check");
      await ctx.state.incr("checked");
      return block(\`${label}: checked \${result.data?.rows?.length ?? 0}\`);
    }
    if (args.key === "${mark}-throw") {
      // A gate that throws when it cannot check.
      const result = (await ctx.swarm.db_query({ sql: "SELECT 1 AS one" })) as Rows;
      if (result?.success !== true) throw new Error("${label}: check failed");
      return;
    }
    if (args.key === "${mark}-open") {
      // A hook that ignores a denied call and lets the tool run.
      await ctx.swarm.db_query({ sql: "SELECT 1 AS one" });
    }
    if (args.key === "${mark}-reserved") {
      // Denied for every extension: a reserved namespace.
      await ctx.swarm.kv_set({ namespace: "durable:${mark}", key: "k", value: 1 });
    }
  });
};

export default extension;
`;
}

/**
 * A hook that calls SDK methods as the extension and reports what it got in its block reason.
 * The probe key is `<mark>-<op>/<arg>/<arg>`:
 * - `sdk/<createdAfter>/<search>`: the methods whose answer the SDK reshapes;
 * - `kvlist/<namespace>`, `config/<key>`, `slack/<channelId>/<message>`, `decide/<taskId>`:
 *   one call each, answered as `{ success, status, data }`.
 */
function sdkHooks(mark: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Result = { success?: boolean; status?: number; data?: Record<string, unknown> };

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-")) return;
    const [op, first, second] = args.key.slice(${mark.length + 1}).split("/");
    const answer = (result: unknown) => {
      const { success, status, data } = result as Result;
      return { success, status, data };
    };
    if (op === "kvlist") {
      return block(JSON.stringify(answer(await ctx.swarm.kv_list({ namespace: first }))));
    }
    if (op === "config") {
      const result = await ctx.swarm.config_get({ key: first, includeSecrets: true });
      return block(JSON.stringify(answer(result)));
    }
    if (op === "slack") {
      const result = await ctx.swarm.slack_post({ channelId: first, message: second });
      return block(JSON.stringify(answer(result)));
    }
    if (op === "decide") {
      const result = await ctx.swarm.systemOne_decide({
        provider: "laya",
        state: "a principal decision",
        questions: { fit: { type: "noul", instructions: "A real lead?" } },
        maxRetries: 0,
        taskId: first,
      });
      return block(JSON.stringify(answer(result)));
    }
    if (op !== "sdk") return;
    const [createdAfter, search] = [first, second];
    const entry = (result: Result) => ({
      success: result.success,
      status: result.status,
      value: result.data?.value,
      expiresAt: result.data?.expiresAt,
    });
    const set = (await ctx.swarm.kv_set({ key: "sdk", value: { n: 7 }, ttlSeconds: 60 })) as Result;
    const got = (await ctx.swarm.kv_get({ key: "sdk" })) as Result;
    const listed = answer(await ctx.swarm.kv_list({ prefix: "sdk" }));
    const missing = await ctx.swarm.kv_getOrNull({ key: "sdk-missing" });
    const deleted = await ctx.swarm.kv_delete({ key: "sdk" });
    const again = (await ctx.swarm.kv_delete({ key: "sdk" })) as Result;
    const queried = answer(await ctx.swarm.db_query({ sql: "SELECT 1 AS one" }));
    const taskIds = async (filter: Record<string, unknown>) => {
      const result = (await ctx.swarm.task_list({ search, ...filter })) as Result;
      const tasks = (result.data?.tasks ?? []) as Array<{ id: string }>;
      return {
        success: result.success,
        keys: Object.keys(result.data ?? {}),
        ids: tasks.map((task) => task.id).sort(),
      };
    };
    return block(
      JSON.stringify({
        set: entry(set),
        got: entry(got),
        listed,
        missing,
        deleted,
        again: { success: again.success, status: again.status },
        queried,
        all: await taskIds({}),
        after: await taskIds({ createdAfter }),
      }),
    );
  });
};

export default extension;
`;
}

function manifest(name: string, version: string) {
  return {
    name,
    description: `Principal ${version}`,
    version,
    runtime: "api",
    assets: { hooks: "hooks.ts" },
  };
}

async function registerWorkerOn(api: ApiClient, name: string): Promise<string> {
  const response = await api("POST", "/api/agents", {
    body: { name, role: "worker", status: "online" },
  });
  expectStatus(response, [201], `register worker ${name}`);
  return asString(asRecord(response.json).id, `worker ${name} id`);
}

/** Call kv-get with `key` as `workerId`, so the extension's pre.tool.call hook runs. */
async function probe(connectMcp: ScenarioContext["connectMcp"], workerId: string, key: string) {
  const session = await connectMcp(workerId);
  try {
    return await callTool(session, "kv-get", { key });
  } finally {
    await session.close();
  }
}

async function extensionRecord(api: ApiClient, id: string): Promise<Json> {
  const response = await api("GET", `/api/extensions/${id}`);
  expectStatus(response, [200], "read the extension");
  return asRecord(asRecord(response.json).extension);
}

async function runs(api: ApiClient, id: string): Promise<Json[]> {
  const response = await api("GET", `/api/extensions/${id}/runs?limit=100`);
  expectStatus(response, [200], "read the run log");
  return (asRecord(response.json).runs as Json[]).filter((row) => row.event === "pre.tool.call");
}

function extAgents(db: ScenarioContext["db"], name: string): number {
  return Number(
    db.get<{ n: number | string }>(
      sql`SELECT count(*) AS n FROM agents WHERE name = ${`ext:${name}`}`,
    )?.n,
  );
}

function auditRows(
  db: ScenarioContext["db"],
  principalId: string,
  resourceId: string,
  decision: "allow" | "deny",
): number {
  return Number(
    db.get<{ n: number | string }>(
      sql`SELECT count(*) AS n FROM permission_audit
          WHERE "principalType" = 'extension' AND "principalId" = ${principalId}
            AND verb = 'extension.runtime' AND "resourceId" = ${resourceId} AND decision = ${decision}`,
    )?.n,
  );
}

/** The audit writer flushes in batches: wait for a row. */
async function waitForAudit(
  db: ScenarioContext["db"],
  principalId: string,
  resourceId: string,
  decision: "allow" | "deny",
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (auditRows(db, principalId, resourceId, decision) === 0) {
    expect(
      Date.now() < deadline,
      `no ${decision} audit row for ${resourceId} by extension ${principalId}`,
    );
    await Bun.sleep(250);
  }
}

async function installInline(ctx: ScenarioContext, body: Json) {
  const install = () => ctx.api("POST", "/api/extensions/install", { body });
  // The config write reloads the API's env on a short debounce: retry until it lands.
  let installed = await install();
  const deadline = Date.now() + 15_000;
  while (
    installed.status === 400 &&
    asRecord(installed.json).error === "inline_install_disabled" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(500);
    installed = await install();
  }
  return installed;
}

async function newInstall(ctx: ScenarioContext, mark: string) {
  const name = `e2e-principal-${mark}`;
  const installed = await installInline(ctx, {
    manifest: manifest(name, "1.0.0"),
    files: { "hooks.ts": hooks(mark, "v1") },
  });
  expectStatus(installed, [200], "install a new extension");
  const extension = asRecord(asRecord(installed.json).extension);
  const id = asString(extension.id, "extension id");
  expect(
    extension.identityMode === "principal",
    `a new install does not run as itself: ${JSON.stringify(extension)}`,
  );
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable it");
  const enabled = await extensionRecord(ctx.api, id);
  expect(
    enabled.agentId === null && extAgents(ctx.db, name) === 0,
    `a new install created an extension agent: ${JSON.stringify(enabled)}`,
  );
  const workerId = await registerWorkerOn(ctx.api, `e2e-principal-worker-${ctx.nonce}`);

  // ---------------------------------------------------------------- no grant: a gate keeps blocking
  for (let attempt = 0; attempt < 6; attempt++) {
    expectToolError(
      await probe(ctx.connectMcp, workerId, `${mark}-gate`),
      `gate call ${attempt}`,
      "v1: cannot check",
    );
  }
  let record = await extensionRecord(ctx.api, id);
  expect(
    record.status === "enabled" && record.consecutiveFailures === 0,
    `a blocking gate counted its denials: ${JSON.stringify(record)}`,
  );
  const gateRuns = await runs(ctx.api, id);
  expect(
    gateRuns.filter((row) => row.action === "block").length === 6 &&
      gateRuns.filter(
        (row) =>
          row.action === "error" &&
          String(row.message).includes('"db-query"') &&
          String(row.message).includes("records the denial only"),
      ).length === 6,
    `gate runs: ${JSON.stringify(gateRuns)}`,
  );
  await waitForAudit(ctx.db, `${id}@1`, "db-query", "deny");

  // ---------------------------------------------------------------- no grant: a throwing gate counts nothing
  for (let attempt = 0; attempt < 6; attempt++) {
    // The failed gate lets the call through, as any failed pre handler does.
    expectToolOk(await probe(ctx.connectMcp, workerId, `${mark}-throw`), `throw call ${attempt}`);
  }
  record = await extensionRecord(ctx.api, id);
  expect(
    record.status === "enabled" && record.consecutiveFailures === 0,
    `a gate that threw after a denial counted toward auto-disable: ${JSON.stringify(record)}`,
  );
  expect(
    (await runs(ctx.api, id)).some(
      (row) =>
        row.action === "error" &&
        String(row.message).includes("v1: check failed") &&
        String(row.message).includes("counts toward no auto-disable"),
    ),
    "the thrown gate left no failure row",
  );

  // ---------------------------------------------------------------- no grant: ignored denials auto-disable
  for (let attempt = 0; attempt < 5; attempt++) {
    expectToolOk(await probe(ctx.connectMcp, workerId, `${mark}-open`), `open call ${attempt}`);
  }
  record = await extensionRecord(ctx.api, id);
  expect(
    record.status === "auto-disabled" && record.consecutiveFailures === 5,
    `five denied runs did not auto-disable: ${JSON.stringify(record)}`,
  );
  expect(
    (await runs(ctx.api, id)).some(
      (row) =>
        row.action === "error" &&
        String(row.message).includes("The run failed and counts toward auto-disable"),
    ),
    "a denied run did not name its failure",
  );

  // ---------------------------------------------------------------- an admin grant makes it work
  const admin = await adminToken(ctx.api, `Principal admin ${ctx.nonce}`);
  await grantActiveVersion(ctx.api, admin, id, ["db-query"]);
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable again");
  expectToolError(
    await probe(ctx.connectMcp, workerId, `${mark}-gate`),
    "granted gate call",
    "v1: checked 1",
  );
  await waitForAudit(ctx.db, `${id}@1`, "db-query", "allow");

  // Its own state needs no grant, and one state call writes one audit row.
  const namespace = `extension:${id}`;
  await waitForAudit(ctx.db, `${id}@1`, namespace, "allow");
  expect(
    auditRows(ctx.db, `${id}@1`, namespace, "allow") === 1 &&
      auditRows(ctx.db, `${id}@1`, "kv-incr", "allow") === 0,
    "one ctx.state call wrote more than one audit row",
  );
  const stored = await ctx.api(
    "GET",
    `/api/kv/_/${encodeURIComponent(namespace)}/${encodeURIComponent(`ext:${name}:checked`)}`,
  );
  expectStatus(stored, [200], "read the extension's own state");
  expect(asRecord(stored.json).value === 1, `own state: ${JSON.stringify(stored.json)}`);
  const session = await ctx.connectMcp(workerId);
  try {
    expectToolError(
      await callTool(session, "kv-set", { namespace, key: "forged", value: 1 }),
      "a worker writes the extension's state",
      "writes to this namespace require lead",
    );
  } finally {
    await session.close();
  }

  // ---------------------------------------------------------------- schedules and workflows stay legacy
  // This release cannot run them as the extension yet: a new package that declares them installs
  // as a legacy installation, with its `ext:` agent, exactly as before.
  const scheduled = `${name}-scheduled`;
  const withSchedule = await installInline(ctx, {
    manifest: {
      ...manifest(scheduled, "1.0.0"),
      assets: {
        hooks: "hooks.ts",
        scripts: [
          { name: `${scheduled}-collect`, file: "scripts/collect.ts", description: "Collect" },
        ],
        schedules: [
          {
            name: `${scheduled}-daily`,
            script: `${scheduled}-collect`,
            cronExpression: "0 3 1 1 *",
          },
        ],
      },
    },
    files: {
      "hooks.ts": hooks(mark, "scheduled"),
      "scripts/collect.ts":
        "export default async function collect() {\n  return { ok: true };\n}\n",
    },
  });
  expectStatus(withSchedule, [200], "install a new package with a schedule");
  const scheduledInstall = asRecord(asRecord(withSchedule.json).extension);
  const scheduledId = asString(scheduledInstall.id, "scheduled extension id");
  const owner = ctx.db.get<{ createdByAgentId: string | null; agentName: string | null }>(
    sql`SELECT s."createdByAgentId", a.name AS "agentName" FROM scheduled_tasks s
        LEFT JOIN agents a ON a.id = s."createdByAgentId" WHERE s.name = ${`${scheduled}-daily`}`,
  );
  expect(
    scheduledInstall.identityMode === "legacy" &&
      extAgents(ctx.db, scheduled) === 1 &&
      owner?.agentName === `ext:${scheduled}`,
    `a new package with a schedule did not install as legacy: ${JSON.stringify({ scheduledInstall, owner })}`,
  );
  expectStatus(
    await ctx.api("DELETE", `/api/extensions/${scheduledId}`),
    [200],
    "uninstall the legacy package",
  );
  return { id, name, admin };
}

/** The `{ success, status, data }` a probe hook reported in its block reason. */
async function probeAnswer(
  connectMcp: ScenarioContext["connectMcp"],
  workerId: string,
  key: string,
  label: string,
): Promise<{ success?: unknown; status?: unknown; data: Json }> {
  const report = asRecord(
    JSON.parse(expectToolError(await probe(connectMcp, workerId, key), label).message),
  );
  return { success: report.success, status: report.status, data: asRecord(report.data ?? {}) };
}

function sameKeys(value: Json, keys: readonly string[]): boolean {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
}

/**
 * The SDK of a hook that runs as the extension: every call goes through the MCP bridge, and the
 * SDK gives back the REST shape of each REST-routed method and sends `ttlSeconds` as
 * `expiresInSec`. Then the grantable tools with an extension branch: `kv-list` on another
 * extension's namespace, `get-config` secrets, `slack-post` and `system-one-decide`.
 */
async function sdkPaths(
  ctx: ScenarioContext,
  mark: string,
  admin: { token: string },
  otherExtensionId: string,
) {
  const name = `e2e-principal-sdk-${mark}`;
  const token = `sdkprobe${mark}`;
  const taskIds: string[] = [];
  const cleanups: Array<() => Promise<unknown>> = [];
  let id: string | undefined;
  try {
    const installed = await installInline(ctx, {
      manifest: manifest(name, "1.0.0"),
      files: { "hooks.ts": sdkHooks(mark) },
    });
    expectStatus(installed, [200], "install the SDK probe extension");
    id = asString(asRecord(asRecord(installed.json).extension).id, "SDK probe extension id");
    expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable it");
    const granted = ["get-tasks", "db-query", "get-config", "system-one-decide"];
    await grantActiveVersion(ctx.api, admin, id, granted);
    const workerId = await registerWorkerOn(ctx.api, `e2e-principal-sdk-worker-${ctx.nonce}`);

    // One task before the cutoff and one after it, both found by the same search.
    taskIds.push(await createAssignedTask(ctx, workerId, `SDK probe before ${token}`));
    await Bun.sleep(1_100);
    const createdAfter = new Date().toISOString();
    await Bun.sleep(1_100);
    taskIds.push(await createAssignedTask(ctx, workerId, `SDK probe after ${token}`));

    const probedAt = Date.now();
    const outcome = expectToolError(
      await probe(ctx.connectMcp, workerId, `${mark}-sdk/${createdAfter}/${token}`),
      "SDK probe",
    );
    const report = asRecord(JSON.parse(outcome.message));
    const set = asRecord(report.set);
    const got = asRecord(report.got);
    const expiry = (value: unknown) =>
      typeof value === "number" && value > probedAt + 30_000 && value < probedAt + 90_000;
    expect(
      set.success === true &&
        set.status === 200 &&
        JSON.stringify(set.value) === JSON.stringify({ n: 7 }) &&
        expiry(set.expiresAt),
      `kv_set with ttlSeconds: ${JSON.stringify(set)}`,
    );
    expect(
      got.success === true &&
        got.status === 200 &&
        JSON.stringify(got.value) === JSON.stringify({ n: 7 }) &&
        expiry(got.expiresAt),
      `kv_get: ${JSON.stringify(got)}`,
    );
    // kv_list reads its own state namespace (the default) without a grant, in the REST shape.
    const listed = asRecord(report.listed);
    const listedData = asRecord(listed.data);
    const listedEntries = Array.isArray(listedData.entries) ? listedData.entries.map(asRecord) : [];
    expect(
      listed.success === true &&
        listed.status === 200 &&
        sameKeys(listedData, ["entries", "total", "namespace"]) &&
        listedData.namespace === `extension:${id}` &&
        listedData.total === 1 &&
        listedEntries.length === 1 &&
        listedEntries[0]?.key === "sdk" &&
        JSON.stringify(listedEntries[0]?.value) === JSON.stringify({ n: 7 }),
      `kv_list of its own namespace: ${JSON.stringify(listed)}`,
    );
    expect(report.missing === null, `kv_getOrNull on a missing key: ${JSON.stringify(report)}`);
    expect(
      JSON.stringify(report.deleted) === JSON.stringify({ success: true, status: 204, data: {} }),
      `kv_delete: ${JSON.stringify(report.deleted)}`,
    );
    const again = asRecord(report.again);
    expect(
      again.success === false && again.status === 404,
      `kv_delete of a missing key: ${JSON.stringify(again)}`,
    );
    // db_query answers the REST body, without the tool envelope.
    const queried = asRecord(report.queried);
    const queriedData = asRecord(queried.data);
    expect(
      queried.success === true &&
        sameKeys(queriedData, [
          "columns",
          "rows",
          "elapsed",
          "total",
          "truncated",
          "rowLimit",
          "dialect",
        ]) &&
        JSON.stringify(queriedData.columns) === JSON.stringify(["one"]) &&
        JSON.stringify(queriedData.rows) === JSON.stringify([[1]]),
      `db_query: ${JSON.stringify(queried)}`,
    );
    const sorted = [...taskIds].sort();
    expect(
      JSON.stringify(report.all) ===
        JSON.stringify({ success: true, keys: ["tasks"], ids: sorted }) &&
        JSON.stringify(report.after) ===
          JSON.stringify({ success: true, keys: ["tasks"], ids: [taskIds[1]] }),
      `task_list with createdAfter: ${JSON.stringify({ all: report.all, after: report.after, taskIds })}`,
    );

    // ---------------------------------------------------------------- kv_list of another extension
    const otherNamespace = `extension:${otherExtensionId}`;
    const foreign = await probeAnswer(
      ctx.connectMcp,
      workerId,
      `${mark}-kvlist/${otherNamespace}`,
      "kv_list of another extension's namespace",
    );
    expect(
      foreign.success === false &&
        foreign.status === 403 &&
        foreign.data.code === "forbidden" &&
        String(foreign.data.error).includes(otherNamespace) &&
        foreign.data.entries === undefined,
      `kv_list of another extension's namespace: ${JSON.stringify(foreign)}`,
    );
    await waitForAudit(ctx.db, `${id}@1`, otherNamespace, "deny");

    // ---------------------------------------------------------------- get-config masks secrets
    const secretKey = `E2E_PRINCIPAL_SECRET_${ctx.nonce.toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
    const secretValue = `principal-secret-${ctx.nonce}`;
    const secret = await ctx.api("PUT", "/api/config", {
      body: { scope: "global", key: secretKey, value: secretValue, isSecret: true },
    });
    expectStatus(secret, [200, 201], "store a global secret");
    const secretId = asString(asRecord(secret.json).id, "secret config id");
    cleanups.push(() => ctx.api("DELETE", `/api/config/${secretId}`));
    const config = await probeAnswer(
      ctx.connectMcp,
      workerId,
      `${mark}-config/${secretKey}`,
      "config_get with includeSecrets",
    );
    const configs = Array.isArray(config.data.configs) ? config.data.configs.map(asRecord) : [];
    expect(
      config.success === true &&
        config.status === 200 &&
        configs.length === 1 &&
        configs[0]?.key === secretKey &&
        configs[0]?.isSecret === true &&
        configs[0]?.value === "********" &&
        !JSON.stringify(config).includes(secretValue),
      `config_get with includeSecrets: ${JSON.stringify(config)}`,
    );

    // ---------------------------------------------------------------- slack-post only with its grant
    const tag = ctx.nonce
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 8);
    const channelId = ctx.slack.addChannel({
      id: `C0EP${tag}`,
      name: `principal-${tag.toLowerCase()}`,
      withBot: true,
    }).id;
    const posts = () =>
      ctx.slack.apiCalls("chat.postMessage").filter((call) => call.args.channel === channelId);
    const refusedPost = await probeAnswer(
      ctx.connectMcp,
      workerId,
      `${mark}-slack/${channelId}/refused-${mark}`,
      "slack_post without its grant",
    );
    expect(
      refusedPost.success === false &&
        refusedPost.status === 403 &&
        String(refusedPost.data.error).includes('"slack-post"') &&
        posts().length === 0,
      `slack_post without its grant: ${JSON.stringify(refusedPost)}`,
    );
    await grantActiveVersion(ctx.api, admin, id, [...granted, "slack-post"]);
    const posted = await probeAnswer(
      ctx.connectMcp,
      workerId,
      `${mark}-slack/${channelId}/posted-${mark}`,
      "slack_post with its grant",
    );
    const messageTs = posted.data.messageTs;
    expect(
      posted.success === true && typeof messageTs === "string",
      `slack_post with its grant: ${JSON.stringify(posted)}`,
    );
    const call = posts().find((entry) => entry.ok);
    expect(
      posts().length === 1 && call?.args.username === name,
      `the post does not carry the installation name: ${JSON.stringify(posts())}`,
    );
    const actor = ctx.db.get<{ created_by: string | null }>(
      sql`SELECT created_by FROM slack_messages WHERE channel_id = ${channelId} AND ts = ${String(messageTs)}`,
    );
    expect(
      actor?.created_by === `extension:${id}@1`,
      `the post is not recorded as the extension: ${JSON.stringify(actor)}`,
    );

    // ---------------------------------------------------------------- system-one-decide costs
    cleanups.push(await pointLayaAtMock(ctx));
    const pooled = await ctx.api("POST", "/api/tasks", {
      // The backlog keeps it without an owner: a pool task can be routed to another agent.
      body: { task: `SDK probe backlog ${token}`, source: "api", status: "backlog" },
    });
    expectStatus(pooled, [201], "create a task with no assignee");
    const pooledTask = asRecord(pooled.json);
    const pooledId = asString(pooledTask.id, "pool task id");
    taskIds.push(pooledId);
    expect(
      pooledTask.agentId == null,
      `the pool task has an assignee: ${JSON.stringify(pooledTask)}`,
    );
    const costRows = (taskId: string) =>
      ctx.db.query<{ agentId: string | null; kind: string }>(
        sql`SELECT "agentId", kind FROM session_costs WHERE "taskId" = ${taskId}`,
      );
    const unassigned = await probeAnswer(
      ctx.connectMcp,
      workerId,
      `${mark}-decide/${pooledId}`,
      "systemOne_decide on a task with no assignee",
    );
    expect(
      unassigned.success === true &&
        asRecord(asRecord(unassigned.data.answers).fit).type === "noul" &&
        unassigned.data.cost === undefined &&
        costRows(pooledId).length === 0,
      `a decision on a task with no assignee: ${JSON.stringify({ unassigned, rows: costRows(pooledId) })}`,
    );
    const assignedId = taskIds[0] as string;
    const assigned = await probeAnswer(
      ctx.connectMcp,
      workerId,
      `${mark}-decide/${assignedId}`,
      "systemOne_decide on an assigned task",
    );
    expect(
      assigned.success === true &&
        asRecord(assigned.data.cost ?? {}).taskId === assignedId &&
        JSON.stringify(costRows(assignedId)) ===
          JSON.stringify([{ agentId: workerId, kind: "system-one" }]),
      `a decision on an assigned task: ${JSON.stringify({ assigned, rows: costRows(assignedId) })}`,
    );
  } finally {
    for (const taskId of taskIds) await cancelQuietly(ctx, taskId);
    for (const cleanup of cleanups.reverse()) await cleanup();
    if (id) {
      await ctx.api("POST", `/api/extensions/${id}/disable`);
      await ctx.api("DELETE", `/api/extensions/${id}`);
    }
  }
}

async function legacyAsBefore(ctx: ScenarioContext, mark: string): Promise<void> {
  const name = `e2e-legacy-${mark}`;
  const id = `legacy-${mark}`;
  let fixtureSut: FixtureSut | undefined;
  try {
    fixtureSut = await ctx.startFixtureSut(
      await legacyExtensionsFixture(`extension-principal-${mark}`, [
        {
          id,
          name,
          manifest: manifest(name, "1.0.0"),
          files: { "hooks.ts": hooks(mark, "legacy") },
          enabled: true,
        },
      ]),
      { EXTENSION_ALLOW_INLINE_INSTALL: "true" },
    );
    const { api, connectMcp, db } = fixtureSut;

    const legacy = await extensionRecord(api, id);
    expect(
      legacy.identityMode === "legacy" &&
        legacy.enabled === true &&
        typeof legacy.agentId === "string" &&
        extAgents(db, name) === 1,
      `the fixture install is not a running legacy install: ${JSON.stringify(legacy)}`,
    );
    const workerId = await registerWorkerOn(api, `e2e-legacy-worker-${mark}`);
    // Its `ext:` agent reads without any grant, as before.
    expectToolError(
      await probe(connectMcp, workerId, `${mark}-gate`),
      "legacy gate call",
      "legacy: checked 1",
    );
    // A denial is recorded only.
    expectToolOk(await probe(connectMcp, workerId, `${mark}-reserved`), "legacy reserved call");
    const legacyRuns = await runs(api, id);
    expect(
      legacyRuns.some(
        (row) =>
          row.action === "error" &&
          String(row.message).includes('"kv-set"') &&
          String(row.message).includes("records the denial only"),
      ) && (await extensionRecord(api, id)).consecutiveFailures === 0,
      `legacy denial: ${JSON.stringify(legacyRuns)}`,
    );
    // Its state stays in its agent's namespace.
    const state = db.get<{ value: string }>(
      sql`SELECT value FROM kv_entries WHERE namespace = ${`task:agent:${legacy.agentId}`} AND key = ${`ext:${name}:checked`}`,
    );
    expect(state?.value === "1", `legacy state: ${JSON.stringify(state)}`);
  } finally {
    await fixtureSut?.stop();
  }
}

export const extensionPrincipal: Scenario = {
  name: "extension-principal",
  order: 170.6,
  async run(ctx) {
    const mark = `principal${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    let configId: string | undefined;
    let installed: Awaited<ReturnType<typeof newInstall>> | undefined;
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
      installed = await newInstall(ctx, mark);
      await sdkPaths(ctx, mark, installed.admin, installed.id);
      await legacyAsBefore(ctx, mark);
    } finally {
      if (installed) {
        await ctx.api("POST", `/api/extensions/${installed.id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${installed.id}`);
        // People cannot be deleted: leave the extra admin without admin rights.
        await ctx.api("PUT", `/api/users/${installed.admin.userId}/roles`, {
          body: { roles: ["viewer"] },
        });
      }
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
    }
  },
};
