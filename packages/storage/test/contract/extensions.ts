import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ExtensionAssetRestoreRow,
  ExtensionRecoveryCopyRow,
  ExtensionsRepository,
  NewExtension,
  Storage,
} from "../../src";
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
        source: "legacy",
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
      await storage.executor.run(sql`INSERT INTO extensions
        (id, name, "manifestJson", "contentHash") VALUES ('old-writer', 'older-extension', '{}', 'old')`);
      expect((await repo.findById("old-writer"))?.source).toBe("legacy");
    });

    test("source round trips and survives every metadata and content update", async () => {
      for (const source of ["legacy", "builtin", "catalog", "inline"] as const) {
        const row = await repo.insert(newExtension({ id: source, source }));
        expect(row?.source).toBe(source);
        expect((await repo.findByName(row!.name))?.source).toBe(source);
        const audit = { actor: "editor", now: T0 };
        expect(
          (
            await repo.updateMetadata(source, {
              ...audit,
              priority: 2,
              configJson: '{"x":1}',
              activeVersion: 1,
            })
          )?.source,
        ).toBe(source);
        expect((await repo.updateColumns(source, { description: "changed" }, audit))?.source).toBe(
          source,
        );
        const content = {
          ...audit,
          description: "new content",
          runtime: "api",
          manifestJson: "{}",
          contentHash: "h2",
          activeVersion: 2,
        };
        expect(
          (
            await repo.updateContent(source, {
              ...content,
              version: 2,
              priority: 3,
              configJson: "{}",
            })
          )?.source,
        ).toBe(source);
        expect(
          (await repo.activateSnapshot(source, { ...content, activeVersion: 1 }))?.source,
        ).toBe(source);
      }
      expect((await repo.list()).map((row) => row.source).sort()).toEqual([
        "builtin",
        "catalog",
        "inline",
        "legacy",
      ]);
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
        expect(await repo.listAssetRelationships(kind, [`asset-${kind}`, "missing"])).toEqual([
          { assetId: `asset-${kind}`, managedBy: owner, replaces: null },
        ]);
        await repo.upsertAsset({
          id: `replacement-${kind}`,
          extensionId: "e1",
          kind,
          assetId: `asset-${kind}`,
          name: kind,
          seededHash: "hash",
          state: "replaced",
          enabledBefore: null,
          actor: null,
          now: T0,
        });
        expect(await repo.findAssetOwner(kind, `asset-${kind}`)).toBeNull();
        expect(
          await repo.listAssetRelationships(kind, [`asset-${kind}`, "same-name-new-id"]),
        ).toEqual(
          kind === "agent-profile"
            ? []
            : [{ assetId: `asset-${kind}`, managedBy: null, replaces: owner }],
        );
      }
      expect(await repo.findAssetOwner("skill", "asset-script")).toBeNull();
      expect(await repo.findAssetOwner("script", "asset-script")).toBeNull();
      expect(await repo.listAssetOwners("script", ["asset-script"])).toEqual([]);
      expect(await repo.listAssetRelationships("agent", ["asset-script"])).toEqual([]);
      await repo.delete("e1");
      expect(await repo.findAssetOwner("skill", "asset-skill")).toBeNull();
      expect(await repo.listAssetRelationships("script", ["asset-script"])).toEqual([]);
    });

    test("asset owner batches accept empty, repeated and long ID lists", async () => {
      expect(await repo.listAssetOwners("script", [])).toEqual([]);
      expect(await repo.listAssetRelationships("script", [])).toEqual([]);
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
      await storage.executor.run(
        sql`UPDATE extension_assets SET state = 'replaced' WHERE id = 'link-500'`,
      );
      // A renamed copy can occupy two historical names in one package.
      await repo.upsertAsset({
        id: "renamed-copy",
        extensionId: "e1",
        kind: "script",
        assetId: ids[500]!,
        name: "later-name",
        seededHash: "hash",
        state: "replaced",
        enabledBefore: null,
        actor: null,
        now: T0,
      });
      const relationships = await repo.listAssetRelationships("script", [...ids, ...ids]);
      expect(relationships).toHaveLength(5);
      expect(relationships.find((row) => row.assetId === ids[500])).toEqual({
        assetId: ids[500]!,
        managedBy: null,
        replaces: { assetId: ids[500]!, extensionId: "e1", extensionName: "owner" },
      });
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
      await expect(repo.listAssetRelationships("script", ["shared"])).rejects.toThrow(
        "conflicting managed owners",
      );
      await storage.executor.run(sql`UPDATE extension_assets SET state = 'replaced'`);
      await expect(repo.listAssetRelationships("script", ["shared"])).rejects.toThrow(
        "conflicting replacement links",
      );
      await storage.executor.run(
        sql`UPDATE extension_assets SET state = 'managed' WHERE "extensionId" = 'e2'`,
      );
      expect(await repo.listAssetRelationships("script", ["shared"])).toEqual([
        {
          assetId: "shared",
          managedBy: { assetId: "shared", extensionId: "e2", extensionName: "ext-e2" },
          replaces: null,
        },
      ]);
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

    test("recovery copies allow multiple immutable proofs per revision and survive missing entities", async () => {
      const T1 = "2026-11-21T11:00:00.000Z";
      expect(await repo.listRecoveryCopies("missing")).toEqual([]);
      const copyC: ExtensionRecoveryCopyRow = {
        reviewRevision: "rev-1",
        kind: "workflow",
        assetId: "wf-1",
        copyId: "copy-c",
        copyHash: "hash-c",
        createdAt: T1,
      };
      const copyB: ExtensionRecoveryCopyRow = {
        reviewRevision: "rev-1",
        kind: "workflow",
        assetId: "wf-1",
        copyId: "copy-b",
        copyHash: "hash-b",
        createdAt: T0,
      };
      const copyA: ExtensionRecoveryCopyRow = {
        reviewRevision: "rev-1",
        kind: "workflow",
        assetId: "wf-1",
        copyId: "copy-a",
        copyHash: "hash-a",
        createdAt: T0,
      };
      await repo.insertRecoveryCopy(copyC);
      await repo.insertRecoveryCopy(copyB);
      await repo.insertRecoveryCopy(copyA);
      expect(await repo.listRecoveryCopies("rev-1")).toEqual([copyA, copyB, copyC]);
      await expect(
        repo.insertRecoveryCopy({ ...copyA, copyHash: "tampered-hash", createdAt: T1 }),
      ).rejects.toThrow(/UNIQUE|unique/);
      expect(await repo.listRecoveryCopies("rev-1")).toEqual([copyA, copyB, copyC]);
      // The same copyId can be recorded under a different review revision.
      for (const [index, kind] of (["script", "skill", "schedule"] as const).entries()) {
        const other: ExtensionRecoveryCopyRow = {
          reviewRevision: `rev-other-${index}`,
          kind,
          assetId: `asset-${kind}`,
          copyId: "copy-a",
          copyHash: `hash-${kind}`,
          createdAt: T0,
        };
        await repo.insertRecoveryCopy(other);
        expect(await repo.listRecoveryCopies(other.reviewRevision)).toEqual([other]);
      }
      expect(await repo.listRecoveryCopies("rev-1")).toEqual([copyA, copyB, copyC]);
      const audit = await storage.executor.get<{
        created_by: string | null;
        updated_by: string | null;
      }>(
        sql`SELECT created_by, updated_by FROM extension_recovery_copies
          WHERE "reviewRevision" = 'rev-1' AND "copyId" = 'copy-a'`,
      );
      expect(audit).toEqual({ created_by: null, updated_by: null });
      await expect(
        storage.transaction(async () => {
          await repo.insertRecoveryCopy({
            reviewRevision: "rev-rollback",
            kind: "script",
            assetId: "sc-1",
            copyId: "copy-rb",
            copyHash: "hash-rb",
            createdAt: T0,
          });
          throw new Error("rollback recovery copy");
        }),
      ).rejects.toThrow("rollback recovery copy");
      expect(await repo.listRecoveryCopies("rev-rollback")).toEqual([]);
    });

    test("asset restores enforce one immutable decision per revision with safe audit mapping", async () => {
      const T1 = "2026-11-21T11:00:00.000Z";
      expect(await repo.findAssetRestore("missing")).toBeNull();
      await repo.insert(newExtension({ id: "ext-1" }));

      const cases: {
        row: ExtensionAssetRestoreRow;
        expectedAudit: string | null;
      }[] = [
        {
          row: {
            reviewRevision: "rev-user",
            extensionId: "ext-1",
            kind: "workflow",
            assetId: "wf-1",
            version: 2,
            recoveryCopyId: "copy-wf",
            actorKind: "user",
            actorId: "admin-1",
            approverId: null,
            approvalRequestId: null,
            createdAt: T0,
          },
          expectedAudit: "admin-1",
        },
        {
          row: {
            reviewRevision: "rev-agent-approved",
            extensionId: "ext-1",
            kind: "script",
            assetId: "sc-1",
            version: 3,
            recoveryCopyId: "copy-sc",
            actorKind: "agent",
            actorId: "lead-1",
            approverId: "admin-2",
            approvalRequestId: "apr-1",
            createdAt: T0,
          },
          expectedAudit: "admin-2",
        },
        {
          row: {
            reviewRevision: "rev-agent-operator-approved",
            extensionId: "ext-1",
            kind: "script",
            assetId: "sc-2",
            version: 3,
            recoveryCopyId: "copy-sc-2",
            actorKind: "agent",
            actorId: "lead-1",
            approverId: "operator",
            approvalRequestId: "apr-op",
            createdAt: T0,
          },
          expectedAudit: null,
        },
        {
          row: {
            reviewRevision: "rev-operator",
            extensionId: "ext-1",
            kind: "schedule",
            assetId: "sch-1",
            version: 1,
            recoveryCopyId: "copy-sch",
            actorKind: "operator",
            actorId: "operator",
            approverId: null,
            approvalRequestId: null,
            createdAt: T0,
          },
          expectedAudit: null,
        },
        {
          row: {
            reviewRevision: "rev-agent-unapproved",
            extensionId: "ext-1",
            kind: "skill",
            assetId: "sk-1",
            version: 4,
            recoveryCopyId: "copy-sk",
            actorKind: "agent",
            actorId: "agent-x",
            approverId: null,
            approvalRequestId: null,
            createdAt: T0,
          },
          expectedAudit: null,
        },
      ];

      for (const { row, expectedAudit } of cases) {
        await repo.insertAssetRestore(row);
        expect(await repo.findAssetRestore(row.reviewRevision)).toEqual(row);
        const audit = await storage.executor.get<{
          created_by: string | null;
          updated_by: string | null;
        }>(
          sql`SELECT created_by, updated_by FROM extension_asset_restores
            WHERE "reviewRevision" = ${row.reviewRevision}`,
        );
        expect(audit).toEqual({ created_by: expectedAudit, updated_by: expectedAudit });
      }

      // Unique decision per reviewRevision: second write rejects and preserves original decision.
      const original = cases[0]!.row;
      await expect(
        repo.insertAssetRestore({
          ...original,
          recoveryCopyId: "copy-second",
          actorKind: "operator",
          actorId: "operator",
          createdAt: T1,
        }),
      ).rejects.toThrow(/UNIQUE|unique/);
      expect(await repo.findAssetRestore(original.reviewRevision)).toEqual(original);

      // No mutable foreign keys: uninstalling the extension preserves restore audit history.
      await repo.delete("ext-1");
      expect(await repo.findAssetRestore(original.reviewRevision)).toEqual(original);

      // Atomic rollback and commit across recovery copy proof and restore audit.
      const txCopy: ExtensionRecoveryCopyRow = {
        reviewRevision: "rev-tx",
        kind: "workflow",
        assetId: "wf-tx",
        copyId: "copy-tx",
        copyHash: "hash-tx",
        createdAt: T1,
      };
      const txRestore: ExtensionAssetRestoreRow = {
        reviewRevision: "rev-tx",
        extensionId: "ext-deleted",
        kind: "workflow",
        assetId: "wf-tx",
        version: 5,
        recoveryCopyId: "copy-tx",
        actorKind: "agent",
        actorId: "lead-1",
        approverId: "admin-3",
        approvalRequestId: "apr-tx",
        createdAt: T1,
      };
      await expect(
        storage.transaction(async () => {
          await repo.insertRecoveryCopy(txCopy);
          await repo.insertAssetRestore(txRestore);
          throw new Error("rollback restore");
        }),
      ).rejects.toThrow("rollback restore");
      expect(await repo.listRecoveryCopies("rev-tx")).toEqual([]);
      expect(await repo.findAssetRestore("rev-tx")).toBeNull();

      await storage.transaction(async () => {
        await repo.insertRecoveryCopy(txCopy);
        await repo.insertAssetRestore(txRestore);
      });
      expect(await repo.listRecoveryCopies("rev-tx")).toEqual([txCopy]);
      expect(await repo.findAssetRestore("rev-tx")).toEqual(txRestore);
    });
  });
}
