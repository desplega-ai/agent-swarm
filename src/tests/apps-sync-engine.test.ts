import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { type ModelDef, parseAppDefinition } from "../apps/definition";
import * as rowStore from "../apps/row-store";
import {
  type AppRow,
  createAppRow,
  listAppRows,
  patchAppRow,
  withMutationLock,
} from "../apps/row-store";
import { createApp, getApp, updateApp } from "../apps/store";
import {
  getAppSyncStatus,
  RECONCILE_CHUNK_SIZE,
  runAppSync,
  type SyncPassResult,
} from "../apps/sync";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDbClient,
  initDb,
} from "../be/db";
import { upsertScriptConnection } from "../be/script-connections";
import { buildScriptCredentialBindingsWithFailures } from "../be/script-credential-broker";
import { upsertScriptByName } from "../be/scripts/db";
import { typecheckScript } from "../be/scripts/typecheck";
import { SEED_SCRIPTS } from "../be/seed-scripts";
import appSyncRun from "../be/seed-scripts/catalog/app-sync-run";
import githubIssuesPull from "../be/seed-scripts/catalog/github-issues-pull";
import { handleApps } from "../http/apps";
import { resolveHttpRequestAuth } from "../http/auth";
import { handleScripts } from "../http/scripts";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { LEGACY_POLICY, type LegacyRule } from "../rbac";
import { validateScriptImports } from "../scripts-runtime/import-allowlist";
import { runtimeFetchJson } from "../scripts-runtime/stdlib/fetch";
import { setRequestAuth } from "../utils/request-auth-context";
import { refreshSecretScrubberCache } from "../utils/secret-scrubber";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";

const spawnDescribe = describe.skipIf(SKIP_SANDBOX_SPAWN_TESTS);
const skip = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS);

const TEST_DB_PATH = `/private/tmp/test-apps-sync-engine-${process.pid}.sqlite`;
const API_KEY = "example-apps-sync-engine-test-key-0123456789";
const OWNER_AGENT_ID = crypto.randomUUID();
const LEAD_AGENT_ID = crypto.randomUUID();
const savedEnv = { ...process.env };

let server: Server;
let base = "";

const PAGE = { main: { root: "root", elements: { root: { type: "Container", props: {} } } } };

type Definition = Record<string, unknown>;

const ISSUE_COLUMNS: Record<string, unknown> = {
  issueKey: { kind: "string" },
  title: { kind: "string", source: { of: "gh", field: "title" } },
  handle: { kind: "string", source: { of: "gh", field: "user.login", transform: "slug" } },
  amountCents: { kind: "number", source: { of: "gh", field: "price", transform: "cents" } },
  openedAt: { kind: "date", source: { of: "gh", field: "created_at", transform: "date-parse" } },
  note: { kind: "string" },
  priority: { kind: "string", required: true, default: "normal" },
};

/** The same model with every source binding stripped — a plain, owned model. */
function ownedIssueColumns(): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(ISSUE_COLUMNS).map(([name, column]) => {
      const copy = { ...(column as Record<string, unknown>) };
      delete copy.source;
      return [name, copy];
    }),
  );
}

function appWith(models: Record<string, unknown>): Definition {
  return { models, pages: PAGE, defaultPage: "main" };
}

function ghSource(scriptId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    connector: "script",
    scriptId,
    joinKey: "issueKey",
    args: { repo: "owner/name" },
    ...extra,
  };
}

function issueDefinition(scriptId: string, extra: Record<string, unknown> = {}): Definition {
  return appWith({ issue: { columns: ISSUE_COLUMNS, sources: { gh: ghSource(scriptId, extra) } } });
}

async function parsed(definition: Definition) {
  const result = await parseAppDefinition(definition);
  if (!result.success) throw new Error(JSON.stringify(result.issues));
  return result.definition;
}

async function createSyncApp(definition: Definition, name = "Engine app"): Promise<string> {
  return (await createApp({ name, definition: await parsed(definition) })).id;
}

async function modelOf(appId: string, model: string): Promise<ModelDef> {
  const app = await getApp(appId);
  const resolved = app?.definition.models[model];
  if (!resolved) throw new Error(`unknown model ${model}`);
  return resolved;
}

async function rowsOf(appId: string, model = "issue", joinKey = "issueKey"): Promise<AppRow[]> {
  return (await listAppRows(appId, model)).sort((a, b) =>
    String(a[joinKey] ?? a.id).localeCompare(String(b[joinKey] ?? b.id)),
  );
}

async function rowSnapshot(appId: string, model = "issue"): Promise<string> {
  return JSON.stringify((await listAppRows(appId, model)).sort((a, b) => a.id.localeCompare(b.id)));
}

let scriptCounter = 0;

/** Upsert by name: re-saving the same name swaps the source and keeps the id. */
async function saveScript(args: {
  name: string;
  source: string;
  scope?: "global" | "agent";
  scopeId?: string;
  agentId?: string;
}): Promise<string> {
  const result = await upsertScriptByName({
    name: args.name,
    source: args.source,
    description: "apps sync engine fixture",
    intent: "apps sync engine fixture",
    signatureJson: JSON.stringify({ args: { type: "object" }, result: { type: "object" } }),
    typeChecked: true,
    embeddingMode: "skip",
    scope: args.scope ?? "global",
    scopeId: args.scopeId ?? null,
    agentId: args.agentId ?? null,
  });
  return result.script.id;
}

function scriptName(label: string): string {
  scriptCounter += 1;
  return `apps_sync_engine_${label}_${scriptCounter}`;
}

/** A saved script returning a literal payload; `set` swaps the payload in place. */
async function fixtureScript(label: string, payload: unknown) {
  const name = scriptName(label);
  const body = (value: unknown) => `export default async () => (${JSON.stringify(value)});`;
  const id = await saveScript({ name, source: body(payload) });
  return {
    id,
    set: async (next: unknown) => {
      await saveScript({ name, source: body(next) });
    },
    setSource: async (source: string) => {
      await saveScript({ name, source });
    },
  };
}

function ghRecord(key: string | number, overrides: Record<string, unknown> = {}) {
  return {
    key,
    fields: {
      title: `Issue ${key}`,
      user: { login: "Ada Lovelace" },
      price: 12.34,
      created_at: "2026-01-02T03:04:05.000Z",
      ...overrides,
    },
  };
}

// ── HTTP + MCP door harness (Phase 5) ───────────────────────────────────────

/** node:http around the two handlers the doors live in — no ports but 0. */
function createTestServer(): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    setRequestAuth(req, await resolveHttpRequestAuth(req, API_KEY));
    res.setHeader("Content-Type", "application/json");
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const agentId = req.headers["x-agent-id"] as string | undefined;
    if (await handleApps(req, res, pathSegments, queryParams, agentId)) return;
    if (await handleScripts(req, res, pathSegments, queryParams, agentId)) return;
    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
  });
}

async function request<T>(
  path: string,
  init: RequestInit & { agentId?: string } = {},
): Promise<{ status: number; body: T }> {
  const { agentId, ...rest } = init;
  const response = await fetch(`${base}${path}`, {
    ...rest,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
      ...(agentId ? { "X-Agent-ID": agentId } : {}),
      ...rest.headers,
    },
  });
  return { status: response.status, body: (await response.json()) as T };
}

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
  process.env.AGENT_SWARM_API_KEY = API_KEY;
  delete process.env.API_KEY;
  refreshSecretScrubberCache();
  initDb(TEST_DB_PATH);
  await createAgent({ id: OWNER_AGENT_ID, name: "apps-sync-owner", isLead: false, status: "idle" });
  await createAgent({ id: LEAD_AGENT_ID, name: "apps-sync-lead", isLead: true, status: "idle" });
  server = createTestServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind a port");
  base = `http://127.0.0.1:${address.port}`;
  // script-delete proxies over HTTP — point the tool transport at this server.
  process.env.MCP_BASE_URL = base;
});

afterAll(async () => {
  // Keep-alive sockets from the proxying tools would otherwise hold close().
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  refreshSecretScrubberCache();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
});

beforeEach(async () => {
  await getDbClient().run("DELETE FROM kv_entries WHERE namespace LIKE 'apps:%'");
  await getDbClient().run("DELETE FROM apps");
});

