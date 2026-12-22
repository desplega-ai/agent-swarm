import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import {
  MAX_RUNTIME_GRANTS,
  TASK_CONTENT_READ_OPERATION,
} from "@desplega/extensions/runtime-operations";
import { scanRuntimeOperations } from "@desplega/extensions/runtime-scan";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDbClient,
  getKv,
  initDb,
  upsertKv,
} from "../be/db";
import {
  getExtensionById,
  getExtensionByName,
  getExtensionVersion,
  listExtensionRuns,
} from "../be/extensions/db";
import { upgradeExtensionTaskContentGrants } from "../be/extensions/task-content-grant-upgrade";
import { deleteScript, upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { getStorage } from "../be/storage";
import {
  disableExtension,
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
  uninstallExtension,
} from "../extensions/lifecycle";
import { activeRunBinding, resolveExtensionPrincipal } from "../extensions/principal";
import {
  addRuntimeGrants,
  changeRuntimeGrants,
  replaceRuntimeGrants,
  revokeRuntimeGrants,
} from "../extensions/runtime-grants";
import { handleCore } from "../http/core";
import { handleExtensions } from "../http/extensions";
import { invokeToolInProcess } from "../http/mcp-bridge";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { decide, type PermissionVerb } from "../rbac";
import { registerExtensionActivateVersionTool } from "../tools/extension-activate-version";
import { grantSummary } from "../tools/extension-common";
import { registerExtensionInstallTool } from "../tools/extension-install";
import type { User } from "../types";
import { setRequestAuth } from "../utils/request-auth-context";
import { refreshSecretScrubberCache } from "../utils/secret-scrubber";
import {
  type BundleFixture,
  loadBundleFixture,
  markLegacyInstallation,
  resetFixtureCatalog,
  useFixtureCatalog,
} from "./fixtures/extensions/load";

/**
 * Install is consent: an install, an upgrade or an activation grants the operations that the
 * version's code uses when the caller may grant (`extension.grant`), or when the version is
 * exactly the catalog entry of its name in this image. Any other caller keeps today's
 * behaviour: no grant, an upgrade stays staged, an activation answers 409.
 */

const TEST_DB_PATH = "./test-extensions-install-consent.sqlite";
const API_KEY = "test-extensions-install-consent-key-1234567890";
const ADMIN = "admin-user-1";
const EDITOR = "editor-user-1";
const EDITOR_VERBS: PermissionVerb[] = [
  "extension.write",
  "extension.activate",
  "extension.install.inline",
];

type Caller =
  | { kind: "operator" }
  | { kind: "agent"; agentId: string; sourceTaskId?: string }
  | { kind: "user"; userId: string; verbs?: PermissionVerb[] };

const OPERATOR: Caller = { kind: "operator" };
const admin: Caller = { kind: "user", userId: ADMIN };
const editor: Caller = { kind: "user", userId: EDITOR, verbs: EDITOR_VERBS };

type TestResponse = { status: number; body: Record<string, unknown> };

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await Bun.file(TEST_DB_PATH + suffix)
      .delete()
      .catch(() => {});
  }
}

async function dispatch(caller: Caller, path: string, body?: unknown): Promise<TestResponse> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${API_KEY}`,
    "content-type": "application/json",
  };
  if (caller.kind === "agent") headers["x-agent-id"] = caller.agentId;
  if (caller.kind === "agent" && caller.sourceTaskId) {
    headers["x-source-task-id"] = caller.sourceTaskId;
  }
  const req = Readable.from(
    body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
  ) as IncomingMessage;
  req.method = body === undefined ? "GET" : "POST";
  req.url = path;
  req.headers = headers;
  let status = 200;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;
  const agentId = caller.kind === "agent" ? caller.agentId : undefined;
  if (!(await handleCore(req, res, agentId, API_KEY))) {
    if (caller.kind === "user") {
      setRequestAuth(req, {
        kind: "user",
        userId: caller.userId,
        user: { id: caller.userId } as User,
        grant: caller.verbs
          ? { grantsAll: false, verbs: new Set(caller.verbs) }
          : { grantsAll: true, verbs: new Set() },
      });
    }
    if (
      !(await handleExtensions(req, res, getPathSegments(path), parseQueryParams(path), agentId))
    ) {
      throw new Error(`no route for ${path}`);
    }
  }
  return { status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/** `useFixtureCatalog` under a name that lint does not read as a React hook, for use inside `try`. */
const setCatalog = useFixtureCatalog;

const installInline = (caller: Caller, bundle: BundleFixture) =>
  dispatch(caller, "/api/extensions/install", { manifest: bundle.manifest, files: bundle.files });
const installTemplate = (caller: Caller, template: string) =>
  dispatch(caller, "/api/extensions/install", { template });
const activate = (caller: Caller, id: string, version: number, force?: true) =>
  dispatch(caller, `/api/extensions/${id}/activate-version`, {
    version,
    ...(force ? { force } : {}),
  });

/** A bundle named `name` whose hook calls the given `ctx.swarm` statements. */
async function bundle(name: string, calls: string[] = [], version = "1.0.0") {
  const base = await loadBundleFixture("minimal");
  return {
    manifest: { ...base.manifest, name, version },
    files: {
      "hooks.ts": `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", async (_event, ctx) => {
${calls.map((call) => `    await ${call};`).join("\n")}
    return { action: "continue" };
  });
};

