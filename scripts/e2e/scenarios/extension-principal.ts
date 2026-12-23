import { createHash } from "node:crypto";
import { type DbFixture, editDbFixture, sql } from "../db";
import {
  type ApiClient,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";
import { cancelQuietly, createAssignedTask } from "./core-helpers";
import { adminToken, grantActiveVersion, legacyExtensionsFixture } from "./extension-helpers";
import { callTool, expectToolError, expectToolOk } from "./knowledge-helpers";
import { reloadConfig } from "./platform-helpers";
import { getLead, startStub, upsertScript } from "./script-helpers";
import { pointLayaAtMock, triggerWorkflow, waitForRun } from "./workflow-helpers";

/**
 * The extension principal (extensions stack, step 6a), through the running API.
 *
 * A new install runs as the extension itself: no `ext:` agent, and only the runtime operations
 * an admin grants to its active version. Without a grant its `ctx.swarm.db_query` is denied:
 * - a gate that refuses when it cannot check keeps blocking, records the denial and never
 *   counts it, so it stays enabled past the auto-disable limit;
 * - a gate that throws after the denial fails open for that event, and counts nothing either;
 * - a hook that ignores the denial fails its run, and five such runs auto-disable it;
 * - a gate that hangs after the denial times out, and five timeouts auto-disable it too;
 * - the denials leave a permission audit row that names the extension and its version;
 * - the Lead gets one task for the denied runs and one for the auto-disable, also when both
 *   happen again on the same version.
 * After an admin grants `db-query` to that version, the same call works. Its own KV state
 * needs no grant, each state call writes one audit row, and no other worker can write that
 * namespace. A package's scheduled script and its workflow script node run as the extension
 * too: no agent, its own state, and a read only after the grant. A disable ends every run
 * credential. After the move from a legacy install, its scripts keep the credentials of its
 * `ext:` agent. A new install's scripts have none.
 *
 * Through its credential, a hook's REST-routed calls answer the REST shapes (the KV entry, an
 * empty 204 for a delete, null for a missing key, the `kv_list`, `db_query` and `config_get`
 * bodies, `{ error }` with 403 for a refusal), `ttlSeconds` sets the expiry, and `task_list`
 * filters by `createdAfter` with a `get-tasks` grant, with a limit above the 100 that every
 * other get-tasks caller keeps. `kv_list` reads its own state namespace
 * and is refused on another extension's. `config_get` with `includeSecrets` gets masked values.
 * `slack_post` posts only with its grant, under the installation name, recorded as the
 * extension. `systemOne_decide` charges a task's assignee and records no cost on a task without
 * one.
 *
 * After a rollback from version 2 to version 1, a Lead's MCP reinstall of version 1's content
 * reports `installedVersion` 1, `version` 2 and `staged: false`.
 *
 * A legacy install (from before migration 463, prepared in a fixture) behaves as before: it
 * acts through its `ext:` agent with Lead equivalence and only records denials, also after a
 * rollback to an older legacy version. A new version that uses the same operations activates at
 * once and keeps them as grants, without an admin. A gate whose KV call no grant covers stays
 * staged instead, for an admin too, and the legacy version keeps blocking. The Lead gets one task
 * to repair the code, and only `force` activates it. After an admin removed one, the new version
 * stays staged, and activating it is refused with 409 until an admin grants that version. Then
 * it runs as the extension, with the state of its legacy agent copied into its own namespace,
 * and no new agent. A rollback to a legacy version keeps it a principal: that version needs its
 * own grants (prepared before the rollback) or `force`.
 *
 * An extension credential reaches only POST /api/mcp-bridge: every other route refuses it with
 * 403, a credential of a version that is no longer active gets 403 on the bridge too, and a
 * disable ends it (401).
 */

type Json = Record<string, unknown>;

function hooks(mark: string, label: string, reserved = false): string {
  // No grant covers a reserved namespace: a version with this call activates only with consent.
  const reservedCall = `if (args.key === "${mark}-reserved") {
      // Denied for every extension: a reserved namespace.
      await ctx.swarm.kv_set({ namespace: "durable:${mark}", key: "k", value: 1 });
    }`;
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
    if (args.key === "${mark}-hang") {
      // A gate that hangs after a denied call: only the handler timeout ends it.
      await ctx.swarm.db_query({ sql: "SELECT 1 AS one" });
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
    }
    ${reserved ? reservedCall : ""}
  });
};

export default extension;
`;
}

/** A hook with state only: it needs no grant, so an install of a new version activates at once. */
function stateHooks(mark: string, label: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || args.key !== "${mark}-count") return;
    const count = await ctx.state.incr("count");
    return block(\`${label}: count \${count}\`);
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
        // Above the cap of every other get-tasks caller (100): an extension gets the REST cap.
        all: await taskIds({ limit: 300 }),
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

/** The Lead tasks that ask to repair a running extension. They never hold its code or its errors. */
async function expectRepairTasks(
  ctx: ScenarioContext,
  id: string,
  leadId: string,
  wanted: readonly string[],
  label: string,
): Promise<void> {
  const rows = () =>
    ctx.db.query<{ task: string; agentId: string }>(
      sql`SELECT task, "agentId" FROM agent_tasks
          WHERE "taskType" = 'extension-repair' AND task LIKE ${`%${id}%`}`,
    );
  await pollUntil(() => rows().length >= wanted.length, 10_000, 100);
  const tasks = rows();
  expect(
    tasks.length === wanted.length &&
      wanted.every((text) => tasks.filter((row) => row.task.includes(text)).length === 1) &&
      tasks.every(
        (row) =>
          row.agentId === leadId &&
          row.task.includes("active version 1") &&
          row.task.includes("may pass unchecked") &&
          row.task.includes(`GET /api/extensions/${id}/runs`) &&
          !row.task.includes("check failed"),
      ),
    `${label}: ${JSON.stringify(tasks)}`,
  );
}

const DENIED_TASK = "denied `db-query` in a run for the event `pre.tool.call`";
const DISABLED_TASK = "The swarm disabled the extension";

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

/** The Lead that gets the swarm's own tasks: the first one online, maybe from an earlier scenario. */
async function routedLead(ctx: ScenarioContext): Promise<string> {
  await getLead(ctx);
  const listed = await ctx.api("GET", "/api/agents");
  expectStatus(listed, [200], "list agents");
  const lead = asRecords(listed.json, "agents").find(
    (agent) => agent.isLead === true && agent.status !== "offline",
  );
  return asString(lead?.id, "online Lead id");
}

async function newInstall(ctx: ScenarioContext, mark: string) {
  const leadId = await routedLead(ctx);
  const name = `e2e-principal-${mark}`;
  const installed = await installInline(ctx, {
    manifest: manifest(name, "1.0.0"),
    files: { "hooks.ts": hooks(mark, "v1", true) },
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
  await expectRepairTasks(ctx, id, leadId, [DENIED_TASK], "six denied runs");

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
  const repairs = [DENIED_TASK, DISABLED_TASK];
  await expectRepairTasks(ctx, id, leadId, repairs, "the auto-disable");
  expect(
    (await runs(ctx.api, id)).some(
      (row) =>
        row.action === "error" &&
        String(row.message).includes("The run failed and counts toward auto-disable"),
    ),
    "a denied run did not name its failure",
  );

  // ---------------------------------------------------------------- no grant: a gate that hangs counts
  // Each hang lets its event pass after the full handler timeout, so the timeouts count and five
  // auto-disable the gate. A 1 s timeout for this step only keeps the scenario fast.
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable for hangs");
  const shortTimeout = await ctx.api("PUT", "/api/config", {
    body: { scope: "global", key: "EXTENSION_HANDLER_TIMEOUT_MS", value: "1000", isSecret: false },
  });
  expectStatus(shortTimeout, [200, 201], "shorten the handler timeout");
  try {
    await reloadConfig(ctx);
    for (let attempt = 0; attempt < 5; attempt++) {
      expectToolOk(await probe(ctx.connectMcp, workerId, `${mark}-hang`), `hang call ${attempt}`);
    }
  } finally {
    await ctx.api("DELETE", `/api/config/${asString(asRecord(shortTimeout.json).id, "config id")}`);
    await reloadConfig(ctx);
  }
  record = await extensionRecord(ctx.api, id);
  expect(
    record.status === "auto-disabled" && record.consecutiveFailures === 5,
    `five timeouts after a denial did not auto-disable: ${JSON.stringify(record)}`,
  );
  const hung = (await runs(ctx.api, id)).filter((row) => row.action === "timeout");
  expect(
    hung.length === 5 &&
      hung.every((row) => !String(row.message).includes("counts toward no auto-disable")),
    `timeout rows: ${JSON.stringify(hung)}`,
  );
  await expectRepairTasks(ctx, id, leadId, repairs, "the second auto-disable of version 1");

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
    // db_query answers the REST body, without the tool envelope, with the REST row limit (1000).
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
        queriedData.rowLimit === 1000 &&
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
    // Every other caller keeps the get-tasks input it had: at most 100 rows.
    const agentSession = await ctx.connectMcp(workerId);
    try {
      const tooMany = await callTool(agentSession, "get-tasks", { search: token, limit: 300 });
      expect(
        tooMany.isError &&
          /validation|invalid/i.test(tooMany.text) &&
          tooMany.text.includes("limit"),
        `an agent's get-tasks took limit 300: ${tooMany.text.slice(0, 300)}`,
      );
      expectToolOk(
        await callTool(agentSession, "get-tasks", { search: token, limit: 100 }),
        "an agent's get-tasks with limit 100",
      );
    } finally {
      await agentSession.close();
    }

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

