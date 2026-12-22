/**
 * Runtime grants (extensions stack, PR 5), the parts the black-box scenario cannot reach:
 * - every grantable operation is a tool the extension SDK exposes (an in-process registry);
 * - on PostgreSQL under tx replay, where each transaction callback runs twice, a grant, an
 *   activation and a revoke write their rows and their run-log entry once, and so do the
 *   automatic grants of an install and an activation.
 * The HTTP surface is covered in scripts/e2e/scenarios/extension-runtime-grants.ts and the
 * repository in packages/storage/test/contract/extensions.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXTENSION_RUNTIME_OPERATIONS,
  EXTENSION_SCOPE_OPERATIONS,
  TASK_CONTENT_READ_OPERATION,
} from "@desplega/extensions/runtime-operations";
import { isTaskContentEvent, REDUCED_TASK_KEYS } from "@desplega/extensions/task-content";
import { sql } from "@desplega/storage";
import { closeDb, initDb } from "../be/db";
import { closeDatabase, startPostgres } from "../be/db/runtime";
import {
  activateExtensionVersionSnapshot,
  installExtension,
  listExtensionRuns,
} from "../be/extensions/db";
import {
  EXTENSION_TASK_CONTENT_GRANT_MARKER,
  upgradeExtensionTaskContentGrants,
} from "../be/extensions/task-content-grant-upgrade";
import { SEED_SCRIPTS, SEEDED_MEMORY_READER_SCRIPTS } from "../be/seed-scripts";
import { getStorage } from "../be/storage";
import { activateVersionWithGrants, installExtensionWithAssets } from "../extensions/lifecycle";
import {
  activeRuntimeGrants,
  changeRuntimeGrants,
  replaceRuntimeGrants,
  revokeRuntimeGrants,
} from "../extensions/runtime-grants";
import { reduceTaskEventPayload, reduceTaskForHook } from "../extensions/task-content";
import { isMcpToolAllowedForScripts } from "../scripts-runtime/sdk-allowlist";
import type { AgentTask } from "../types";
import { loadBundleFixture, markLegacyInstallation } from "./fixtures/extensions/load";

const pgAdminUrl = process.env.STORAGE_TEST_POSTGRES_URL;

describe("runtime grant operations", () => {
  test("list only operations that the extension runtime exposes today", () => {
    const scopeOps = new Set<string>(EXTENSION_SCOPE_OPERATIONS);
    for (const operation of EXTENSION_RUNTIME_OPERATIONS) {
      if (scopeOps.has(operation)) {
        expect(isMcpToolAllowedForScripts(operation)).toBe(false);
        continue;
      }
      expect(isMcpToolAllowedForScripts(operation)).toBe(true);
    }
    for (const kvTool of ["kv-get", "kv-set", "kv-incr", "kv-delete"]) {
      expect(isMcpToolAllowedForScripts(kvTool)).toBe(true);
    }
  });

  test("SEEDED_MEMORY_READER_SCRIPTS lists every seeded script that references agent_memory", () => {
    const expected = SEED_SCRIPTS.filter((script) => /agent_memory/i.test(script.source))
      .map((script) => script.name)
      .sort();
    expect([...SEEDED_MEMORY_READER_SCRIPTS].sort()).toEqual(expected);
  });
});

describe("task-content-read reduced task shape", () => {
  const fullTask = {
    id: "11111111-1111-4111-8111-111111111111",
    key: "users/u-1/secret-key",
    agentId: "worker-1",
    creatorAgentId: "lead-1",
    task: "Secret prompt text with customer data",
    title: "Derived title from secret prompt",
    status: "completed" as const,
    source: "slack" as const,
    routingNote: "Private routing note",
    taskType: "bug",
    tags: ["urgent", "backend"],
    priority: 80,
    dependsOn: ["dep-1"],
    onDependencyFailed: "cascade" as const,
    createdAt: "2026-12-21T10:00:00.000Z",
    lastUpdatedAt: "2026-12-21T10:05:00.000Z",
    finishedAt: "2026-12-21T10:05:00.000Z",
    notifiedAt: "2026-12-21T10:06:00.000Z",
    offeredAt: "2026-12-21T10:01:00.000Z",
    acceptedAt: "2026-12-21T10:02:00.000Z",
    deferredAt: "2026-12-21T10:03:00.000Z",
    deferredUntil: "2026-12-21T10:04:00.000Z",
    poolWakeAt: "2026-12-21T10:04:30.000Z",
    parentTaskId: "22222222-2222-4222-8222-222222222222",
    output: "Secret task output",
    progress: "Secret progress text",
    failureReason: "Secret failure details",
    rejectionReason: "Secret rejection reason",
    requestedByUserId: "user-secret-1",
    slackUserId: "U_SECRET",
    slackChannelId: "C_SECRET",
    slackThreadTs: "1700000000.000100",
    slackReplySent: true,
    vcsAuthor: "alice",
    vcsRepo: "acme/private",
    metadata: { secretNote: "do not leak" },
    followUpConfig: { instructions: "private follow-up" },
    outputSchema: { type: "object" },
    dir: "/workspace/private",
    contextKey: "slack:C_SECRET:1700000000.000100",
    wasPaused: false,
    attachments: [{ name: "invoice.pdf" }],
  } as AgentTask & { attachments: unknown[] };

  test("reduceTaskForHook keeps only the allowlist and omits content fields instead of blanking them", () => {
    const reduced = reduceTaskForHook(fullTask);
    expect(Object.keys(reduced).sort()).toEqual([...REDUCED_TASK_KEYS].sort());
    expect(reduced).toEqual({
      id: fullTask.id,
      status: "completed",
      createdAt: fullTask.createdAt,
      lastUpdatedAt: fullTask.lastUpdatedAt,
      finishedAt: fullTask.finishedAt,
      notifiedAt: fullTask.notifiedAt,
      offeredAt: fullTask.offeredAt,
      acceptedAt: fullTask.acceptedAt,
      deferredAt: fullTask.deferredAt,
      deferredUntil: fullTask.deferredUntil,
      poolWakeAt: fullTask.poolWakeAt,
      agentId: "worker-1",
      parentTaskId: fullTask.parentTaskId,
      taskType: "bug",
      tags: ["urgent", "backend"],
      source: "slack",
      creatorAgentId: "lead-1",
    });
    for (const omitted of [
      "task",
      "title",
      "output",
      "progress",
      "failureReason",
      "rejectionReason",
      "requestedByUserId",
      "slackUserId",
      "slackChannelId",
      "vcsAuthor",
      "metadata",
      "followUpConfig",
      "dir",
      "key",
      "routingNote",
      "contextKey",
      "attachments",
    ]) {
      expect(omitted in reduced).toBe(false);
      expect((reduced as Record<string, unknown>)[omitted]).toBeUndefined();
    }
    // Clones tags so hook mutations cannot alter the source row.
    reduced.tags.push("mutated");
    expect(fullTask.tags).toEqual(["urgent", "backend"]);
  });

  test("reduceTaskEventPayload strips event-level content on all 14 gated events and leaves pre.task.create intact", () => {
    expect(isTaskContentEvent("pre.task.create")).toBe(false);
    const preCreate = {
      options: { source: "api" as const },
      description: "Keep me",
      origin: "rest" as const,
    };
    expect(reduceTaskEventPayload("pre.task.create", preCreate)).toBe(preCreate);

    const completed = reduceTaskEventPayload("post.task.completed", {
      task: fullTask,
      output: "secret",
    });
    expect("output" in completed).toBe(false);
    expect(completed.task.id).toBe(fullTask.id);
    expect("task" in completed.task).toBe(false);

    const failed = reduceTaskEventPayload("post.task.failed", {
      task: fullTask,
      failureReason: "boom",
    });
    expect("failureReason" in failed).toBe(false);

    const progress = reduceTaskEventPayload("post.task.progress", {
      task: fullTask,
      progress: "50%",
    });
    expect("progress" in progress).toBe(false);

    const skipped = reduceTaskEventPayload("post.task.skipped", {
      task: fullTask,
      reason: "skip note",
    });
    expect("reason" in skipped).toBe(false);

    const superseded = reduceTaskEventPayload("post.task.superseded", {
      task: fullTask,
      supersededBy: "resume-1",
    });
    expect(superseded.supersededBy).toBe("resume-1");
    expect("task" in superseded.task).toBe(false);

    const reopened = reduceTaskEventPayload("post.task.reopened", {
      task: fullTask,
      previousStatus: "failed",
      previousAgentId: "worker-1",
      previousFailureReason: "secret error",
      reason: "user asked to retry",
    });
    expect(reopened).toEqual({
      task: reduceTaskForHook(fullTask),
      previousStatus: "failed",
      previousAgentId: "worker-1",
    });

    const budget = reduceTaskEventPayload("post.task.budgetRefused", {
      task: fullTask,
      agentId: "worker-1",
      cause: "agent",
      agentSpendUsd: 12,
      agentBudgetUsd: 10,
      resetAt: "2026-12-22T00:00:00.000Z",
      extraSecretField: "must not leak",
    } as never);
    expect(budget).toEqual({
      task: reduceTaskForHook(fullTask),
      agentId: "worker-1",
      cause: "agent",
      agentSpendUsd: 12,
      agentBudgetUsd: 10,
      resetAt: "2026-12-22T00:00:00.000Z",
    });
    expect("extraSecretField" in budget).toBe(false);

    const blocked = reduceTaskEventPayload("post.task.blocked", {
      extension: { id: "e1", name: "gate" },
      reason: "Blocked because text had secret",
      origin: "slack",
      source: "slack",
      requester: { userId: "u-1", agentId: "a-1", slackUserId: "U1" },
      context: {
        contextKey: "slack:C1:1",
        scheduleId: "sched-1",
        workflowRunId: "run-1",
        workflowRunStepId: "step-1",
        parentTaskId: "parent-1",
        vcsRepo: "acme/private",
        vcsNumber: 42,
        slackChannelId: "C1",
        slackThreadTs: "1.2",
      },
      description: "Secret blocked task description",
    });
    expect(blocked).toEqual({
      extension: { id: "e1", name: "gate" },
      origin: "slack",
      source: "slack",
      requester: { agentId: "a-1" },
      context: {
        scheduleId: "sched-1",
        workflowRunId: "run-1",
        workflowRunStepId: "step-1",
        parentTaskId: "parent-1",
      },
    });

    const followUp = reduceTaskEventPayload("pre.task.followUp", {
      completedTask: fullTask,
      status: "completed",
      output: "secret output",
      failureReason: "secret fail",
      workerAgentId: "worker-1",
      leadAgentId: "lead-1",
      summary: "Secret follow-up summary",
    });
    expect(followUp).toEqual({
      completedTask: reduceTaskForHook(fullTask),
      status: "completed",
      workerAgentId: "worker-1",
      leadAgentId: "lead-1",
    });

    const steer = reduceTaskEventPayload("pre.task.steer", {
      task: fullTask,
      message: "Secret steering instructions",
      mode: "queue",
      source: "slack",
      sender: { kind: "user", userId: "u-1", agentId: "a-1" },
      messageTimestamps: ["1.2"],
      slack: { channelId: "C1", threadTs: "1.1", userId: "U1" },
    });
    expect(steer).toEqual({
      task: reduceTaskForHook(fullTask),
      mode: "queue",
      source: "slack",
      sender: { kind: "user", agentId: "a-1" },
    });

    const heartbeat = reduceTaskEventPayload("pre.heartbeat.remediate", {
      task: fullTask,
      session: {
        id: "33333333-3333-4333-8333-333333333333",
        agentId: "worker-1",
        taskId: fullTask.id,
        triggerType: "task_assigned",
        inboxMessageId: null,
        taskDescription: "Secret session description",
        runnerSessionId: "r-1",
        providerSessionId: "p-1",
        startedAt: "2026-12-21T10:00:00.000Z",
        lastHeartbeatAt: "2026-12-21T10:01:00.000Z",
      },
      classification: "stale-session",
      proposedAction: "supersede-resume",
      reason: "Task stalled",
      taskAgeMs: 60_000,
      sessionHeartbeatAgeMs: 30_000,
    });
    expect("task" in heartbeat.task).toBe(false);
    expect("taskDescription" in (heartbeat.session ?? {})).toBe(false);
    expect(heartbeat.session?.id).toBe("33333333-3333-4333-8333-333333333333");
    expect(heartbeat.proposedAction).toBe("supersede-resume");
  });
});

describe("one-time task-content-read boot upgrade (SQLite)", () => {
  const dbPath = join(tmpdir(), `ext-task-content-upgrade-${Date.now()}-${process.pid}.sqlite`);

  beforeAll(() => {
    initDb(dbPath);
  });

  afterAll(() => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(dbPath + suffix, { force: true });
    }
  });

  test("grants active and stored principal versions once, skips legacy, and never restores a removed grant", async () => {
    const base = await loadBundleFixture("minimal");
    const principalV1 = (
      await installExtension({
        ...base,
        manifest: { ...base.manifest, name: "pre-principal", description: "v1" },
      })
    ).extension;
    const principalV2 = (
      await installExtension({
        ...base,
        manifest: { ...base.manifest, name: "pre-principal", description: "v2" },
        activate: false,
      })
    ).extension;
    const legacyExt = (
      await installExtension({
        ...base,
        manifest: { ...base.manifest, name: "pre-legacy", description: "legacy" },
      })
    ).extension;
    await markLegacyInstallation(legacyExt.id);
    await getStorage().executor.run(
      sql`UPDATE extension_versions SET "identityMode" = 'legacy' WHERE "extensionId" = ${legacyExt.id}`,
    );
    // A legacy extension with a staged principal version.
    const legacyWithStaged = (
      await installExtension({
        ...base,
        manifest: { ...base.manifest, name: "pre-legacy-staged", description: "v1" },
      })
    ).extension;
    await markLegacyInstallation(legacyWithStaged.id);
    await getStorage().executor.run(
      sql`UPDATE extension_versions SET "identityMode" = 'legacy' WHERE "extensionId" = ${legacyWithStaged.id} AND version = 1`,
    );
    const legacyStagedV2 = (
      await installExtension({
        ...base,
        manifest: { ...base.manifest, name: "pre-legacy-staged", description: "v2" },
        activate: false,
      })
    ).extension;

    expect(await upgradeExtensionTaskContentGrants()).toBe(true);
    expect(await getStorage().repos.maintenance.getState(EXTENSION_TASK_CONTENT_GRANT_MARKER)).toBe(
      "complete",
    );

    const { extensions } = getStorage().repos;
    // Active v1 and staged v2 of the principal extension both receive task-content-read.
    expect(
      (await extensions.listPermissions(principalV1.id, 1, principalV1.contentHash)).map(
        (r) => r.operation,
      ),
    ).toEqual([TASK_CONTENT_READ_OPERATION]);
    expect(
      (await extensions.listPermissions(principalV1.id, 2, principalV2.contentHash)).map(
        (r) => r.operation,
      ),
    ).toEqual([TASK_CONTENT_READ_OPERATION]);
    // Pure legacy extension stays untouched.
    expect(await extensions.listPermissions(legacyExt.id, 1, legacyExt.contentHash)).toEqual([]);
    // Legacy v1 untouched; its staged principal v2 receives task-content-read.
    expect(
      await extensions.listPermissions(legacyWithStaged.id, 1, legacyWithStaged.contentHash),
    ).toEqual([]);
    expect(
      (await extensions.listPermissions(legacyWithStaged.id, 2, legacyStagedV2.contentHash)).map(
        (r) => r.operation,
      ),
    ).toEqual([TASK_CONTENT_READ_OPERATION]);

    // Admin removes the grant from principalV1 (which also clears staged v2, keeping other grants).
    await replaceRuntimeGrants({
      extensionId: principalV1.id,
      version: 2,
      contentHash: principalV2.contentHash,
      operations: ["db-query", TASK_CONTENT_READ_OPERATION],
      actor: "admin-1",
    });
    await changeRuntimeGrants({
      extensionId: principalV1.id,
      version: 1,
      contentHash: principalV1.contentHash,
      add: [],
      remove: [TASK_CONTENT_READ_OPERATION],
      actor: "admin-1",
    });
    // Removing task-content-read cleared every stored version, while db-query stayed on v2.
    expect(await extensions.listPermissions(principalV1.id, 1, principalV1.contentHash)).toEqual(
      [],
    );
    expect(
      (await extensions.listPermissions(principalV1.id, 2, principalV2.contentHash)).map(
        (r) => r.operation,
      ),
    ).toEqual(["db-query"]);

    // PUT removal also clears task-content-read across every stored version, leaving other grants intact.
    await replaceRuntimeGrants({
      extensionId: principalV1.id,
      version: 1,
      contentHash: principalV1.contentHash,
      operations: ["get-config", TASK_CONTENT_READ_OPERATION],
      actor: "admin-1",
    });
    await replaceRuntimeGrants({
      extensionId: principalV1.id,
      version: 2,
      contentHash: principalV2.contentHash,
      operations: ["db-query", TASK_CONTENT_READ_OPERATION],
      actor: "admin-1",
    });
    await replaceRuntimeGrants({
      extensionId: principalV1.id,
      version: 1,
      contentHash: principalV1.contentHash,
      operations: ["get-config"],
      actor: "admin-1",
    });
    expect(
      (await extensions.listPermissions(principalV1.id, 1, principalV1.contentHash)).map(
        (r) => r.operation,
      ),
    ).toEqual(["get-config"]);
    expect(
      (await extensions.listPermissions(principalV1.id, 2, principalV2.contentHash)).map(
        (r) => r.operation,
      ),
    ).toEqual(["db-query"]);

    const afterDeploy = (
      await installExtension({
        ...base,
        manifest: { ...base.manifest, name: "installed-after-deploy", description: "new" },
      })
    ).extension;

    // Second boot must NOT restore the removed grant and must NOT grant post-deploy installs.
    expect(await upgradeExtensionTaskContentGrants()).toBe(true);
    expect(
      (await extensions.listPermissions(principalV1.id, 1, principalV1.contentHash)).map(
        (r) => r.operation,
      ),
    ).toEqual(["get-config"]);
    expect(
      (await extensions.listPermissions(principalV1.id, 2, principalV2.contentHash)).map(
        (r) => r.operation,
      ),
    ).toEqual(["db-query"]);
    expect(await extensions.listPermissions(afterDeploy.id, 1, afterDeploy.contentHash)).toEqual(
      [],
    );
  });
});

describe.skipIf(!pgAdminUrl)("runtime grants on Postgres under tx replay", () => {
  const database = `st_ext_grants_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const saved = ["DATABASE_URL", "SWARM_DATA_DIR", "STORAGE_TX_REPLAY"].map(
    (key) => [key, process.env[key]] as const,
  );
  let dataDir = "";

  beforeAll(async () => {
    const admin = new Bun.SQL(pgAdminUrl!);
    try {
      await admin.unsafe(
        `CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
      );
    } finally {
      await admin.close();
    }
    const url = new URL(pgAdminUrl!);
    url.pathname = `/${database}`;
    dataDir = mkdtempSync(join(tmpdir(), "ext-grants-pg-"));
    process.env.DATABASE_URL = url.toString();
    process.env.SWARM_DATA_DIR = dataDir;
    // Every transaction runs its callback twice: a side effect in it shows up twice.
    process.env.STORAGE_TX_REPLAY = "1";
    await startPostgres();
  });

  afterAll(async () => {
    await closeDatabase();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dataDir, { recursive: true, force: true });
    const admin = new Bun.SQL(pgAdminUrl!);
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await admin.close();
    }
  });

  test("grant, activation and revoke each write once", async () => {
    const bundle = await loadBundleFixture("minimal");
    const install = async (description: string) =>
      (await installExtension({ ...bundle, manifest: { ...bundle.manifest, description } }))
        .extension;
    const v1 = await install("v1");
    const grantEvents = async () =>
      (await listExtensionRuns(v1.id))
        .map((run) => run.event)
        .filter((event) => event.startsWith("lifecycle.runtime-grants."));

    const granted = await replaceRuntimeGrants({
      extensionId: v1.id,
      version: 1,
      contentHash: v1.contentHash,
      operations: ["get-config", "db-query"],
      actor: "admin-user",
    });
    expect(granted).toMatchObject({
      activeVersion: 1,
      operations: ["db-query", "get-config"],
      grantedBy: "admin-user",
    });
    expect(await grantEvents()).toEqual(["lifecycle.runtime-grants.replaced"]);

    // A staged version keeps the grants; activating it drops them inside the replayed write.
    const v2 = await install("v2");
    expect((await activeRuntimeGrants(v1)).operations).toEqual(["db-query", "get-config"]);
    await activateExtensionVersionSnapshot(v1.id, 2);
    expect(await activeRuntimeGrants({ id: v1.id, activeVersion: 2 })).toMatchObject({
      activeContentHash: v2.contentHash,
      operations: [],
    });
    await activateExtensionVersionSnapshot(v1.id, 1);
    expect((await activeRuntimeGrants(v1)).operations).toEqual([]);

    await replaceRuntimeGrants({
      extensionId: v1.id,
      version: 1,
      contentHash: v1.contentHash,
      operations: ["get-tasks"],
      actor: "admin-user",
    });
    expect(await revokeRuntimeGrants(v1.id)).toMatchObject({ operations: [], grantedBy: null });
    expect(await grantEvents()).toEqual([
      "lifecycle.runtime-grants.revoked",
      "lifecycle.runtime-grants.replaced",
      "lifecycle.runtime-grants.replaced",
    ]);
  });

  test("the automatic grants of an install and an activation each write once", async () => {
    const base = await loadBundleFixture("minimal");
    const bundle = (version: string, calls: string[]) => ({
      manifest: { ...base.manifest, name: "auto-grants", version },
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
    });
    const installed = await installExtensionWithAssets({
      ...bundle("1.0.0", ['ctx.swarm.db_query({ sql: "SELECT 1" })']),
      grant: { consent: "admin", operations: ["db-query"], actor: "admin-user" },
    });
    expect(installed.autoGranted).toEqual(["db-query"]);
    const id = installed.extension.id;
    const rows = (version: number, hash: string) =>
      getStorage().repos.extensions.listPermissions(id, version, hash);
    expect(
      (await rows(1, installed.extension.contentHash)).map((row) => [
        row.operation,
        row.created_by,
      ]),
    ).toEqual([["db-query", "admin-user"]]);

    const staged = await installExtensionWithAssets(
      bundle("1.1.0", [
        'ctx.swarm.db_query({ sql: "SELECT 1" })',
        'ctx.swarm.config_get({ key: "X" })',
      ]),
    );
    expect(staged.extension).toMatchObject({ version: 2, activeVersion: 1 });
    const activated = await activateVersionWithGrants(id, 2, {
      by: "admin-user",
      grant: { actor: "admin-user", callerMayGrant: () => true },
    });
    expect(activated.autoGranted).toEqual(["db-query", "get-config"]);
    expect(activated.extension.activeVersion).toBe(2);
    expect((await rows(2, staged.extension.contentHash)).map((row) => row.operation)).toEqual([
      "db-query",
      "get-config",
    ]);
    expect(
      (await listExtensionRuns(id))
        .map((run) => run.event)
        .filter((event) => event.startsWith("lifecycle.runtime-grants.")),
    ).toEqual(["lifecycle.runtime-grants.consented", "lifecycle.runtime-grants.consented"]);
  });

  test("an upgrade keeps the grants of the active version once, and never a removed one", async () => {
    const base = await loadBundleFixture("minimal");
    const bundle = (version: string) => ({
      manifest: { ...base.manifest, name: "kept-grants", version },
      files: base.files,
    });
    const operations = ["db-query", "get-config"];
    const v1 = await installExtensionWithAssets({
      ...bundle("1.0.0"),
      grant: { consent: "admin", operations, actor: "admin-user" },
    });
    const id = v1.extension.id;
    const v2 = await installExtensionWithAssets({
      ...bundle("1.1.0"),
      activate: true,
      keep: operations,
    });
    expect(v2).toMatchObject({
      autoGranted: [],
      carriedGrants: operations,
      extension: { activeVersion: 2 },
    });
    const kept = await getStorage().repos.extensions.listPermissions(
      id,
      2,
      v2.extension.contentHash,
    );
    expect(kept.map((row) => [row.operation, row.created_by])).toEqual([
      ["db-query", "admin-user"],
      ["get-config", "admin-user"],
    ]);
    expect(
      (await listExtensionRuns(id)).filter(
        (run) => run.event === "lifecycle.runtime-grants.carried",
      ),
    ).toHaveLength(1);

    await changeRuntimeGrants({
      extensionId: id,
      version: 2,
      contentHash: v2.extension.contentHash,
      add: [],
      remove: ["get-config"],
      actor: "admin-user",
    });
    // The caller still expects get-config: the install rolls back.
    await expect(
      installExtensionWithAssets({ ...bundle("1.2.0"), activate: true, keep: operations }),
    ).rejects.toThrow("can no longer keep get-config");
    expect(await activeRuntimeGrants({ id, activeVersion: 2 })).toMatchObject({
      operations: ["db-query"],
      staged: null,
    });
  });

  test("the one-time task-content-read upgrade is idempotent and does not restore a removed grant", async () => {
    const base = await loadBundleFixture("minimal");
    const existing = (
      await installExtension({
        ...base,
        manifest: { ...base.manifest, name: "pg-preexisting", description: "v1" },
      })
    ).extension;
    expect(await upgradeExtensionTaskContentGrants()).toBe(true);
    expect((await activeRuntimeGrants(existing)).operations).toEqual([TASK_CONTENT_READ_OPERATION]);
    await changeRuntimeGrants({
      extensionId: existing.id,
      version: 1,
      contentHash: existing.contentHash,
      add: [],
      remove: [TASK_CONTENT_READ_OPERATION],
      actor: "admin-user",
    });
    expect(await upgradeExtensionTaskContentGrants()).toBe(true);
    expect((await activeRuntimeGrants(existing)).operations).toEqual([]);
  });
});