export default extension;
`,
    },
  } satisfies BundleFixture;
}

const DB_QUERY = 'ctx.swarm.db_query({ sql: "SELECT 1" })';
const CONFIG_GET = 'ctx.swarm.config_get({ key: "X" })';
const UNSUPPORTED = 'ctx.swarm.task_cancel({ taskId: "t" })';

async function grantRows(id: string, version: number) {
  const snapshot = await getExtensionVersion(id, version);
  if (!snapshot) return [];
  return await getStorage().repos.extensions.listPermissions(id, version, snapshot.contentHash);
}

async function grantEvents(id: string) {
  return (await listExtensionRuns(id))
    .filter((run) => run.event.startsWith("lifecycle.runtime-grants."))
    .map((run) => ({ event: run.event, agentId: run.agentId, version: run.version }));
}

/** An enabled legacy installation of `v1` with one entry in its `ext:` agent's KV state. */
async function enabledLegacy(v1: BundleFixture, install: () => Promise<TestResponse>) {
  const installed = await install();
  expect(installed.status).toBe(200);
  const id = (installed.body.extension as { id: string }).id;
  await markLegacyInstallation(id);
  const enabled = await enableExtension(id);
  expect(enabled.agentId).toBeString();
  await upsertKv({
    namespace: `task:agent:${enabled.agentId}`,
    key: `ext:${v1.manifest.name}:count`,
    value: 7,
    valueType: "integer",
  });
  return id;
}

async function expectCarriedState(id: string, name: string) {
  expect((await getKv(`extension:${id}`, `ext:${name}:count`))?.value).toBe(7);
}

let leadId: string;

beforeAll(async () => {
  await removeDbFiles();
  initDb(TEST_DB_PATH);
  setScriptEmbeddingProviderForTests({
    name: "test/noop-install-consent",
    dimensions: 1,
    async embed() {
      return null;
    },
    async embedBatch(texts: string[]) {
      return texts.map(() => null);
    },
  });
  process.env.AGENT_SWARM_API_KEY = API_KEY;
  delete process.env.API_KEY;
  refreshSecretScrubberCache();
  leadId = (await createAgent({ name: "consent-lead", isLead: true, status: "idle" })).id;
});

afterAll(async () => {
  resetFixtureCatalog();
  await stopExtensionRuntime();
  setScriptEmbeddingProviderForTests(null);
  closeDb();
  await removeDbFiles();
  delete process.env.EXTENSION_ALLOW_INLINE_INSTALL;
  delete process.env.EXTENSION_ALLOW_LEAD_ACTIVATION;
  delete process.env.RBAC_ENABLED;
});

beforeEach(async () => {
  await stopExtensionRuntime();
  await getDbClient().run("DELETE FROM extensions");
  await useFixtureCatalog(["minimal"]);
  process.env.EXTENSION_ALLOW_INLINE_INSTALL = "true";
  delete process.env.EXTENSION_ALLOW_LEAD_ACTIVATION;
  delete process.env.RBAC_ENABLED;
});

describe("the scan that decides automatic grants reads the syntax, not the text", () => {
  const scan = (source: string) => {
    const { used, unsupported } = scanRuntimeOperations({ "hooks.ts": source });
    return { used, unsupported };
  };
  const none = { used: [], unsupported: [] };

  test("a comment names nothing", () => {
    expect(scan("// await ctx.swarm.db_query({ sql: 'SELECT 1' })")).toEqual(none);
    expect(scan("/* ctx.swarm.slack_post({ channelId: 'C1' }); swarm.task_cancel({}) */")).toEqual(
      none,
    );
  });

  test("a string names nothing", () => {
    expect(
      scan(
        [
          `const a = "ctx.swarm.db_query({ sql: 'x' })";`,
          `const b = \`swarm.slack_post(\${a})\`;`,
          `const c = 'ctx.swarm.task_cancel()';`,
        ].join("\n"),
      ),
    ).toEqual(none);
  });

  test("a method of another receiver names nothing", () => {
    expect(
      scan(
        'foo.db_query({ sql: "x" });\nctx.db_query({ sql: "x" });\nswarmy.config_get({ key: "k" });\nctx.swarmy.slack_post({});',
      ),
    ).toEqual(none);
  });

  test("a call on ctx.swarm or swarm counts, also across lines and through ! and parentheses", () => {
    expect(
      scan(`export default (api, swarm) => {
  api.on("pre.task.create", async (_event, ctx) => {
    await ctx.swarm.db_query({ sql: "SELECT 1" });
    await swarm
      .task_list({ limit: 1 });
    await (ctx.swarm)!.config_get({ key: "X" });
    await ctx?.swarm?.task_cancel({ taskId: "t" });
  });
};`),
    ).toEqual({ used: ["db-query", "get-config", "get-tasks"], unsupported: ["cancel-task"] });
  });

  test("a shared KV namespace counts only as the namespace argument of a KV call", () => {
    expect(
      scan(`const NS = "ext:by-const";
const namespace = "ext:shorthand";
await ctx.swarm.kv_get({ namespace: "ext:literal", key: "k" });
await swarm.kv_set({ namespace: NS, key: "k", value: 1 });
await ctx.swarm.kv_incr({ namespace, key: "k" });`),
    ).toEqual({
      used: ["kv-namespace:ext:by-const", "kv-namespace:ext:literal", "kv-namespace:ext:shorthand"],
      unsupported: [],
    });
    // No KV call, a literal outside the namespace argument, or a KV call on another receiver.
    expect(
      scan(`const NS = "ext:unused";
await ctx.swarm.db_query({ sql: NS });
await ctx.swarm.kv_get({ namespace: \`ext:\${NS}\`, key: "ext:in-key" });
await foo.kv_set({ namespace: "ext:other-receiver", key: "k", value: 1 });
// await ctx.swarm.kv_get({ namespace: "ext:commented", key: "k" });`),
    ).toEqual({ used: ["db-query"], unsupported: [] });
  });

  test("memory calls map own operations and swarm search scope separately, and memory_rate stays unsupported", () => {
    expect(
      scan(`await ctx.swarm.memory_search({ query: "own" });
await ctx.swarm.memory_get({ id: "m1" });
await ctx.swarm.memory_store({ content: "c", name: "n" });
await ctx.swarm.memory_edit({ memoryId: "m1", content: "c2", intent: "i" });
await ctx.swarm.memory_delete({ id: "m1" });
await ctx.swarm.memory_rate({ id: "m1", useful: true });`),
    ).toEqual({
      used: ["memory-delete", "memory-edit", "memory-get", "memory-search", "memory-store"],
      unsupported: ["memory_rate"],
    });
    expect(scan(`await ctx.swarm.memory_search({ query: "q", scope: "swarm" });`)).toEqual({
      used: ["memory-read-swarm"],
      unsupported: [],
    });
    expect(
      scan(`const scope = "all";\nawait ctx.swarm.memory_search({ query: "q", scope });`),
    ).toEqual({
      used: ["memory-read-swarm", "memory-search"],
      unsupported: [],
    });
  });

  test("chat and human input calls map grantable tools to used and closed tools to unsupported", () => {
    expect(
      scan(`await ctx.swarm.slack_post({ channelId: "C1", message: "hi" });
await ctx.swarm.slack_startThread({ channelId: "C1", message: "root" });
await ctx.swarm.slack_update({ channelId: "C1", messageTs: "1.1", message: "edit" });
await ctx.swarm.chat_post({ adapter: "telegram", channelId: "telegram:-1001", text: "hi" });
await ctx.swarm.request_humanInput({ title: "Approve", questions: [] });
await ctx.swarm.approval_cancel({ requestId: "r1" });
await ctx.swarm.slack_read({ channelId: "C1" });
await ctx.swarm.slack_reply({ taskId: "t1", message: "x" });
await ctx.swarm.slack_uploadFile({ channelId: "C1", content: "YQ==", filename: "a.txt" });
await ctx.swarm.slack_downloadFile({ fileId: "F1" });
await ctx.swarm.slack_listChannels({});
await ctx.swarm.slack_leaveThread({ channelId: "C1", threadTs: "1.1" });
await ctx.swarm.slack_createChannel({ name: "bad" });
await ctx.swarm.chat_openDm({ adapter: "telegram", userId: "1" });
await ctx.swarm.chat_reply({ text: "x" });
await ctx.swarm.chat_readThread({ threadId: "telegram:-1001" });
await ctx.swarm.chat_registerChannel({ adapter: "telegram", channelId: "telegram:-1001" });
await ctx.swarm.chat_unregisterChannel({ adapter: "telegram", channelId: "telegram:-1001" });
await ctx.swarm.message_post({ content: "x" });
await ctx.swarm.message_read({});`),
    ).toEqual({
      used: [
        "cancel-approval-request",
        "chat-post",
        "request-human-input",
        "slack-post",
        "slack-start-thread",
        "slack-update",
      ],
      unsupported: [
        "chat-open-dm",
        "chat-read-thread",
        "chat-reply",
        "post-message",
        "read-messages",
        "register-chat-channel",
        "slack-create-channel",
        "slack-download-file",
        "slack-leave-thread",
        "slack-list-channels",
        "slack-read",
        "slack-reply",
        "slack-upload-file",
        "unregister-chat-channel",
      ],
    });
  });

  test("a namespace identifier means the const that the KV call sees, not one of another scope", () => {
    // A const of the same name in an unrelated function grants nothing.
    expect(
      scan(`function label() { const NS = "ext:other"; return NS; }
const NS = "ext:mine";
await ctx.swarm.kv_get({ namespace: NS, key: "x" });`),
    ).toEqual({ used: ["kv-namespace:ext:mine"], unsupported: [] });
    // The nearest declaration wins, and each call resolves in its own scope.
    expect(
      scan(`const NS = "ext:outer";
async function inner() {
  const NS = "ext:inner";
  await ctx.swarm.kv_get({ namespace: NS, key: "x" });
}
if (true) { const NS = "ext:block"; }
await ctx.swarm.kv_set({ namespace: NS, key: "x", value: 1 });`),
    ).toEqual({ used: ["kv-namespace:ext:inner", "kv-namespace:ext:outer"], unsupported: [] });
    // A parameter, a let, a destructured name or a function of that name hides the outer const.
    expect(
      scan(`const NS = "ext:hidden";
const namespace = "ext:hidden-too";
async function byParameter(NS: string) { await ctx.swarm.kv_get({ namespace: NS, key: "x" }); }
async function byLet() { let NS = "ext:let"; await ctx.swarm.kv_get({ namespace: NS, key: "x" }); }
async function byPattern({ namespace }: { namespace: string }) {
  await ctx.swarm.kv_get({ namespace, key: "x" });
}
async function byFunction() { function NS() {} await ctx.swarm.kv_get({ namespace: NS, key: "x" }); }`),
    ).toEqual(none);
  });

  test("a var in a block binds its whole function or module, so it hides an outer const", () => {
    // The review case: the call reads the hook's var, so ext:other gets no grant.
    expect(
      scan(`const NS = "ext:other" as const;
export default (api) => {
  api.on("pre.task.create", async (_event, ctx) => {
    if (true) { var NS = "ext:mine"; }
    await ctx.swarm.kv_get({ 'namespace': NS, key: 'x' });
  });
};`),
    ).toEqual(none);
    // At module level too. A var inside another function or a class static block hides nothing here.
    expect(
      scan(
        `const NS = "ext:other";\nif (true) { var NS = "ext:mine"; }\nawait ctx.swarm.kv_get({ namespace: NS, key: "x" });`,
      ),
    ).toEqual(none);
    expect(
      scan(`function f() { if (true) { var NS = "ext:inner"; } }
const NS = "ext:mine";
await ctx.swarm.kv_get({ namespace: NS, key: "x" });`),
    ).toEqual({ used: ["kv-namespace:ext:mine"], unsupported: [] });
    expect(
      scan(`const NS = 'ext:mine'; class A { static { var NS = 1; } }
ctx.swarm.kv_get({ namespace: NS, key: 'x' });`),
    ).toEqual({ used: ["kv-namespace:ext:mine"], unsupported: [] });
  });

  test("a quoted property name, a type assertion or parentheses do not hide a namespace", () => {
    expect(
      scan(`const A = "ext:as-const" as const;
const B = ("ext:satisfies" satisfies string);
await ctx.swarm.kv_get({ "namespace": "ext:quoted", key: "x" });
await ctx.swarm.kv_get({ namespace: A, key: "x" });
await ctx.swarm.kv_get({ namespace: (B), key: "x" });
await ctx.swarm.kv_get({ namespace: "ext:cast" as string, key: "x" });
export async function run(ctx: any) {
  await (ctx.swarm as any).kv_get(({ 'namespace': <string>"ext:angle", key: "x" }) as any);
}`),
    ).toEqual({
      used: [
        "kv-namespace:ext:angle",
        "kv-namespace:ext:as-const",
        "kv-namespace:ext:cast",
        "kv-namespace:ext:quoted",
        "kv-namespace:ext:satisfies",
      ],
      unsupported: [],
    });
  });

  test("an admin install of a hook that only mentions a call in a comment grants nothing", async () => {
    const commented = await bundle("consent-comment");
    commented.files["hooks.ts"] += "\n// await ctx.swarm.db_query({ sql: 'SELECT 1' })\n";
    const installed = await installInline(admin, commented);
    expect(installed.status).toBe(200);
    expect(installed.body).toMatchObject({ autoGranted: [], runtimeOperations: { used: [] } });
    expect(await grantRows((installed.body.extension as { id: string }).id, 1)).toEqual([]);
  });
});

