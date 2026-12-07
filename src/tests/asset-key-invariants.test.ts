import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../apps/store";
import { auditAssetKeys } from "../be/asset-key-audit";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createTaskExtended,
  createUser,
  deleteTask,
  deleteTaskAttachment,
  getAssetKeyMappingByProvider,
  getDb,
  getDbClient,
  getTaskById,
  initDb,
  insertTaskAttachment,
  listAssetSummaries,
  moveAssetKey,
  upsertAssetKeyMapping,
} from "../be/db";
import { insertScript } from "../be/scripts/db";
import { createStandaloneScheduleTask } from "../scheduler/scheduler";

const TEST_DB_PATH = "./test-asset-key-invariants.sqlite";

let agentId: string;
let userId: string;
let appId: string;
let scriptId: string;

beforeAll(async () => {
  initDb(TEST_DB_PATH);
  agentId = (await createAgent({ name: "namespace-worker", isLead: false, status: "idle" })).id;
  userId = (await createUser({ name: "Namespace User", email: "namespace@example.com" })).id;
  appId = (
    await createApp({
      name: "Default app",
      definition: { models: {}, pages: {}, defaultPage: "main" } as never,
    })
  ).id;
  scriptId = (
    await insertScript({
      name: "default-script",
      scope: "agent",
      scopeId: agentId,
      source: "export default async function () { return { ok: true }; }",
      description: "Asset namespace test script",
      intent: "Verify script asset keys",
      signatureJson: "{}",
      agentId,
      embeddingMode: "skip",
    })
  ).id;
});

afterAll(() => {
  closeDb();
});