spawnDescribe("script source pulls", () => {
  test("first pass creates rows with the envelope, join key and transforms", async () => {
    const script = await fixtureScript("create", [
      ghRecord(1),
      ghRecord("two", { user: { login: "Grace Hopper" }, price: 1, created_at: "2026-02-02" }),
    ]);
    const appId = await createSyncApp(issueDefinition(script.id));

    const result = await runAppSync({ appId, invokedBy: "user:tester" });

    expect(result.ok).toBe(true);
    expect(result.passes).toHaveLength(1);
    expect(result.passes[0]).toMatchObject({
      model: "issue",
      source: "gh",
      connector: "script",
      pulled: 2,
      created: 2,
      updated: 0,
      refreshed: 0,
      markedStale: 0,
      unchanged: 0,
      invokedBy: "user:tester",
    });
    expect(result.passes[0]?.error).toBeUndefined();

    const rows = await rowsOf(appId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      issueKey: "1",
      title: "Issue 1",
      handle: "ada-lovelace",
      amountCents: 1234,
      openedAt: "2026-01-02T03:04:05.000Z",
      priority: "normal",
      source: "gh",
      stale: false,
      createdBy: "sync:gh",
      updatedBy: "sync:gh",
    });
    expect(typeof rows[0]?.syncedAt).toBe("string");
    expect(rows[1]).toMatchObject({ issueKey: "two", handle: "grace-hopper", amountCents: 100 });
  });

  test("changed data updates projected columns only; an unchanged pass just refreshes", async () => {
    const script = await fixtureScript("update", [ghRecord(1), ghRecord(2)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });

    // An operator owns `note`; sync must never touch it.
    const before = (await rowsOf(appId))[0]!;
    await patchAppRow(
      appId,
      "issue",
      await modelOf(appId, "issue"),
      before.id,
      { note: "mine" },
      {
        actor: "user:operator",
      },
    );

    await script.set([ghRecord(1, { title: "Renamed" }), ghRecord(2)]);
    const second = await runAppSync({ appId });
    expect(second.passes[0]).toMatchObject({ pulled: 2, created: 0, updated: 1, refreshed: 1 });

    const updated = (await rowsOf(appId))[0]!;
    expect(updated.title).toBe("Renamed");
    expect(updated.note).toBe("mine");
    expect(updated.updatedBy).toBe("sync:gh");
    expect(Date.parse(String(updated.updatedAt))).toBeGreaterThan(
      Date.parse(String(before.updatedAt)),
    );

    const third = await runAppSync({ appId });
    expect(third.passes[0]).toMatchObject({ created: 0, updated: 0, refreshed: 2 });

    const refreshed = (await rowsOf(appId))[0]!;
    expect(refreshed.updatedAt).toBe(updated.updatedAt);
    expect(refreshed.updatedBy).toBe(updated.updatedBy);
    expect(refreshed.note).toBe("mine");
    expect(Date.parse(String(refreshed.syncedAt))).toBeGreaterThan(
      Date.parse(String(updated.syncedAt)),
    );
  });

  test("a vanished record goes stale with syncedAt frozen; reappearing clears it", async () => {
    const script = await fixtureScript("stale", [ghRecord(1), ghRecord(2)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });
    const seeded = (await rowsOf(appId))[0]!;

    await script.set([ghRecord(2)]);
    const sweep = await runAppSync({ appId });
    expect(sweep.passes[0]).toMatchObject({ pulled: 1, markedStale: 1, refreshed: 1 });
    expect(sweep.passes[0]?.staleSweepSkipped).toBeUndefined();

    const stale = (await rowsOf(appId))[0]!;
    expect(stale.stale).toBe(true);
    expect(stale.syncedAt).toBe(seeded.syncedAt);
    expect(stale.updatedAt).toBe(seeded.updatedAt);

    // A second sweep must not re-write an already-stale row.
    const again = await runAppSync({ appId });
    expect(again.passes[0]).toMatchObject({ markedStale: 0, unchanged: 1 });

    await script.set([ghRecord(1), ghRecord(2)]);
    const back = await runAppSync({ appId });
    expect(back.passes[0]).toMatchObject({ created: 0, markedStale: 0 });
    const revived = (await rowsOf(appId))[0]!;
    expect(revived.stale).toBe(false);
    expect(Date.parse(String(revived.syncedAt))).toBeGreaterThan(
      Date.parse(String(stale.syncedAt)),
    );
  });

  test("an unprojectable field nulls one column and warns instead of failing the pass", async () => {
    const script = await fixtureScript("projection", [
      ghRecord(1, { price: "not a number", created_at: "yesterday", title: 42 }),
    ]);
    const appId = await createSyncApp(issueDefinition(script.id));

    const pass = (await runAppSync({ appId })).passes[0]!;

    expect(pass.error).toBeUndefined();
    expect(pass.created).toBe(1);
    const row = (await rowsOf(appId))[0]!;
    expect(row.amountCents).toBeNull();
    expect(row.openedAt).toBeNull();
    expect(row.title).toBeNull();
    expect(pass.warnings).toHaveLength(3);
    expect(pass.warnings.some((warning) => warning.includes('column "amountCents"'))).toBe(true);
    expect(pass.warnings.some((warning) => warning.includes('column "title"'))).toBe(true);
  });

  test("complete:false skips the stale sweep and warns", async () => {
    const script = await fixtureScript("incomplete", [ghRecord(1), ghRecord(2)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });

    await script.set({ records: [ghRecord(2)], complete: false });
    const pass = (await runAppSync({ appId })).passes[0]!;

    expect(pass).toMatchObject({
      pulled: 1,
      markedStale: 0,
      unchanged: 1,
      staleSweepSkipped: true,
    });
    expect(pass.warnings.some((warning) => warning.includes("stale sweep skipped"))).toBe(true);
    expect((await rowsOf(appId))[0]?.stale).toBe(false);
  });

  test("a pull above the 500-record cap truncates and drops completeness", async () => {
    const script = await fixtureScript("cap", []);
    await script.setSource(
      "export default async () => Array.from({ length: 501 }, (_, i) => ({ key: 'k' + i, fields: { title: 't' + i } }));",
    );
    const appId = await createSyncApp(issueDefinition(script.id));

    const pass = (await runAppSync({ appId })).passes[0]!;

    expect(pass).toMatchObject({ pulled: 500, created: 500, staleSweepSkipped: true });
    expect(pass.warnings.some((warning) => warning.includes("500-record cap"))).toBe(true);
    expect(await listAppRows(appId, "issue")).toHaveLength(500);
  });

  test("an invalid return shape fails the pass with zero row churn", async () => {
    const script = await fixtureScript("shape", [ghRecord(1)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });
    const before = await rowSnapshot(appId);

    await script.set({ error: "upstream said no" });
    const result = await runAppSync({ appId });

    expect(result.ok).toBe(false);
    expect(result.passes[0]?.error).toContain("invalid payload");
    expect(result.passes[0]).toMatchObject({ pulled: 0, created: 0, updated: 0, markedStale: 0 });
    expect(await rowSnapshot(appId)).toBe(before);
  });

  test("a thrown script error fails the pass with zero row churn", async () => {
    const script = await fixtureScript("throw", [ghRecord(1)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });
    const before = await rowSnapshot(appId);

    await script.setSource('export default async () => { throw new Error("upstream exploded"); };');
    const result = await runAppSync({ appId });

    expect(result.ok).toBe(false);
    expect(result.passes[0]?.error).toContain("upstream exploded");
    expect(await rowSnapshot(appId)).toBe(before);
  });

  test("a non-zero exit fails the pass with zero row churn", async () => {
    const script = await fixtureScript("exit", [ghRecord(1)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });
    const before = await rowSnapshot(appId);

    await script.setSource("export default async () => { process.exit(3); };");
    const result = await runAppSync({ appId });

    expect(result.ok).toBe(false);
    expect(result.passes[0]?.error).toBeDefined();
    expect(result.passes[0]).toMatchObject({ pulled: 0, created: 0, updated: 0, markedStale: 0 });
    expect(await rowSnapshot(appId)).toBe(before);
  });

  test("does not adopt an unowned row that already carries the join key", async () => {
    const script = await fixtureScript("adopt", [ghRecord(1)]);
    const appId = await createSyncApp(appWith({ issue: { columns: ownedIssueColumns() } }));
    await createAppRow(
      appId,
      "issue",
      await modelOf(appId, "issue"),
      { issueKey: "1", title: "hand made", note: "human" },
      { actor: "user:operator" },
    );
    // Adding a source to a model that already has rows is a free schema edit.
    await updateApp(appId, { definition: await parsed(issueDefinition(script.id)) });

    const pass = (await runAppSync({ appId })).passes[0]!;

    expect(pass).toMatchObject({ created: 1, updated: 0 });
    const rows = await rowsOf(appId);
    expect(rows).toHaveLength(2);
    const human = rows.find((row) => row.note === "human")!;
    expect(human.source).toBeUndefined();
    expect(human.title).toBe("hand made");
    expect(rows.find((row) => row.source === "gh")?.title).toBe("Issue 1");
  });
});