describe("install is consent: a caller who may grant", () => {
  test("an admin upgrades an enabled legacy install: it activates as the extension with its grant", async () => {
    const v1 = await bundle("consent-legacy");
    const id = await enabledLegacy(v1, () => installInline(OPERATOR, v1));
    const upgraded = await installInline(
      admin,
      await bundle("consent-legacy", [DB_QUERY], "1.1.0"),
    );
    expect(upgraded.status).toBe(200);
    expect(upgraded.body.autoGranted).toEqual(["db-query"]);
    expect(upgraded.body.extension).toMatchObject({
      version: 2,
      activeVersion: 2,
      enabled: true,
      identityMode: "principal",
    });
    expect(await grantRows(id, 2)).toEqual([
      expect.objectContaining({ operation: "db-query", created_by: ADMIN }),
    ]);
    await expectCarriedState(id, "consent-legacy");
    expect(await grantEvents(id)).toEqual([
      { event: "lifecycle.runtime-grants.consented", agentId: null, version: 2 },
    ]);
  });

  test("the operator key with RBAC off does the same", async () => {
    process.env.RBAC_ENABLED = "false";
    const v1 = await bundle("consent-rbac-off");
    const id = await enabledLegacy(v1, () => installInline(OPERATOR, v1));
    const upgraded = await installInline(
      OPERATOR,
      await bundle("consent-rbac-off", [DB_QUERY], "1.1.0"),
    );
    expect(upgraded.status).toBe(200);
    expect(upgraded.body.autoGranted).toEqual(["db-query"]);
    expect(upgraded.body.extension).toMatchObject({
      activeVersion: 2,
      identityMode: "principal",
    });
    expect(await grantRows(id, 2)).toEqual([
      expect.objectContaining({ operation: "db-query", created_by: null }),
    ]);
    await expectCarriedState(id, "consent-rbac-off");
  });

  test("a user without extension.grant, or the operator key with RBAC on, stays staged with no grant", async () => {
    for (const caller of [editor, OPERATOR]) {
      await getDbClient().run("DELETE FROM extensions");
      const v1 = await bundle("consent-editor");
      const id = await enabledLegacy(v1, () => installInline(OPERATOR, v1));
      const upgraded = await installInline(
        caller,
        await bundle("consent-editor", [DB_QUERY], "1.1.0"),
      );
      expect(upgraded.status).toBe(200);
      expect(upgraded.body.autoGranted).toEqual([]);
      expect(upgraded.body.extension).toMatchObject({
        version: 2,
        activeVersion: 1,
        identityMode: "legacy",
      });
      expect(await grantRows(id, 2)).toEqual([]);
      expect(await grantEvents(id)).toEqual([]);
    }
  });

  test("a new install by an admin is granted while disabled, and the grant applies once enabled", async () => {
    const installed = await installInline(admin, await bundle("consent-new", [DB_QUERY]));
    expect(installed.status).toBe(200);
    expect(installed.body.autoGranted).toEqual(["db-query"]);
    const id = (installed.body.extension as { id: string }).id;
    expect(installed.body.extension).toMatchObject({ enabled: false, activeVersion: 1 });
    expect(await grantRows(id, 1)).toEqual([
      expect.objectContaining({ operation: "db-query", created_by: ADMIN }),
    ]);
    const enabled = await enableExtension(id);
    const binding = await activeRunBinding(enabled);
    const principal = await resolveExtensionPrincipal(binding!);
    const runtime = (operation: string) =>
      decide({
        principal: principal!,
        verb: "extension.runtime",
        resource: { kind: "extension-operation", operation },
        source: "mcp",
      }).allow;
    expect(runtime("db-query")).toBe(true);
    expect(runtime("get-tasks")).toBe(false);
  });

  test("code with an unsupported operation stays staged, even for an admin", async () => {
    const v1 = await bundle("consent-unsupported");
    const id = await enabledLegacy(v1, () => installInline(OPERATOR, v1));
    const upgraded = await installInline(
      admin,
      await bundle("consent-unsupported", [DB_QUERY, UNSUPPORTED], "1.1.0"),
    );
    expect(upgraded.status).toBe(200);
    expect(upgraded.body.extension).toMatchObject({ version: 2, activeVersion: 1 });
    // The supported operation is prepared for the staged version, the unsupported one never.
    expect(upgraded.body.autoGranted).toEqual(["db-query"]);
    expect(upgraded.body.runtimeOperations).toMatchObject({ unsupported: ["cancel-task"] });
    const refused = await activate(admin, id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: "runtime_grants_missing",
      operations: ["cancel-task"],
    });
  });

  test("activate-version: an admin grants and activates, a user without extension.grant gets 409", async () => {
    const v1 = await bundle("consent-activate");
    const installed = await installInline(OPERATOR, v1);
    const id = (installed.body.extension as { id: string }).id;
    await enableExtension(id);
    const staged = await installInline(
      editor,
      await bundle("consent-activate", [DB_QUERY, CONFIG_GET], "1.1.0"),
    );
    expect(staged.body.extension).toMatchObject({ version: 2, activeVersion: 1 });
    const refused = await activate(editor, id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: "runtime_grants_missing",
      operations: ["db-query", "get-config"],
    });
    expect(await grantRows(id, 2)).toEqual([]);
    const activated = await activate(admin, id, 2);
    expect(activated.status).toBe(200);
    expect(activated.body.autoGranted).toEqual(["db-query", "get-config"]);
    expect(activated.body.extension).toMatchObject({ activeVersion: 2, enabled: true });
    expect((await grantRows(id, 2)).map((row) => [row.operation, row.created_by])).toEqual([
      ["db-query", ADMIN],
      ["get-config", ADMIN],
    ]);
    // Activating it again grants nothing new.
    expect((await activate(admin, id, 2)).body.autoGranted).toEqual([]);
  });

  test("a re-install keeps an admin's manual grant and adds only what is missing", async () => {
    const code = await bundle("consent-dedupe", [DB_QUERY]);
    const installed = await installInline(OPERATOR, code);
    const id = (installed.body.extension as { id: string }).id;
    expect(installed.body.autoGranted).toEqual([]);
    const snapshot = await getExtensionVersion(id, 1);
    // An admin's manual grant (the code behind PUT /runtime-grants), of an operation the code
    // does not use.
    await replaceRuntimeGrants({
      extensionId: id,
      version: 1,
      contentHash: snapshot!.contentHash,
      operations: ["get-tasks"],
      actor: "manual-admin",
    });
    const [manual] = await grantRows(id, 1);
    expect(manual).toMatchObject({ operation: "get-tasks", created_by: "manual-admin" });
    await Bun.sleep(5);
    const again = await installInline(admin, code);
    expect(again.body).toMatchObject({ contentDeduped: true, autoGranted: ["db-query"] });
    const rows = await grantRows(id, 1);
    expect(rows.map((row) => row.operation)).toEqual(["db-query", "get-tasks"]);
    // The manual row is untouched: who set it, and when.
    expect(rows.find((row) => row.operation === "get-tasks")).toEqual(manual!);
    expect(rows.find((row) => row.operation === "db-query")?.created_by).toBe(ADMIN);
    const third = await installInline(admin, code);
    expect(third.body.autoGranted).toEqual([]);
    expect(await grantRows(id, 1)).toEqual(rows);
  });

  test("reinstalling older content after a staged version makes a new version with its own grants", async () => {
    const v1 = await bundle("consent-replan", [DB_QUERY]);
    const installed = await installInline(admin, v1);
    expect(installed.body.autoGranted).toEqual(["db-query"]);
    const id = (installed.body.extension as { id: string }).id;
    await enableExtension(id);
    const staged = await installInline(
      editor,
      await bundle("consent-replan", [DB_QUERY, CONFIG_GET], "1.1.0"),
    );
    expect(staged.body.extension).toMatchObject({ version: 2, activeVersion: 1 });
    // Version 1's content again: other content than the newest version, so a new version 3.
    const again = await installInline(admin, v1);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      contentDeduped: false,
      autoGranted: ["db-query"],
      extension: { version: 3, activeVersion: 3, enabled: true },
      runtimeOperations: { version: 3, granted: ["db-query"], ungranted: [] },
    });
    expect((await grantRows(id, 3)).map((row) => [row.operation, row.created_by])).toEqual([
      ["db-query", ADMIN],
    ]);
  });

  test("force: true activates without a grant and grants nothing", async () => {
    const installed = await installInline(OPERATOR, await bundle("consent-force"));
    const id = (installed.body.extension as { id: string }).id;
    await installInline(editor, await bundle("consent-force", [DB_QUERY], "1.1.0"));
    const forced = await dispatch(admin, `/api/extensions/${id}/activate-version`, {
      version: 2,
      force: true,
    });
    expect(forced.status).toBe(200);
    expect(forced.body).toMatchObject({ autoGranted: [], extension: { activeVersion: 2 } });
    expect(await grantRows(id, 2)).toEqual([]);
    expect(await grantEvents(id)).toEqual([]);
  });

  test("over the grant limit nothing is granted automatically: the upgrade stays staged and says why", async () => {
    const v1 = await bundle("consent-limit");
    const id = await enabledLegacy(v1, () => installInline(OPERATOR, v1));
    const namespaces = Array.from(
      { length: MAX_RUNTIME_GRANTS + 1 },
      (_, i) => `ctx.swarm.kv_get({ namespace: "ext:limit-${i}", key: "k" })`,
    );
    const upgraded = await installInline(admin, await bundle("consent-limit", namespaces, "1.1.0"));
    expect(upgraded.status).toBe(200);
    expect(upgraded.body).toMatchObject({
      autoGranted: [],
      extension: { version: 2, activeVersion: 1 },
    });
    expect(String(upgraded.body.autoGrantSkipped)).toContain(
      `more than the limit of ${MAX_RUNTIME_GRANTS}`,
    );
    expect(await grantRows(id, 2)).toEqual([]);
    const refused = await activate(admin, id, 2);
    expect(refused.status).toBe(409);
    expect(String(refused.body.message)).toContain("more than the limit");
  });

  test("a grant change between the plan and the write cannot push a version past the limit", async () => {
    const installed = await installInline(editor, await bundle("consent-race", [DB_QUERY]));
    const id = (installed.body.extension as { id: string }).id;
    const extension = (await getExtensionById(id))!;
    const { contentHash } = (await getExtensionVersion(id, 1))!;
    // An admin PUT lands after the plan read no grants, and fills the limit.
    const operations = Array.from(
      { length: MAX_RUNTIME_GRANTS },
      (_, i) => `kv-namespace:ext:race-${i}`,
    );
    await replaceRuntimeGrants({
      extensionId: id,
      version: 1,
      contentHash,
      operations,
      actor: ADMIN,
    });
    // The planned write then refuses under the row lock, and its transaction rolls back.
    const write = getStorage().transaction(() =>
      addRuntimeGrants({
        extension,
        version: 1,
        contentHash,
        operations: ["db-query"],
        grant: { consent: "admin", actor: ADMIN },
      }),
    );
    await expect(write).rejects.toMatchObject({ status: 409 });
    expect((await grantRows(id, 1)).map((row) => row.operation)).toEqual([...operations].sort());
  });

  test("a failed grant write rolls back the install and the activation", async () => {
    const repo = getStorage().repos.extensions;
    const original = repo.addPermissions.bind(repo);
    const failing = async () => {
      throw new Error("grant write failed");
    };
    try {
      repo.addPermissions = failing;
      await expect(
        installInline(admin, await bundle("consent-rollback", [DB_QUERY])),
      ).rejects.toThrow("grant write failed");
      expect(await getExtensionByName("consent-rollback")).toBeNull();

      repo.addPermissions = original;
      const v1 = await bundle("consent-rollback");
      const installed = await installInline(OPERATOR, v1);
      const id = (installed.body.extension as { id: string }).id;
      await enableExtension(id);
      repo.addPermissions = failing;
      await expect(
        installInline(admin, await bundle("consent-rollback", [DB_QUERY], "1.1.0")),
      ).rejects.toThrow("grant write failed");
      expect(await getExtensionById(id)).toMatchObject({ version: 1, activeVersion: 1 });

      repo.addPermissions = original;
      await installInline(editor, await bundle("consent-rollback", [DB_QUERY], "1.1.0"));
      repo.addPermissions = failing;
      const failed = await activate(admin, id, 2);
      expect(failed.status).toBe(500);
      expect(await getExtensionById(id)).toMatchObject({
        version: 2,
        activeVersion: 1,
        enabled: true,
      });
      expect(await grantRows(id, 2)).toEqual([]);
    } finally {
      repo.addPermissions = original;
    }
  });
});