const MANAGED_SCRIPT = `import type { ScriptContext } from "swarm-sdk";

export default async function collect(args: { label?: string }, ctx: ScriptContext) {
  let read = false;
  try {
    const result = (await ctx.swarm.db_query({ sql: "SELECT 1 AS one" })) as { success?: boolean };
    read = result?.success === true;
  } catch {
    read = false;
  }
  // Its own state: no grant needed.
  await ctx.swarm.kv_set({ key: "last", value: args.label ?? "none" });
  return { read, label: args.label ?? "none" };
}
`;

/** Hears every schedule fire, except the fires of a schedule that its own package manages. */
const SCHEDULE_HOOKS = `
import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.schedule.fire", () => {});
  api.on("post.schedule.fired", () => {});
};

export default extension;
`;

/**
 * A package's scheduled script and workflow script node run as the extension: no agent, an
 * extension credential, and only the grants of its active version. Its hooks never hear the
 * fires of its own schedule (it has no agent that created the schedule: the package manages
 * it), and hear the fire of a schedule that a person made.
 */
async function managedRuns(ctx: ScenarioContext, mark: string, admin: { token: string }) {
  const name = `e2e-managed-${mark}`;
  const installed = await installInline(ctx, {
    manifest: {
      ...manifest(name, "1.0.0"),
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" }],
        schedules: [
          {
            name: `${name}-daily`,
            script: `${name}-collect`,
            // Early on 1 January: never due while the suite runs.
            cronExpression: "0 3 1 1 *",
            args: { label: "schedule" },
          },
        ],
        workflows: [{ file: "workflows/report.yaml" }],
      },
    },
    files: {
      "hooks.ts": SCHEDULE_HOOKS,
      "scripts/collect.ts": MANAGED_SCRIPT,
      "workflows/report.yaml": `name: ${name}-report
description: Collect on demand
definition:
  nodes:
    - id: collect
      type: swarm-script
      config:
        scriptName: ${name}-collect
        scope: global
        args:
          label: workflow
`,
    },
  });
  expectStatus(installed, [200], "install a package with a schedule and a workflow");
  const id = asString(asRecord(asRecord(installed.json).extension).id, "managed extension id");
  const actor = `extension:${id}@1`;
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable it");
  const scheduleId = asString(
    ctx.db.get<{ id: string }>(sql`SELECT id FROM scheduled_tasks WHERE name = ${`${name}-daily`}`)
      ?.id,
    "managed schedule id",
  );
  const workflowId = asString(
    ctx.db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name = ${`${name}-report`}`)?.id,
    "managed workflow id",
  );
  const scheduleRuns = () =>
    ctx.db.query<{ agentId: string; status: string; output: string | null }>(
      sql`SELECT "agentId", status, output FROM script_runs WHERE "scheduleId" = ${scheduleId} ORDER BY "startedAt"`,
    );
  const runNow = async (count: number, label: string) => {
    expectStatus(
      await ctx.api("POST", `/api/schedules/${scheduleId}/run`),
      [200],
      `run the schedule now (${label})`,
    );
    const done = await pollUntil(
      () => scheduleRuns().filter((row) => row.status !== "running").length >= count,
      30_000,
      200,
    );
    expect(
      done,
      `the scheduled script never finished (${label}): ${JSON.stringify(scheduleRuns())}`,
    );
    return scheduleRuns()[count - 1]!;
  };

  // No grant: the script runs as the extension, and its read is denied.
  const denied = await runNow(1, "no grant");
  expect(
    denied.agentId === actor &&
      denied.status === "completed" &&
      JSON.parse(denied.output ?? "{}").read === false,
    `scheduled run without a grant: ${JSON.stringify(denied)}`,
  );
  // Its own state needs no grant.
  const last = await ctx.api(
    "GET",
    `/api/kv/_/${encodeURIComponent(`extension:${id}`)}/${encodeURIComponent("last")}`,
  );
  expectStatus(last, [200], "read the state the scheduled script wrote");
  expect(asRecord(last.json).value === "schedule", `scheduled state: ${JSON.stringify(last.json)}`);

  // With the grant, the same run reads.
  await grantActiveVersion(ctx.api, admin, id, ["db-query"]);
  const granted = await runNow(2, "granted");
  expect(
    granted.agentId === actor && JSON.parse(granted.output ?? "{}").read === true,
    `scheduled run with the grant: ${JSON.stringify(granted)}`,
  );

  // A workflow script node runs as the extension too.
  const { runId } = await triggerWorkflow(ctx, workflowId);
  const detail = await waitForRun(ctx, runId, "completed", 30_000, "managed workflow run");
  expect(
    JSON.stringify(detail.steps).includes('"read":true') &&
      JSON.stringify(detail.steps).includes('"label":"workflow"'),
    `workflow node output: ${JSON.stringify(detail.steps)}`,
  );
  const nodeRun = ctx.db.get<{ agentId: string }>(
    sql`SELECT "agentId" FROM script_runs WHERE "workflowRunId" = ${runId}`,
  );
  expect(nodeRun?.agentId === actor, `workflow node run actor: ${JSON.stringify(nodeRun)}`);

  // A script endpoint never runs the extension's script: the call is refused before it starts.
  const scriptId = asString(
    ctx.db.get<{ id: string }>(
      sql`SELECT id FROM scripts WHERE name = ${`${name}-collect`} AND scope = 'global'`,
    )?.id,
    "managed script id",
  );
  const endpoint = await ctx.api("POST", `/api/scripts/${scriptId}/apis`, {
    body: { authMode: "none", label: `${name}-api`, agentId: await getLead(ctx) },
  });
  expectStatus(endpoint, [201], "expose the extension's script as an endpoint");
  const endpointId = asString(asRecord(endpoint.json).id, "endpoint id");
  try {
    const called = await ctx.api("POST", `/api/x/script/${endpointId}`, {
      body: { label: "endpoint" },
    });
    const envelope = asRecord(called.json);
    const error = asRecord(envelope.error);
    expect(
      called.status === 200 &&
        envelope.ok === false &&
        error.type === "extension_script" &&
        String(error.message).includes(`belongs to extension "${name}"`),
      `the endpoint ran the extension's script: HTTP ${called.status} ${called.text.slice(0, 400)}`,
    );
    const endpointRuns = ctx.db.query<{ id: string }>(
      sql`SELECT id FROM script_runs WHERE "apiEndpointId" = ${endpointId}`,
    );
    expect(endpointRuns.length === 0, `endpoint script runs: ${JSON.stringify(endpointRuns)}`);
  } finally {
    await ctx.api("DELETE", `/api/scripts/${scriptId}/apis/${endpointId}`);
  }

  // ---------------------------------------------------------------- it never hears its own schedule
  // A fire of a schedule that a person made reaches both schedule hooks of the package.
  const controlName = `${name}-control`;
  const leadId = await getLead(ctx);
  await upsertScript(ctx, leadId, {
    name: controlName,
    scope: "global",
    description: "Control script",
    source: "export default async function main() {\n  return { ok: true };\n}\n",
  });
  const control = await ctx.api("POST", "/api/schedules", {
    body: {
      name: controlName,
      intervalMs: 3_600_000,
      targetType: "script",
      scriptName: controlName,
    },
  });
  expectStatus(control, [201], "a person creates the control schedule");
  const controlId = asString(asRecord(control.json).id, "control schedule id");
  try {
    expectStatus(
      await ctx.api("POST", `/api/schedules/${controlId}/run`),
      [200],
      "run the control schedule now",
    );
    const heard = async (scheduleName: string) => {
      const response = await ctx.api("GET", `/api/extensions/${id}/runs?limit=100`);
      expectStatus(response, [200], "read the run log");
      return (asRecord(response.json).runs as Json[])
        .filter(
          (row) =>
            (row.event === "pre.schedule.fire" || row.event === "post.schedule.fired") &&
            String(row.subject ?? "").startsWith(`schedule ${scheduleName}:`),
        )
        .map((row) => String(row.event))
        .sort();
    };
    expect(
      await pollUntil(async () => (await heard(controlName)).length === 2, 15_000, 250),
      `the package did not hear the control fire: ${JSON.stringify(await heard(controlName))}`,
    );
    // The own fires happened long before the control fire, so their dispatch is done.
    const own = await heard(`${name}-daily`);
    expect(
      own.length === 0,
      `the package heard the fires of its own schedule: ${JSON.stringify(own)}`,
    );
  } finally {
    await ctx.api("DELETE", `/api/schedules/${controlId}`);
    await ctx.api("DELETE", `/api/scripts/${controlName}?scope=global`, { agentId: leadId });
  }

  // Every run credential ended with its run, and a disable ends any left.
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/disable`), [200], "disable it");
  const credentials = Number(
    ctx.db.get<{ n: number | string }>(
      sql`SELECT count(*) AS n FROM extension_run_credentials WHERE "extensionId" = ${id}`,
    )?.n,
  );
  expect(credentials === 0, `run credentials left after disable: ${credentials}`);
  return { id, scheduleId, workflowId };
}

/** Uses no grant, so a new version of it activates at once. */
const UNBOUND_SCRIPT = (version: string) => `import type { ScriptContext } from "swarm-sdk";