describe("script source inputs and run-as", () => {
  const ECHO_COLUMNS: Record<string, unknown> = {
    issueKey: { kind: "string" },
    payload: { kind: "string", source: { of: "gh", field: "payload" } },
  };

  function echoDefinition(scriptId: string, extra: Record<string, unknown> = {}): Definition {
    return appWith({
      issue: { columns: ECHO_COLUMNS, sources: { gh: ghSource(scriptId, extra) } },
    });
  }

  skip("args, app, model, source and connection reach the script", async () => {
    await upsertScriptConnection({
      slug: "echoConn",
      kind: "graphql",
      scope: "global",
      baseUrl: "https://api.echo.test/graphql",
      allowedHosts: ["api.echo.test"],
    });
    const name = scriptName("echo");
    const scriptId = await saveScript({
      name,
      source:
        "export default async (args) => [{ key: 'echo', fields: { payload: JSON.stringify(args) } }];",
    });
    const appId = await createSyncApp(echoDefinition(scriptId, { connection: "echoConn" }));

    const result = await runAppSync({ appId });

    expect(result.ok).toBe(true);
    const payload = JSON.parse(String((await rowsOf(appId))[0]?.payload));
    expect(payload).toEqual({
      repo: "owner/name",
      app: { id: appId },
      model: "issue",
      source: "gh",
      connection: "echoConn",
    });
  });

  skip("an owner-owned script runs with the owner's connections", async () => {
    await upsertScriptConnection({
      slug: "ownerOnly",
      kind: "graphql",
      scope: "agent",
      scopeId: OWNER_AGENT_ID,
      baseUrl: "https://api.owner.test/graphql",
      allowedHosts: ["api.owner.test"],
    });
    const scriptId = await saveScript({
      name: scriptName("owned"),
      source: "export default async () => [{ key: 'o1', fields: { payload: 'ok' } }];",
      scope: "agent",
      scopeId: OWNER_AGENT_ID,
      agentId: OWNER_AGENT_ID,
    });
    const appId = await createSyncApp(echoDefinition(scriptId, { connection: "ownerOnly" }));

    const result = await runAppSync({ appId });

    expect(result.ok).toBe(true);
    expect(result.passes[0]?.created).toBe(1);
  });

  skip("an owner-less global script runs as the lead", async () => {
    await upsertScriptConnection({
      slug: "leadOnly",
      kind: "graphql",
      scope: "agent",
      scopeId: LEAD_AGENT_ID,
      baseUrl: "https://api.lead.test/graphql",
      allowedHosts: ["api.lead.test"],
    });
    const scriptId = await saveScript({
      name: scriptName("leadrun"),
      source: "export default async () => [{ key: 'l1', fields: { payload: 'ok' } }];",
    });
    // The lead-scoped connection is only reachable when run-as resolved to the
    // lead — both at definition-write time and in the pull preflight.
    const appId = await createSyncApp(echoDefinition(scriptId, { connection: "leadOnly" }));

    const result = await runAppSync({ appId });

    expect(result.ok).toBe(true);
    expect(result.passes[0]?.created).toBe(1);
  });

  test("a connection disabled after the write fails preflight before the script runs", async () => {
    await upsertScriptConnection({
      slug: "goesDark",
      kind: "graphql",
      scope: "global",
      baseUrl: "https://api.dark.test/graphql",
      allowedHosts: ["api.dark.test"],
    });
    const scriptId = await saveScript({
      name: scriptName("marker"),
      source: 'export default async () => { throw new Error("MARKER script ran"); };',
    });
    const appId = await createSyncApp(echoDefinition(scriptId, { connection: "goesDark" }));

    await upsertScriptConnection({
      slug: "goesDark",
      kind: "graphql",
      scope: "global",
      baseUrl: "https://api.dark.test/graphql",
      allowedHosts: ["api.dark.test"],
      enabled: false,
    });
    const result = await runAppSync({ appId });

    expect(result.ok).toBe(false);
    expect(result.passes[0]?.error).toContain('connection "goesDark" not found or disabled');
    // The marker proves the script was never invoked.
    expect(result.passes[0]?.error).not.toContain("MARKER");
    expect(await listAppRows(appId, "issue")).toHaveLength(0);
  });
});