describe("catalog content is trusted", () => {
  test("a worker's catalog install is granted, and a Lead's task requester is not the grantor", async () => {
    const workerId = (await createAgent({ name: "consent-worker", isLead: false, status: "idle" }))
      .id;
    await useFixtureCatalog({ "catalog-worker": await bundle("catalog-worker", [DB_QUERY]) });
    const byWorker = await installTemplate({ kind: "agent", agentId: workerId }, "catalog-worker");
    expect(byWorker.status).toBe(200);
    expect(byWorker.body).toMatchObject({
      autoGranted: ["db-query"],
      extension: { createdByAgentId: workerId, enabled: false },
    });

    const requester = await createUser({ name: "Consent requester", email: "req@example.com" });
    const task = await createTaskExtended("install the gate", {
      agentId: leadId,
      requestedByUserId: requester.id,
    });
    await useFixtureCatalog({ "catalog-requester": await bundle("catalog-requester", [DB_QUERY]) });
    const byLead = await installTemplate(
      { kind: "agent", agentId: leadId, sourceTaskId: task.id },
      "catalog-requester",
    );
    const id = (byLead.body.extension as { id: string }).id;
    // The requester is the audit user of the install, but it never consents.
    expect(await grantRows(id, 1)).toEqual([
      expect.objectContaining({ operation: "db-query", created_by: null }),
    ]);
  });

  test("a catalog reinstall after a rollback keeps the rolled-back version active", async () => {
    const v1 = await bundle("catalog-rollback", [DB_QUERY]);
    await useFixtureCatalog({ "catalog-rollback": v1 });
    const installed = await installTemplate(OPERATOR, "catalog-rollback");
    const id = (installed.body.extension as { id: string }).id;
    await enableExtension(id);
    expect(
      (await installInline(admin, await bundle("catalog-rollback", [], "2.0.0"))).body,
    ).toMatchObject({ extension: { version: 2, activeVersion: 2 } });
    // Roll back to version 1 without its grant: the row now holds version 1's content.
    const rolledBack = await dispatch(admin, `/api/extensions/${id}/activate-version`, {
      version: 1,
      force: true,
    });
    expect(rolledBack.body).toMatchObject({ extension: { version: 2, activeVersion: 1 } });
    expect(await grantRows(id, 1)).toEqual([]);

    const again = await installTemplate({ kind: "agent", agentId: leadId }, "catalog-rollback");
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      contentDeduped: true,
      autoGranted: ["db-query"],
      extension: { version: 2, activeVersion: 1 },
      // The version that holds this content, so a client does not pair v1's grant with v2.
      runtimeOperations: { version: 1, granted: ["db-query"], ungranted: [] },
    });
    const v1Hash = (await getExtensionVersion(id, 1))!.contentHash;
    expect((await getExtensionById(id))?.contentHash).toBe(v1Hash);
    // The grant lands on version 1, the version that holds this content.
    expect((await grantRows(id, 1)).map((row) => row.operation)).toEqual(["db-query"]);
    expect(await grantRows(id, 2)).toEqual([]);
  });

  test("the MCP tools report what they granted and why an upgrade stays staged", async () => {
    const server = new McpServer({ name: "consent-tools", version: "1" });
    registerExtensionInstallTool(server);
    registerExtensionActivateVersionTool(server);
    type Tool = { handler: (args: unknown, extra: unknown) => Promise<unknown> };
    type Result = { content: Array<{ text: string }>; structuredContent: Record<string, unknown> };
    const tools = (server as unknown as { _registeredTools: Record<string, Tool> })
      ._registeredTools;
    const meta = { sessionId: "consent-tools", requestInfo: { headers: { "x-agent-id": leadId } } };
    const savedFetch = globalThis.fetch;
    const savedBase = process.env.MCP_BASE_URL;
    process.env.MCP_BASE_URL = "http://consent-tools.test";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input : input.url,
      );
      const caller: Caller = { kind: "agent", agentId: leadId };
      const response = await dispatch(
        caller,
        url.pathname,
        init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      );
      return new Response(JSON.stringify(response.body), {
        status: response.status,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof globalThis.fetch;
    try {
      const v1 = await bundle("catalog-tools");
      await setCatalog({ "catalog-tools": v1 });
      const id = await enabledLegacy(v1, () => installTemplate(OPERATOR, "catalog-tools"));

      // Other content from a Lead: staged, with the reason.
      const staged = (await tools["extension-install"]!.handler(
        {
          manifest: (await bundle("catalog-tools", [DB_QUERY, UNSUPPORTED], "1.1.0")).manifest,
          files: (await bundle("catalog-tools", [DB_QUERY, UNSUPPORTED], "1.1.0")).files,
        },
        meta,
      )) as Result;
      expect(staged.structuredContent).toMatchObject({
        success: true,
        autoGranted: [],
        staged: true,
        ungranted: ["db-query"],
        unsupported: ["cancel-task"],
      });
      expect(staged.content[0]?.text).toContain(
        "Version 2 is staged and version 1 stays active: no grant for db-query; unsupported: cancel-task.",
      );

      // Catalog content from a Lead: granted and active.
      await setCatalog({
        "catalog-tools": await bundle("catalog-tools", [DB_QUERY], "1.2.0"),
      });
      const upgraded = (await tools["extension-install"]!.handler(
        { template: "catalog-tools" },
        meta,
      )) as Result;
      expect(upgraded.structuredContent).toMatchObject({
        success: true,
        autoGranted: ["db-query"],
        staged: false,
        activeVersion: 3,
      });
      expect(upgraded.content[0]?.text).toContain("Granted: db-query.");

      // A rollback by activation, then the catalog version again: the activate tool reports it.
      await dispatch(admin, `/api/extensions/${id}/activate-version`, { version: 1, force: true });
      // Reinstalling the rolled-back content names version 1, the active one: nothing is staged.
      const repeated = (await tools["extension-install"]!.handler(
        { manifest: v1.manifest, files: v1.files },
        meta,
      )) as Result;
      expect(repeated.structuredContent).toMatchObject({
        version: 3,
        installedVersion: 1,
        activeVersion: 1,
        staged: false,
      });
      expect(repeated.content[0]?.text).toStartWith(
        "Extension `catalog-tools` v1 installed. Content was unchanged.\n",
      );
      const activated = (await tools["extension-activate-version"]!.handler(
        { id, version: 3 },
        meta,
      )) as Result;
      expect(activated.structuredContent).toMatchObject({
        success: true,
        activeVersion: 3,
        autoGranted: ["db-query"],
      });
      expect(activated.content[0]?.text).toStartWith(
        "Extension activated. Version 3 is active. Granted: db-query.",
      );
    } finally {
      globalThis.fetch = savedFetch;
      if (savedBase === undefined) delete process.env.MCP_BASE_URL;
      else process.env.MCP_BASE_URL = savedBase;
    }
  });

  test("a Lead installs a catalog template: granted, and an upgrade of an enabled legacy install activates", async () => {
    const v1 = await bundle("catalog-lead");
    await useFixtureCatalog({ "catalog-lead": v1 });
    const id = await enabledLegacy(v1, () =>
      installTemplate({ kind: "agent", agentId: leadId }, "catalog-lead"),
    );
    expect(await grantRows(id, 1)).toEqual([]);

    const v2 = await bundle("catalog-lead", [DB_QUERY], "1.1.0");
    await useFixtureCatalog({ "catalog-lead": v2 });
    const upgraded = await installTemplate({ kind: "agent", agentId: leadId }, "catalog-lead");
    expect(upgraded.status).toBe(200);
    expect(upgraded.body.autoGranted).toEqual(["db-query"]);
    expect(upgraded.body.extension).toMatchObject({
      version: 2,
      activeVersion: 2,
      enabled: true,
      identityMode: "principal",
    });
    expect(await grantRows(id, 2)).toEqual([
      expect.objectContaining({ operation: "db-query", created_by: null }),
    ]);
    await expectCarriedState(id, "catalog-lead");
    expect(await grantEvents(id)).toEqual([
      { event: "lifecycle.runtime-grants.catalog", agentId: leadId, version: 2 },
    ]);
  });

  test("a new catalog install by a Lead is granted while disabled", async () => {
    await useFixtureCatalog({ "catalog-new": await bundle("catalog-new", [DB_QUERY]) });
    const installed = await installTemplate({ kind: "agent", agentId: leadId }, "catalog-new");
    expect(installed.status).toBe(200);
    expect(installed.body.autoGranted).toEqual(["db-query"]);
    expect(installed.body.extension).toMatchObject({ enabled: false, activeVersion: 1 });
    const id = (installed.body.extension as { id: string }).id;
    expect((await grantRows(id, 1)).map((row) => row.operation)).toEqual(["db-query"]);
  });

  test("a Lead with other content gets no grant and no activation: an inline bundle or a changed copy", async () => {
    const v1 = await bundle("catalog-copy");
    await useFixtureCatalog({ "catalog-copy": v1 });
    const id = await enabledLegacy(v1, () => installTemplate(OPERATOR, "catalog-copy"));
    // Same name as the catalog entry, other content.
    const changed = await installInline(
      { kind: "agent", agentId: leadId },
      await bundle("catalog-copy", [DB_QUERY], "1.1.0"),
    );
    expect(changed.status).toBe(200);
    expect(changed.body.autoGranted).toEqual([]);
    expect(changed.body.extension).toMatchObject({ version: 2, activeVersion: 1 });
    expect(await grantRows(id, 2)).toEqual([]);

    const inline = await installInline(
      { kind: "agent", agentId: leadId },
      await bundle("not-in-catalog", [DB_QUERY]),
    );
    expect(inline.body.autoGranted).toEqual([]);
    const inlineId = (inline.body.extension as { id: string }).id;
    expect(await grantRows(inlineId, 1)).toEqual([]);
  });

  test("a Lead that may not activate leaves a catalog upgrade staged, with its grants prepared", async () => {
    process.env.EXTENSION_ALLOW_LEAD_ACTIVATION = "false";
    const v1 = await bundle("catalog-no-activate");
    await useFixtureCatalog({ "catalog-no-activate": v1 });
    const id = await enabledLegacy(v1, () => installTemplate(OPERATOR, "catalog-no-activate"));
    await useFixtureCatalog({
      "catalog-no-activate": await bundle("catalog-no-activate", [DB_QUERY], "1.1.0"),
    });
    const upgraded = await installTemplate(
      { kind: "agent", agentId: leadId },
      "catalog-no-activate",
    );
    expect(upgraded.body.extension).toMatchObject({ version: 2, activeVersion: 1 });
    expect(upgraded.body.autoGranted).toEqual(["db-query"]);
    expect((await grantRows(id, 2)).map((row) => row.operation)).toEqual(["db-query"]);
  });

  test("a Lead activates a staged version: granted when it is catalog content, 409 otherwise", async () => {
    const v1 = await bundle("catalog-activate");
    await useFixtureCatalog({ "catalog-activate": v1 });
    const installed = await installTemplate(OPERATOR, "catalog-activate");
    const id = (installed.body.extension as { id: string }).id;
    await enableExtension(id);
    const v2 = await bundle("catalog-activate", [DB_QUERY], "1.1.0");
    // Staged by a user who may not grant, while the catalog still holds version 1.
    const staged = await installInline(editor, v2);
    expect(staged.body.extension).toMatchObject({ version: 2, activeVersion: 1 });
    const lead: Caller = { kind: "agent", agentId: leadId };
    const refused = await activate(lead, id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: "runtime_grants_missing",
      operations: ["db-query"],
    });
    // The image now ships version 2 as the catalog entry.
    await useFixtureCatalog({ "catalog-activate": v2 });
    const activated = await activate(lead, id, 2);
    expect(activated.status).toBe(200);
    expect(activated.body.autoGranted).toEqual(["db-query"]);
    expect(activated.body.extension).toMatchObject({ activeVersion: 2, enabled: true });
    expect(await grantEvents(id)).toEqual([
      { event: "lifecycle.runtime-grants.catalog", agentId: leadId, version: 2 },
    ]);
    expect((await getExtensionById(id))?.identityMode).toBe("principal");
    expect((await getExtensionByName("catalog-activate"))?.activeVersion).toBe(2);
  });
});