export default async function collect(args: { label?: string }, ctx: ScriptContext) {
  await ctx.swarm.kv_set({ key: "last", value: args.label ?? "none" });
  return { label: args.label ?? "none", version: "${version}" };
}
`;

const NO_HOOKS = `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = () => {};

export default extension;
`;

/**
 * Package code runs only as its extension. A schedule or workflow that a person made, or that
 * an operator detached (POST /api/assets/{kind}/{id}/detach), cannot run a script that the
 * extension still manages: the run is refused before the script starts, so it never gets the
 * operator key. A detached asset is the user's: it edits freely and an upgrade skips it. A
 * schedule that a person made still runs an operator script as before.
 */
async function unboundRuns(ctx: ScenarioContext, mark: string, cleanup: (() => Promise<void>)[]) {
  const name = `e2e-unbound-${mark}`;
  const scriptName = `${name}-collect`;
  const edited = `edited-${mark}`;
  const bundle = (version: string) => ({
    manifest: {
      ...manifest(name, version),
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: scriptName, file: "scripts/collect.ts", description: "Collect" }],
        schedules: [
          {
            name: `${name}-daily`,
            script: scriptName,
            // Early on 1 January: never due while the suite runs.
            cronExpression: "0 3 1 1 *",
            args: { label: "schedule" },
          },
        ],
        workflows: [{ file: "workflows/report.yaml" }],
      },
    },
    files: {
      "hooks.ts": NO_HOOKS,
      "scripts/collect.ts": UNBOUND_SCRIPT(version),
      "workflows/report.yaml": `name: ${name}-report
description: Collect on demand
definition:
  nodes:
    - id: collect
      type: swarm-script
      config:
        scriptName: ${scriptName}
        scope: global
        args:
          label: workflow
`,
    },
  });
  const installed = await installInline(ctx, bundle("1.0.0"));
  expectStatus(installed, [200], "install the unbound package");
  const id = asString(asRecord(asRecord(installed.json).extension).id, "unbound extension id");
  cleanup.push(async () => {
    await ctx.api("POST", `/api/extensions/${id}/disable`);
    await ctx.api("DELETE", `/api/extensions/${id}`);
  });
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable it");
  const scheduleId = asString(
    ctx.db.get<{ id: string }>(sql`SELECT id FROM scheduled_tasks WHERE name = ${`${name}-daily`}`)
      ?.id,
    "unbound schedule id",
  );
  const workflowId = asString(
    ctx.db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name = ${`${name}-report`}`)?.id,
    "unbound workflow id",
  );
  // Uninstall keeps the schedule and workflow once they are detached: they are the user's.
  cleanup.push(async () => {
    await ctx.api("DELETE", `/api/schedules/${scheduleId}`);
    await ctx.api("DELETE", `/api/workflows/${workflowId}`);
  });
  const refusal = `script "${scriptName}" belongs to extension "${name}"`;
  const runsOf = (scheduleRef: string) =>
    ctx.db.query<{ agentId: string; status: string }>(
      sql`SELECT "agentId", status FROM script_runs WHERE "scheduleId" = ${scheduleRef}`,
    );
  const expectRefused = async (scheduleRef: string, label: string) => {
    const response = await ctx.api("POST", `/api/schedules/${scheduleRef}/run`);
    const error = String(asRecord(response.json).error ?? "");
    expect(
      response.status === 500 && error.includes(refusal) && error.includes("Detach the script"),
      `${label}: HTTP ${response.status} ${response.text.slice(0, 400)}`,
    );
    // Refused before the script started: no run, so no call with any key.
    expect(runsOf(scheduleRef).length === 0, `${label}: ${JSON.stringify(runsOf(scheduleRef))}`);
  };

  // ---------------------------------------------------------------- a detach, a user edit, then an upgrade
  // The package fields of a managed asset are locked: detach first, then they are the user's.
  for (const [kind, assetId] of [
    ["schedule", scheduleId],
    ["workflow", workflowId],
  ] as const) {
    const detached = await ctx.api("POST", `/api/assets/${kind}/${assetId}/detach`);
    expectStatus(detached, [200], `detach the ${kind}`);
    expect(asRecord(detached.json).detached === true, `detach the ${kind}: ${detached.text}`);
    // The operator key took it over: it stays creator-less, as an asset made in the dashboard.
    const table = kind === "schedule" ? sql`scheduled_tasks` : sql`workflows`;
    const creator = ctx.db.get<{ createdByAgentId: string | null }>(
      sql`SELECT "createdByAgentId" FROM ${table} WHERE id = ${assetId}`,
    );
    expect(
      creator !== null && creator.createdByAgentId === null,
      `the ${kind} detached by the operator key has the creator ${JSON.stringify(creator)}`,
    );
  }
  expectStatus(
    await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
      body: { scriptArgs: { label: edited } },
    }),
    [200],
    "a user edits the detached schedule args",
  );
  const flow = await ctx.api("GET", `/api/workflows/${workflowId}`);
  expectStatus(flow, [200], "read the unbound workflow");
  const definition = asRecord(asRecord(flow.json).definition);
  const nodes = (definition.nodes as Json[]).map((node) => ({
    ...node,
    config: { ...asRecord(node.config), args: { label: edited } },
  }));
  expectStatus(
    await ctx.api("PUT", `/api/workflows/${workflowId}`, {
      body: { definition: { ...definition, nodes } },
    }),
    [200],
    "a user edits the detached workflow node args",
  );
  const upgraded = await installInline(ctx, bundle("1.0.1"));
  expectStatus(upgraded, [200], "install version 2 of the unbound package");
  expect(
    asRecord(asRecord(upgraded.json).extension).activeVersion === 2,
    `version 2 is not active: ${JSON.stringify(upgraded.json)}`,
  );
  const states = Object.fromEntries(
    ctx.db
      .query<{ kind: string; state: string }>(
        sql`SELECT kind, state FROM extension_assets WHERE "extensionId" = ${id} AND kind <> 'hooks'`,
      )
      .map((row) => [row.kind, row.state]),
  );
  expect(
    states.schedule === "replaced" && states.workflow === "replaced" && states.script === "managed",
    `asset states after the upgrade: ${JSON.stringify(states)}`,
  );

  // ---------------------------------------------------------------- detached assets are refused
  await expectRefused(scheduleId, "the detached schedule runs the extension's script");
  const { runId } = await triggerWorkflow(ctx, workflowId);
  const detail = await waitForRun(ctx, runId, "failed", 30_000, "detached workflow run");
  const step = detail.steps.find((row) => row.nodeId === "collect");
  expect(
    step?.status === "failed" && String(step.error ?? "").includes(refusal) && !step.output,
    `detached workflow node: ${JSON.stringify(detail.steps).slice(0, 600)}`,
  );
  const nodeRuns = ctx.db.query<{ status: string }>(
    sql`SELECT status FROM script_runs WHERE "workflowRunId" = ${runId}`,
  );
  expect(
    nodeRuns.every((row) => row.status === "failed"),
    `detached workflow node runs: ${JSON.stringify(nodeRuns)}`,
  );

  // ---------------------------------------------------------------- a schedule a person made
  const personSchedule = async (label: string, target: string) => {
    const created = await ctx.api("POST", "/api/schedules", {
      body: {
        name: `${name}-${label}`,
        intervalMs: 3_600_000,
        targetType: "script",
        scriptName: target,
      },
    });
    expectStatus(created, [201], `a person creates the ${label} schedule`);
    const scheduleRef = asString(asRecord(created.json).id, `${label} schedule id`);
    cleanup.push(async () => {
      await ctx.api("DELETE", `/api/schedules/${scheduleRef}`);
    });
    return scheduleRef;
  };
  await expectRefused(
    await personSchedule("person", scriptName),
    "a person's schedule runs the extension's script",
  );
  // An operator script runs as before: as the schedule, with no creator.
  const operatorScript = `${name}-operator`;
  const leadId = await getLead(ctx);
  await upsertScript(ctx, leadId, {
    name: operatorScript,
    scope: "global",
    description: "Operator script",
    source: "export default async function main() {\n  return { ok: true };\n}\n",
  });
  cleanup.push(async () => {
    await ctx.api("DELETE", `/api/scripts/${operatorScript}?scope=global`, { agentId: leadId });
  });
  const operatorSchedule = await personSchedule("operator", operatorScript);
  expectStatus(
    await ctx.api("POST", `/api/schedules/${operatorSchedule}/run`),
    [200],
    "run the operator schedule now",
  );
  expect(
    await pollUntil(() => runsOf(operatorSchedule).some((row) => row.status !== "running"), 30_000),
    `the operator schedule never finished: ${JSON.stringify(runsOf(operatorSchedule))}`,
  );
  const operatorRuns = runsOf(operatorSchedule);
  expect(
    operatorRuns.length === 1 &&
      operatorRuns[0]?.agentId === "schedule" &&
      operatorRuns[0]?.status === "completed",
    `operator schedule run: ${JSON.stringify(operatorRuns)}`,
  );
}