describe("swarm-tasks source", () => {
  const TASK_COLUMNS: Record<string, unknown> = {
    taskKey: { kind: "string" },
    prompt: { kind: "string", source: { of: "pool", field: "prompt" } },
    taskStatus: { kind: "string", source: { of: "pool", field: "status" } },
    taskPriority: { kind: "number", source: { of: "pool", field: "priority" } },
    author: { kind: "string", source: { of: "pool", field: "vcsAuthor" } },
  };

  function taskDefinition(config: Record<string, unknown> = {}): Definition {
    return appWith({
      task: {
        columns: TASK_COLUMNS,
        sources: { pool: { connector: "swarm-tasks", joinKey: "taskKey", config } },
      },
    });
  }

  beforeEach(async () => {
    await getDbClient().run("DELETE FROM agent_tasks");
  });

  test("projects tasks flatly, truncates the prompt and honours the default heartbeat filter", async () => {
    const longPrompt = "x".repeat(1500);
    const task = await createTaskExtended(longPrompt, {
      agentId: OWNER_AGENT_ID,
      tags: ["alpha"],
      priority: 70,
      vcsProvider: "github",
      vcsAuthor: "octocat",
    });
    await createTaskExtended("heartbeat noise", { agentId: OWNER_AGENT_ID, tags: ["heartbeat"] });
    const appId = await createSyncApp(taskDefinition());

    const pass = (await runAppSync({ appId })).passes[0]!;

    expect(pass).toMatchObject({ connector: "swarm-tasks", pulled: 1, created: 1 });
    const rows = await rowsOf(appId, "task", "taskKey");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      taskKey: task.id,
      taskStatus: "pending",
      taskPriority: 70,
      author: "octocat",
      source: "pool",
      stale: false,
    });
    expect(String(rows[0]?.prompt)).toHaveLength(1000);
  });

  test("assetKey prefix-scopes the window and includeHeartbeat widens it", async () => {
    await createTaskExtended("app owned", { agentId: OWNER_AGENT_ID, key: "shared/apps/demo/one" });
    await createTaskExtended("elsewhere", { agentId: OWNER_AGENT_ID, key: "shared/other/two" });
    await createTaskExtended("beat", { agentId: OWNER_AGENT_ID, tags: ["heartbeat"] });

    const scoped = await createSyncApp(taskDefinition({ assetKey: "shared/apps/demo" }), "Scoped");
    expect((await runAppSync({ appId: scoped })).passes[0]?.pulled).toBe(1);

    const withBeats = await createSyncApp(taskDefinition({ includeHeartbeat: true }), "With beats");
    expect((await runAppSync({ appId: withBeats })).passes[0]?.pulled).toBe(3);
  });

  test("a full page marks the pull incomplete and skips the sweep", async () => {
    for (let index = 0; index < 3; index += 1) {
      await createTaskExtended(`task ${index}`, { agentId: OWNER_AGENT_ID });
    }
    const appId = await createSyncApp(taskDefinition({ limit: 2 }));

    const pass = (await runAppSync({ appId })).passes[0]!;

    expect(pass).toMatchObject({ pulled: 2, created: 2, staleSweepSkipped: true });
  });

  test("a user-invoked sync is scoped to the requester and never sweeps stale", async () => {
    const userId = (await createUser({ name: "Apps Sync Requester" })).id;
    await createTaskExtended("mine: fix the login flow", {
      agentId: OWNER_AGENT_ID,
      requestedByUserId: userId,
    });
    await createTaskExtended("theirs: rotate the billing keys", {
      agentId: OWNER_AGENT_ID,
      requestedByUserId: (await createUser({ name: "Apps Sync Other" })).id,
    });
    await createTaskExtended("pool: unattributed chore", { agentId: OWNER_AGENT_ID });
    const appId = await createSyncApp(taskDefinition());

    const scoped = (await runAppSync({ appId, invokedBy: `user:${userId}` })).passes[0]!;

    expect(scoped).toMatchObject({ pulled: 1, created: 1, staleSweepSkipped: true });
    expect(scoped.warnings.some((w) => w.includes("scoped to tasks requested"))).toBe(true);
    const rows = await rowsOf(appId, "task", "taskKey");
    expect(rows).toHaveLength(1);
    expect(String(rows[0]?.prompt)).toContain("fix the login flow");
    expect(JSON.stringify(rows)).not.toContain("rotate the billing keys");

    // Operator- and agent-invoked passes keep the full window and its sweep.
    const full = (await runAppSync({ appId, invokedBy: "operator" })).passes[0]!;
    expect(full.pulled).toBe(3);
    expect(full.staleSweepSkipped).toBeUndefined();
  });

  test("malformed scoping config fails the pass instead of widening it", async () => {
    await createTaskExtended("only task", { agentId: OWNER_AGENT_ID });

    const badAgent = await createSyncApp(taskDefinition({ agentId: 123 }), "Bad agentId");
    const agentResult = await runAppSync({ appId: badAgent });
    expect(agentResult.ok).toBe(false);
    expect(agentResult.passes[0]?.error).toContain("config.agentId must be a non-empty string");
    expect(agentResult.passes[0]?.pulled).toBe(0);

    const badKey = await createSyncApp(taskDefinition({ assetKey: true }), "Bad assetKey");
    const keyResult = await runAppSync({ appId: badKey });
    expect(keyResult.ok).toBe(false);
    expect(keyResult.passes[0]?.error).toContain("config.assetKey must be a non-empty string");
    expect(await rowsOf(badKey, "task", "taskKey")).toHaveLength(0);

    const badStatus = await createSyncApp(taskDefinition({ status: " , " }), "Bad status");
    const statusResult = await runAppSync({ appId: badStatus });
    expect(statusResult.ok).toBe(false);
    expect(statusResult.passes[0]?.error).toContain("config.status must name at least one");

    const badTags = await createSyncApp(taskDefinition({ tags: "" }), "Bad tags");
    const tagsResult = await runAppSync({ appId: badTags });
    expect(tagsResult.ok).toBe(false);
    expect(tagsResult.passes[0]?.error).toContain("config.tags must name at least one");
  });

  test("engine-generated warnings carrying a known secret come back redacted", async () => {
    const secret = "example-fixture-secret-value-0123456789";
    process.env.APPS_SYNC_FIXTURE_TOKEN = secret;
    refreshSecretScrubberCache();
    try {
      // The task text never leaves the DB layer, so nothing upstream of the
      // engine can scrub it: the cents transform fails and quotes the raw
      // value into a warning the engine itself composes.
      await createTaskExtended(`leaked ${secret}`, { agentId: OWNER_AGENT_ID });
      const appId = await createSyncApp(
        appWith({
          task: {
            columns: {
              taskKey: { kind: "string" },
              amount: {
                kind: "number",
                source: { of: "pool", field: "prompt", transform: "cents" },
              },
            },
            sources: { pool: { connector: "swarm-tasks", joinKey: "taskKey", config: {} } },
          },
        }),
      );

      const pass = (await runAppSync({ appId })).passes[0]!;

      expect(pass.warnings).toHaveLength(1);
      expect(pass.warnings[0]).toContain("[REDACTED:APPS_SYNC_FIXTURE_TOKEN]");
      expect(pass.warnings[0]).not.toContain(secret);
    } finally {
      delete process.env.APPS_SYNC_FIXTURE_TOKEN;
      refreshSecretScrubberCache();
    }
  });

  test("an engine-generated pass error carrying a known secret is redacted in the status KV", async () => {
    const secret = "example-fixture-secret-value-0123456789";
    process.env.APPS_SYNC_FIXTURE_TOKEN = secret;
    refreshSecretScrubberCache();
    try {
      // An unknown status token is echoed back by the engine itself — the only
      // scrub between it and the caller is the engine's own.
      const appId = await createSyncApp(taskDefinition({ status: secret }));

      const result = await runAppSync({ appId });

      expect(result.ok).toBe(false);
      expect(result.passes[0]?.error).toContain("[REDACTED:APPS_SYNC_FIXTURE_TOKEN]");
      expect(result.passes[0]?.error).not.toContain(secret);
      const status = (await getAppSyncStatus(appId, "task", "pool"))!;
      expect(status.error).toContain("[REDACTED:APPS_SYNC_FIXTURE_TOKEN]");
      expect(status.error).not.toContain(secret);
    } finally {
      delete process.env.APPS_SYNC_FIXTURE_TOKEN;
      refreshSecretScrubberCache();
    }
  });

  test("projects an array field into a json column intact", async () => {
    const task = await createTaskExtended("tagged", {
      agentId: OWNER_AGENT_ID,
      tags: ["alpha", "beta"],
    });
    const appId = await createSyncApp(
      appWith({
        task: {
          columns: {
            ...TASK_COLUMNS,
            taskTags: { kind: "json", source: { of: "pool", field: "tags" } },
          },
          sources: { pool: { connector: "swarm-tasks", joinKey: "taskKey", config: {} } },
        },
      }),
    );

    const pass = (await runAppSync({ appId })).passes[0]!;

    expect(pass).toMatchObject({ connector: "swarm-tasks", pulled: 1, created: 1 });
    const rows = await rowsOf(appId, "task", "taskKey");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ taskKey: task.id, taskTags: ["alpha", "beta"] });

    // A json projection is compared structurally: the decoded stored value and
    // a fresh identical projection are a refresh, not an update.
    const second = (await runAppSync({ appId })).passes[0]!;
    expect(second).toMatchObject({ pulled: 1, created: 0, updated: 0, refreshed: 1 });
    const refreshed = (await rowsOf(appId, "task", "taskKey"))[0]!;
    expect(refreshed.updatedAt).toBe(rows[0]!.updatedAt);

    await getDbClient().run("UPDATE agent_tasks SET tags = ? WHERE id = ?", [
      JSON.stringify(["alpha", "gamma"]),
      task.id,
    ]);
    const third = (await runAppSync({ appId })).passes[0]!;
    expect(third).toMatchObject({ pulled: 1, created: 0, updated: 1, refreshed: 0 });
    expect((await rowsOf(appId, "task", "taskKey"))[0]).toMatchObject({
      taskTags: ["alpha", "gamma"],
    });
  });
});

describe("pair expansion", () => {
  skip("fans out to every declared pair and reports unresolvable requests", async () => {
    await getDbClient().run("DELETE FROM agent_tasks");
    await createTaskExtended("pool task", { agentId: OWNER_AGENT_ID });
    const script = await fixtureScript("fanout", [ghRecord(1)]);
    const appId = await createSyncApp(
      appWith({
        issue: {
          columns: {
            ...ISSUE_COLUMNS,
            taskKey: { kind: "string" },
            taskStatus: { kind: "string", source: { of: "pool", field: "status" } },
          },
          sources: {
            gh: ghSource(script.id),
            pool: { connector: "swarm-tasks", joinKey: "taskKey", config: { limit: 50 } },
          },
        },
      }),
    );

    const all = await runAppSync({ appId });
    expect(all.ok).toBe(true);
    expect(all.passes.map((pass) => pass.source)).toEqual(["gh", "pool"]);
    expect(all.passes.map((pass) => pass.created)).toEqual([1, 1]);

    const single = await runAppSync({ appId, source: "gh" });
    expect(single.passes).toHaveLength(1);
    expect(single.passes[0]?.source).toBe("gh");

    expect(await runAppSync({ appId: crypto.randomUUID() })).toMatchObject({
      ok: false,
      passes: [],
      issues: [{ path: "appId" }],
    });
    expect((await runAppSync({ appId, model: "nope" })).issues?.[0]).toMatchObject({
      path: "model",
      message: 'unknown model "nope"',
    });
    expect((await runAppSync({ appId, source: "nope" })).issues?.[0]).toEqual({
      path: "source",
      message: 'unknown source "nope" — no model declares it',
    });
    expect((await runAppSync({ appId, model: "issue", source: "nope" })).issues?.[0]).toEqual({
      path: "source",
      message: 'unknown source "nope" on model "issue"',
    });

    const sourceless = await createSyncApp(
      appWith({ issue: { columns: { issueKey: { kind: "string" } } } }),
      "Sourceless",
    );
    const none = await runAppSync({ appId: sourceless });
    expect(none.ok).toBe(false);
    expect(none.issues?.[0]).toEqual({
      path: "appId",
      message: "no model declares a source to sync",
    });
    expect((await runAppSync({ appId: sourceless, model: "issue" })).issues?.[0]).toEqual({
      path: "model",
      message: 'model "issue" declares no sources',
    });
  });
});