describe("task-content-read scan and upgrade carry-over", () => {
  const scan = (hooksSource: string) => scanRuntimeOperations({ "hooks.ts": hooksSource });

  test("scan detects task content reads, skips reduced-only hooks, and falls back conservatively", () => {
    // Content-free hooks: unused param, 0-arg, reduced fields only, or pre.task.create.
    expect(
      scan(`
        const ext = (api: any) => {
          api.on("post.task.completed", async (_event: any, ctx: any) => { await ctx.state.incr("n"); });
          api.on("post.task.created", async () => {});
          api.on("post.task.created", async (e: any) => { return [e.task.id, e.task.status, e.task.tags, e.task.source, e.task.creatorAgentId]; });
          api.on("post.task.superseded", ({ task: { id }, supersededBy }: any) => [id, supersededBy]);
          api.on("post.task.reopened", ({ task, previousStatus }: any) => [task.id, previousStatus]);
          api.on("pre.task.followUp", (e: any) => { if (e.completedTask.source === "slack") return; });
          api.on("pre.task.steer", (e: any) => [e.mode, e.source, e.sender.kind, e.sender.agentId, e.task.id]);
          api.on("pre.heartbeat.remediate", (e: any) => [e.proposedAction, e.classification, e.task.tags, e.session?.agentId]);
          api.on("pre.task.create", (e: any) => e.description);
        };
      `).used,
    ).toEqual([]);

    // Content-reading hooks: task text, output, failureReason, metadata, summary, steering message, session taskDescription.
    for (const source of [
      `const e = (api: any) => { api.on("post.task.created", (ev: any) => ev.task.task); };`,
      `const e = (api: any) => { api.on("post.task.completed", (ev: any) => ev.output); };`,
      `const e = (api: any) => { api.on("post.task.failed", ({ failureReason }: any) => failureReason); };`,
      `const e = (api: any) => { api.on("post.task.created", ({ task }: any) => task.metadata); };`,
      `const e = (api: any) => { api.on("post.task.blocked", (ev: any) => ev.description); };`,
      `const e = (api: any) => { api.on("pre.task.followUp", (ev: any) => ev.summary); };`,
      `const e = (api: any) => { api.on("pre.task.steer", (ev: any) => ev.message); };`,
      `const e = (api: any) => { api.on("pre.task.steer", (ev: any) => ev.sender.userId); };`,
      `const e = (api: any) => { api.on("pre.heartbeat.remediate", (ev: any) => ev.session?.taskDescription); };`,
      // Conservative fallbacks when the scan cannot tell.
      `const h = (ev: any) => ev; const e = (api: any) => { api.on("post.task.completed", h); };`,
      `const e = (api: any) => { api.on("post.task.created", (ev: any) => JSON.stringify(ev)); };`,
      `const e = (api: any) => { api.on("post.task.created", (ev: any) => JSON.stringify(ev.task)); };`,
      `const e = (api: any) => { api.on("post.task.created", ({ task, ...rest }: any) => [task.id, rest]); };`,
      `const e = (api: any) => { for (const name of ["post.task.completed"]) api.on(name, (ev: any) => ev); };`,
      // Destructured .on, renamed receiver, bracket access, bound .on, and function arguments.
      `const e = ({ on }: any) => { on("post.task.completed", (ev: any) => ev.output); };`,
      `const EVS = ["post.task.completed"]; const e = (x: any) => { for (const ev of EVS) x.on(ev, (ev: any) => ev.output); };`,
      `const e = (x: any) => { for (const ev of getEvents()) x.on(ev, (ev: any) => ev.output); };`,
      `const e = (api: any) => { api["on"]("post.task.completed", (ev: any) => ev.output); };`,
      `const e = (api: any) => { const reg = api.on.bind(api); reg("post.task.completed", (ev: any) => ev.output); };`,
      `const e = (api: any) => { api.on("post.task.completed", function (ev: any) { void ev; return arguments[0].output; }); };`,
      `const e = (api: any) => { api.on("post.task.completed", function () { return arguments[0].output; }); };`,
    ]) {
      expect(scan(source).used).toEqual([TASK_CONTENT_READ_OPERATION]);
    }
  });

  test("staged install does not pre-carry task-content-read, removal clears all stored versions, and force upgrade preserves an existing grant", async () => {
    const base = await loadBundleFixture("minimal");
    const taskHookBundle = (name: string, version: string, tag: string, extraCall = "") =>
      ({
        manifest: { ...base.manifest, name, version },
        files: {
          "hooks.ts": `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("post.task.completed", async (event, ctx) => {
    ${extraCall}
    if (event.task.task?.includes("${tag}")) await ctx.state.incr("hit");
  });
};
export default extension;
`,
        },
      }) satisfies BundleFixture;

    // Variant 1 (P2.H1): stage v2 while v1 holds task-content-read, then remove on v1, then activate v2.
    const v1 = await installInline(admin, taskHookBundle("tc-staged-revoke", "1.0.0", "v1"));
    expect(v1.status).toBe(200);
    const id = (v1.body.extension as { id: string }).id;
    await enableExtension(id);

    // A Lead that may not activate leaves it staged.
    process.env.EXTENSION_ALLOW_LEAD_ACTIVATION = "false";
    const stagedV2 = await installInline(
      { kind: "agent", agentId: leadId },
      taskHookBundle("tc-staged-revoke", "1.1.0", "v2"),
    );
    delete process.env.EXTENSION_ALLOW_LEAD_ACTIVATION;
    expect(stagedV2.status).toBe(200);
    expect(stagedV2.body.extension).toMatchObject({ version: 2, activeVersion: 1 });
    // Staged v2 must NOT pre-carry task-content-read before activation.
    expect(await grantRows(id, 2)).toEqual([]);

    const v1Hash = (await getExtensionVersion(id, 1))!.contentHash;
    await changeRuntimeGrants({
      extensionId: id,
      version: 1,
      contentHash: v1Hash,
      add: [],
      remove: [TASK_CONTENT_READ_OPERATION],
      actor: ADMIN,
    });
    // Activating staged v2 without force is refused, and with force does not restore task-content-read.
    expect((await activate(editor, id, 2)).status).toBe(409);
    const forcedWithout = await dispatch(editor, `/api/extensions/${id}/activate-version`, {
      version: 2,
      force: true,
    });
    expect(forcedWithout.status).toBe(200);
    expect(await grantRows(id, 2)).toEqual([]);

    // Re-adding task-content-read on active v2 restores carry-over, including on a force: true upgrade.
    const v2Hash = (await getExtensionVersion(id, 2))!.contentHash;
    await changeRuntimeGrants({
      extensionId: id,
      version: 2,
      contentHash: v2Hash,
      add: [TASK_CONTENT_READ_OPERATION],
      remove: [],
      actor: ADMIN,
    });
    const stagedV3 = await installInline(
      { kind: "agent", agentId: leadId },
      taskHookBundle("tc-staged-revoke", "1.2.0", "v3", `${DB_QUERY};`),
    );
    expect(stagedV3.status).toBe(200);
    expect(stagedV3.body.extension).toMatchObject({ version: 3, activeVersion: 2 });
    // v3 needs db-query (ungranted), so editor activates with force: true.
    // Carry keeps existing task-content-read, while force still grants no new db-query.
    const forcedWithCarry = await dispatch(editor, `/api/extensions/${id}/activate-version`, {
      version: 3,
      force: true,
    });
    expect(forcedWithCarry.status).toBe(200);
    expect(forcedWithCarry.body.autoGranted).toEqual([]);
    expect((await grantRows(id, 3)).map((row) => row.operation)).toEqual([
      TASK_CONTENT_READ_OPERATION,
    ]);

    // Variant 2 & 3: one-time boot step grants all stored versions (v1, v2, v3); removing via
    // PATCH, PUT, or DELETE clears task-content-read across every stored version so rollback or
    // activating another version never brings it back.
    await getStorage().repos.maintenance.deleteStatesLike("extension-task-content-grant-v1");
    expect(await upgradeExtensionTaskContentGrants()).toBe(true);
    expect((await grantRows(id, 1)).map((r) => r.operation)).toEqual([TASK_CONTENT_READ_OPERATION]);
    expect((await grantRows(id, 2)).map((r) => r.operation)).toEqual([TASK_CONTENT_READ_OPERATION]);
    expect((await grantRows(id, 3)).map((r) => r.operation)).toEqual([TASK_CONTENT_READ_OPERATION]);

    // Remove on active v3 via PATCH -> clears v1, v2, v3; rollback to v1 keeps it absent.
    const v3Hash = (await getExtensionVersion(id, 3))!.contentHash;
    await changeRuntimeGrants({
      extensionId: id,
      version: 3,
      contentHash: v3Hash,
      add: [],
      remove: [TASK_CONTENT_READ_OPERATION],
      actor: ADMIN,
    });
    expect(await grantRows(id, 1)).toEqual([]);
    expect(await grantRows(id, 2)).toEqual([]);
    expect(await grantRows(id, 3)).toEqual([]);
    expect((await activate(editor, id, 1)).status).toBe(409);

    // Same for DELETE revokeRuntimeGrants.
    await getStorage().repos.maintenance.deleteStatesLike("extension-task-content-grant-v1");
    expect(await upgradeExtensionTaskContentGrants()).toBe(true);
    await revokeRuntimeGrants(id);
    expect(await grantRows(id, 1)).toEqual([]);
    expect(await grantRows(id, 2)).toEqual([]);
    expect(await grantRows(id, 3)).toEqual([]);
  });

  test("installed notify-on-complete 1.0.0 keeps working and catalog offers 1.0.1 update", async () => {
    resetFixtureCatalog();
    const v100Manifest = {
      $schema: "../manifest.schema.json",
      name: "notify-on-complete",
      description: "Posts a short summary to a Slack channel when a task completes or fails",
      version: "1.0.0",
      runtime: "api" as const,
      assets: { hooks: "hooks.ts" },
    };
    const v100Hooks = `import type { SwarmExtension } from "swarm-extension";
import { z } from "zod";
export const config = z.object({ channelId: z.string().min(1) });
const extension: SwarmExtension = (api) => {
  api.on("post.task.completed", async (event, ctx) => {
    void event.task.task;
    void event.output;
    await ctx.state.incr("v100");
  });
};
export default extension;
`;
    const installedOld = await installInline(admin, {
      manifest: v100Manifest,
      files: { "hooks.ts": v100Hooks },
    });
    expect(installedOld.status).toBe(200);
    const id = (installedOld.body.extension as { id: string }).id;
    expect(installedOld.body.autoGranted).toEqual([TASK_CONTENT_READ_OPERATION]);

    // Catalog reports 1.0.1 while v1 (1.0.0) is installed; reinstalling template updates to v2 (1.0.1).
    const catalogRes = await dispatch(OPERATOR, "/api/extensions/catalog");
    expect(catalogRes.status).toBe(200);
    const entry = (
      catalogRes.body.extensions as Array<{
        name: string;
        version: string;
        installed: { id: string; version: number; enabled: boolean } | null;
      }>
    ).find((item) => item.name === "notify-on-complete");
    expect(entry).toMatchObject({
      name: "notify-on-complete",
      version: "1.0.1",
      installed: { id, version: 1, enabled: false },
    });

    const updated = await installTemplate(OPERATOR, "notify-on-complete");
    expect(updated.status).toBe(200);
    expect(updated.body.contentDeduped).toBe(false);
    expect(updated.body.manifest).toMatchObject({
      $schema: "https://docs.agent-swarm.dev/schemas/v1/extension-manifest.schema.json",
      name: "notify-on-complete",
      version: "1.0.1",
    });
    expect(updated.body.extension).toMatchObject({ version: 2 });
    expect(updated.body.autoGranted).toEqual(["slack-post", TASK_CONTENT_READ_OPERATION]);
  });

  test("admin install grants task-content-read, upgrades carry it over, removal stops carry-over, and rollback does not restore it", async () => {
    const base = await loadBundleFixture("minimal");
    const taskHookBundle = (name: string, version: string, tag: string) =>
      ({
        manifest: { ...base.manifest, name, version },
        files: {
          "hooks.ts": `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("post.task.completed", async (event, ctx) => {
    if (event.task.task?.includes("${tag}")) await ctx.state.incr("hit");
  });
};
export default extension;
`,
        },
      }) satisfies BundleFixture;

    // 1. Admin install grants task-content-read via install is consent.
    const v1 = await installInline(admin, taskHookBundle("task-content-carry", "1.0.0", "v1"));
    expect(v1.status).toBe(200);
    expect(v1.body.autoGranted).toEqual([TASK_CONTENT_READ_OPERATION]);
    const id = (v1.body.extension as { id: string }).id;
    await enableExtension(id);

    // 2. Non-admin operator upgrade (with RBAC on) carries task-content-read to v2 and activates seamlessly.
    const v2 = await installInline(OPERATOR, taskHookBundle("task-content-carry", "1.1.0", "v2"));
    expect(v2.status).toBe(200);
    expect(v2.body.extension).toMatchObject({ version: 2, activeVersion: 2 });
    expect((await grantRows(id, 2)).map((row) => row.operation)).toEqual([
      TASK_CONTENT_READ_OPERATION,
    ]);

    // 3. Rollback to v1 does NOT carry task-content-read back to the older version.
    const rollbackRefused = await activate(editor, id, 1);
    expect(rollbackRefused.status).toBe(409);
    expect(rollbackRefused.body).toMatchObject({
      error: "runtime_grants_missing",
      operations: [TASK_CONTENT_READ_OPERATION],
    });

    // 4. Admin removes task-content-read from active v2; subsequent non-admin upgrade v3 does NOT carry it over.
    const v2Hash = (await getExtensionVersion(id, 2))!.contentHash;
    await replaceRuntimeGrants({
      extensionId: id,
      version: 2,
      contentHash: v2Hash,
      operations: [],
      actor: ADMIN,
    });
    const v3 = await installInline(OPERATOR, taskHookBundle("task-content-carry", "1.2.0", "v3"));
    expect(v3.status).toBe(200);
    expect(v3.body.extension).toMatchObject({ version: 3, activeVersion: 2 });
    expect(await grantRows(id, 3)).toEqual([]);
  });
});