const ROW_APP = {
  models: { issue: { columns: { title: { kind: "string" } } } },
  pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
  defaultPage: "main",
};

/**
 * What an extension's workflow refuses before its package script starts: a script node with
 * another scope than global, a node pinned to an older version of the script, a sub-workflow
 * node, and a row event (the extension holds no read grant for rows: a guest). Package versions
 * ship these nodes, because the package fields of a managed workflow are locked, and a detach
 * would make the workflow the user's (a different refusal, in `unboundRuns`). Each run fails with
 * its refusal, and the script never runs: no completed script run and no state write.
 */
async function refusedNodes(ctx: ScenarioContext, mark: string, cleanup: (() => Promise<void>)[]) {
  const name = `e2e-nodes-${mark}`;
  const scriptName = `${name}-collect`;
  const app = await ctx.api("POST", "/api/apps", {
    body: { name: `${name}-app`, definition: ROW_APP },
  });
  expectStatus(app, [200, 201], "create the app that the row trigger watches");
  const appId = asString(asRecord(asRecord(app.json).app).id, "app id");
  cleanup.push(async () => {
    await ctx.api("DELETE", `/api/apps/${appId}`);
  });
  const rowTrigger = {
    type: "event",
    eventName: "app.row.created",
    match: { appId, model: "issue" },
  };

  const scriptNode = (label: string, config: string[]) => [
    "definition:",
    "  nodes:",
    "    - id: collect",
    "      type: swarm-script",
    "      config:",
    `        scriptName: ${scriptName}`,
    ...config.map((line) => `        ${line}`),
    "        args:",
    `          label: ${label}`,
  ];
  const workflowFile = (suffix: string, lines: string[]) =>
    [`name: ${name}-${suffix}`, "description: Refused on purpose", ...lines, ""].join("\n");
  const bundle = (version: string, workflows: Record<string, string>) => ({
    manifest: {
      ...manifest(name, version),
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: scriptName, file: "scripts/collect.ts", description: "Collect" }],
        workflows: Object.keys(workflows).map((file) => ({ file })),
      },
    },
    files: { "hooks.ts": NO_HOOKS, "scripts/collect.ts": UNBOUND_SCRIPT(version), ...workflows },
  });
  const firstWorkflows = {
    "workflows/agent-scope.yaml": workflowFile(
      "agent-scope",
      scriptNode("agent-scope", ["scope: agent"]),
    ),
    "workflows/on-row.yaml": workflowFile("on-row", [
      "triggers:",
      "  - type: event",
      "    eventName: app.row.created",
      "    match:",
      `      appId: ${appId}`,
      "      model: issue",
      ...scriptNode("on-row", ["scope: global"]),
    ]),
  };
  const installed = await installInline(ctx, bundle("1.0.0", firstWorkflows));
  expectStatus(installed, [200], "install the package with refused nodes");
  const id = asString(asRecord(asRecord(installed.json).extension).id, "nodes extension id");
  cleanup.push(async () => {
    await ctx.api("POST", `/api/extensions/${id}/disable`);
    await ctx.api("DELETE", `/api/extensions/${id}`);
  });
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable it");
  const workflowOf = (suffix: string) =>
    asString(
      ctx.db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name = ${`${name}-${suffix}`}`)
        ?.id,
      `${suffix} workflow id`,
    );
  const runsOf = (workflowRef: string) =>
    ctx.db.query<{ id: string }>(
      sql`SELECT id FROM workflow_runs WHERE "workflowId" = ${workflowRef}`,
    );
  const expectRefused = async (workflowRef: string, refusal: string, label: string) => {
    const { runId } = await triggerWorkflow(ctx, workflowRef);
    const detail = await waitForRun(ctx, runId, "failed", 30_000, label);
    const step = detail.steps.find((row) => row.status === "failed");
    expect(
      step && String(step.error ?? "").includes(refusal) && !step.output,
      `${label}: ${JSON.stringify(detail.steps).slice(0, 600)}`,
    );
    // Refused before the script started: at most the failed history row of the step.
    const scriptRuns = ctx.db.query<{ agentId: string; status: string }>(
      sql`SELECT "agentId", status FROM script_runs WHERE "workflowRunId" = ${runId}`,
    );
    expect(
      scriptRuns.every((row) => row.status === "failed"),
      `${label}: script runs ${JSON.stringify(scriptRuns)}`,
    );
    return runId;
  };

  // ---------------------------------------------------------------- a script node of another scope
  await expectRefused(
    workflowOf("agent-scope"),
    "an extension's workflow runs only the global scripts of its package",
    "agent-scoped script node",
  );

  // ---------------------------------------------------------------- a row event: the extension is a guest
  const onRow = workflowOf("on-row");
  // An operator's trigger change is judged against the extension, which cannot read the rows.
  const triggerEdit = await ctx.api("PUT", `/api/workflows/${onRow}`, {
    body: { triggers: [rowTrigger] },
  });
  expect(
    triggerEdit.status === 400 && triggerEdit.text.includes("app.row.created"),
    `a row trigger saved on the extension's workflow: HTTP ${triggerEdit.status} ${triggerEdit.text.slice(0, 400)}`,
  );
  // A control workflow of the operator, with the same trigger, shows that the event fired.
  const control = await ctx.api("POST", "/api/workflows", {
    body: {
      name: `${name}-control`,
      definition: {
        nodes: [
          {
            id: "m",
            type: "property-match",
            config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
          },
        ],
      },
      triggers: [rowTrigger],
    },
  });
  expectStatus(control, [201], "the operator subscribes to row creates");
  const controlId = asString(asRecord(control.json).id, "control workflow id");
  cleanup.push(async () => {
    await ctx.api("DELETE", `/api/workflows/${controlId}`);
  });
  expectStatus(
    await ctx.api("POST", `/api/apps/${appId}/models/issue/rows`, {
      body: { values: { title: `row ${ctx.nonce}` } },
    }),
    [201],
    "create a row",
  );
  expect(
    await pollUntil(() => runsOf(controlId).length > 0, 15_000, 250),
    "the row create never started the control workflow",
  );
  const skipLine = `skipped workflow ${onRow}: creator cannot read it`;
  expect(
    await pollUntil(async () => (await ctx.sutLog()).includes(skipLine), 15_000, 250),
    `the extension's row workflow was not skipped as a guest (${skipLine})`,
  );
  expect(runsOf(onRow).length === 0, `the extension's row workflow ran: ${runsOf(onRow).length}`);

  // ---------------------------------------------------------------- version 2: a pin, a sub-workflow
  const firstHash = asString(
    ctx.db.get<{ contentHash: string }>(
      sql`SELECT "contentHash" FROM scripts WHERE name = ${scriptName} AND scope = 'global'`,
    )?.contentHash,
    "version 1 script hash",
  );
  const child = workflowOf("agent-scope");
  const childRuns = runsOf(child).length;
  const upgraded = await installInline(
    ctx,
    bundle("1.0.1", {
      ...firstWorkflows,
      "workflows/pinned.yaml": workflowFile(
        "pinned",
        scriptNode("pinned", ["scope: global", `pinHash: ${firstHash}`]),
      ),
      "workflows/sub.yaml": workflowFile("sub", [
        "definition:",
        "  nodes:",
        "    - id: child",
        "      type: sub-workflow",
        "      config:",
        `        workflowId: ${child}`,
      ]),
    }),
  );
  expectStatus(upgraded, [200], "install version 2 of the package with refused nodes");
  expect(
    asRecord(asRecord(upgraded.json).extension).activeVersion === 2,
    `version 2 is not active: ${JSON.stringify(upgraded.json)}`,
  );
  await expectRefused(
    workflowOf("pinned"),
    "an extension's workflow runs only the current version of its package script",
    "script node pinned to version 1",
  );
  await expectRefused(
    workflowOf("sub"),
    "an extension's workflow cannot start another workflow",
    "sub-workflow node",
  );
  expect(runsOf(child).length === childRuns, "the sub-workflow node started its child");

  // The package script never ran as the extension: it writes its state on every run.
  const state = await ctx.api(
    "GET",
    `/api/kv/_/${encodeURIComponent(`extension:${id}`)}/${encodeURIComponent("last")}`,
  );
  expect(state.status === 404, `the package script ran: HTTP ${state.status} ${state.text}`);
  const completed = ctx.db.query<{ id: string }>(
    sql`SELECT id FROM script_runs WHERE "agentId" LIKE ${`extension:${id}@%`} AND status = 'completed'`,
  );
  expect(completed.length === 0, `completed runs as the extension: ${JSON.stringify(completed)}`);
}

