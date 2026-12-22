import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ExtensionsRepository, NewExtension, Storage } from "../../src";
import { sql } from "../../src";
import type { ContractEngine } from "./env";

const T0 = "2026-11-21T10:00:00.000Z";

function newExtension(overrides: Partial<NewExtension> = {}): NewExtension {
  const id = overrides.id ?? crypto.randomUUID();
  return {
    id,
    name: `ext-${id.slice(0, 8)}`,
    description: "d",
    runtime: "api",
    manifestJson: '{"name":"x"}',
    contentHash: "h1",
    priority: 100,
    configJson: "{}",
    createdByAgentId: "agent-a",
    actor: "user-1",
    now: T0,
    ...overrides,
  };
}

export function extensionsContract(engine: ContractEngine): void {
  describe(`extensions repository [${engine.name}]`, () => {
    let storage: Storage;
    let repo: ExtensionsRepository;

    beforeEach(async () => {
      storage = await engine.fresh();
      repo = storage.repos.extensions;
    });
    afterEach(async () => {
      await engine.release(storage);
    });

    test("insert returns the row in the stored value shape", async () => {
      const row = await repo.insert(newExtension({ id: "e1", name: "alpha" }));
      expect(row).toMatchObject({
        id: "e1",
        name: "alpha",
        version: 1,
        activeVersion: 1,
        enabled: 0,
        status: "disabled",
        consecutiveFailures: 0,
        lastError: null,
        agentId: null,
        createdByAgentId: "agent-a",
        created_by: "user-1",
        updated_by: "user-1",
        createdAt: T0,
        updatedAt: T0,
      });
      expect(await repo.findByName("alpha")).toEqual(row);
      expect(await repo.findById("e1")).toEqual(row);
      expect(await repo.findById("missing")).toBeNull();
    });

    test("list orders by priority, then name in byte order", async () => {
      await repo.insert(newExtension({ name: "b", priority: 5 }));
      await repo.insert(newExtension({ name: "a", priority: 5 }));
      await repo.insert(newExtension({ name: "Z", priority: 5 }));
      await repo.insert(newExtension({ name: "c", priority: 1 }));
      expect((await repo.list()).map((row) => row.name)).toEqual(["c", "Z", "a", "b"]);
    });

    test("updateColumns sets flags and owner drafts only", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      const enabled = await repo.updateColumns(
        "e1",
        { enabled: true, status: "enabled" },
        { actor: "u2", now: "2026-11-21T11:00:00.000Z" },
      );
      expect(enabled).toMatchObject({ enabled: 1, status: "enabled", updated_by: "u2" });
      // An enabled extension is no longer the owner's draft.
      expect(
        await repo.updateColumns("e1", { priority: 1 }, { actor: "u3", now: T0 }, "agent-a"),
      ).toBeNull();
      await repo.updateColumns("e1", { enabled: false }, { actor: "u2", now: T0 });
      expect(
        await repo.updateColumns("e1", { priority: 1 }, { actor: "u3", now: T0 }, "agent-b"),
      ).toBeNull();
      expect(
        await repo.updateColumns("e1", { priority: 1 }, { actor: "u3", now: T0 }, "agent-a"),
      ).toMatchObject({ priority: 1, enabled: 0 });
    });

    test("recordFailure disables at the threshold, and counts only the active version", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      await repo.updateColumns(
        "e1",
        { enabled: true, status: "enabled" },
        { actor: null, now: T0 },
      );
      const first = await repo.recordFailure("e1", 1, "boom", 2, T0);
      expect(first).toMatchObject({ consecutiveFailures: 1, enabled: 1, status: "enabled" });
      // A failure of version 2, which is not active, changes nothing.
      expect(await repo.recordFailure("e1", 2, "stale", 2, T0)).toBeNull();
      expect(await repo.findById("e1")).toMatchObject({
        consecutiveFailures: 1,
        lastError: "boom",
      });
      const second = await repo.recordFailure("e1", 1, "boom2", 2, T0);
      expect(second).toMatchObject({
        consecutiveFailures: 2,
        enabled: 0,
        status: "auto-disabled",
        lastError: "boom2",
      });
    });

    test("delete honours the owner draft rule", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      expect(await repo.delete("e1", "agent-b")).toBe(0);
      expect(await repo.delete("e1", "agent-a")).toBe(1);
      expect(await repo.findById("e1")).toBeNull();
    });

    test("files, versions and assets round trip in a stated order", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      for (const path of ["b.ts", "a.ts", "B.ts"]) {
        await repo.insertFile({
          id: crypto.randomUUID(),
          extensionId: "e1",
          path,
          content: `// ${path}`,
          contentHash: path,
          actor: null,
        });
      }
      expect((await repo.listFiles("e1")).map((file) => file.path)).toEqual([
        "B.ts",
        "a.ts",
        "b.ts",
      ]);
      await repo.deleteFiles("e1");
      expect(await repo.listFiles("e1")).toEqual([]);

      for (const version of [1, 3, 2]) {
        await repo.insertVersion({
          id: crypto.randomUUID(),
          extensionId: "e1",
          version,
          manifestJson: "{}",
          filesJson: "{}",
          contentHash: `h${version}`,
          changedByAgentId: null,
          changedAt: T0,
          changeReason: null,
          identityMode: "principal",
          actor: null,
        });
      }
      expect((await repo.listVersions("e1")).map((row) => row.version)).toEqual([3, 2, 1]);
      expect(await repo.getVersion("e1", 2)).toMatchObject({ contentHash: "h2" });

      const asset = {
        extensionId: "e1",
        kind: "script",
        name: "s1",
        assetId: "a1",
        seededHash: "x",
        state: "managed" as const,
        enabledBefore: null,
        actor: null,
        now: T0,
      };
      await repo.upsertAsset({ ...asset, id: "as1" });
      await repo.upsertAsset({ ...asset, id: "as2", assetId: "a2", enabledBefore: 1 });
      await repo.upsertAsset({ ...asset, id: "as3", kind: "skill", name: "k" });
      const assets = await repo.listAssets("e1");
      expect(assets.map((row) => [row.id, row.kind, row.assetId, row.enabledBefore])).toEqual([
        ["as1", "script", "a2", 1],
        ["as3", "skill", "a1", null],
      ]);
      await repo.setAssetEnabledBefore("as1", null, "u", T0);
      await repo.deleteAsset("as3");
      expect((await repo.listAssets("e1")).map((row) => row.enabledBefore)).toEqual([null]);
    });

    test("asset state defaults to managed and an upsert sets it both ways", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      // A row written before the state column existed: the column default applies.
      await storage.executor.run(sql`
        INSERT INTO extension_assets (id, "extensionId", kind, "assetId", name, "seededHash", "createdAt", "updatedAt")
        VALUES ('as0', 'e1', 'schedule', 'a0', 'old', 'legacy', ${T0}, ${T0})`);
      expect((await repo.listAssets("e1")).map((row) => [row.id, row.state])).toEqual([
        ["as0", "managed"],
      ]);

      const asset = {
        id: "as1",
        extensionId: "e1",
        kind: "script",
        name: "s1",
        assetId: "a1",
        seededHash: "h1",
        state: "replaced" as const,
        enabledBefore: 1,
        actor: "u1",
        now: T0,
      };
      await repo.upsertAsset(asset);
      expect((await repo.listAssets("e1")).find((row) => row.id === "as1")).toMatchObject({
        state: "replaced",
        seededHash: "h1",
        enabledBefore: 1,
      });
      // The conflict update writes the state too, in either direction.
      await repo.upsertAsset({ ...asset, id: "ignored", seededHash: "h2", state: "managed" });
      expect((await repo.listAssets("e1")).find((row) => row.name === "s1")).toMatchObject({
        id: "as1",
        state: "managed",
        seededHash: "h2",
      });
      await repo.upsertAsset({ ...asset, id: "ignored", state: "replaced" });
      expect((await repo.listAssets("e1")).map((row) => [row.name, row.state])).toEqual([
        ["old", "managed"],
        ["s1", "replaced"],
      ]);
    });

    test("asset owners match kind, asset ID and name, managed rows first", async () => {
      await repo.insert(newExtension({ id: "e1", name: "alpha" }));
      await repo.insert(newExtension({ id: "e2", name: "beta" }));
      const asset = {
        kind: "schedule",
        seededHash: "h",
        enabledBefore: null,
        actor: null,
        now: T0,
      };
      await repo.upsertAsset({
        ...asset,
        id: "r1",
        extensionId: "e1",
        assetId: "a1",
        name: "daily",
        state: "replaced",
      });
      await repo.upsertAsset({
        ...asset,
        id: "r2",
        extensionId: "e2",
        assetId: "a1",
        name: "daily",
        state: "managed",
      });
      await repo.upsertAsset({
        ...asset,
        id: "r3",
        extensionId: "e1",
        assetId: "a2",
        name: "weekly",
        state: "managed",
      });

      expect(await repo.findAssetOwner("schedule", "a1", "daily")).toMatchObject({
        id: "r2",
        extensionId: "e2",
        extensionName: "beta",
        state: "managed",
      });
      // A renamed asset, another kind and an unknown ID have no owner.
      expect(await repo.findAssetOwner("schedule", "a2", "renamed")).toBeNull();
      expect(await repo.findAssetOwner("workflow", "a2", "weekly")).toBeNull();
      expect(await repo.findAssetOwner("schedule", "missing", "daily")).toBeNull();

      expect(await repo.listAssetOwners("schedule", [])).toEqual([]);
      const owners = await repo.listAssetOwners("schedule", ["a2", "a1", "a1", "missing"]);
      expect(owners.map((row) => [row.id, row.extensionName, row.name, row.state])).toEqual([
        ["r2", "beta", "daily", "managed"],
        ["r3", "alpha", "weekly", "managed"],
        ["r1", "alpha", "daily", "replaced"],
      ]);
      const many = Array.from({ length: 1_200 }, (_, index) => `x${index}`);
      expect(await repo.listAssetOwners("schedule", [...many, "a2"])).toHaveLength(1);
    });

    test("runs: newest first, ties in reverse insertion order, prune keeps the newest", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const id = `r${i}`;
        ids.push(id);
        await repo.insertRun({
          id,
          extensionId: "e1",
          version: 1,
          event: "pre",
          action: "continue",
          durationMs: i,
          message: null,
          agentId: null,
          subject: null,
          // r1..r3 share one timestamp: the tie order must be reverse insertion.
          createdAt:
            i === 0 ? T0 : i === 4 ? "2026-11-21T12:00:00.000Z" : "2026-11-21T11:00:00.000Z",
        });
      }
      expect((await repo.listRuns("e1", 10)).map((row) => row.id)).toEqual([
        "r4",
        "r3",
        "r2",
        "r1",
        "r0",
      ]);
      expect((await repo.listRuns("e1", 2)).map((row) => row.id)).toEqual(["r4", "r3"]);
      await repo.pruneRuns("e1", 3);
      expect((await repo.listRuns("e1", 10)).map((row) => row.id)).toEqual(["r4", "r3", "r2"]);
    });

    test("adding runtime grants inserts only the new operations and keeps the existing rows", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      const T1 = "2026-11-21T13:00:00.000Z";
      expect(
        await repo.replacePermissions({
          extensionId: "e1",
          version: 1,
          contentHash: "h1",
          operations: ["get-tasks"],
          actor: "admin",
          now: T0,
        }),
      ).toBe(true);
      const add = (extensionId: string, operations: string[]) =>
        repo.addPermissions({
          extensionId,
          version: 1,
          contentHash: "h1",
          operations,
          actor: null,
          now: T1,
        });
      expect(await add("e1", ["get-tasks", "db-query", "db-query"])).toEqual(["db-query"]);
      expect(await repo.listPermissions("e1", 1, "h1")).toEqual([
        {
          extensionId: "e1",
          version: 1,
          operation: "db-query",
          contentHash: "h1",
          created_by: null,
          updated_by: null,
          createdAt: T1,
        },
        {
          extensionId: "e1",
          version: 1,
          operation: "get-tasks",
          contentHash: "h1",
          created_by: "admin",
          updated_by: "admin",
          createdAt: T0,
        },
      ]);
      expect(await add("e1", ["db-query"])).toEqual([]);
      // A missing extension takes none.
      expect(await add("missing", ["db-query"])).toBeNull();
    });

    test("changing runtime grants adds and removes only the named operations", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      const T1 = "2026-11-21T13:00:00.000Z";
      await repo.replacePermissions({
        extensionId: "e1",
        version: 1,
        contentHash: "h1",
        operations: ["get-tasks", "slack-post"],
        actor: "admin",
        now: T0,
      });
      const change = (extensionId: string, add: string[], remove: string[]) =>
        repo.changePermissions({
          extensionId,
          version: 1,
          contentHash: "h1",
          add,
          remove,
          actor: "other",
          now: T1,
        });
      // slack-post is not named: it stays, as a grant that another admin set since a read would.
      // It reports only the rows it changed: get-tasks exists and get-config is absent.
      expect(await change("e1", ["db-query", "get-tasks"], ["get-config"])).toEqual({
        operations: ["db-query", "get-tasks", "slack-post"],
        added: ["db-query"],
        removed: [],
      });
      const rows = await repo.listPermissions("e1", 1, "h1");
      // An added grant that exists keeps its row.
      expect(rows.find((row) => row.operation === "db-query")?.created_by).toBe("other");
      expect(rows.find((row) => row.operation === "get-tasks")?.created_by).toBe("admin");
      expect(rows.find((row) => row.operation === "slack-post")?.created_by).toBe("admin");
      expect(await change("e1", [], ["slack-post", "db-query"])).toEqual({
        operations: ["get-tasks"],
        added: [],
        removed: ["db-query", "slack-post"],
      });
      // A retry changes nothing and says so.
      expect(await change("e1", [], ["slack-post"])).toEqual({
        operations: ["get-tasks"],
        added: [],
        removed: [],
      });
      // A missing extension takes none.
      expect(await change("missing", ["db-query"], [])).toBeNull();
    });

    test("runtime grants bind to the active version and never come back after activation", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      await repo.insert(newExtension({ id: "e2" }));
      const grant = (extensionId: string, version: number, operations: string[]) =>
        repo.replacePermissions({
          extensionId,
          version,
          contentHash: `h${version}`,
          operations,
          actor: "admin",
          now: T0,
        });
      /** The granted operations of one version, with that version's content hash. */
      const operations = async (id: string, version: number) =>
        (await repo.listPermissions(id, version, `h${version}`)).map((row) => row.operation);

      expect(await grant("e1", 1, ["get-config", "db-query", "db-query"])).toBe(true);
      expect(await repo.listPermissions("e1", 1, "h1")).toEqual([
        {
          extensionId: "e1",
          version: 1,
          operation: "db-query",
          contentHash: "h1",
          created_by: "admin",
          updated_by: "admin",
          createdAt: T0,
        },
        {
          extensionId: "e1",
          version: 1,
          operation: "get-config",
          contentHash: "h1",
          created_by: "admin",
          updated_by: "admin",
          createdAt: T0,
        },
      ]);
      // Another content hash of the same version reads nothing.
      expect(await repo.listPermissions("e1", 1, "other")).toEqual([]);
      // A missing extension takes none. Another version takes its own, and the active ones stay.
      expect(await grant("missing", 1, ["db-query"])).toBe(false);
      expect(await grant("e1", 2, ["db-query"])).toBe(true);
      expect(await operations("e1", 2)).toEqual(["db-query"]);
      expect(await operations("e1", 1)).toEqual(["db-query", "get-config"]);
      expect(await grant("e1", 2, [])).toBe(true);
      expect(await operations("e1", 2)).toEqual([]);

      // Writes that keep the active version keep its grants: a deduped reinstall, a staged draft.
      await repo.updateMetadata("e1", {
        priority: 1,
        configJson: "{}",
        activeVersion: 1,
        actor: null,
        now: T0,
      });
      const content = {
        description: "d",
        runtime: "api",
        manifestJson: "{}",
        contentHash: "h2",
        actor: null,
        now: T0,
      };
      await repo.updateContent("e1", {
        ...content,
        version: 2,
        activeVersion: 1,
        priority: 1,
        configJson: "{}",
      });
      await repo.updateColumns("e1", { priority: 2 }, { actor: null, now: T0 });
      expect(await operations("e1", 1)).toHaveLength(2);
      // Grants prepared for the staged version stay through writes that keep the active one.
      expect(await grant("e1", 2, ["get-tasks"])).toBe(true);
      await repo.updateColumns("e1", { priority: 3 }, { actor: null, now: T0 });
      expect(await operations("e1", 2)).toEqual(["get-tasks"]);

      // An upgrade drops the old version's grants and keeps the prepared ones.
      await repo.activateSnapshot("e1", { ...content, activeVersion: 2 });
      expect(await operations("e1", 1)).toEqual([]);
      expect(await operations("e1", 2)).toEqual(["get-tasks"]);
      // A rollback to the old version does not bring its old grants back.
      await repo.activateSnapshot("e1", { ...content, contentHash: "h1", activeVersion: 1 });
      expect(await operations("e1", 2)).toEqual([]);
      expect(await operations("e1", 1)).toEqual([]);
      // An admin prepares the grants of a version below the active one, then rolls back to it.
      await repo.updateColumns("e1", { activeVersion: 2 }, { actor: null, now: T0 });
      expect(await grant("e1", 1, ["db-query"])).toBe(true);
      await repo.updateColumns("e1", { activeVersion: 1 }, { actor: null, now: T0 });
      expect(await operations("e1", 1)).toEqual(["db-query"]);
      expect(await grant("e1", 1, ["db-query"])).toBe(true);
      await repo.updateMetadata("e1", {
        priority: 1,
        configJson: "{}",
        activeVersion: 2,
        actor: null,
        now: T0,
      });
      expect(await operations("e1", 1)).toEqual([]);
      expect(await grant("e1", 2, ["db-query"])).toBe(true);
      await repo.updateContent("e1", {
        ...content,
        contentHash: "h3",
        version: 3,
        activeVersion: 3,
        priority: 1,
        configJson: "{}",
      });
      expect(await operations("e1", 2)).toEqual([]);
      expect(await grant("e1", 3, ["db-query"])).toBe(true);
      await repo.updateColumns("e1", { activeVersion: 1 }, { actor: null, now: T0 });
      expect(await operations("e1", 3)).toEqual([]);

      // A replacement covers the whole installation; a failed transaction keeps the old grants.
      expect(await grant("e1", 1, ["db-query", "kv-namespace:ext:shared"])).toBe(true);
      expect(await grant("e1", 1, ["get-config"])).toBe(true);
      expect(await operations("e1", 1)).toEqual(["get-config"]);
      await expect(
        storage.transaction(async () => {
          await grant("e1", 1, []);
          throw new Error("rollback grants");
        }),
      ).rejects.toThrow("rollback grants");
      expect(await operations("e1", 1)).toEqual(["get-config"]);

      // deletePermissionOperation clears one operation across all versions of one extension only.
      expect(await grant("e1", 1, ["db-query", "task-content-read"])).toBe(true);
      expect(await grant("e1", 2, ["get-config", "task-content-read"])).toBe(true);
      expect(await grant("e2", 1, ["task-content-read"])).toBe(true);
      expect(await repo.deletePermissionOperation("e1", "task-content-read")).toBe(2);
      expect(await operations("e1", 1)).toEqual(["db-query"]);
      expect(await operations("e1", 2)).toEqual(["get-config"]);
      expect(await operations("e2", 1)).toEqual(["task-content-read"]);

      // Revoke leaves other installations alone.
      expect(await grant("e2", 1, ["db-query"])).toBe(true);
      await repo.deletePermissions("e1");
      expect(await operations("e1", 1)).toEqual([]);
      expect(await operations("e2", 1)).toEqual(["db-query"]);
      // Uninstall deletes them through the foreign key.
      await repo.delete("e2");
      expect(await operations("e2", 1)).toEqual([]);
    });

    test("identity mode: new rows are principal, a row from before migration 463 stays legacy", async () => {
      expect((await repo.insert(newExtension({ id: "e1" })))?.identityMode).toBe("principal");
      // A row from before migration 463: the column default applies.
      await storage.executor.run(sql`
        INSERT INTO extensions (id, name, description, runtime, "manifestJson", "contentHash", version,
          "activeVersion", enabled, priority, "configJson", status, "consecutiveFailures",
          "createdAt", "updatedAt")
        VALUES ('old', 'old', 'd', 'api', '{}', 'h1', 2, 1, ${true}, 100, '{}', 'enabled', 0, ${T0}, ${T0})`);
      expect((await repo.findById("old"))?.identityMode).toBe("legacy");
      // No write changes the mode, an activation of another version included.
      await repo.updateColumns("old", { priority: 2 }, { actor: null, now: T0 });
      const activated = await repo.activateSnapshot("old", {
        description: "d",
        runtime: "api",
        manifestJson: "{}",
        contentHash: "h2",
        activeVersion: 2,
        actor: null,
        now: T0,
      });
      expect(activated).toMatchObject({ activeVersion: 2, identityMode: "legacy" });
      await repo.updateColumns("old", { activeVersion: 1 }, { actor: null, now: T0 });
      expect((await repo.findById("old"))?.identityMode).toBe("legacy");
    });

    test("identity mode of a version: the mode it was stored with, legacy from before migration 463", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      const version = (n: number, identityMode: "legacy" | "principal") => ({
        id: `v${n}`,
        extensionId: "e1",
        version: n,
        manifestJson: "{}",
        filesJson: "{}",
        contentHash: `h${n}`,
        changedByAgentId: null,
        changedAt: T0,
        changeReason: null,
        identityMode,
        actor: null,
      });
      await repo.insertVersion(version(1, "principal"));
      await repo.insertVersion(version(2, "legacy"));
      expect((await repo.getVersion("e1", 1))?.identityMode).toBe("principal");
      expect((await repo.getVersion("e1", 2))?.identityMode).toBe("legacy");
      // A version row from before migration 463: the column default applies.
      await storage.executor.run(sql`
        INSERT INTO extension_versions (id, "extensionId", version, "manifestJson", "filesJson",
          "contentHash", "changedAt")
        VALUES ('v0', 'e1', 3, '{}', '{}', 'h3', ${T0})`);
      expect((await repo.getVersion("e1", 3))?.identityMode).toBe("legacy");
    });

    test("identity mode: a legacy row moves to principal only when a version stored as principal becomes active", async () => {
      const legacyRow = (id: string) =>
        storage.executor.run(sql`
        INSERT INTO extensions (id, name, description, runtime, "manifestJson", "contentHash", version,
          "activeVersion", enabled, priority, "configJson", status, "consecutiveFailures",
          "createdAt", "updatedAt")
        VALUES (${id}, ${id}, 'd', 'api', '{}', 'h2', 2, 2, ${true}, 100, '{}', 'enabled', 0, ${T0}, ${T0})`);
      const oldVersion = (extensionId: string, version: number) =>
        storage.executor.run(sql`
        INSERT INTO extension_versions (id, "extensionId", version, "manifestJson", "filesJson",
          "contentHash", "changedAt")
        VALUES (${`${extensionId}-v${version}`}, ${extensionId}, ${version}, '{}', '{}', ${`h${version}`}, ${T0})`);
      const content = (version: number) => ({
        description: "d",
        runtime: "api",
        manifestJson: "{}",
        contentHash: `h${version}`,
        activeVersion: version,
        actor: null,
        now: T0,
      });

      // Two versions from before migration 463: a rollback between them stays legacy.
      await legacyRow("old");
      await oldVersion("old", 1);
      await oldVersion("old", 2);
      expect(await repo.activateSnapshot("old", content(1))).toMatchObject({
        activeVersion: 1,
        identityMode: "legacy",
      });

      // A version that a legacy installation stored as legacy, before it could move: no move.
      await legacyRow("kept");
      await oldVersion("kept", 1);
      await oldVersion("kept", 2);
      await repo.insertVersion({
        id: "kept-v3",
        extensionId: "kept",
        version: 3,
        manifestJson: "{}",
        filesJson: "{}",
        contentHash: "h3",
        changedByAgentId: null,
        changedAt: T0,
        changeReason: null,
        identityMode: "legacy",
        actor: null,
      });
      expect(await repo.activateSnapshot("kept", content(3))).toMatchObject({
        activeVersion: 3,
        identityMode: "legacy",
      });

      // A version stored now: activating it moves the row, and a rollback never moves it back.
      await legacyRow("up");
      await oldVersion("up", 1);
      await oldVersion("up", 2);
      await repo.insertVersion({
        id: "up-v3",
        extensionId: "up",
        version: 3,
        manifestJson: "{}",
        filesJson: "{}",
        contentHash: "h3",
        changedByAgentId: null,
        changedAt: T0,
        changeReason: null,
        identityMode: "principal",
        actor: null,
      });
      // Stored, not active yet: no move.
      expect((await repo.findById("up"))?.identityMode).toBe("legacy");
      expect(await repo.activateSnapshot("up", content(3))).toMatchObject({
        activeVersion: 3,
        identityMode: "principal",
      });
      expect(await repo.activateSnapshot("up", content(1))).toMatchObject({
        activeVersion: 1,
        identityMode: "principal",
      });

      // An install that activates new content: the version row is stored first, then the
      // content write names it active and moves the row.
      await legacyRow("inst");
      await oldVersion("inst", 1);
      await oldVersion("inst", 2);
      await repo.insertVersion({
        id: "inst-v3",
        extensionId: "inst",
        version: 3,
        manifestJson: "{}",
        filesJson: "{}",
        contentHash: "h3",
        changedByAgentId: null,
        changedAt: T0,
        changeReason: null,
        identityMode: "principal",
        actor: null,
      });
      expect(
        await repo.updateContent("inst", {
          ...content(3),
          version: 3,
          priority: 100,
          configJson: "{}",
        }),
      ).toMatchObject({ version: 3, activeVersion: 3, identityMode: "principal" });
    });

    test("findAssetByAssetId finds the provenance row of one live asset", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      await repo.upsertAsset({
        id: "as1",
        extensionId: "e1",
        kind: "schedule",
        name: "daily",
        assetId: "live-1",
        seededHash: "h1",
        state: "managed",
        enabledBefore: null,
        actor: null,
        now: T0,
      });
      expect(await repo.findAssetByAssetId("schedule", "live-1")).toMatchObject({
        id: "as1",
        extensionId: "e1",
        state: "managed",
      });
      expect(await repo.findAssetByAssetId("workflow", "live-1")).toBeNull();
      expect(await repo.findAssetByAssetId("schedule", "other")).toBeNull();
    });

    test("run credentials: found until they expire, and deleted with their run, version or extension", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      await repo.insert(newExtension({ id: "e2", name: "other" }));
      const T1 = "2026-11-21T10:15:00.000Z";
      const credential = (id: string, extensionId: string, version: number, expiresAt = T1) => ({
        id,
        tokenHash: `hash-${id}`,
        extensionId,
        version,
        contentHash: `h${version}`,
        sourceStepId: null,
        sourceScriptRunId: null,
        objectChain: null,
        expiresAt,
        createdAt: T0,
      });
      // A run's provenance comes back as stored.
      const withProvenance = {
        ...credential("c2", "e1", 1),
        sourceStepId: "step-1",
        sourceScriptRunId: "run-1",
        objectChain: '["workflow:w1"]',
      };
      await repo.insertRunCredential(credential("c1", "e1", 1));
      await repo.insertRunCredential(withProvenance);
      expect(await repo.findRunCredential("hash-c2", T0)).toEqual(withProvenance);
      await repo.insertRunCredential(credential("c3", "e2", 1));
      await repo.insertRunCredential(credential("old", "e1", 1, T0));
      expect(await repo.findRunCredential("hash-c1", T0)).toEqual(credential("c1", "e1", 1));
      // Expired at `now`: not found, and the purge removes it.
      expect(await repo.findRunCredential("hash-old", T0)).toBeNull();
      expect(await repo.findRunCredential("hash-c1", T1)).toBeNull();
      expect(await repo.purgeExpiredRunCredentials(T0)).toBe(1);
      expect(await repo.findRunCredential("missing", T0)).toBeNull();
      // One run ends.
      await repo.deleteRunCredential("c1");
      expect(await repo.findRunCredential("hash-c1", T0)).toBeNull();
      expect(await repo.findRunCredential("hash-c2", T0)).not.toBeNull();
      // Another version becomes active: the credentials of every other version go.
      await repo.insertRunCredential(credential("c4", "e1", 2));
      await repo.activateSnapshot("e1", {
        description: "d",
        runtime: "api",
        manifestJson: "{}",
        contentHash: "h2",
        activeVersion: 2,
        actor: null,
        now: T0,
      });
      expect(await repo.findRunCredential("hash-c2", T0)).toBeNull();
      expect(await repo.findRunCredential("hash-c4", T0)).not.toBeNull();
      // Disable or auto-disable: every credential of the installation goes.
      await repo.deleteRunCredentials("e1");
      expect(await repo.findRunCredential("hash-c4", T0)).toBeNull();
      expect(await repo.findRunCredential("hash-c3", T0)).not.toBeNull();
      // Uninstall: the foreign key deletes them.
      await repo.delete("e2");
      expect(await repo.findRunCredential("hash-c3", T0)).toBeNull();
    });

    test("source: stored on insert, defaults to legacy for pre-467 rows, preserved on updates", async () => {
      expect((await repo.insert(newExtension({ id: "e-default" })))?.source).toBe("legacy");
      expect(
        (await repo.insert(newExtension({ id: "e-catalog", source: "catalog" })))?.source,
      ).toBe("catalog");
      expect((await repo.insert(newExtension({ id: "e-inline", source: "inline" })))?.source).toBe(
        "inline",
      );
      expect(
        (await repo.insert(newExtension({ id: "e-builtin", source: "builtin" })))?.source,
      ).toBe("builtin");
      expect(
        (await repo.insert(newExtension({ id: "e-registry", source: "registry" })))?.source,
      ).toBe("registry");

      // A row written before migration 467: the column default applies.
      await storage.executor.run(sql`
        INSERT INTO extensions (id, name, description, runtime, "manifestJson", "contentHash", version,
          "activeVersion", enabled, priority, "configJson", status, "consecutiveFailures",
          "createdAt", "updatedAt")
        VALUES ('pre467', 'pre467', 'd', 'api', '{}', 'h1', 1, 1, ${false}, 100, '{}', 'disabled', 0, ${T0}, ${T0})`);
      expect((await repo.findById("pre467"))?.source).toBe("legacy");

      // Metadata, content, column, and snapshot writes never overwrite source.
      for (const [id, expected] of [
        ["pre467", "legacy"],
        ["e-catalog", "catalog"],
        ["e-inline", "inline"],
        ["e-builtin", "builtin"],
        ["e-registry", "registry"],
      ] as const) {
        await repo.updateColumns(
          id,
          { priority: 42, description: "edited" },
          { actor: "u", now: T0 },
        );
        await repo.updateMetadata(id, {
          priority: 43,
          configJson: '{"k":1}',
          activeVersion: 1,
          actor: "u",
          now: T0,
        });
        await repo.updateContent(id, {
          description: "v2",
          runtime: "api",
          manifestJson: "{}",
          contentHash: "h2",
          version: 2,
          activeVersion: 2,
          priority: 43,
          configJson: '{"k":1}',
          actor: "u",
          now: T0,
        });
        await repo.activateSnapshot(id, {
          description: "v1",
          runtime: "api",
          manifestJson: "{}",
          contentHash: "h1",
          activeVersion: 1,
          actor: "u",
          now: T0,
        });
        expect((await repo.findById(id))?.source).toBe(expected);
      }
    });

    test("statements inside a rolled-back transaction leave no row", async () => {
      await expect(
        storage.transaction(async () => {
          await repo.insert(newExtension({ id: "e1" }));
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await repo.findById("e1")).toBeNull();
    });
  });
}