describe("cross-entity asset namespace invariants", () => {
  test("app and script triggers reject malformed keys", async () => {
    for (const [table, id] of [
      ["apps", appId],
      ["scripts", scriptId],
    ] as const) {
      await expect(
        getDbClient().run(`UPDATE ${table} SET "key" = ? WHERE id = ?`, ["Shared/invalid", id]),
      ).rejects.toThrow("invalid asset namespace key");
    }
  });

  test("children inherit a parent namespace unless explicitly overridden", async () => {
    const parent = await createTaskExtended("parent", { agentId, key: "shared/projects/" });
    const child = await createTaskExtended("child", { parentTaskId: parent.id });
    const override = await createTaskExtended("override", {
      parentTaskId: parent.id,
      key: "shared/other/",
    });
    expect(child.key).toBe("shared/projects/");
    expect(override.key).toBe("shared/other/");
  });

  test("schedule dispatch inherits its schedule namespace", async () => {
    const schedule = await createScheduledTask({
      name: "namespaced-schedule",
      key: "shared/automation/",
      intervalMs: 60_000,
      taskTemplate: "scheduled work",
      targetAgentId: agentId,
    });
    expect((await createStandaloneScheduleTask(schedule)).key).toBe("shared/automation/");
  });

  test("agent-fs mappings are transactional metadata and task moves do not change provider paths", async () => {
    const task = await createTaskExtended("mapped task", { agentId, key: "shared/reports/" });
    const attachment = await insertTaskAttachment({
      taskId: task.id,
      agentId,
      name: "report.md",
      kind: "agent-fs",
      path: "thoughts/reports/report.md",
      providerId: "agent-fs",
      providerKey: "thoughts/reports/report.md",
      orgId: "org-1",
      driveId: "drive-1",
    });
    const before = await getAssetKeyMappingByProvider({
      providerId: "agent-fs",
      providerOrgId: "org-1",
      providerDriveId: "drive-1",
      providerKey: "thoughts/reports/report.md",
    });
    expect(before?.key).toBe("shared/reports/");
    expect(before?.sourceEntityId).toBe(attachment.id);
    expect(
      (
        await upsertAssetKeyMapping({
          providerId: "agent-fs",
          providerOrgId: "org-1",
          providerDriveId: "drive-1",
          providerKey: "thoughts/reports/report.md",
          key: "shared/reports/",
        })
      ).sourceEntityType,
    ).toBe("task-attachment");

    const lastUpdatedAt = "2026-01-01T00:00:00.000Z";
    await getDbClient().run("UPDATE agent_tasks SET lastUpdatedAt = ? WHERE id = ?", [
      lastUpdatedAt,
      task.id,
    ]);
    expect(
      await moveAssetKey({
        entityType: "task",
        id: task.id,
        key: "shared/archive/",
        changedBy: userId,
      }),
    ).toEqual({ movedTaskIds: [task.id] });
    expect((await getTaskById(task.id))?.lastUpdatedAt).toBe(lastUpdatedAt);
    expect((await getTaskById(task.id))?.key).toBe("shared/archive/");
    const after = await getAssetKeyMappingByProvider({
      providerId: "agent-fs",
      providerOrgId: "org-1",
      providerDriveId: "drive-1",
      providerKey: "thoughts/reports/report.md",
    });
    expect(after?.key).toBe("shared/archive/");
    expect(after?.providerKey).toBe(before?.providerKey);
    const movedTypes = new Set(
      (
        await getDbClient().query<{ entity_type: string }>(
          "SELECT entity_type FROM asset_key_history WHERE entity_id IN (?, ?)",
          [task.id, before!.id],
        )
      ).map((row) => row.entity_type),
    );
    expect(movedTypes).toEqual(new Set(["task", "file"]));
    await expect(
      moveAssetKey({ entityType: "file", id: before!.id, key: "shared/detached/" }),
    ).rejects.toThrow("move with their parent task");
    expect(auditAssetKeys(getDb()).warningCount).toBe(0);
  });

  test("app and script moves update keys and write typed history rows", async () => {
    expect(
      await moveAssetKey({
        entityType: "app",
        id: appId,
        key: "shared/products/",
        changedBy: userId,
      }),
    ).toEqual({});
    expect(
      await moveAssetKey({
        entityType: "script",
        id: scriptId,
        key: "shared/automation/",
        changedBy: userId,
      }),
    ).toEqual({});

    expect(
      await getDbClient().get<{ key: string }>('SELECT "key" AS key FROM apps WHERE id = ?', [
        appId,
      ]),
    ).toEqual({ key: "shared/products/" });
    expect(
      await getDbClient().get<{ key: string }>('SELECT "key" AS key FROM scripts WHERE id = ?', [
        scriptId,
      ]),
    ).toEqual({ key: "shared/automation/" });
    expect(
      await getDbClient().query<{ entity_type: string; new_key: string }>(
        "SELECT entity_type, new_key FROM asset_key_history WHERE entity_id IN (?, ?) ORDER BY entity_type",
        [appId, scriptId],
      ),
    ).toEqual([
      { entity_type: "app", new_key: "shared/products/" },
      { entity_type: "script", new_key: "shared/automation/" },
    ]);
  });

  test("prefix filters treat SQL wildcard characters as literal key content", async () => {
    const literal = await createTaskExtended("literal wildcard", {
      agentId,
      key: "shared/percent%/",
    });
    const neighbor = await createTaskExtended("wildcard neighbor", {
      agentId,
      key: "shared/percentx/",
    });
    const matches = await listAssetSummaries({
      keyPrefix: "shared/percent%/",
      types: ["task"],
    });
    expect(matches.map((asset) => asset.id)).toContain(literal.id);
    expect(matches.map((asset) => asset.id)).not.toContain(neighbor.id);
  });

  test("shared provider files allow moves and follow only their source task", async () => {
    const first = await createTaskExtended("first attachment owner", {
      agentId,
      key: "shared/first/",
    });
    const source = await createTaskExtended("source attachment owner", {
      agentId,
      key: "shared/source/",
    });
    const provider = {
      providerId: "agent-fs",
      providerOrgId: "shared-org",
      providerDriveId: "shared-drive",
      providerKey: "shared-file.md",
    };
    for (const task of [first, source]) {
      await insertTaskAttachment({
        taskId: task.id,
        name: "shared-file.md",
        kind: "agent-fs",
        providerId: provider.providerId,
        providerKey: provider.providerKey,
        orgId: provider.providerOrgId,
        driveId: provider.providerDriveId,
      });
    }
    const mapping = (await getAssetKeyMappingByProvider(provider))!;
    expect(mapping.key).toBe(source.key);
    const historyBefore = await getDbClient().query(
      "SELECT id FROM asset_key_history WHERE entity_id = ? ORDER BY id",
      [mapping.id],
    );
    expect(auditAssetKeys(getDb()).ok).toBe(true);

    await moveAssetKey({ entityType: "task", id: first.id, key: "shared/first-moved/" });
    expect(await getAssetKeyMappingByProvider(provider)).toEqual(mapping);
    expect(auditAssetKeys(getDb()).ok).toBe(true);
    expect(
      await getDbClient().query(
        "SELECT id FROM asset_key_history WHERE entity_id = ? ORDER BY id",
        [mapping.id],
      ),
    ).toEqual(historyBefore);

    await moveAssetKey({ entityType: "task", id: source.id, key: "shared/source-moved/" });
    expect((await getAssetKeyMappingByProvider(provider))?.key).toBe("shared/source-moved/");
    expect(auditAssetKeys(getDb()).ok).toBe(true);
    expect(
      await getDbClient().query("SELECT entity_type FROM asset_key_history WHERE entity_id = ?", [
        mapping.id,
      ]),
    ).toHaveLength(historyBefore.length + 1);

    await getDbClient().run(
      `UPDATE asset_key_mappings SET "key" = 'shared/no-attaching-task/' WHERE id = ?`,
      [mapping.id],
    );
    const drift = auditAssetKeys(getDb()).issues.filter(
      (issue) => issue.code === "provider-mapping-drift",
    );
    expect(drift).toHaveLength(1);
    expect(drift[0]?.entityId).toBe(mapping.id);
    await expect(
      moveAssetKey({ entityType: "task", id: first.id, key: "shared/blocked/" }),
    ).rejects.toThrow("blocked until");
    await getDbClient().run(
      `UPDATE asset_key_mappings SET "key" = ?, source_entity_type = 'task-attachment', source_entity_id = ? WHERE id = ?`,
      ["shared/source-moved/", mapping.sourceEntityId!, mapping.id],
    );
    expect(auditAssetKeys(getDb()).ok).toBe(true);
  });

  test("a task move takes only the descendants the caller passes", async () => {
    const root = await createTaskExtended("partial root", { agentId, key: "shared/partial/" });
    const checked = await createTaskExtended("checked child", { agentId, parentTaskId: root.id });
    const unchecked = await createTaskExtended("unchecked child", {
      agentId,
      parentTaskId: root.id,
    });

    expect(
      await moveAssetKey({
        entityType: "task",
        id: root.id,
        key: "shared/partial-moved/",
        descendantTaskIds: [checked.id],
      }),
    ).toEqual({ movedTaskIds: [root.id, checked.id] });
    expect((await getTaskById(checked.id))?.key).toBe("shared/partial-moved/");
    expect((await getTaskById(unchecked.id))?.key).toBe("shared/partial/");
  });

  test("deleting the source attachment of a shared file leaves moves open", async () => {
    const [kept, deleted, removed] = await Promise.all(
      ["shared/detach-a/", "shared/detach-b/", "shared/detach-c/"].map((key) =>
        createTaskExtended(`detach ${key}`, { agentId, key }),
      ),
    );
    const other = await createTaskExtended("unrelated move", { agentId, key: "shared/other/" });
    const provider = {
      providerId: "agent-fs",
      providerOrgId: "shared-org",
      providerDriveId: "shared-drive",
      providerKey: "detach.md",
    };
    const attach = (taskId: string) =>
      insertTaskAttachment({
        taskId,
        name: "detach.md",
        kind: "agent-fs",
        providerId: provider.providerId,
        providerKey: provider.providerKey,
        orgId: provider.providerOrgId,
        driveId: provider.providerDriveId,
      });
    await attach(kept!.id);
    const sourceAttachment = await attach(deleted!.id);
    expect((await getAssetKeyMappingByProvider(provider))?.key).toBe("shared/detach-b/");

    expect(await deleteTaskAttachment(sourceAttachment.id)).toBe(true);
    expect(await getAssetKeyMappingByProvider(provider)).toMatchObject({
      key: "shared/detach-b/",
      sourceEntityType: "external",
    });
    expect(auditAssetKeys(getDb()).ok).toBe(true);
    await moveAssetKey({ entityType: "task", id: other.id, key: "shared/other-moved/" });

    await attach(removed!.id);
    expect(await deleteTask(removed!.id)).toBe(true);
    expect(await getAssetKeyMappingByProvider(provider)).toMatchObject({
      key: "shared/detach-c/",
      sourceEntityType: "external",
    });
    expect(auditAssetKeys(getDb()).ok).toBe(true);

    await moveAssetKey({ entityType: "task", id: kept!.id, key: "shared/detach-moved/" });
    expect((await getAssetKeyMappingByProvider(provider))?.key).toBe("shared/detach-moved/");
    expect(auditAssetKeys(getDb()).ok).toBe(true);
  });
});