spawnDescribe("concurrency", () => {
  test("single-flight short-circuits and an interleaved operator write survives", async () => {
    const script = await fixtureScript("concurrent", [ghRecord(1), ghRecord(2)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });
    const seededRow = (await rowsOf(appId))[0]!;

    // The pull now takes ~400ms and returns changed data for record 1.
    await script.setSource(
      `export default async () => { await new Promise((resolve) => setTimeout(resolve, 400)); return ${JSON.stringify(
        [ghRecord(1, { title: "Changed while locked" }), ghRecord(2)],
      )}; };`,
    );

    // Hold the model lock so reconcile cannot start until the barrier opens.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = withMutationLock(appId, "issue", () => gate);

    const first = runAppSync({ appId, invokedBy: "user:a" });
    // Same pair, already in flight: no second pull.
    const second = await runAppSync({ appId, invokedBy: "user:b" });
    expect(second.passes[0]).toMatchObject({
      model: "issue",
      source: "gh",
      skipped: true,
      alreadyRunning: true,
      pulled: 0,
      created: 0,
      invokedBy: "user:b",
    });

    // The slow pass has not finished, so the status still describes the seed
    // pass: a short-circuited trigger must never write status of its own.
    expect(await getAppSyncStatus(appId, "issue", "gh")).toMatchObject({
      ok: true,
      created: 2,
      updated: 0,
      refreshed: 0,
      markedStale: 0,
    });

    // Queued behind the barrier and therefore ahead of the reconcile, which
    // only asks for the lock once its pull has finished.
    const operatorWrite = patchAppRow(
      appId,
      "issue",
      await modelOf(appId, "issue"),
      seededRow.id,
      { note: "written mid-pull" },
      { actor: "user:operator" },
    );
    const operatorRow = createAppRow(
      appId,
      "issue",
      await modelOf(appId, "issue"),
      { note: "operator only" },
      { actor: "user:operator" },
    );

    release();
    await held;
    await operatorWrite;
    await operatorRow;
    const result = await first;

    expect(result.ok).toBe(true);
    expect(result.passes[0]).toMatchObject({ pulled: 2, created: 0, updated: 1, refreshed: 1 });

    const rows = await rowsOf(appId);
    const synced = rows.filter((row) => row.source === "gh");
    expect(synced).toHaveLength(2);
    expect(new Set(synced.map((row) => row.issueKey)).size).toBe(2);
    expect(rows).toHaveLength(3);

    const reconciled = synced.find((row) => row.issueKey === "1")!;
    expect(reconciled.title).toBe("Changed while locked");
    expect(reconciled.note).toBe("written mid-pull");

    const unowned = rows.find((row) => row.note === "operator only")!;
    expect(unowned.source).toBeUndefined();
    expect(unowned.stale).toBeUndefined();

    // The short-circuited trigger must not have overwritten the real pass state.
    expect(await getAppSyncStatus(appId, "issue", "gh")).toMatchObject({
      ok: true,
      created: 0,
      updated: 1,
      refreshed: 1,
    });
  });

  test("a definition change during the pull aborts the pass with no writes", async () => {
    const script = await fixtureScript("racy", [ghRecord(1)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });
    const before = await rowSnapshot(appId);

    await script.setSource(
      `export default async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return ${JSON.stringify(
        [ghRecord(1, { title: "never written" })],
      )}; };`,
    );
    const pass = runAppSync({ appId });
    // Drop the source while the pull is in the air.
    await updateApp(appId, {
      definition: await parsed(appWith({ issue: { columns: ownedIssueColumns() } })),
    });

    const result = await pass;

    expect(result.ok).toBe(false);
    expect(result.passes[0]?.error).toContain("no longer declares source");
    expect(await rowSnapshot(appId)).toBe(before);
  });

  test("a join-key swap during the pull aborts the pass with no writes", async () => {
    const script = await fixtureScript("joinkey", [ghRecord(1)]);
    const withAltKey = (columns: Record<string, unknown>) => ({
      ...columns,
      altKey: { kind: "string" },
    });
    const appId = await createSyncApp(
      appWith({
        issue: { columns: withAltKey(ISSUE_COLUMNS), sources: { gh: ghSource(script.id) } },
      }),
    );
    await runAppSync({ appId });

    await script.setSource(
      `export default async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return ${JSON.stringify(
        [ghRecord(1, { title: "never written" })],
      )}; };`,
    );
    const pass = runAppSync({ appId });
    // A join key is immutable in place, so the only way to move it is
    // remove-then-re-add — both halves land while the pull is in the air.
    await updateApp(appId, {
      definition: await parsed(appWith({ issue: { columns: withAltKey(ownedIssueColumns()) } })),
    });
    await updateApp(appId, {
      definition: await parsed(
        appWith({
          issue: {
            columns: withAltKey(ISSUE_COLUMNS),
            sources: { gh: ghSource(script.id, { joinKey: "altKey" }) },
          },
        }),
      ),
    });
    const before = await rowSnapshot(appId);

    const result = await pass;

    expect(result.ok).toBe(false);
    expect(result.passes[0]?.error).toContain("changed while the pull was running");
    expect(await rowSnapshot(appId)).toBe(before);
  });

  test("an args swap during the pull aborts the pass with no writes", async () => {
    const script = await fixtureScript("args-drift", [ghRecord(1)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });
    await script.setSource(
      `export default async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return ${JSON.stringify(
        [ghRecord(1, { title: "stale payload" })],
      )}; };`,
    );
    const before = await rowSnapshot(appId);

    const pass = runAppSync({ appId });
    // Same connector and join key, different args: the old guard missed this.
    await updateApp(appId, {
      definition: await parsed(issueDefinition(script.id, { args: { repo: "owner/other" } })),
    });

    const result = await pass;

    expect(result.ok).toBe(false);
    expect(result.passes[0]?.error).toContain("changed while the pull was running");
    expect(await rowSnapshot(appId)).toBe(before);
  });

  test("a binding swap during the pull aborts the pass with no writes", async () => {
    const script = await fixtureScript("binding-drift", [ghRecord(1)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    await runAppSync({ appId });
    await script.setSource(
      `export default async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return ${JSON.stringify(
        [ghRecord(1, { title: "stale payload" })],
      )}; };`,
    );
    const before = await rowSnapshot(appId);

    const pass = runAppSync({ appId });
    // Rebind `title` to a different field mid-pull: the payload was projected
    // against the old rules and must not land under the new ones.
    await updateApp(appId, {
      definition: await parsed(
        appWith({
          issue: {
            columns: {
              ...ISSUE_COLUMNS,
              title: { kind: "string", source: { of: "gh", field: "user.login" } },
            },
            sources: { gh: ghSource(script.id) },
          },
        }),
      ),
    });

    const result = await pass;

    expect(result.ok).toBe(false);
    expect(result.passes[0]?.error).toContain("changed while the pull was running");
    expect(await rowSnapshot(appId)).toBe(before);
  });

  test("a mid-pass write failure reports the committed churn instead of zero counts", async () => {
    // Rows are written in chunked transactions: fail the second create of the
    // SECOND chunk after the first chunk committed. The pass counts must say
    // so instead of reporting the zero-count base, and the failing chunk must
    // roll back without leaving partial rows.
    const total = RECONCILE_CHUNK_SIZE + 2;
    const records = Array.from({ length: total }, (_, index) => ghRecord(index + 1));
    const script = await fixtureScript("partial", records);
    const appId = await createSyncApp(issueDefinition(script.id));

    const realCreate = rowStore.createAppRowUnlocked;
    let creates = 0;
    const spy = spyOn(rowStore, "createAppRowUnlocked").mockImplementation((...callArgs) => {
      creates += 1;
      if (creates === RECONCILE_CHUNK_SIZE + 2) throw new Error("kv write failed (injected)");
      return realCreate(...callArgs);
    });
    try {
      const result = await runAppSync({ appId });
      const pass = result.passes[0]!;

      expect(result.ok).toBe(false);
      expect(pass.error).toContain("kv write failed (injected)");
      expect(pass).toMatchObject({ pulled: total, created: RECONCILE_CHUNK_SIZE });
      expect(await rowsOf(appId)).toHaveLength(RECONCILE_CHUNK_SIZE);
      expect(await getAppSyncStatus(appId, "issue", "gh")).toMatchObject({
        ok: false,
        created: RECONCILE_CHUNK_SIZE,
      });
    } finally {
      spy.mockRestore();
    }
  });

  test("single-flight is keyed per source, not per model", async () => {
    await createTaskExtended("pool work", { agentId: OWNER_AGENT_ID });
    const script = await fixtureScript("perSource", []);
    await script.setSource(
      `export default async () => { await new Promise((resolve) => setTimeout(resolve, 400)); return ${JSON.stringify(
        [ghRecord(1)],
      )}; };`,
    );
    const appId = await createSyncApp(
      appWith({
        issue: {
          columns: {
            ...ISSUE_COLUMNS,
            taskKey: { kind: "string" },
            taskStatus: { kind: "string", source: { of: "pool", field: "status" } },
          },
          sources: {
            gh: ghSource(script.id),
            pool: { connector: "swarm-tasks", joinKey: "taskKey", config: { limit: 50 } },
          },
        },
      }),
    );

    const slow = runAppSync({ appId, source: "gh" });
    // Different source on the same model: this must run, not short-circuit.
    const pool = await runAppSync({ appId, source: "pool" });

    expect(pool.ok).toBe(true);
    expect(pool.passes[0]?.skipped).toBeUndefined();
    expect(pool.passes[0]?.alreadyRunning).toBeUndefined();
    expect(pool.passes[0]?.error).toBeUndefined();
    expect(pool.passes[0]?.created).toBeGreaterThan(0);

    const slowResult = await slow;
    expect(slowResult.ok).toBe(true);
    expect(slowResult.passes[0]).toMatchObject({ source: "gh", created: 1, markedStale: 0 });
    // Each source sweeps only its own rows.
    expect(
      (await rowsOf(appId))
        .filter((row) => row.source === "pool")
        .every((row) => row.stale === false),
    ).toBe(true);
  });
});

spawnDescribe("populated-column rebind guard", () => {
  test("rebinding a populated column to another source is rejected like a fresh binding", async () => {
    const script = await fixtureScript("rebind", [ghRecord(1)]);
    const appId = await createSyncApp(
      appWith({
        issue: {
          columns: { ...ISSUE_COLUMNS, taskKey: { kind: "string" } },
          sources: {
            gh: ghSource(script.id),
            pool: { connector: "swarm-tasks", joinKey: "taskKey", config: { limit: 50 } },
          },
        },
      }),
    );
    await runAppSync({ appId, source: "gh" });
    expect((await rowsOf(appId))[0]?.title).toBe("Issue 1");

    // Move title from gh to pool while a gh-written value exists: the value
    // would be stranded read-only on a row pool never reconciles.
    const rejected = await request<{ issues?: Array<{ path: string; message: string }> }>(
      `/api/apps/${appId}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          definition: {
            models: {
              issue: {
                columns: { title: { kind: "string", source: { of: "pool", field: "prompt" } } },
              },
            },
          },
        }),
      },
    );

    expect(rejected.status).toBe(400);
    expect(
      rejected.body.issues?.some(
        (issue) =>
          issue.path === "models.issue.columns.title.source" &&
          issue.message.includes("binding an existing column"),
      ),
    ).toBe(true);
  });
});

spawnDescribe("pass snapshot consistency", () => {
  test("a later pass pulls the definition current at ITS start, not selection time", async () => {
    const slow = await fixtureScript("race-slow", []);
    await slow.setSource(
      `export default async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return ${JSON.stringify(
        [ghRecord(1)],
      )}; };`,
    );
    const oldScript = await fixtureScript("race-old", [ghRecord(1, { title: "from-old" })]);
    const newScript = await fixtureScript("race-new", [ghRecord(1, { title: "from-new" })]);
    const definitionWith = (secondId: string) =>
      appWith({
        a: { columns: { ...ISSUE_COLUMNS }, sources: { gh: ghSource(slow.id) } },
        b: { columns: { ...ISSUE_COLUMNS }, sources: { gh: ghSource(secondId) } },
      });
    const appId = await createSyncApp(definitionWith(oldScript.id));

    const run = runAppSync({ appId });
    // While pass "a" awaits its slow pull, repoint model b's source. Pass "b"
    // must pull the CURRENT script — pulling the selection-time one while
    // fingerprinting the fresh resolve would commit drifted data silently.
    await updateApp(appId, { definition: await parsed(definitionWith(newScript.id)) });
    const result = await run;

    // Passes overlap, so pass "b" may snapshot the pre-edit definition. Either
    // outcome is safe; the invariant is that drifted data never commits.
    const bRows = await rowsOf(appId, "b");
    expect(bRows.map((row) => row.title)).not.toContain("from-old");
    if (result.ok) expect(bRows[0]?.title).toBe("from-new");
    else expect(result.passes[1]?.error).toBeDefined();
  });
});

spawnDescribe("secret hygiene and sync status", () => {
  test("a pulled field carrying a known secret is redacted before it lands in a row", async () => {
    const secret = "example-fixture-secret-value-0123456789";
    process.env.APPS_SYNC_FIXTURE_TOKEN = secret;
    refreshSecretScrubberCache();
    try {
      const script = await fixtureScript("secret-field", [
        ghRecord(1, { title: `deploy key ${secret}` }),
      ]);
      const appId = await createSyncApp(issueDefinition(script.id));

      const pass = (await runAppSync({ appId })).passes[0]!;

      expect(pass.error).toBeUndefined();
      const rows = await rowsOf(appId);
      expect(rows[0]?.title).toBe("deploy key [REDACTED:APPS_SYNC_FIXTURE_TOKEN]");
      expect(JSON.stringify(rows)).not.toContain(secret);
    } finally {
      delete process.env.APPS_SYNC_FIXTURE_TOKEN;
      refreshSecretScrubberCache();
    }
  });

  test("a secret straddling the prompt cap is scrubbed before truncation", async () => {
    const secret = "example-fixture-secret-value-0123456789";
    process.env.APPS_SYNC_FIXTURE_TOKEN = secret;
    refreshSecretScrubberCache();
    try {
      // 990 filler chars put the secret across the 1000-char cap: truncating
      // first would strand an unrecognizable 10-char prefix in the row.
      await getDbClient().run("DELETE FROM agent_tasks");
      await createTaskExtended("x".repeat(990) + secret, { agentId: OWNER_AGENT_ID });
      const appId = await createSyncApp(
        appWith({
          task: {
            columns: {
              taskKey: { kind: "string" },
              prompt: { kind: "string", source: { of: "pool", field: "prompt" } },
            },
            sources: { pool: { connector: "swarm-tasks", joinKey: "taskKey", config: {} } },
          },
        }),
      );

      await runAppSync({ appId });

      const prompt = String((await rowsOf(appId, "task", "taskKey"))[0]?.prompt);
      expect(prompt).toHaveLength(1000);
      expect(prompt).toContain("[REDACTED");
      expect(prompt).not.toContain(secret.slice(0, 12));
    } finally {
      delete process.env.APPS_SYNC_FIXTURE_TOKEN;
      refreshSecretScrubberCache();
    }
  });

  test("a secret straddling the stderr cap is scrubbed before truncation", async () => {
    const secret = "example-fixture-secret-value-0123456789";
    process.env.APPS_SYNC_FIXTURE_TOKEN = secret;
    refreshSecretScrubberCache();
    try {
      // 480 filler chars put the secret across the 500-char stderr cap.
      const script = await fixtureScript("stderr-straddle", []);
      await script.setSource(
        `export default async () => { console.error("${"x".repeat(480)}" + ${JSON.stringify(secret)}); process.exit(2); };`,
      );
      const appId = await createSyncApp(issueDefinition(script.id));

      const result = await runAppSync({ appId });

      expect(result.ok).toBe(false);
      const error = result.passes[0]?.error ?? "";
      expect(error).toContain("[REDACTED");
      expect(error).not.toContain(secret.slice(0, 12));
    } finally {
      delete process.env.APPS_SYNC_FIXTURE_TOKEN;
      refreshSecretScrubberCache();
    }
  });
});

const mutableLegacyPolicy = LEGACY_POLICY as unknown as Record<"app.use", LegacyRule>;

describe("HTTP POST /api/apps/{id}/sync", () => {
  test("403s and never pulls when app.use is denied", async () => {
    const script = await fixtureScript("http-sync-denied", [ghRecord(1)]);
    const appId = await createSyncApp(issueDefinition(script.id));
    const original = mutableLegacyPolicy["app.use"];
    mutableLegacyPolicy["app.use"] = { ...original, evaluate: () => false };
    try {
      const response = await request<{ error: string }>(`/api/apps/${appId}/sync`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(403);
    } finally {
      mutableLegacyPolicy["app.use"] = original;
    }
    expect(await rowsOf(appId)).toHaveLength(0);
  });
});

describe("sync action kind", () => {
  skip("answers the script-action shape with no taskId key", async () => {
    const script = await fixtureScript("action-sync", [ghRecord(1)]);
    const definition = issueDefinition(script.id);
    (definition as { actions?: unknown }).actions = { refresh: { kind: "sync" } };
    const appId = await createSyncApp(definition);

    const response = await request<{
      ok: boolean;
      result: { passes: SyncPassResult[] };
      durationMs: number;
      taskId?: string;
      error?: string;
    }>(`/api/apps/${appId}/actions/refresh`, {
      method: "POST",
      body: JSON.stringify({ input: {} }),
    });

    expect(response.status).toBe(200);
    // The zero-UI-change contract: app-surface.tsx branches on taskId FIRST.
    expect(Object.hasOwn(response.body, "taskId")).toBe(false);
    expect(response.body.ok).toBe(true);
    expect(response.body.error).toBeUndefined();
    expect(response.body.result.passes).toHaveLength(1);
    expect(response.body.result.passes[0]).toMatchObject({
      model: "issue",
      source: "gh",
      created: 1,
    });
    expect(typeof response.body.durationMs).toBe("number");
    expect(await rowsOf(appId)).toHaveLength(1);
  });
});

spawnDescribe("app-sync MCP tool", () => {});

describe("script delete guard", () => {
  /** A model whose only source binding is the join key — patchable to sourceless. */
  function guardDefinition(scriptId: string): Definition {
    return appWith({
      issue: {
        columns: { issueKey: { kind: "string" }, note: { kind: "string" } },
        sources: { gh: { connector: "script", scriptId, joinKey: "issueKey" } },
      },
    });
  }

  async function deleteScriptByName(name: string) {
    return request<{
      deleted?: boolean;
      error?: string;
      issues?: Array<{ path: string; message: string }>;
    }>(`/api/scripts/${name}?scope=global`, { method: "DELETE", agentId: LEAD_AGENT_ID });
  }

  test("409s naming the app and the source path", async () => {
    const name = scriptName("guard-source");
    const scriptId = await saveScript({ name, source: "export default async () => ([]);" });
    const appId = await createSyncApp(guardDefinition(scriptId), "Guarded app");

    const blocked = await deleteScriptByName(name);

    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe("script is referenced by an app definition");
    expect(blocked.body.issues).toEqual([
      {
        path: `apps.${appId}`,
        message: `app "Guarded app" (${appId}) uses this script at models.issue.sources.gh`,
      },
    ]);
    expect(await getApp(appId)).not.toBeNull();
  });

  test("409s when only a script action references it", async () => {
    const name = scriptName("guard-action");
    const scriptId = await saveScript({ name, source: "export default async () => ({});" });
    const definition = appWith({ issue: { columns: { note: { kind: "string" } } } });
    (definition as { actions?: unknown }).actions = { run: { kind: "script", scriptId } };
    const appId = await createSyncApp(definition, "Action app");

    const blocked = await deleteScriptByName(name);

    expect(blocked.status).toBe(409);
    expect(blocked.body.issues).toEqual([
      {
        path: `apps.${appId}`,
        message: `app "Action app" (${appId}) uses this script at actions.run`,
      },
    ]);
  });

  test("succeeds once the source is removed via PATCH", async () => {
    const name = scriptName("guard-removable");
    const scriptId = await saveScript({ name, source: "export default async () => ([]);" });
    const appId = await createSyncApp(guardDefinition(scriptId), "Removable app");

    expect((await deleteScriptByName(name)).status).toBe(409);

    const patched = await request<{ app: { definition: { models: Record<string, ModelDef> } } }>(
      `/api/apps/${appId}`,
      {
        method: "PATCH",
        body: JSON.stringify({ definition: { models: { issue: { sources: { gh: null } } } } }),
      },
    );
    expect(patched.status).toBe(200);
    // Deleting the last entry leaves an empty map, not an absent key.
    expect(patched.body.app.definition.models.issue?.sources ?? {}).toEqual({});

    const deleted = await deleteScriptByName(name);
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
  });

  test("still deletes an unreferenced script", async () => {
    const name = scriptName("guard-free");
    await saveScript({ name, source: "export default async () => ([]);" });

    const deleted = await deleteScriptByName(name);

    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
  });
});

// ── Catalog seed scripts (Phase 6) ──────────────────────────────────────────

function catalogSource(name: string): string {
  const entry = SEED_SCRIPTS.find((script) => script.name === name);
  if (!entry) throw new Error(`catalog script "${name}" is not registered in SEED_SCRIPTS`);
  return entry.source;
}

/** A GitHub issues-endpoint entry, in the API's own snake_case wire shape. */
function ghApiIssue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    id: 1000 + number,
    title: `Issue ${number}`,
    state: "open",
    body: `body ${number}`,
    user: { login: "ada" },
    labels: [{ name: "bug" }, { name: "p1" }],
    comments: 3,
    html_url: `https://github.com/owner/name/issues/${number}`,
    created_at: "2026-01-02T03:04:05Z",
    updated_at: "2026-01-03T03:04:05Z",
    ...overrides,
  };
}

/** The same endpoint interleaves pull requests; only PR entries carry `pull_request`. */
function ghApiPull(number: number) {
  return { ...ghApiIssue(number), pull_request: { url: `https://api.github.com/pulls/${number}` } };
}

describe("github-issues-pull", () => {
  // The script reaches GitHub through ctx.stdlib.fetchJson, which bottoms out in
  // globalThis.fetch. Stub that (never mock.module — it leaks process-wide) and
  // hand the script the real stdlib so the fetch layer under test is the real one.
  const stdlibCtx = { stdlib: { fetchJson: runtimeFetchJson } };
  let originalFetch: typeof globalThis.fetch;
  let lastRequest: { url: string; headers: Headers } | undefined;

  function stubGithub(body: unknown, status = 200) {
    globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
      lastRequest = { url: String(input), headers: new Headers(init?.headers ?? {}) };
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    lastRequest = undefined;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("filters out pull requests and projects flat camelCase fields", async () => {
    stubGithub([ghApiIssue(1), ghApiPull(2), ghApiIssue(3)]);

    const result = (await githubIssuesPull({ repo: "owner/name" }, stdlibCtx)) as {
      records: Array<{ key: string; fields: Record<string, unknown> }>;
      complete: boolean;
    };

    expect(result.records.map((record) => record.key)).toEqual(["1", "3"]);
    expect(result.records[0]).toEqual({
      key: "1",
      fields: {
        number: 1,
        id: 1001,
        title: "Issue 1",
        state: "open",
        body: "body 1",
        userLogin: "ada",
        labelsCsv: "bug,p1",
        comments: 3,
        htmlUrl: "https://github.com/owner/name/issues/1",
        createdAt: "2026-01-02T03:04:05Z",
        updatedAt: "2026-01-03T03:04:05Z",
      },
    });
    expect(result.complete).toBe(true);
    expect(lastRequest?.url).toBe(
      "https://api.github.com/repos/owner/name/issues?state=open&per_page=100",
    );
    expect(lastRequest?.headers.get("accept")).toBe("application/vnd.github+json");
    expect(lastRequest?.headers.get("user-agent")).toBe("agent-swarm-apps-sync");
    // The script hands the egress layer a placeholder, never secret material.
    expect(lastRequest?.headers.get("authorization")).toBe("Bearer [REDACTED:GITHUB_TOKEN]");
  });

  test("a full raw page reports an incomplete window even after PRs are filtered out", async () => {
    stubGithub([ghApiIssue(1), ghApiPull(2)]);

    const result = (await githubIssuesPull({ repo: "owner/name", limit: 2 }, stdlibCtx)) as {
      records: unknown[];
      complete: boolean;
    };

    // Two raw entries filled the page even though only one survived filtering.
    expect(result.records).toHaveLength(1);
    expect(result.complete).toBe(false);
  });

  test("returns the full body untruncated for the engine to scrub whole", async () => {
    stubGithub([ghApiIssue(1, { body: "x".repeat(5000) })]);

    const result = (await githubIssuesPull({ repo: "owner/name" }, stdlibCtx)) as {
      records: Array<{ fields: { body: string } }>;
    };

    // Truncating in the script would run BEFORE the engine's scrub and could
    // split a secret across the cut; the complete value must travel back.
    expect(result.records[0]?.fields.body).toHaveLength(5000);
  });
});

describe("apps-sync catalog registration", () => {
  for (const name of ["github-issues-pull", "app-sync-run"]) {
    test(`${name} is registered and typechecks against the live SDK`, async () => {
      const entry = SEED_SCRIPTS.find((script) => script.name === name);
      expect(entry).toBeDefined();
      expect(entry?.description.length).toBeGreaterThan(0);
      expect(entry?.intent.length).toBeGreaterThan(0);

      expect(validateScriptImports(entry?.source ?? "").ok).toBe(true);
      const typecheck = await typecheckScript(entry?.source ?? "");
      expect(typecheck.ok ? [] : typecheck.diagnostics).toEqual([]);
    });
  }

  test("app-sync-run throws when the sync payload reports failure", async () => {
    // The bridge answers HTTP 200 with a structured error payload; returning
    // it would exit 0 and the scheduler would record a successful run.
    const failing = {
      swarm: {
        app_sync: async () => ({
          success: true,
          status: 200,
          data: { success: false, ok: false, error: "pass failed: boom" },
        }),
      },
    };
    await expect(appSyncRun({ appId: "app-1" }, failing)).rejects.toThrow("pass failed: boom");
  });
});

spawnDescribe("a sync source against a dummy GitHub through the real sandbox", () => {
  // The real path end to end: runSavedScriptAsAgent -> sandbox subprocess ->
  // patched fetch -> a Bun.serve fixture on 127.0.0.1. Nothing reaches GitHub.
  //
  // Egress note: the sandbox's network is open, so no allowlist entry is needed
  // to REACH the fixture. The allowlist governs secret SUBSTITUTION only, and
  // that is the point of these tests: GITHUB_TOKEN's binding is allowlisted to
  // api.github.com, so an active binding exists while the fixture host does not
  // match it — the placeholder must therefore leave the sandbox unsubstituted.
  const FIXTURE_TOKEN = "example-ghp_fixture_secret_value_9876543210";

  let fixture: ReturnType<typeof Bun.serve>;
  let origin = "";
  let seen: { path: string; authorization: string | null } | undefined;
  let nextPage: (echo: { authorization: string | null }) => unknown[] = () => [];
  let releaseStall: (() => void) | undefined;

  /** The shipped catalog script, repointed at the fixture. Same logic, no GitHub. */
  function fixtureSource(): string {
    return catalogSource("github-issues-pull").replace("https://api.github.com", origin);
  }

  function fixtureDefinition(scriptId: string, args: Record<string, unknown>): Definition {
    return appWith({
      issue: {
        columns: {
          issueKey: { kind: "string" },
          title: { kind: "string", source: { of: "gh", field: "title" } },
          userLogin: { kind: "string", source: { of: "gh", field: "userLogin" } },
          comments: { kind: "number", source: { of: "gh", field: "comments" } },
        },
        sources: { gh: { connector: "script", scriptId, joinKey: "issueKey", args } },
      },
    });
  }

  beforeAll(() => {
    // Mints the default GITHUB_TOKEN credential binding (allowlisted to
    // api.github.com) for every run-as identity.
    process.env.GITHUB_TOKEN = FIXTURE_TOKEN;
    refreshSecretScrubberCache();
    fixture = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req: Request) => {
        const url = new URL(req.url);
        const authorization = req.headers.get("authorization");
        seen = { path: url.pathname + url.search, authorization };
        if (url.pathname === "/stall") {
          await new Promise<void>((resolve) => {
            releaseStall = resolve;
          });
        }
        return new Response(JSON.stringify(nextPage({ authorization })), {
          headers: {
            "content-type": "application/json",
            // Echo what the fixture actually received back to the caller.
            "x-echo-authorization": authorization ?? "<none>",
          },
        });
      },
    });
    origin = `http://127.0.0.1:${fixture.port}`;
  });

  afterAll(() => {
    releaseStall?.();
    fixture.stop(true);
    delete process.env.GITHUB_TOKEN;
    refreshSecretScrubberCache();
  });

  beforeEach(() => {
    seen = undefined;
    nextPage = () => [];
  });

  test("a successful pull creates rows from the fixture's page", async () => {
    nextPage = () => [ghApiIssue(1), ghApiPull(2), ghApiIssue(3)];
    const scriptId = await saveScript({ name: scriptName("fixture-ok"), source: fixtureSource() });
    const appId = await createSyncApp(
      fixtureDefinition(scriptId, { repo: "owner/name", limit: 100 }),
    );

    const pass = (await runAppSync({ appId })).passes[0]!;

    expect(pass.error).toBeUndefined();
    expect(pass).toMatchObject({ pulled: 2, created: 2 });
    expect(pass.staleSweepSkipped).toBeUndefined();
    expect(seen?.path).toBe("/repos/owner/name/issues?state=open&per_page=100");
    const rows = await rowsOf(appId);
    expect(rows.map((row) => row.issueKey)).toEqual(["1", "3"]);
    expect(rows[0]).toMatchObject({
      issueKey: "1",
      title: "Issue 1",
      userLogin: "ada",
      comments: 3,
      source: "gh",
      stale: false,
    });
  });

  test("the fixture never sees the token — the unresolved placeholder header is dropped", async () => {
    // An ACTIVE binding for this identity — otherwise the assertion is vacuous.
    const bindings = await buildScriptCredentialBindingsWithFailures({ agentId: LEAD_AGENT_ID });
    const github = bindings.egressSecrets.find((secret) => secret.configKey === "GITHUB_TOKEN");
    expect(github?.value).toBe(FIXTURE_TOKEN);
    expect(github?.allowedHosts).toEqual(["api.github.com"]);

    // The fixture echoes the Authorization header it received into the record it
    // serves, so the projected row carries whatever actually left the sandbox.
    nextPage = (echo) => [ghApiIssue(40, { title: echo.authorization })];
    const scriptId = await saveScript({
      name: scriptName("fixture-auth"),
      source: fixtureSource(),
    });
    const appId = await createSyncApp(
      fixtureDefinition(scriptId, { repo: "owner/name", limit: 100 }),
    );

    const result = await runAppSync({ appId });

    // The fixture host is not allowlisted for the binding, so the placeholder
    // header is DROPPED before egress: no auth reaches it — never the token.
    expect(seen?.authorization ?? null).toBeNull();
    expect((await rowsOf(appId))[0]?.title ?? null).toBeNull();
    expect(JSON.stringify(await rowsOf(appId))).not.toContain(FIXTURE_TOKEN);
    expect(JSON.stringify(result)).not.toContain(FIXTURE_TOKEN);
    expect(JSON.stringify(await getAppSyncStatus(appId, "issue", "gh"))).not.toContain(
      FIXTURE_TOKEN,
    );
  });
});