/** The run credentials planted for the credential gate: no route hands one out. */
type GateCredentials = { live: string; stale: string };

/**
 * Make the `gate` installation of a migrated fixture a principal-mode one at version 2, and
 * plant two run credentials, as a hook or a script run of it holds them: one for version 2
 * (active) and one for version 1. Only the sha256 is stored, as the API stores it.
 */
function plantGateCredentials(
  fixture: DbFixture,
  extensionId: string,
): { fixture: DbFixture; tokens: GateCredentials } {
  const token = () =>
    `aseext_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
  const tokens = { live: token(), stale: token() };
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const edited = editDbFixture(fixture, `${fixture.name}-gate`, (db) => {
    db.run(`UPDATE extensions SET identityMode = 'principal' WHERE id = ?`, [extensionId]);
    db.run(`UPDATE extension_versions SET identityMode = 'principal' WHERE extensionId = ?`, [
      extensionId,
    ]);
    for (const [version, bearer] of [
      [2, tokens.live],
      [1, tokens.stale],
    ] as const) {
      const contentHash = db.get<{ contentHash: string }>(
        "SELECT contentHash FROM extension_versions WHERE extensionId = ? AND version = ?",
        [extensionId, version],
      )?.contentHash;
      if (!contentHash) throw new Error(`gate fixture: version ${version} is missing`);
      db.run(
        `INSERT INTO extension_run_credentials (id, tokenHash, extensionId, version, contentHash, expiresAt, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          `${extensionId}-credential-${version}`,
          createHash("sha256").update(bearer).digest("hex"),
          extensionId,
          version,
          contentHash,
          expiresAt,
          new Date().toISOString(),
        ],
      );
    }
  });
  return { fixture: edited.fixture, tokens };
}

/**
 * The API accepts an extension credential only on POST /api/mcp-bridge. There it acts as the
 * extension (its own state needs no grant), until the installation is disabled. A credential of
 * a version that is no longer active is refused.
 */
async function credentialGate(
  fixtureSut: FixtureSut,
  extensionId: string,
  tokens: GateCredentials,
): Promise<void> {
  const { api } = fixtureSut;
  const namespace = `extension:${extensionId}`;
  const bridge = (bearer: string, key: string) =>
    api("POST", "/api/mcp-bridge", {
      apiKey: bearer,
      body: { tool: "kv-set", args: { namespace, key, value: key } },
    });

  const tasks = await api("GET", "/api/tasks", { apiKey: tokens.live });
  expect(
    tasks.status === 403 &&
      asRecord(tasks.json).error === "Extension credentials can only call POST /api/mcp-bridge",
    `an extension credential on GET /api/tasks: HTTP ${tasks.status} ${tasks.text.slice(0, 300)}`,
  );

  const called = await bridge(tokens.live, "live");
  expectStatus(called, [200], "an extension credential on POST /api/mcp-bridge");
  const stored = await api(
    "GET",
    `/api/kv/_/${encodeURIComponent(namespace)}/${encodeURIComponent("live")}`,
  );
  expectStatus(stored, [200], "read the state the credential wrote");
  expect(asRecord(stored.json).value === "live", `bridge state: ${stored.text.slice(0, 300)}`);

  const stale = await bridge(tokens.stale, "stale");
  expect(
    stale.status === 403 &&
      String(asRecord(stale.json).error).includes("is not the enabled, active version"),
    `a credential of version 1 while version 2 is active: HTTP ${stale.status} ${stale.text.slice(0, 300)}`,
  );

  expectStatus(
    await api("POST", `/api/extensions/${extensionId}/disable`),
    [200],
    "disable the gate extension",
  );
  const revoked = await bridge(tokens.live, "revoked");
  expect(
    revoked.status === 401,
    `a credential after the disable: HTTP ${revoked.status} ${revoked.text.slice(0, 300)}`,
  );
  const missing = await api(
    "GET",
    `/api/kv/_/${encodeURIComponent(namespace)}/${encodeURIComponent("stale")}`,
  );
  expect(missing.status === 404, `the stale credential wrote state: HTTP ${missing.status}`);
}

/**
 * A Lead reinstalls over MCP the content of version 1 after a rollback from version 2. The install
 * names version 1, the active version that holds the content, and nothing is staged.
 */
async function reinstallAfterRollback(ctx: ScenarioContext, mark: string): Promise<void> {
  const name = `e2e-principal-rollback-${mark}`;
  const bundle = (version: string) => ({
    manifest: manifest(name, version),
    files: { "hooks.ts": stateHooks(mark, `rollback-${version}`) },
  });
  const installed = await installInline(ctx, bundle("1.0.0"));
  expectStatus(installed, [200], "install the rollback extension");
  const id = asString(asRecord(asRecord(installed.json).extension).id, "rollback extension id");
  try {
    expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable it");
    // State hooks need no grant: the operator key's install of version 2 activates it.
    expectStatus(await installInline(ctx, bundle("2.0.0")), [200], "install version 2");
    expectStatus(
      await ctx.api("POST", `/api/extensions/${id}/activate-version`, { body: { version: 1 } }),
      [200],
      "roll back to version 1",
    );
    const session = await ctx.connectMcp(await getLead(ctx));
    const outcome = await callTool(session, "extension-install", bundle("1.0.0")).finally(() =>
      session.close(),
    );
    expectToolOk(outcome, "a Lead reinstalls version 1");
    const { version, installedVersion, activeVersion, staged } = outcome.data;
    expect(
      version === 2 && installedVersion === 1 && activeVersion === 1 && staged === false,
      `reinstall after a rollback: ${JSON.stringify(outcome.data)}`,
    );
    expect(
      outcome.message.startsWith(`Extension \`${name}\` v1 installed. Content was unchanged.`),
      `reinstall after a rollback: ${outcome.message}`,
    );
  } finally {
    await ctx.api("POST", `/api/extensions/${id}/disable`);
    await ctx.api("DELETE", `/api/extensions/${id}`);
  }
}

/** A gate on tasks whose text holds `<mark>-bad`. The extension itself may not write `gate-stats`. */
function unmappedGateHooks(mark: string, comment: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", async (event, ctx) => {
    // ${comment}
    if (!event.description.includes("${mark}-bad")) return;
    await ctx.swarm.db_query({ sql: "SELECT 1 AS one" });
    const count = await ctx.swarm.kv_incr({ namespace: "gate-stats", key: "total" });
    if (count.success) return block("unmapped gate");
  });
};

export default extension;
`;
}

/** Sends each config key to the stub: as a binding placeholder, and as `config.get` reads it. */
const TOKEN_SCRIPT = `import { Redacted } from "stdlib";
import type { ScriptContext } from "swarm-sdk";

type Args = { label: string; origin: string; slug: string; keys: string[] };

