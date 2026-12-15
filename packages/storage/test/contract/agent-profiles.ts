import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Storage, sql } from "../../src";
import type { ContractEngine } from "./env";

export function agentProfilesContract(engine: ContractEngine): void {
  describe(`agent profiles repository [${engine.name}]`, () => {
    let storage: Storage;
    beforeEach(async () => {
      storage = await engine.fresh();
    });
    afterEach(async () => {
      await engine.release(storage);
    });

    test("stable identity, content revisions, stale edits, and unique swarm names", async () => {
      const repo = storage.repos.agentProfiles;
      const value = {
        name: "local-coder",
        description: "Coder",
        payload: '{"files":{"claudeMd":"Original"}}',
        actor: "user-a",
        now: "2026-12-15T10:00:00.000Z",
      };
      const original = await repo.insert("p1", { ...value, createdByAgentId: "agent-a" });
      expect(original).toMatchObject({
        id: "p1",
        revision: 1,
        createdByAgentId: "agent-a",
        created_by: "user-a",
        updated_by: "user-a",
      });
      expect(await repo.findByName(value.name)).toEqual(original);
      expect(await repo.list()).toEqual([original!]);
      expect(await repo.isAvailable("p1")).toBe(true);
      expect(await repo.isAvailable("missing")).toBe(false);
      expect(await repo.listAvailability([])).toEqual(new Map());
      expect(await repo.listAvailability(["p1", "p1", "missing"])).toEqual(new Map([["p1", true]]));
      expect(await repo.update("p1", 1, { ...value, now: "2026-12-15T11:00:00.000Z" })).toEqual(
        original,
      );
      const changed = await repo.update("p1", 1, { ...value, payload: "{}", actor: "user-b" });
      expect(changed).toMatchObject({
        id: "p1",
        revision: 2,
        createdByAgentId: "agent-a",
        created_by: "user-a",
        updated_by: "user-b",
      });
      expect(await repo.update("p1", 1, value)).toBeNull();
      expect(await repo.findById("p1")).toEqual(changed);
      await expect(repo.insert("p2", value)).rejects.toThrow();
      expect(await repo.delete("p1", 1)).toBe(false);
      expect(await repo.findById("p1")).toEqual(changed);
      expect(await repo.delete("p1", 2)).toBe(true);
      expect(await repo.findByName(value.name)).toBeNull();
    });

    test("parent availability, fifth asset kind, rollback, and durable worker provenance", async () => {
      const repo = storage.repos.agentProfiles;
      const now = "2026-12-15T10:00:00.000Z";
      await repo.insert("p1", {
        name: "package-coder",
        description: "Coder",
        payload: "{}",
        actor: null,
        now,
      });
      await storage.repos.extensions.insert({
        id: "e1",
        name: "package",
        description: "profiles",
        runtime: "api",
        manifestJson: "{}",
        contentHash: "h",
        priority: 1,
        configJson: "{}",
        createdByAgentId: null,
        actor: null,
        now,
      });
      await storage.repos.extensions.upsertAsset({
        id: "a1",
        extensionId: "e1",
        kind: "agent-profile",
        name: "package-coder",
        assetId: "p1",
        seededHash: "h",
        enabledBefore: null,
        actor: "u1",
        now,
      });
      expect((await storage.repos.extensions.listAssets("e1"))[0]).toMatchObject({
        kind: "agent-profile",
        assetId: "p1",
        enabledBefore: null,
      });
      expect(await repo.isAvailable("p1")).toBe(false);
      await storage.repos.extensions.updateColumns("e1", { enabled: true }, { actor: null, now });
      expect(await repo.isAvailable("p1")).toBe(true);
      await expect(
        storage.transaction(async () => {
          await repo.update("p1", 1, {
            name: "package-coder",
            description: "changed",
            payload: "[]",
            actor: null,
            now,
          });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await repo.findById("p1"))?.revision).toBe(1);
      await storage.repos.agents.insertAgent({
        id: "worker",
        name: "worker",
        status: "offline",
        isLead: false,
        maxTasks: 1,
        provider: null,
        harnessProvider: null,
      });
      await storage.repos.agents.recordWorkerSource("worker", "p1", 1);
      await repo.delete("p1");
      await storage.repos.extensions.delete("e1");
      expect(await storage.repos.agents.findAgentById("worker")).toMatchObject({
        sourceAgentProfileId: "p1",
        sourceAgentProfileRevision: 1,
      });
    });

    test("availability batches long lists and rejects conflicting managed owners", async () => {
      const repo = storage.repos.agentProfiles;
      const now = "2026-12-15T10:00:00.000Z";
      const ids = Array.from({ length: 501 }, (_, index) => `profile-${index}`);
      await storage.transaction(async () => {
        for (const id of ids)
          await repo.insert(id, {
            name: id,
            description: "Synthetic",
            payload: "{}",
            actor: null,
            now,
          });
        for (const id of ["owner-a", "owner-b"]) {
          await storage.repos.extensions.insert({
            id,
            name: id,
            description: "Synthetic",
            runtime: "api",
            manifestJson: "{}",
            contentHash: id,
            priority: 1,
            configJson: "{}",
            createdByAgentId: null,
            actor: null,
            now,
          });
        }
        await storage.repos.extensions.upsertAsset({
          id: "asset-a",
          extensionId: "owner-a",
          kind: "agent-profile",
          name: "profile-0",
          assetId: ids[0]!,
          seededHash: "hash",
          enabledBefore: null,
          actor: null,
          now,
        });
      });
      const availability = await repo.listAvailability([...ids, "missing", ids[0]!]);
      expect(availability.size).toBe(501);
      expect(availability.get(ids[0]!)).toBe(false);
      expect(availability.get(ids[500]!)).toBe(true);
      expect(availability.has("missing")).toBe(false);
      // Simulate conflicting historical data without the repository's write guard.
      await storage.executor.run(sql`INSERT INTO extension_assets
        (id, "extensionId", kind, name, "assetId", "seededHash", state)
        VALUES ('asset-b', 'owner-b', 'agent-profile', 'profile-0', ${ids[0]!}, 'hash', 'managed')`);
      await expect(repo.listAvailability(ids)).rejects.toThrow("conflicting managed owners");
      await expect(repo.isAvailable(ids[0]!)).rejects.toThrow("conflicting managed owners");
    });
  });
}