describe("the first upgrade of a legacy extension stops at a call that no grant can be matched to", () => {
  const CONFIG_KV = 'ctx.swarm.kv_get({ namespace: _event.description, key: "k" })';
  const reported = (line: number) =>
    `${CONFIG_KV} (hooks.ts:${line}, it has no known ext: namespace)`;
  const REPORTED = reported(6);
  const lead = (): Caller => ({ kind: "agent", agentId: leadId });
  const LEGACY = { activeVersion: 1, enabled: true, identityMode: "legacy" };
  const heldTasks = async () =>
    await getDbClient().query<{ task: string; agentId: string; requestedByUserId: string | null }>(
      'SELECT task, "agentId", "requestedByUserId" FROM agent_tasks WHERE "taskType" = \'extension-upgrade\'',
    );

  let person: Caller & { kind: "user" };

  beforeEach(async () => {
    await getDbClient().run("DELETE FROM agent_tasks WHERE \"taskType\" = 'extension-upgrade'");
    // The requester of a task must be a stored user.
    person = { kind: "user", userId: (await createUser({ name: "Held admin" })).id };
  });

  async function legacy(name: string, calls: string[]) {
    const v1 = await bundle(name, calls);
    return await enabledLegacy(v1, () => installInline(OPERATOR, v1));
  }

  test("an admin's install stays staged, asks the Lead once, and only force activates it", async () => {
    const id = await legacy("held-admin", [DB_QUERY, CONFIG_KV]);
    const v2 = await bundle("held-admin", [DB_QUERY, CONFIG_KV], "1.1.0");
    const staged = await installInline(person, v2);
    expect(staged.status).toBe(200);
    expect(staged.body).toMatchObject({
      extension: { ...LEGACY, version: 2 },
      waitingOperations: [REPORTED],
      autoGranted: ["db-query"],
    });
    expect((await grantRows(id, 2)).map((row) => row.operation)).toEqual(["db-query"]);
    const [task, ...others] = await heldTasks();
    expect(others).toEqual([]);
    expect(task).toMatchObject({ agentId: leadId, requestedByUserId: person.userId });
    expect(task?.task).toContain("held-admin version 2");
    expect(task?.task).toContain("Version 1 still runs");
    expect(task?.task).toContain(`\`\`\`\n- ${REPORTED}\n\`\`\``);
    expect(task?.task).toContain("Do not force the activation");
    // The same install again answers the same, with no second task.
    expect((await installInline(person, v2)).body).toMatchObject({
      extension: { ...LEGACY, version: 2 },
      waitingOperations: [REPORTED],
    });
    expect(await heldTasks()).toHaveLength(1);

    const refused = await activate(person, id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: "runtime_grants_missing",
      operations: [REPORTED],
    });
    expect(refused.body.message).toContain("a rollback does not undo this first upgrade");
    expect(await getExtensionById(id)).toMatchObject(LEGACY);
    const forced = await activate(person, id, 2, true);
    expect(forced.status).toBe(200);
    expect(forced.body.extension).toMatchObject({ activeVersion: 2, identityMode: "principal" });
    // The grant prepared at the install stays.
    expect((await grantRows(id, 2)).map((row) => row.operation)).toEqual(["db-query"]);

    // In principal mode, an admin's install and activation settle such a call, as before.
    const next = await installInline(person, await bundle("held-admin", [CONFIG_KV], "1.2.0"));
    expect(next.body).toMatchObject({ extension: { activeVersion: 3 }, waitingOperations: [] });
    expect((await activate(person, id, 2)).status).toBe(200);
    expect(await heldTasks()).toHaveLength(1);
  });

  test("each new version gets its own task, also for an unsupported call", async () => {
    await legacy("held-again", []);
    await installInline(person, await bundle("held-again", [CONFIG_KV], "1.1.0"));
    await installInline(person, await bundle("held-again", [UNSUPPORTED], "1.2.0"));
    const texts = (await heldTasks()).map((row) => row.task);
    expect(texts).toHaveLength(2);
    expect(texts.some((text) => text.includes("version 3") && text.includes("- cancel-task"))).toBe(
      true,
    );
  });

  test("a long list of calls is cut in the task", async () => {
    await legacy("held-long", []);
    const calls = Array.from(
      { length: 12 },
      (_, index) => `ctx.swarm.kv_get({ namespace: _event.description, key: "k${index}" })`,
    );
    await installInline(person, await bundle("held-long", calls, "1.1.0"));
    const text = (await heldTasks())[0]?.task ?? "";
    expect(text.match(/^- ctx\.swarm/gm)).toHaveLength(10);
    expect(text).toContain("- and 2 more");
  });

  test("no task for a Lead caller, without a Lead, or when only an admin's grant is missing", async () => {
    await legacy("held-lead", []);
    const byLead = await installInline(lead(), await bundle("held-lead", [CONFIG_KV], "1.1.0"));
    expect(byLead.body).toMatchObject({ extension: LEGACY, waitingOperations: [reported(5)] });
    expect(await heldTasks()).toEqual([]);

    await legacy("held-grant", []);
    const waits = await installInline(editor, await bundle("held-grant", [DB_QUERY], "1.1.0"));
    expect(waits.body).toMatchObject({ extension: LEGACY, waitingOperations: ["db-query"] });
    expect(await heldTasks()).toEqual([]);

    await legacy("held-no-lead", []);
    await getDbClient().run('UPDATE agents SET "isLead" = ? WHERE id = ?', [false, leadId]);
    try {
      const v2 = await bundle("held-no-lead", [CONFIG_KV], "1.1.0");
      expect((await installInline(person, v2)).body).toMatchObject({
        waitingOperations: [reported(5)],
      });
      expect(await heldTasks()).toEqual([]);
    } finally {
      await getDbClient().run('UPDATE agents SET "isLead" = ? WHERE id = ?', [true, leadId]);
    }
  });

  test("a failed task never fails the install, and the same install tries again", async () => {
    await legacy("held-failure", []);
    const v2 = await bundle("held-failure", [CONFIG_KV], "1.1.0");
    // No stored user has this id, so the task write fails.
    const failed = await installInline(admin, v2);
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ extension: { ...LEGACY, version: 2 } });
    expect(await heldTasks()).toEqual([]);
    expect((await installInline(person, v2)).status).toBe(200);
    expect(await heldTasks()).toHaveLength(1);
  });

  test("enable does not activate the staged version of a disabled legacy extension", async () => {
    const id = await legacy("held-disabled", []);
    await disableExtension(id);
    const v2 = await bundle("held-disabled", [CONFIG_KV], "1.1.0");
    expect((await installInline(person, v2)).body).toMatchObject({
      extension: { version: 2, activeVersion: 1, enabled: false },
    });
    expect(await heldTasks()).toEqual([]);
    const enabled = await dispatch(person, `/api/extensions/${id}/enable`, {});
    expect(enabled.status).toBe(200);
    expect(enabled.body.extension).toMatchObject({ ...LEGACY, version: 2 });
    expect((await activate(person, id, 2)).status).toBe(409);
  });
});

