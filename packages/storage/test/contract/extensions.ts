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

    test("recordFailure disables at the threshold", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      await repo.updateColumns(
        "e1",
        { enabled: true, status: "enabled" },
        { actor: null, now: T0 },
      );
      const first = await repo.recordFailure("e1", "boom", 2, T0);
      expect(first).toMatchObject({ consecutiveFailures: 1, enabled: 1, status: "enabled" });
      const second = await repo.recordFailure("e1", "boom2", 2, T0);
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
        enabledBefore: null,
        actor: null,
        now: T0,
      };
      await repo.upsertAsset({ ...asset, id: "as1" });
      await repo.upsertAsset({ ...asset, id: "as2", assetId: "a2", enabledBefore: 1 });
      await repo.upsertAsset({ ...asset, id: "as3", kind: "skill", name: "k" });
      const assets = await repo.listAssets("e1");
      expect(assets.every((row) => row.state === "managed")).toBe(true);
      expect(assets.map((row) => [row.id, row.kind, row.assetId, row.enabledBefore])).toEqual([
        ["as1", "script", "a2", 1],
        ["as3", "skill", "a1", null],
      ]);
      await repo.setAssetEnabledBefore("as1", null, "u", T0);
      await repo.deleteAsset("as3");
      expect((await repo.listAssets("e1")).map((row) => row.enabledBefore)).toEqual([null]);
      await repo.upsertAsset({
        ...asset,
        id: "ignored",
        assetId: "a2",
        state: "replaced",
        enabledBefore: null,
      });
      expect(await repo.listAssets("e1")).toMatchObject([
        { id: "as1", assetId: "a2", state: "replaced", enabledBefore: null },
      ]);
      expect(await repo.findAssetsById("script", "a2")).toEqual([]);
    });

    test("asset owners use the exact kind and ID, including disabled parents", async () => {
      await repo.insert(newExtension({ id: "e1", name: "owner" }));
      for (const kind of ["script", "schedule", "workflow", "skill", "agent-profile"]) {
        await repo.upsertAsset({
          id: `link-${kind}`,
          extensionId: "e1",
          kind,
          assetId: `asset-${kind}`,
          name: kind,
          seededHash: "hash",
          enabledBefore: null,
          actor: null,
          now: T0,
        });
        const owner = { assetId: `asset-${kind}`, extensionId: "e1", extensionName: "owner" };
        expect(await repo.findAssetOwner(kind, `asset-${kind}`)).toEqual(owner);
        expect(await repo.listAssetOwners(kind, [`asset-${kind}`, "missing"])).toEqual([owner]);
        expect(await repo.findAssetOwner(kind, "missing")).toBeNull();
      }
      expect(await repo.findAssetOwner("skill", "asset-script")).toBeNull();
      await repo.upsertAsset({
        id: "replacement",
        extensionId: "e1",
        kind: "script",
        assetId: "asset-script",
        name: "script",
        seededHash: "hash",
        state: "replaced",
        enabledBefore: null,
        actor: null,
        now: T0,
      });
      expect(await repo.findAssetOwner("script", "asset-script")).toBeNull();
      expect(await repo.listAssetOwners("script", ["asset-script"])).toEqual([]);
      await repo.delete("e1");
      expect(await repo.findAssetOwner("skill", "asset-skill")).toBeNull();
    });

    test("asset owner batches accept empty, repeated and long ID lists", async () => {
      expect(await repo.listAssetOwners("script", [])).toEqual([]);
      await repo.insert(newExtension({ id: "e1", name: "owner" }));
      const ids = Array.from({ length: 1_005 }, (_, index) => `asset-${index}`);
      for (const index of [0, 499, 500, 999, 1_004]) {
        await repo.upsertAsset({
          id: `link-${index}`,
          extensionId: "e1",
          kind: "script",
          assetId: ids[index]!,
          name: `script-${index}`,
          seededHash: "hash",
          enabledBefore: null,
          actor: null,
          now: T0,
        });
      }
      const owners = await repo.listAssetOwners("script", [...ids, ...ids]);
      expect(owners.map((owner) => owner.assetId).sort()).toEqual(
        [0, 499, 500, 999, 1_004].map((index) => ids[index]!).sort(),
      );
    });

    test("asset owner reads reject ambiguous legacy relationships", async () => {
      for (const id of ["e1", "e2"]) await repo.insert(newExtension({ id }));
      await storage.executor.run(sql`INSERT INTO scripts
        (id, name, scope, source, description, intent, "signatureJson", "contentHash")
        VALUES ('shared', 'script', 'global', 'large source', '', '', '{}', 'hash')`);
      // Bypass the writer guard to model conflicting historical data.
      for (const extensionId of ["e1", "e2"]) {
        await storage.executor.run(sql`INSERT INTO extension_assets
          (id, "extensionId", kind, "assetId", name, "seededHash", state, "enabledBefore", "createdAt", "updatedAt")
          VALUES (${`link-${extensionId}`}, ${extensionId}, 'script', 'shared', 'script', 'hash', 'managed', NULL, ${T0}, ${T0})`);
      }
      await expect(repo.findAssetOwner("script", "shared")).rejects.toThrow(
        "conflicting managed owners",
      );
      await expect(repo.listAssetOwners("script", ["shared"])).rejects.toThrow(
        "conflicting managed owners",
      );
      await expect(repo.listManagedAssets("e1")).rejects.toThrow("conflicting managed owners");
    });

    test("the removal preview follows live package targets and copy IDs only", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      await storage.executor.run(sql`INSERT INTO workflows (id, name, definition, "createdAt", "lastUpdatedAt")
        VALUES ('target', 'package', '{"nodes":[]}', ${T0}, ${T0}),
          ('copy', 'renamed', '{"nodes":[]}', ${T0}, ${T0})`);
      await repo.upsertAsset({
        id: "link",
        kind: "workflow",
        extensionId: "e1",
        assetId: "target",
        name: "package",
        seededHash: "hash",
        enabledBefore: null,
        actor: null,
        now: T0,
      });
      const { assets } = storage.repos;
      await assets.insertFork(
        {
          kind: "workflow",
          assetId: "copy",
          agentId: "agent-a",
          userId: null,
          revision: 1,
          diagnostic: null,
        },
        T0,
      );
      await assets.replaceForkDependencies(
        "workflow",
        "copy",
        ["first", "second"].map((reference) => ({
          reference,
          kind: "workflow" as const,
          assetId: "copy",
          selector: "target",
          targetKind: "workflow" as const,
          targetId: "target",
          targetName: "package",
          scope: "swarm" as const,
          scopeId: null,
          extensionId: "e1",
          extensionName: "ext-e1",
        })),
        T0,
      );
      expect(await repo.listDependentCopies("e1")).toEqual([
        { kind: "workflow", id: "copy", name: "renamed" },
      ]);
      expect(await repo.listDependentCopies("other")).toEqual([]);
      await storage.executor.run(sql`UPDATE extension_assets SET state='replaced' WHERE id='link'`);
      expect(await repo.listDependentCopies("e1")).toEqual([]);
      await storage.executor.run(sql`UPDATE extension_assets SET state='managed' WHERE id='link'`);
      await storage.executor.run(sql`DELETE FROM workflows WHERE id='target'`);
      expect(await repo.listDependentCopies("e1")).toEqual([]);
    });

    test("managed asset links project live identities without content or name adoption", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      await storage.executor.run(sql`INSERT INTO scripts
        (id, name, scope, "scopeId", source, description, intent, "signatureJson", "contentHash")
        VALUES ('script', 'same-name', 'agent', 'worker', 'large source', '', '', '{}', 'hash'),
          ('decoy', 'same-name', 'global', NULL, 'unowned source', '', '', '{}', 'hash')`);
      await storage.executor.run(sql`INSERT INTO scheduled_tasks
        (id, name, "intervalMs", "taskTemplate", "createdAt", "lastUpdatedAt")
        VALUES ('schedule', 'schedule', 60000, 'large prompt', ${T0}, ${T0})`);
      await storage.executor.run(sql`INSERT INTO workflows
        (id, name, definition, "createdAt", "lastUpdatedAt")
        VALUES ('workflow', 'workflow', '{"nodes":[]}', ${T0}, ${T0})`);
      await storage.executor.run(sql`INSERT INTO skills
        (id, name, description, content, type, scope, "createdAt", "lastUpdatedAt")
        VALUES ('skill', 'skill', '', 'large content', 'personal', 'global', ${T0}, ${T0})`);
      await storage.repos.agentProfiles.insert("agent-profile", {
        name: "agent-profile",
        description: "",
        payload: "{}",
        actor: null,
        now: T0,
      });
      for (const kind of ["script", "schedule", "workflow", "skill", "agent-profile"]) {
        await repo.upsertAsset({
          id: `link-${kind}`,
          extensionId: "e1",
          kind,
          assetId: kind,
          name: kind,
          seededHash: "hash",
          enabledBefore: null,
          actor: null,
          now: T0,
        });
      }
      expect(await repo.listManagedAssets("missing")).toEqual([]);
      expect(await repo.listManagedAssets("e1")).toEqual([
        {
          kind: "agent-profile",
          id: "agent-profile",
          name: "agent-profile",
          scope: null,
          scopeId: null,
        },
        { kind: "schedule", id: "schedule", name: "schedule", scope: null, scopeId: null },
        { kind: "script", id: "script", name: "same-name", scope: "agent", scopeId: "worker" },
        { kind: "skill", id: "skill", name: "skill", scope: null, scopeId: null },
        { kind: "workflow", id: "workflow", name: "workflow", scope: null, scopeId: null },
      ]);
      await storage.executor.run(
        sql`UPDATE extension_assets SET state = 'replaced' WHERE kind = 'skill'`,
      );
      await storage.executor.run(sql`DELETE FROM agent_profiles WHERE id = 'agent-profile'`);
      await storage.executor.run(sql`DELETE FROM scheduled_tasks WHERE id = 'schedule'`);
      await storage.executor.run(sql`INSERT INTO scheduled_tasks
        (id, name, "intervalMs", "taskTemplate", "createdAt", "lastUpdatedAt")
        VALUES ('recreated', 'schedule', 60000, 'user copy', ${T0}, ${T0})`);
      expect((await repo.listManagedAssets("e1")).map((asset) => asset.id)).toEqual([
        "script",
        "workflow",
      ]);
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

    test("statements inside a rolled-back transaction leave no row", async () => {
      await expect(
        storage.transaction(async () => {
          await repo.insert(newExtension({ id: "e1" }));
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await repo.findById("e1")).toBeNull();
    });

    test("runtime grants bind the version and content, while origin history survives uninstall", async () => {
      await repo.insert(newExtension({ id: "e1" }));
      await repo.recordVersionOperations("e1", 1, "hash-one", ["kv-get", "get-tasks"], "installer");
      await repo.recordVersionOperations("e1", 1, "hash-one", ["db-query"], "migration");
      expect(await repo.listVersionOperations("e1", 1, "hash-one")).toEqual([
        "get-tasks",
        "kv-get",
      ]);
      expect(await repo.listVersionOperations("e1", 2, "hash-one")).toEqual([]);
      expect(await repo.listVersionOperations("e1", 1, "other-content")).toEqual([]);
      expect(await repo.versionOperationsStatus("e1", 2, "hash-one")).toBe("unpinned");
      expect(await repo.versionOperationsStatus("e1", 1, "hash-one")).toBe("matched");
      expect(await repo.versionOperationsStatus("e1", 1, "other-content")).toBe("mismatched");
      await repo.recordOrigin("task", "task-one", { extensionId: "e1", version: 1 });
      await repo.recordOrigin("task", "task-one", {
        extensionId: "another-installation",
        version: 2,
      });
      await repo.delete("e1");
      expect(await repo.findOrigin("task", "task-one")).toEqual({ extensionId: "e1", version: 1 });
      await repo.recordOrigin("steering", "unknown-version", { extensionId: "e1", version: 0 });
      expect(await repo.findOrigin("steering", "unknown-version")).toEqual({
        extensionId: "e1",
        version: 0,
      });
      await expect(
        storage.transaction(async () => {
          await repo.recordOrigin("steering", "aborted", { extensionId: "e1", version: 1 });
          throw new Error("rollback origin");
        }),
      ).rejects.toThrow("rollback origin");
      expect(await repo.findOrigin("steering", "aborted")).toBeNull();
    });

    test("managed ownership rejects a second owner and preserves replacement reservations", async () => {
      await repo.insert(newExtension({ id: "one" }));
      await repo.insert(newExtension({ id: "two" }));
      const asset = {
        id: "asset-one",
        extensionId: "one",
        kind: "script",
        assetId: "script-one",
        name: "run",
        seededHash: "hash",
        enabledBefore: null,
        actor: null,
        now: T0,
      };
      await repo.upsertAsset(asset);
      await expect(
        storage.transaction(async () => {
          await repo.upsertAsset({ ...asset, id: "asset-two", extensionId: "two" });
        }),
      ).rejects.toThrow("conflicting managed owners");
      await repo.upsertAsset({ ...asset, state: "replaced" });
      await repo.upsertAsset({ ...asset, id: "asset-two", extensionId: "two" });
      expect(await repo.findAssetsById("script", "script-one")).toMatchObject([
        { extensionId: "two" },
      ]);
      expect(await repo.listAssets("one")).toMatchObject([
        { assetId: "script-one", state: "replaced" },
      ]);
    });

    test("legacy state relocation preserves conflicts, timestamps and rollback", async () => {
      const kv = storage.repos.kv;
      const row = {
        namespace: "task:agent:old",
        key: "state",
        value: "original",
        value_type: "string",
        expires_at: 99,
        created_at: 1,
        updated_at: 2,
      };
      await kv.upsertEntry(row);
      await kv.upsertEntry({ ...row, key: "conflict" });
      await kv.upsertEntry({
        ...row,
        namespace: "extension:new",
        key: "conflict",
        value: "destination",
      });
      await expect(
        storage.transaction(async () => {
          await repo.relocateLegacyState("old", "new");
          throw new Error("rollback state");
        }),
      ).rejects.toThrow("rollback state");
      expect(await kv.findEntry(row.namespace, row.key)).toEqual(row);
      expect(await kv.findEntry("extension:new", row.key)).toBeNull();
      expect(await storage.transaction(async () => repo.relocateLegacyState("old", "new"))).toBe(1);
      expect(await kv.findEntry(row.namespace, row.key)).toBeNull();
      expect(await kv.findEntry("extension:new", row.key)).toEqual({
        ...row,
        namespace: "extension:new",
      });
      expect((await kv.findEntry(row.namespace, "conflict"))?.value).toBe("original");
      expect((await kv.findEntry("extension:new", "conflict"))?.value).toBe("destination");
    });
  });
}