export default async function send(args: Args, ctx: ScriptContext) {
  const config: Record<string, unknown> = {};
  const headers: Record<string, string> = {};
  for (const key of args.keys) {
    const value = ctx.swarm.config.get(key);
    config[key] = value === undefined ? null : Redacted.value(value);
    headers["x-" + key.toLowerCase().replaceAll("_", "-")] = "[REDACTED:" + key + "]";
  }
  await fetch(args.origin + "/probe/" + args.label, {
    method: "POST",
    headers,
    body: JSON.stringify(config),
  });
  const api = (ctx.api as Record<string, any>)[args.slug];
  if (api) await api.ping({});
  let read = false;
  try {
    read = ((await ctx.swarm.db_query({ sql: "SELECT 1 AS one" })) as any)?.success === true;
  } catch {
    read = false;
  }
  return { config, connection: api !== undefined, read };
}
`;

/**
 * The scripts of an installation that moved from legacy mode keep the credentials of its `ext:`
 * agent: a binding placeholder, `config.get` and an HTTP connection. The same extension as a new
 * installation gets none of them. Neither ever gets a key to the swarm API, also under another
 * name, nor another agent's config, and the grants still decide each `ctx.swarm` call.
 */
async function migratedCredentials(
  ctx: ScenarioContext,
  fixtureSut: FixtureSut,
  mark: string,
  legacy: { id: string; name: string },
): Promise<void> {
  const { api, db } = fixtureSut;
  const stub = startStub(() => Response.json({ ok: true }));
  try {
    const agentId = asString((await extensionRecord(api, legacy.id)).agentId, "legacy agent id");
    const user = await adminToken(api, `Token holder ${mark}`);
    const prefix = `E2E_MIGRATED_${ctx.nonce.toUpperCase()}`;
    const own = { key: `${prefix}_OWN`, value: `e2e-own-token-${ctx.nonce}-8121` };
    const other = { key: `${prefix}_OTHER`, value: `e2e-other-token-${ctx.nonce}-8122` };
    const otherAgent = await registerWorkerOn(api, `e2e-token-worker-${mark}`);
    const stored = [
      { ...own, scope: "agent", scopeId: agentId },
      { ...other, scope: "agent", scopeId: otherAgent },
      // In its own scope, but agent-fs stays out of extension scripts.
      {
        key: "AGENT_FS_API_KEY",
        value: `e2e-agent-fs-key-${ctx.nonce}-8123`,
        scope: "agent",
        scopeId: agentId,
      },
      // The swarm API key and a person's token, each stored under a name that is not reserved.
      { key: `${prefix}_COPY`, value: fixtureSut.apiKey, scope: "global", scopeId: null },
      { key: `${prefix}_PERSON`, value: `Bearer ${user.token}`, scope: "global", scopeId: null },
    ];
    for (const body of stored) {
      expectStatus(
        await api("PUT", "/api/config", { body: { ...body, isSecret: true } }),
        [200],
        `store ${body.key}`,
      );
    }
    const keys = [...stored.map((row) => row.key), "API_KEY", "AGENT_SWARM_API_KEY"];
    const header = (key: string) => `x-${key.toLowerCase().replaceAll("_", "-")}`;
    for (const key of keys) {
      const binding = await api("POST", "/api/credential-bindings", {
        body: {
          configKey: key,
          allowedHosts: [stub.hostname],
          headerTemplate: `${header(key)}: [REDACTED:${key}]`,
        },
      });
      expectStatus(binding, [200], `bind ${key}`);
    }
    const slug = `tokens${ctx.nonce}`.toLowerCase();
    const connection = await api("POST", "/api/script-connections", {
      body: {
        kind: "openapi",
        slug,
        displayName: "E2E migrated connection",
        openapiSpecJson: JSON.stringify({
          openapi: "3.0.0",
          info: { title: "E2E", version: "1.0.0" },
          servers: [{ url: stub.origin }],
          paths: {
            "/ping": { get: { operationId: "ping", responses: { "200": { description: "ok" } } } },
          },
        }),
      },
    });
    expectStatus(connection, [200], "create the connection");

    const bundle = (name: string) => ({
      manifest: {
        ...manifest(name, "2.0.0"),
        assets: {
          hooks: "hooks.ts",
          scripts: [{ name: `${name}-send`, file: "scripts/send.ts", description: "Send" }],
          schedules: [
            {
              name: `${name}-daily`,
              script: `${name}-send`,
              // Early on 1 January: never due while the suite runs.
              cronExpression: "0 3 1 1 *",
              args: { label: name, origin: stub.origin, slug, keys },
            },
          ],
        },
      },
      files: { "hooks.ts": NO_HOOKS, "scripts/send.ts": TOKEN_SCRIPT },
    });
    /** Installs and enables it, runs its schedule once, and returns what the stub received. */
    const send = async (name: string) => {
      const installed = await api("POST", "/api/extensions/install", { body: bundle(name) });
      expectStatus(installed, [200], `install ${name}`);
      const id = asString(asRecord(asRecord(installed.json).extension).id, "extension id");
      let record = await extensionRecord(api, id);
      if (record.identityMode === "legacy") {
        expectStatus(
          await api("POST", `/api/extensions/${id}/activate-version`, {
            body: { version: 2, force: true },
          }),
          [200],
          `activate version 2 of ${name}`,
        );
      }
      expectStatus(await api("POST", `/api/extensions/${id}/enable`), [200], `enable ${name}`);
      // Only what the code reads through the grants: none here.
      await api("DELETE", `/api/extensions/${id}/runtime-grants`, { apiKey: user.token });
      record = await extensionRecord(api, id);
      expect(record.identityMode === "principal", `${name}: ${JSON.stringify(record)}`);
      const scheduleId = asString(
        db.get<{ id: string }>(sql`SELECT id FROM scheduled_tasks WHERE name = ${`${name}-daily`}`)
          ?.id,
        `${name} schedule id`,
      );
      expectStatus(await api("POST", `/api/schedules/${scheduleId}/run`), [200], `run ${name}`);
      const runRow = () =>
        db.get<{ agentId: string; status: string; output: string | null; error: string | null }>(
          sql`SELECT "agentId", status, output, error FROM script_runs WHERE "scheduleId" = ${scheduleId}`,
        );
      await pollUntil(() => runRow()?.status === "completed", 30_000, 200);
      const row = runRow();
      const request = stub.seen.find((seen) => seen.path === `/probe/${name}`);
      expect(
        row?.status === "completed" && row.agentId === `extension:${id}@${record.activeVersion}`,
        `run of ${name}: ${JSON.stringify(row)}`,
      );
      expect(request, `the stub never heard ${name}`);
      for (const { value } of stored) {
        expect(!JSON.stringify(row).includes(value), `the run of ${name} holds a secret value`);
      }
      return {
        agentId: record.agentId,
        headers: request.headers,
        config: JSON.parse(request.body) as Record<string, unknown>,
        output: JSON.parse(row.output ?? "{}") as Json,
      };
    };

    const moved = await send(legacy.name);
    const fresh = await send(`e2e-new-tokens-${mark}`);

    expect(moved.agentId === agentId, `the move changed the agent: ${String(moved.agentId)}`);
    expect(
      moved.headers[header(own.key)] === own.value && moved.config[own.key] === own.value,
      `the migrated script lost its token: ${JSON.stringify(moved.output)}`,
    );
    expect(moved.output.connection === true, "the migrated script lost its connection");
    expect(fresh.agentId === null, `the new installation has an agent: ${String(fresh.agentId)}`);
    expect(fresh.output.connection === false, "the new installation got a connection");
    expect(
      stub.seen.filter((seen) => seen.path === "/ping").length === 1,
      "only the migrated script may call the connection",
    );
    for (const [label, run, refused] of [
      ["migrated", moved, keys.filter((key) => key !== own.key)],
      ["new", fresh, keys],
    ] as const) {
      for (const key of refused) {
        expect(
          run.headers[header(key)] === undefined && run.config[key] === null,
          `the ${label} script got ${key}`,
        );
      }
      expect(run.output.read === false, `the ${label} script read without a grant`);
    }
  } finally {
    stub.stop();
  }
}

async function legacyUpgrade(ctx: ScenarioContext, mark: string): Promise<void> {
  const name = `e2e-legacy-${mark}`;
  const id = `legacy-${mark}`;
  const stateName = `e2e-legacy-state-${mark}`;
  const stateId = `legacy-state-${mark}`;
  const gateName = `e2e-gate-${mark}`;
  const gateId = `gate-${mark}`;
  const keepMark = `${mark}k`;
  const keepName = `e2e-legacy-keep-${mark}`;
  const keepId = `legacy-keep-${mark}`;
  const unmappedName = `e2e-legacy-unmapped-${mark}`;
  const tokensName = `e2e-legacy-tokens-${mark}`;
  const tokensId = `legacy-tokens-${mark}`;
  const unmappedId = `legacy-unmapped-${mark}`;
  let fixtureSut: FixtureSut | undefined;
  try {
    const legacyFixture = await legacyExtensionsFixture(`extension-principal-${mark}`, [
      {
        id,
        name,
        // Two versions from before migration 463: version 2 is active.
        previous: [
          { manifest: manifest(name, "0.9.0"), files: { "hooks.ts": hooks(mark, "old") } },
        ],
        manifest: manifest(name, "1.0.0"),
        files: { "hooks.ts": hooks(mark, "legacy", true) },
        enabled: true,
      },
      {
        id: stateId,
        name: stateName,
        manifest: manifest(stateName, "1.0.0"),
        files: { "hooks.ts": stateHooks(mark, "legacy-state") },
        enabled: true,
      },
      {
        id: keepId,
        name: keepName,
        manifest: manifest(keepName, "1.0.0"),
        files: { "hooks.ts": hooks(keepMark, "keep-legacy") },
        enabled: true,
      },
      {
        id: unmappedId,
        name: unmappedName,
        manifest: manifest(unmappedName, "1.0.0"),
        files: { "hooks.ts": unmappedGateHooks(mark, "first") },
        enabled: true,
      },
      {
        id: tokensId,
        name: tokensName,
        manifest: manifest(tokensName, "1.0.0"),
        files: { "hooks.ts": NO_HOOKS },
        enabled: true,
      },
      {
        id: gateId,
        name: gateName,
        previous: [{ manifest: manifest(gateName, "0.9.0"), files: { "hooks.ts": NO_HOOKS } }],
        manifest: manifest(gateName, "1.0.0"),
        files: { "hooks.ts": NO_HOOKS },
        enabled: true,
      },
    ]);
    const gate = plantGateCredentials(legacyFixture, gateId);
    fixtureSut = await ctx.startFixtureSut(gate.fixture, {
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
    });
    await credentialGate(fixtureSut, gateId, gate.tokens);
    await migratedCredentials(ctx, fixtureSut, mark, { id: tokensId, name: tokensName });
    const { api, connectMcp, db } = fixtureSut;
    const activate = (version: number, force?: true) =>
      api("POST", `/api/extensions/${id}/activate-version`, {
        body: force ? { version, force } : { version },
      });
    const checked = (namespace: string) =>
      db.get<{ value: string }>(
        sql`SELECT value FROM kv_entries WHERE namespace = ${namespace} AND key = ${`ext:${name}:checked`}`,
      )?.value;
    const expectRefused = (
      response: Awaited<ReturnType<typeof activate>>,
      version: number,
      label: string,
      granted: string[] = [],
    ) => {
      expectStatus(response, [409], label);
      const body = asRecord(response.json);
      expect(
        body.error === "runtime_grants_missing" &&
          body.version === version &&
          JSON.stringify(body.operations) === JSON.stringify(["db-query"]) &&
          JSON.stringify(body.granted) === JSON.stringify(granted) &&
          // What a client grants before a forced activation, which grants nothing.
          JSON.stringify(body.ungranted) === JSON.stringify(["db-query"]),
        `${label}: ${JSON.stringify(body)}`,
      );
    };

    // ---------------------------------------------------------------- legacy behaves as before
    const legacy = await extensionRecord(api, id);
    expect(
      legacy.identityMode === "legacy" &&
        legacy.activeVersion === 2 &&
        legacy.enabled === true &&
        typeof legacy.agentId === "string" &&
        extAgents(db, name) === 1,
      `the fixture install is not a running legacy install: ${JSON.stringify(legacy)}`,
    );
    const legacyNamespace = `task:agent:${legacy.agentId}`;
    const ownNamespace = `extension:${id}`;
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
    expect(checked(legacyNamespace) === "1", `legacy state: ${checked(legacyNamespace)}`);

    // ---------------------------------------------------------------- a rollback to a legacy version stays legacy
    const rolledBack = await activate(1);
    expectStatus(rolledBack, [200], "roll back to legacy version 1");
    expect(
      asRecord(asRecord(rolledBack.json).extension).identityMode === "legacy" &&
        asRecord(asRecord(rolledBack.json).extension).activeVersion === 1,
      `the rollback left legacy mode: ${JSON.stringify(rolledBack.json)}`,
    );
    expectToolError(
      await probe(connectMcp, workerId, `${mark}-gate`),
      "legacy version 1 still reads through its agent",
      "old: checked 1",
    );
    expect(checked(legacyNamespace) === "2", `legacy state: ${checked(legacyNamespace)}`);

    // ---------------------------------------------------------------- an upgrade keeps what the legacy code used
    // The operator key may not grant with RBAC on, and nobody else consents.
    const keepUpgrade = await api("POST", "/api/extensions/install", {
      body: {
        manifest: manifest(keepName, "1.1.0"),
        files: { "hooks.ts": hooks(keepMark, "keep-v2") },
      },
    });
    expectStatus(keepUpgrade, [200], "upgrade a legacy install with the same operations");
    const keepBody = asRecord(keepUpgrade.json);
    expect(
      asRecord(keepBody.extension).activeVersion === 2 &&
        asRecord(keepBody.extension).identityMode === "principal" &&
        JSON.stringify(keepBody.autoGranted) === "[]" &&
        JSON.stringify(keepBody.carriedGrants) === JSON.stringify(["db-query"]),
      `the upgrade did not keep db-query: ${JSON.stringify(keepBody)}`,
    );
    expectToolError(
      await probe(connectMcp, workerId, `${keepMark}-gate`),
      "the upgraded install runs as itself with the kept grant",
      "keep-v2: checked 1",
    );

    // ---------------------------------------------------------------- a call that no grant covers holds the upgrade
    const badTask = () => api("POST", "/api/tasks", { body: { task: `${mark}-bad task` } });
    expectStatus(await badTask(), [422], "the legacy gate blocks a bad task");
    const lead = await api("POST", "/api/agents", {
      body: { name: `e2e-legacy-lead-${mark}`, isLead: true },
    });
    expectStatus(lead, [201], "register a Lead");
    const leadId = asString(asRecord(lead.json).id, "Lead id");
    const admin = await adminToken(api, `Legacy admin ${mark}`);
    const heldBody = {
      manifest: manifest(unmappedName, "1.1.0"),
      files: { "hooks.ts": unmappedGateHooks(mark, "only this comment changed") },
    };
    const heldTasks = () =>
      db.query<{ task: string; agentId: string; requestedByUserId: string | null }>(
        sql`SELECT task, "agentId", "requestedByUserId" FROM agent_tasks WHERE "taskType" = 'extension-upgrade'`,
      );
    // The Lead reads the answer itself: its install creates no task.
    const byLead = await api("POST", "/api/extensions/install", {
      agentId: leadId,
      body: { ...heldBody, manifest: manifest(unmappedName, "1.0.1") },
    });
    expectStatus(byLead, [200], "a Lead installs the gate");
    expect(
      asRecord(asRecord(byLead.json).extension).activeVersion === 1 && heldTasks().length === 0,
      `a Lead install: ${JSON.stringify(byLead.json)}, tasks ${JSON.stringify(heldTasks())}`,
    );
    const installHeld = () =>
      api("POST", "/api/extensions/install", { apiKey: admin.token, body: heldBody });
    const heldUpgrade = await installHeld();
    expectStatus(heldUpgrade, [200], "an admin installs the same gate with another comment");
    const held = asRecord(heldUpgrade.json);
    const waitingCalls = held.waitingOperations as string[];
    expect(
      asRecord(held.extension).activeVersion === 1 &&
        waitingCalls.length === 1 &&
        waitingCalls[0]?.includes("ctx.swarm.kv_incr") === true,
      `the upgrade did not wait for its KV call: ${JSON.stringify(held)}`,
    );
    expectStatus(await badTask(), [422], "the gate still blocks a bad task");
    // The same install again creates no second task.
    expectStatus(await installHeld(), [200], "an admin repeats the install");
    const tasks = heldTasks();
    expect(
      tasks.length === 1 &&
        tasks[0]?.agentId === leadId &&
        tasks[0].requestedByUserId === admin.userId &&
        tasks[0].task.includes(`${unmappedName} version 3`) &&
        tasks[0].task.includes(`/api/extensions/${unmappedId}`) &&
        !tasks[0].task.includes("kv_incr"),
      `the Lead task of the held upgrade: ${JSON.stringify(tasks)}`,
    );
    const activateHeld = (force?: true) =>
      api("POST", `/api/extensions/${unmappedId}/activate-version`, {
        apiKey: admin.token,
        body: force ? { version: 3, force } : { version: 3 },
      });
    const refusedHeld = await activateHeld();
    expectStatus(refusedHeld, [409], "an admin activates the held version without force");
    expect(
      asRecord(refusedHeld.json).error === "runtime_grants_missing" &&
        JSON.stringify(asRecord(refusedHeld.json).operations) === JSON.stringify(waitingCalls) &&
        (await extensionRecord(api, unmappedId)).identityMode === "legacy",
      `the refused activation: ${JSON.stringify(refusedHeld.json)}`,
    );
    expectStatus(await badTask(), [422], "the gate blocks after the refused activation");
    const forcedHeld = await activateHeld(true);
    expectStatus(forcedHeld, [200], "an admin forces the held version");
    expect(
      asRecord(asRecord(forcedHeld.json).extension).activeVersion === 3 &&
        asRecord(asRecord(forcedHeld.json).extension).identityMode === "principal",
      `the forced activation: ${JSON.stringify(forcedHeld.json)}`,
    );

    // ---------------------------------------------------------------- an upgrade waits for a removed grant
    // An admin takes db-query away from the legacy install: no upgrade brings it back.
    const legacyGrants = asRecord((await api("GET", `/api/extensions/${id}/runtime-grants`)).json);
    expectStatus(
      await api("PATCH", `/api/extensions/${id}/runtime-grants`, {
        apiKey: admin.token,
        body: {
          version: 1,
          contentHash: legacyGrants.activeContentHash,
          add: [],
          remove: ["db-query"],
        },
      }),
      [200],
      "admin removes db-query from the legacy install",
    );
    const installV3 = await api("POST", "/api/extensions/install", {
      body: { manifest: manifest(name, "2.0.0"), files: { "hooks.ts": hooks(mark, "v3") } },
    });
    expectStatus(installV3, [200], "install version 3");
    const staged = asRecord(installV3.json);
    const stagedExtension = asRecord(staged.extension);
    const stagedOps = asRecord(staged.runtimeOperations);
    expect(
      stagedExtension.activeVersion === 1 &&
        stagedExtension.version === 3 &&
        stagedExtension.identityMode === "legacy" &&
        stagedOps.version === 3 &&
        JSON.stringify(stagedOps.ungranted) === JSON.stringify(["db-query"]),
      `version 3 did not wait for its grants: ${JSON.stringify(staged)}`,
    );
    expectToolError(
      await probe(connectMcp, workerId, `${mark}-gate`),
      "legacy keeps running while version 3 waits",
      "old: checked 1",
    );
    expect(checked(legacyNamespace) === "3", `legacy state: ${checked(legacyNamespace)}`);
    // Activating it without the grant is refused, and nothing changes.
    expectRefused(await activate(3), 3, "activate version 3 without its grant");
    const unchanged = await extensionRecord(api, id);
    expect(
      unchanged.identityMode === "legacy" &&
        unchanged.activeVersion === 1 &&
        unchanged.enabled === true,
      `a refused activation changed the install: ${JSON.stringify(unchanged)}`,
    );

    // ---------------------------------------------------------------- an admin grants the staged version
    const before = asRecord((await api("GET", `/api/extensions/${id}/runtime-grants`)).json);
    const stagedGrants = asRecord(before.staged);
    expect(
      before.activeVersion === 1 &&
        stagedGrants.version === 3 &&
        JSON.stringify(stagedGrants.operations) === "[]",
      `grants before: ${JSON.stringify(before)}`,
    );
    const granted = await api("PUT", `/api/extensions/${id}/runtime-grants`, {
      apiKey: admin.token,
      body: { version: 3, contentHash: stagedGrants.contentHash, operations: ["db-query"] },
    });
    expectStatus(granted, [200], "admin grants the staged version");
    expect(
      JSON.stringify(asRecord(asRecord(granted.json).staged).operations) ===
        JSON.stringify(["db-query"]),
      `staged grant: ${JSON.stringify(granted.json)}`,
    );
    const detail = await api("GET", `/api/extensions/${id}`);
    expectStatus(detail, [200], "read the extension detail");
    const detailOps = asRecord(asRecord(detail.json).runtimeOperations);
    expect(
      JSON.stringify(asRecord(detailOps.staged).ungranted) === "[]",
      `detail of the staged version: ${JSON.stringify(detailOps)}`,
    );

    // ---------------------------------------------------------------- activation moves it to the principal, state included
    const activated = await activate(3);
    expectStatus(activated, [200], "activate version 3");
    const after = asRecord(activated.json);
    expect(
      asRecord(after.extension).identityMode === "principal" &&
        asRecord(after.extension).activeVersion === 3 &&
        JSON.stringify(asRecord(after.runtimeOperations).ungranted) === "[]",
      `activation: ${JSON.stringify(after)}`,
    );
    // Its legacy state was copied into its own namespace, and the old namespace stays.
    expect(checked(ownNamespace) === "3", `copied state: ${checked(ownNamespace)}`);
    expectToolError(
      await probe(connectMcp, workerId, `${mark}-gate`),
      "version 3 runs as itself with its grant",
      "v3: checked 1",
    );
    expect(
      checked(ownNamespace) === "4" && checked(legacyNamespace) === "3",
      `state after the switch: own ${checked(ownNamespace)}, legacy ${checked(legacyNamespace)}`,
    );
    await waitForAudit(db, `${id}@3`, "db-query", "allow");
    // No new `ext:` agent: the legacy one stays as it was for step 6b.
    expect(extAgents(db, name) === 1, "the upgrade created another extension agent");

    // ---------------------------------------------------------------- an install that activates moves the state too
    // A hook with state only needs no grant: the new version becomes active at once.
    expectToolError(
      await probe(connectMcp, workerId, `${mark}-count`),
      "legacy state hook",
      "legacy-state: count 1",
    );
    const stateUpgrade = await api("POST", "/api/extensions/install", {
      body: {
        manifest: manifest(stateName, "2.0.0"),
        files: { "hooks.ts": stateHooks(mark, "state-v2") },
      },
    });
    expectStatus(stateUpgrade, [200], "install version 2 of the state hook");
    const stateExtension = asRecord(asRecord(stateUpgrade.json).extension);
    expect(
      stateExtension.identityMode === "principal" &&
        stateExtension.activeVersion === 2 &&
        JSON.stringify(asRecord(asRecord(stateUpgrade.json).runtimeOperations).used) === "[]",
      `the state hook did not activate as the extension: ${JSON.stringify(stateUpgrade.json)}`,
    );
    expectToolError(
      await probe(connectMcp, workerId, `${mark}-count`),
      "the state hook keeps its count as the extension",
      "state-v2: count 2",
    );

    // ---------------------------------------------------------------- a rollback never moves it back
    // Version 1 now runs as the extension too, so it needs its own grant.
    expectRefused(await activate(1), 1, "roll back to version 1 without its grant");
    const versions = await api("GET", `/api/extensions/${id}/versions`);
    expectStatus(versions, [200], "list the versions");
    const v1 = (asRecord(versions.json).versions as Json[]).find((row) => row.version === 1);
    expect(v1?.identityMode === "legacy", `version 1 marker: ${JSON.stringify(v1)}`);
    expectStatus(
      await api("PUT", `/api/extensions/${id}/runtime-grants`, {
        apiKey: admin.token,
        body: { version: 1, contentHash: v1?.contentHash, operations: ["db-query"] },
      }),
      [200],
      "admin prepares the grants of version 1 before the rollback",
    );
    const rollback = await activate(1);
    expectStatus(rollback, [200], "roll back to version 1 with its grant");
    expect(
      asRecord(asRecord(rollback.json).extension).identityMode === "principal",
      `the rollback moved back to legacy: ${JSON.stringify(rollback.json)}`,
    );
    expectToolError(
      await probe(connectMcp, workerId, `${mark}-gate`),
      "version 1 runs as itself with its grant",
      "old: checked 1",
    );
    expect(checked(ownNamespace) === "5", `state after the rollback: ${checked(ownNamespace)}`);

    // Version 3 lost its grant when version 1 became active, and an admin now revokes the grants
    // of version 1 too: there is nothing to keep, so only force activates version 3.
    expectStatus(
      await api("DELETE", `/api/extensions/${id}/runtime-grants`, { apiKey: admin.token }),
      [200],
      "admin revokes the grants",
    );
    expectRefused(await activate(3), 3, "activate version 3 again without its grant");
    // A grant that does not cover the call still refuses, and the 409 lists the grants that
    // the version has, so that a client can keep them in the replace.
    const v3 = (asRecord(versions.json).versions as Json[]).find((row) => row.version === 3);
    expectStatus(
      await api("PUT", `/api/extensions/${id}/runtime-grants`, {
        apiKey: admin.token,
        body: { version: 3, contentHash: v3?.contentHash, operations: ["get-config"] },
      }),
      [200],
      "admin prepares a grant of version 3 that its code does not use",
    );
    expectRefused(await activate(3), 3, "activate version 3 with only an unused grant", [
      "get-config",
    ]);
    const forced = await activate(3, true);
    expectStatus(forced, [200], "force version 3 without its grant");
    expect(
      asRecord(asRecord(forced.json).extension).activeVersion === 3 &&
        JSON.stringify(asRecord(asRecord(forced.json).runtimeOperations).ungranted) ===
          JSON.stringify(["db-query"]),
      `forced activation: ${JSON.stringify(forced.json)}`,
    );
    expectToolError(
      await probe(connectMcp, workerId, `${mark}-gate`),
      "forced version 3 is denied its read",
      "v3: cannot check",
    );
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
    let managed: Awaited<ReturnType<typeof managedRuns>> | undefined;
    const cleanup: (() => Promise<void>)[] = [];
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
      managed = await managedRuns(ctx, mark, installed.admin);
      await unboundRuns(ctx, mark, cleanup);
      await refusedNodes(ctx, mark, cleanup);
      await reinstallAfterRollback(ctx, mark);
      await legacyUpgrade(ctx, mark);
    } finally {
      for (const step of cleanup) await step();
      if (managed) await ctx.api("DELETE", `/api/extensions/${managed.id}`);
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