describe("an upgrade keeps the grants that the extension already has", () => {
  const SLACK_POST = 'ctx.swarm.slack_post({ channelId: "C1", message: "hi" })';
  const MEMORY_STORE = 'ctx.swarm.memory_store({ content: "c", name: "n" })';
  const LEGACY_ACTOR = "system:extension-legacy-upgrade";
  const lead = (): Caller => ({ kind: "agent", agentId: leadId });

  /** An enabled legacy installation (version 1) whose code makes `calls`, with no grant. */
  async function legacyInstall(name: string, calls: string[]) {
    const v1 = await bundle(name, calls);
    return await enabledLegacy(v1, () => installInline(OPERATOR, v1));
  }

  /** An enabled principal installation (version 1) that an admin installed: it holds its grants. */
  async function principalInstall(name: string, calls: string[]) {
    const installed = await installInline(admin, await bundle(name, calls));
    const id = (installed.body.extension as { id: string }).id;
    await enableExtension(id);
    return id;
  }

  async function change(id: string, version: number, add: string[], remove: string[]) {
    const contentHash = (await getExtensionVersion(id, version))!.contentHash;
    await changeRuntimeGrants({ extensionId: id, version, contentHash, add, remove, actor: ADMIN });
  }

  const operations = async (id: string, version: number) =>
    (await grantRows(id, version)).map((row) => row.operation);

  const carriedRuns = async (id: string) =>
    (await listExtensionRuns(id)).filter((run) => run.event === "lifecycle.runtime-grants.carried");

  test("a Lead's wording fix of a legacy extension activates at once with what its code used", async () => {
    const id = await legacyInstall("keep-legacy", [DB_QUERY, CONFIG_GET]);
    const fixed = await installInline(
      lead(),
      await bundle("keep-legacy", [DB_QUERY, CONFIG_GET], "1.1.0"),
    );
    expect(fixed.status).toBe(200);
    expect(fixed.body).toMatchObject({
      extension: { version: 2, activeVersion: 2, enabled: true, identityMode: "principal" },
      autoGranted: [],
      carriedGrants: ["db-query", "get-config"],
      waitingOperations: [],
    });
    // No person granted them: the row and the run say where they come from.
    expect((await grantRows(id, 2)).map((row) => [row.operation, row.created_by])).toEqual([
      ["db-query", LEGACY_ACTOR],
      ["get-config", LEGACY_ACTOR],
    ]);
    const [run] = await carriedRuns(id);
    expect(run).toMatchObject({ version: 2, agentId: leadId });
    expect(run?.message).toContain(
      "db-query (used by version 1, which ran as a legacy agent without grants)",
    );
    expect(run?.message).toContain("without new consent");
    await expectCarriedState(id, "keep-legacy");
  });

  test("only a new operation waits for an admin, and the response names only that one", async () => {
    const id = await legacyInstall("keep-new-op", [DB_QUERY, CONFIG_GET]);
    const calls = [DB_QUERY, CONFIG_GET, SLACK_POST];
    const staged = await installInline(lead(), await bundle("keep-new-op", calls, "1.1.0"));
    expect(staged.body).toMatchObject({
      extension: { version: 2, activeVersion: 1, identityMode: "legacy" },
      autoGranted: [],
      carriedGrants: [],
      waitingOperations: ["slack-post"],
    });
    // Nothing is written to a staged version.
    expect(await operations(id, 2)).toEqual([]);
    const summary = grantSummary(staged.body, true);
    expect(summary.data).toMatchObject({ staged: true, ungranted: ["slack-post"] });
    expect(summary.text).toBe(
      "Version 2 is staged and version 1 stays active: no grant for slack-post. An admin activates it with extension-activate-version.",
    );
    const refused = await activate(lead(), id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body.operations).toEqual(["slack-post"]);
    // The admin's activation grants them all, as consent.
    const activated = await activate(admin, id, 2);
    expect(activated.body.autoGranted).toEqual(["db-query", "get-config", "slack-post"]);
    expect(activated.body.carriedGrants).toEqual([]);
  });

  test("a principal extension keeps the grants of its active version that the new code uses", async () => {
    const id = await principalInstall("keep-principal", [DB_QUERY, CONFIG_GET]);
    const fixed = await installInline(lead(), await bundle("keep-principal", [DB_QUERY], "1.1.0"));
    expect(fixed.body).toMatchObject({
      extension: { version: 2, activeVersion: 2 },
      carriedGrants: ["db-query"],
    });
    // The person who granted it stays on the row and in the run.
    expect(await grantRows(id, 2)).toEqual([
      expect.objectContaining({ operation: "db-query", created_by: ADMIN }),
    ]);
    expect((await carriedRuns(id))[0]?.message).toContain(
      `db-query (granted to version 1 by ${ADMIN})`,
    );
    expect(grantSummary(fixed.body, true).text).toBe("Kept from the previous version: db-query.");
    // Version 2 no longer has get-config, so asking for it again waits for an admin.
    const again = await installInline(
      lead(),
      await bundle("keep-principal", [DB_QUERY, CONFIG_GET], "1.2.0"),
    );
    expect(again.body).toMatchObject({
      extension: { version: 3, activeVersion: 2 },
      waitingOperations: ["get-config"],
    });
  });

  test("a staged version keeps them when a Lead activates it, or installs it again", async () => {
    const id = await principalInstall("keep-activate", [DB_QUERY]);
    process.env.EXTENSION_ALLOW_LEAD_ACTIVATION = "false";
    const v2 = await bundle("keep-activate", [DB_QUERY], "1.1.0");
    const staged = await installInline(lead(), v2);
    expect(staged.body).toMatchObject({
      extension: { version: 2, activeVersion: 1 },
      carriedGrants: [],
      waitingOperations: [],
    });
    expect(await operations(id, 2)).toEqual([]);
    expect((await activate(lead(), id, 2)).status).toBe(403);
    delete process.env.EXTENSION_ALLOW_LEAD_ACTIVATION;

    const repeated = await installInline(lead(), v2);
    expect(repeated.body).toMatchObject({
      contentDeduped: true,
      extension: { version: 2, activeVersion: 2 },
      carriedGrants: ["db-query"],
    });

    // A disabled extension stages every install: the activation keeps the grants.
    await disableExtension(id);
    await installInline(lead(), await bundle("keep-activate", [DB_QUERY], "1.2.0"));
    const activated = await activate(lead(), id, 3);
    expect(activated.status).toBe(200);
    expect(activated.body).toMatchObject({
      extension: { activeVersion: 3, enabled: false },
      autoGranted: [],
      carriedGrants: ["db-query"],
    });
    expect(await operations(id, 3)).toEqual(["db-query"]);
  });

  test("an unsupported operation stays refused, also when the legacy code used it", async () => {
    const id = await legacyInstall("keep-unsupported", [DB_QUERY, UNSUPPORTED]);
    const calls = [DB_QUERY, UNSUPPORTED];
    const staged = await installInline(lead(), await bundle("keep-unsupported", calls, "1.1.0"));
    expect(staged.body).toMatchObject({
      extension: { activeVersion: 1 },
      waitingOperations: ["cancel-task"],
    });
    expect((await activate(lead(), id, 2)).body.operations).toEqual(["cancel-task"]);
  });

  // `pre` hooks fail open: a legacy gate whose KV call the extension may not make stops to block.
  const GATE_STATS = 'ctx.swarm.kv_incr({ namespace: "gate-stats", key: "total" })';

  test("a call that no grant can be matched to keeps a legacy gate staged for a Lead", async () => {
    const id = await legacyInstall("keep-unmapped", [DB_QUERY, GATE_STATS]);
    const v2 = await bundle("keep-unmapped", [DB_QUERY, GATE_STATS], "1.1.0");
    const staged = await installInline(lead(), v2);
    const reported = `${GATE_STATS} (hooks.ts:6, it has no known ext: namespace)`;
    expect(staged.body).toMatchObject({
      extension: { version: 2, activeVersion: 1, identityMode: "legacy" },
      carriedGrants: [],
      waitingOperations: [reported],
      runtimeOperations: { unmapped: [reported], unsupported: [] },
    });
    expect(grantSummary(staged.body, true).text).toContain(`no grant for ${reported}. An admin`);
    // The same content again, and the activation, change nothing.
    expect((await installInline(lead(), v2)).body).toMatchObject({
      extension: { activeVersion: 1 },
      waitingOperations: [reported],
    });
    const refused = await activate(lead(), id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body.operations).toEqual([reported]);
    expect(await operations(id, 2)).toEqual([]);
    // An admin confirms this first upgrade with force, and the text still names the call.
    const activated = await activate(admin, id, 2, true);
    expect(activated.body).toMatchObject({
      extension: { activeVersion: 2, identityMode: "principal" },
      autoGranted: [],
      runtimeOperations: { unmapped: [reported] },
    });
    expect(grantSummary(activated.body, false).text).toContain(`may be denied: ${reported}`);
    // From then on an admin's install or activation is consent for such a call, also when the
    // code uses nothing grantable.
    const next = await installInline(admin, await bundle("keep-unmapped", [GATE_STATS], "1.2.0"));
    expect(next.body).toMatchObject({ extension: { activeVersion: 3 }, waitingOperations: [] });
    // A Lead's rollback or upgrade without a call to keep still waits.
    expect((await activate(lead(), id, 2)).body.operations).toEqual(["db-query", reported].sort());
    const last = await installInline(lead(), await bundle("keep-unmapped", [GATE_STATS], "1.3.0"));
    expect(last.body).toMatchObject({ extension: { version: 4, activeVersion: 3 } });
  });

  test("a legacy gate goes live at once when each operation reaches as much as an extension", async () => {
    const OWN_KV = 'ctx.swarm.kv_incr({ namespace: "ext:keep-equal", key: "total" })';
    const calls = [DB_QUERY, CONFIG_GET, OWN_KV];
    const id = await legacyInstall("keep-equal", calls);
    const fixed = await installInline(lead(), await bundle("keep-equal", calls, "1.1.0"));
    const kept = ["db-query", "get-config", "kv-namespace:ext:keep-equal"];
    expect(fixed.body).toMatchObject({
      extension: { version: 2, activeVersion: 2, identityMode: "principal" },
      carriedGrants: kept,
      waitingOperations: [],
    });
    expect(await operations(id, 2)).toEqual(kept);
  });

  test("a legacy operation that reaches less as an extension waits for an admin", async () => {
    const calls = [DB_QUERY, 'ctx.swarm.task_get({ taskId: "t" })'];
    const id = await legacyInstall("keep-less", calls);
    const staged = await installInline(lead(), await bundle("keep-less", calls, "1.1.0"));
    const reason =
      "get-task-details (less than the legacy agent can do: read the tasks that the extension sent, with their output and logs)";
    expect(staged.body).toMatchObject({
      extension: { version: 2, activeVersion: 1, identityMode: "legacy" },
      carriedGrants: [],
      waitingOperations: [reason],
    });
    const refused = await activate(lead(), id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body.operations).toEqual(["get-task-details"]);
    expect(refused.body.message).toContain(reason);
    expect(await operations(id, 2)).toEqual([]);
    // An admin's activation is consent. From then on, an upgrade keeps the grant.
    expect((await activate(admin, id, 2)).body.autoGranted).toEqual([
      "db-query",
      "get-task-details",
    ]);
    const next = await installInline(lead(), await bundle("keep-less", calls, "1.2.0"));
    expect(next.body).toMatchObject({
      extension: { activeVersion: 3 },
      carriedGrants: ["db-query", "get-task-details"],
    });
  });

  /** A bundle whose hook reads the task text: it uses `task-content-read`. */
  const reader = async (name: string, version: string) => {
    const base = await bundle(name, [], version);
    const hooks = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("post.task.completed", async (event, ctx) => {
    if (event.task.task?.includes("x")) await ctx.state.incr("hit");
  });
};
export default extension;
`;
    return { ...base, files: { "hooks.ts": hooks } };
  };

  test("a legacy extension keeps task content only when the new code reads it", async () => {
    for (const reads of [true, false]) {
      const name = `keep-content-${reads}`;
      const v1 = await reader(name, "1.0.0");
      expect(scanRuntimeOperations(v1.files).used).toEqual([TASK_CONTENT_READ_OPERATION]);
      const id = await enabledLegacy(v1, () => installInline(OPERATOR, v1));
      const v2 = reads ? await reader(name, "1.1.0") : await bundle(name, [], "1.1.0");
      const kept = reads ? [TASK_CONTENT_READ_OPERATION] : [];
      expect((await installInline(lead(), v2)).body).toMatchObject({
        extension: { activeVersion: 2 },
        carriedGrants: kept,
      });
      expect(await operations(id, 2)).toEqual(kept);
    }
  });

  test("the scan reports each use of swarm that it cannot map, and no harmless one", () => {
    const unmapped = (source: string) => scanRuntimeOperations({ "hooks.ts": source }).unmapped;
    for (const source of [
      "const s = ctx.swarm; s.task_list({})",
      "ctx.swarm[method]({})",
      'ctx["swarm"].task_list({})',
      "ctx[key].task_list({})",
      "const { swarm: s } = ctx",
      "const { db_query } = ctx.swarm",
      "let s; ({ swarm: s } = ctx)",
      "const q = ctx.swarm.db_query",
      "ctx.swarm.db_query.call(null, {})",
      "ctx.swarm.no_such_method()",
      "elsewhere(ctx.swarm)",
      "function h(sdk: Swarm) { sdk.task_list({}) } h(ctx.swarm)",
      "const h = (...swarm) => swarm[0]; h(ctx.swarm)",
      "function h(swarm) {} { const h = (s) => s.task_list({}); h(ctx.swarm) }",
      GATE_STATS,
      "ctx.swarm.kv_get(options)",
      'ctx.swarm.kv_get({ namespace: "ext:a", ...options })',
      'ctx.swarm.kv_get({ namespace: "ext:" + name, key: "k" })',
      "ctx.swarm.memory_search({ scope })",
      "ctx.swarm.memory_search(options)",
    ]) {
      expect([source, unmapped(source).length > 0]).toEqual([source, true]);
    }
    for (const source of [
      "const swarm = ctx.swarm; swarm.task_list({})",
      "const { swarm } = ctx; swarm.task_list({})",
      "function h(c: ApiCtx) { return c.swarm.task_list({}) } h(ctx)",
      "const h = async (swarm: Swarm, id: string) => swarm.task_get({ id }); h(ctx.swarm, id)",
      'import type { SwarmSdk } from "swarm-sdk"; type S = ApiCtx["swarm"]; type T = typeof ctx.swarm',
      "await Promise.all([(ctx.swarm as any)!.db_query({}), ctx.swarm?.task_list?.({})])",
      'const NS = "ext:a"; ctx.swarm.kv_get({ namespace: NS, key })',
      'ctx.swarm.kv_get({ key: "its own state" })',
      'ctx.swarm.memory_search({ query, scope: "all" })',
      'log({ scope: "swarm" }); // ctx.swarm[x]',
    ]) {
      expect([source, unmapped(source)]).toEqual([source, []]);
    }
  });

  test("the scan counts ctx.db.query as db-query and reports the other ctx clients", () => {
    const scan = (source: string) => scanRuntimeOperations({ "scripts/run.ts": source });
    for (const source of [
      'await ctx.db.query("SELECT 1")',
      "(ctx as any).db!.query(sql, params)",
      "export default async (args, ctx) => (await ctx.db.query(args.sql)).rows",
    ]) {
      expect([source, scan(source)]).toEqual([
        source,
        { used: ["db-query"], unsupported: [], unmapped: [] },
      ]);
    }
    for (const source of [
      "const q = ctx.db.query",
      "helper(ctx.db)",
      'ctx["db"].query("SELECT 1")',
      "const { db } = ctx",
      "const { db: database } = ctx",
      "let db; ({ db } = ctx)",
      "export default async (args, { db }) => db.query(args.sql)",
      "export default async function run(args, { sheets }) { return sheets.list({}) }",
      "ctx.objects.list({})",
      "ctx.sheets.getRange({})",
      "ctx.boards.get({})",
      'ctx.data.query({ sql: "SELECT 1" })',
    ]) {
      const { used, unmapped } = scan(source);
      expect([source, used, unmapped.length]).toEqual([source, [], 1]);
    }
    for (const source of [
      "result.data.rows; response.data.query(x); app.db.query(y)",
      "const { data } = await ctx.swarm.db_query({}); log(data)",
      "const pick = (id, { data }) => data[id]",
    ]) {
      expect([source, scan(source).unmapped]).toEqual([source, []]);
    }
  });

  test("the scan reports kv_get and config_get options that answer in another way", () => {
    const unmapped = (source: string) => scanRuntimeOperations({ "hooks.ts": source }).unmapped;
    for (const source of [
      'ctx.swarm.kv_get({ namespace: "ext:a", key: "k", path: "x.y" })',
      'ctx.swarm.kv_get({ key: "k", offset: 10 })',
      'ctx.swarm.kv_getOrNull({ key: "k", limit })',
      'ctx.swarm.config_get({ key: "X", repoId: "" })',
      'ctx.swarm.config_get({ key: "X", includeSecrets: true })',
      "ctx.swarm.config_get(options)",
      'ctx.swarm.config_get({ key: "X", ...options })',
      'ctx.swarm.config_get({ key: "X", [name]: true })',
    ]) {
      expect([source, unmapped(source).length]).toEqual([source, 1]);
    }
    for (const source of [
      'ctx.swarm.kv_getOrNull({ namespace: "ext:a", key })',
      'ctx.swarm.kv_list({ namespace: "ext:a", limit: 10 })',
      "ctx.swarm.config_get()",
      "ctx.swarm.config_get({ key, agentId })",
    ]) {
      expect([source, unmapped(source)]).toEqual([source, []]);
    }
  });

  test("the hooks file is scanned whatever its extension", async () => {
    const tsx = async (version: string) => {
      const { manifest, files } = await bundle("keep-tsx", [DB_QUERY, GATE_STATS], version);
      return {
        manifest: { ...manifest, assets: { ...manifest.assets, hooks: "hooks.tsx" } },
        files: { "hooks.tsx": files["hooks.ts"] },
      };
    };
    const v1 = await tsx("1.0.0");
    await enabledLegacy(v1, () => installInline(OPERATOR, v1));
    expect((await installInline(lead(), await tsx("1.1.0"))).body).toMatchObject({
      extension: { version: 2, activeVersion: 1 },
      waitingOperations: [`${GATE_STATS} (hooks.tsx:6, it has no known ext: namespace)`],
      runtimeOperations: { used: ["db-query"] },
    });
  });

  test("db-query gives an extension the HTTP row limit of its legacy agent", async () => {
    // The test database is in memory: a query process cannot open it.
    process.env.DB_QUERY_BOUNDED_ENABLED = "false";
    try {
      const operations = ["db-query"];
      const result = await invokeToolInProcess({
        toolName: "db-query",
        args: {
          sql: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500) SELECT i FROM n",
        },
        callOrigin: "extension",
        extension: { kind: "extension", extensionId: "e1", version: 1, name: "gate", operations },
      });
      expect(result).toMatchObject({ structuredContent: { total: 1500, rowLimit: 1000 } });
    } finally {
      delete process.env.DB_QUERY_BOUNDED_ENABLED;
    }
  });

  test("force keeps its meaning: it activates and grants nothing", async () => {
    const id = await principalInstall("keep-force", [DB_QUERY]);
    await disableExtension(id);
    await installInline(lead(), await bundle("keep-force", [DB_QUERY], "1.1.0"));
    const forced = await dispatch(lead(), `/api/extensions/${id}/activate-version`, {
      version: 2,
      force: true,
    });
    expect(forced.body).toMatchObject({ autoGranted: [], carriedGrants: [] });
    expect(await operations(id, 2)).toEqual([]);
  });

  test("a grant removed on the active version while a newer one is staged stays removed", async () => {
    const id = await principalInstall("removed-active", [DB_QUERY, CONFIG_GET]);
    await disableExtension(id);
    const v2 = await bundle("removed-active", [DB_QUERY, CONFIG_GET], "1.1.0");
    await installInline(lead(), v2);
    await change(id, 1, [], ["get-config"]);
    const refused = await activate(lead(), id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body.operations).toEqual(["get-config"]);
    // An admin grants it again on the active version: the upgrade keeps it.
    await change(id, 1, ["get-config"], []);
    expect((await activate(lead(), id, 2)).body.carriedGrants).toEqual(["db-query", "get-config"]);
  });

  test("a grant removed from the staged version is not kept from the active one", async () => {
    const id = await principalInstall("removed-staged", [DB_QUERY, CONFIG_GET]);
    await disableExtension(id);
    // An admin stages version 2 with its grants, then takes one away from it.
    await installInline(admin, await bundle("removed-staged", [DB_QUERY, CONFIG_GET], "1.1.0"));
    expect(await operations(id, 2)).toEqual(["db-query", "get-config"]);
    await change(id, 2, [], ["get-config"]);
    expect((await activate(lead(), id, 2)).body.operations).toEqual(["get-config"]);
    // Also for the next version, although version 1 still holds the grant.
    await installInline(lead(), await bundle("removed-staged", [CONFIG_GET], "1.2.0"));
    expect(await operations(id, 1)).toEqual(["db-query", "get-config"]);
    expect((await activate(lead(), id, 3)).body.operations).toEqual(["get-config"]);
  });

  test("the complete list that an admin writes for a staged version wins", async () => {
    const id = await principalInstall("put-staged", [DB_QUERY, CONFIG_GET]);
    await disableExtension(id);
    const calls = [DB_QUERY, CONFIG_GET];
    await installInline(lead(), await bundle("put-staged", calls, "1.1.0"));
    const { contentHash } = (await getExtensionVersion(id, 2))!;
    const target = { extensionId: id, version: 2, contentHash, actor: ADMIN };
    await replaceRuntimeGrants({ ...target, operations: ["db-query"] });
    // Version 1 still holds get-config, and version 2 never had it: the list left it out.
    expect(await operations(id, 1)).toEqual(["db-query", "get-config"]);
    const refused = await activate(lead(), id, 2);
    expect(refused.status).toBe(409);
    expect(refused.body.operations).toEqual(["get-config"]);
    // A list that names it grants it.
    await replaceRuntimeGrants({ ...target, operations: ["db-query", "get-config"] });
    expect((await activate(lead(), id, 2)).status).toBe(200);
    expect(await operations(id, 2)).toEqual(["db-query", "get-config"]);
  });

  test("a list for a staged version without task-content-read counts as its removal", async () => {
    const installed = await installInline(admin, await reader("put-content", "1.0.0"));
    const id = (installed.body.extension as { id: string }).id;
    await enableExtension(id);
    await installInline(lead(), await bundle("put-content", [DB_QUERY], "1.1.0"));
    // Version 2 does not read task content, and the list leaves it out.
    await replaceRuntimeGrants({
      extensionId: id,
      version: 2,
      contentHash: (await getExtensionVersion(id, 2))!.contentHash,
      operations: ["db-query"],
      actor: ADMIN,
    });
    expect(await operations(id, 1)).toEqual([TASK_CONTENT_READ_OPERATION]);
    expect((await activate(lead(), id, 2)).body.carriedGrants).toEqual([]);
    expect(await operations(id, 2)).toEqual(["db-query"]);
    expect((await installInline(lead(), await reader("put-content", "1.2.0"))).body).toMatchObject({
      extension: { version: 3, activeVersion: 2 },
      waitingOperations: [TASK_CONTENT_READ_OPERATION],
    });
  });

  test("a removal on a legacy extension counts, by PATCH, PUT and DELETE", async () => {
    const calls = [DB_QUERY, CONFIG_GET];
    const removals = {
      patch: (id: string) => change(id, 1, [], ["get-config"]),
      put: async (id: string) => {
        await replaceRuntimeGrants({
          extensionId: id,
          version: 1,
          contentHash: (await getExtensionVersion(id, 1))!.contentHash,
          operations: ["db-query"],
          actor: ADMIN,
        });
      },
      delete: async (id: string) => {
        await revokeRuntimeGrants(id);
      },
    };
    for (const [kind, remove] of Object.entries(removals)) {
      const name = `removed-legacy-${kind}`;
      const id = await legacyInstall(name, calls);
      await remove(id);
      const staged = await installInline(lead(), await bundle(name, calls, "1.1.0"));
      expect(staged.body).toMatchObject({
        extension: { activeVersion: 1 },
        waitingOperations: kind === "delete" ? ["db-query", "get-config"] : ["get-config"],
      });
    }
  });

  test("a rollback keeps nothing, and no old grant comes back with the next upgrade", async () => {
    const id = await principalInstall("removed-rollback", [DB_QUERY, CONFIG_GET]);
    const calls = [DB_QUERY, CONFIG_GET];
    await installInline(lead(), await bundle("removed-rollback", calls, "1.1.0"));
    expect(await operations(id, 2)).toEqual(["db-query", "get-config"]);
    await change(id, 2, [], ["get-config"]);
    // Version 1 lost its grants when version 2 became active. A Lead's rollback gets none.
    const refused = await activate(lead(), id, 1);
    expect(refused.status).toBe(409);
    expect(refused.body.operations).toEqual(["db-query", "get-config"]);
    await dispatch(lead(), `/api/extensions/${id}/activate-version`, { version: 1, force: true });
    expect(await operations(id, 1)).toEqual([]);
    // Back to version 2: its old grants are gone, and version 1 has none to keep.
    expect((await activate(lead(), id, 2)).body.operations).toEqual(["db-query", "get-config"]);
  });

  test("unreadable active code carries nothing", async () => {
    const id = await legacyInstall("keep-unreadable", [DB_QUERY]);
    await getDbClient().run(
      "UPDATE extension_versions SET filesJson = '{' WHERE extensionId = ? AND version = 1",
      [id],
    );
    const staged = await installInline(
      lead(),
      await bundle("keep-unreadable", [DB_QUERY], "1.1.0"),
    );
    expect(staged.status).toBe(200);
    expect(staged.body).toMatchObject({
      extension: { activeVersion: 1 },
      waitingOperations: ["db-query"],
    });
  });

  test("a grant removed between the check and the write rolls the upgrade back", async () => {
    const id = await principalInstall("keep-race", [DB_QUERY]);
    await change(id, 1, [], ["db-query"]);
    const v2 = await bundle("keep-race", [DB_QUERY], "1.1.0");
    // The caller checked before the removal, so it still expects to keep db-query.
    await expect(
      installExtensionWithAssets({ ...v2, activate: true, keep: ["db-query"] }),
    ).rejects.toThrow("can no longer keep db-query");
    expect(await getExtensionById(id)).toMatchObject({ version: 1, activeVersion: 1 });
  });

  test("a memory write is not kept while an edited copy of a seeded memory script exists", async () => {
    const id = await principalInstall("keep-memory", [DB_QUERY, MEMORY_STORE]);
    const calls = [DB_QUERY, MEMORY_STORE];
    const edited = { name: "dreaming-memtax", scope: "global" as const };
    await upsertScriptByName({
      ...edited,
      scopeId: null,
      source: "export default async function run() { return 1; }\n",
      description: "Edited",
      intent: "Edited",
      signatureJson: "{}",
      isScratch: false,
      typeChecked: true,
      fsMode: "none",
      embeddingMode: "skip",
    });
    try {
      const staged = await installInline(lead(), await bundle("keep-memory", calls, "1.1.0"));
      expect(staged.body).toMatchObject({
        extension: { activeVersion: 1 },
        waitingOperations: ["memory-store"],
      });
      expect(staged.body.autoGrantSkipped).toContain("dreaming-memtax");
      const refused = await activate(lead(), id, 2);
      expect(refused.status).toBe(409);
      expect(refused.body.operations).toEqual(["memory-store"]);
      expect(refused.body.message).toContain("dreaming-memtax");
    } finally {
      await deleteScript({ ...edited, scopeId: null });
    }
    expect((await activate(lead(), id, 2)).body.carriedGrants).toEqual([
      "db-query",
      "memory-store",
    ]);
  });

  test("an uninstall drops the removal records", async () => {
    const id = await principalInstall("removed-uninstall", [DB_QUERY]);
    await change(id, 1, [], ["db-query"]);
    const key = `extension-grant-removed:${id}:db-query`;
    expect(await getStorage().repos.maintenance.getState(key)).toBe("removed");
    await uninstallExtension(id);
    expect(await getStorage().repos.maintenance.getState(key)).toBeNull();
  });
});
