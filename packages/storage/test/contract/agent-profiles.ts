import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentProfilesRepository, Storage } from "../../src";
import type { ContractEngine } from "./env";

const T0 = "2026-12-20T10:00:00.000Z";
const T1 = "2026-12-20T11:00:00.000Z";

const content = (name: string, payload = '{"files":{"claudeMd":"one"}}') => ({
  name,
  description: `${name} profile`,
  payload,
});

export function agentProfilesContract(engine: ContractEngine): void {
  describe(`agent profiles repository [${engine.name}]`, () => {
    let storage: Storage;
    let repo: AgentProfilesRepository;

    beforeEach(async () => {
      storage = await engine.fresh();
      repo = storage.repos.agentProfiles;
    });
    afterEach(async () => {
      await engine.release(storage);
    });

    async function install(extensionId: string, profileId: string, name: string, enabled = true) {
      await storage.repos.extensions.insert({
        id: extensionId,
        name: `ext-${extensionId}`,
        description: "d",
        runtime: "api",
        manifestJson: '{"name":"x"}',
        contentHash: "h1",
        priority: 100,
        configJson: "{}",
        createdByAgentId: null,
        actor: null,
        now: T0,
      });
      if (enabled) {
        await storage.repos.extensions.updateColumns(
          extensionId,
          { enabled: true, status: "enabled" },
          { actor: null, now: T0 },
        );
      }
      await storage.repos.extensions.upsertAsset({
        id: `${extensionId}-${profileId}`,
        extensionId,
        kind: "agent-profile",
        assetId: profileId,
        name,
        seededHash: "seed",
        state: "managed",
        enabledBefore: null,
        actor: null,
        now: T0,
      });
    }

    test("insert returns the stored row at revision 1", async () => {
      const row = await repo.insertProfile("p1", { ...content("coder"), actor: "user-1", now: T0 });
      expect(row).toEqual({
        id: "p1",
        name: "coder",
        description: "coder profile",
        payload: '{"files":{"claudeMd":"one"}}',
        revision: 1,
        createdAt: T0,
        updatedAt: T0,
        created_by: "user-1",
        updated_by: "user-1",
      });
      expect(await repo.findById("p1")).toEqual(row);
      expect(await repo.findByName("coder")).toEqual(row);
      expect(await repo.findById("missing")).toBeNull();
      // The name is unique across the swarm.
      await expect(
        repo.insertProfile("p2", { ...content("coder"), actor: null, now: T0 }),
      ).rejects.toThrow();
    });

    test("updateContent bumps the revision only when the content changes", async () => {
      await repo.insertProfile("p1", { ...content("coder"), actor: null, now: T0 });
      const same = await repo.updateProfileContent("p1", {
        ...content("coder"),
        actor: "u2",
        now: T1,
      });
      expect(same).toMatchObject({ revision: 1, updatedAt: T0, updated_by: null });
      const changed = await repo.updateProfileContent("p1", {
        ...content("coder", '{"files":{"claudeMd":"two"}}'),
        actor: "u2",
        now: T1,
      });
      expect(changed).toMatchObject({
        revision: 2,
        payload: '{"files":{"claudeMd":"two"}}',
        createdAt: T0,
        updatedAt: T1,
        updated_by: "u2",
      });
      const described = await repo.updateProfileContent("p1", {
        ...content("coder", '{"files":{"claudeMd":"two"}}'),
        description: "new text",
        actor: null,
        now: T1,
      });
      expect(described?.revision).toBe(3);
      expect(
        await repo.updateProfileContent("missing", { ...content("x"), actor: null, now: T1 }),
      ).toBe(null);
    });

    test("an owned row names its managing extension and whether it is enabled", async () => {
      await repo.insertProfile("free", { ...content("a-free"), actor: null, now: T0 });
      await repo.insertProfile("on", { ...content("b-on"), actor: null, now: T0 });
      await repo.insertProfile("off", { ...content("c-off"), actor: null, now: T0 });
      await repo.insertProfile("renamed", { ...content("d-renamed"), actor: null, now: T0 });
      await install("e1", "on", "b-on");
      await install("e2", "off", "c-off", false);
      // A tracking row under another name: the profile was renamed, so no extension owns it.
      await install("e3", "renamed", "d-old-name");

      const owned = await repo.listOwned();
      expect(
        owned.map((row) => [
          row.name,
          row.ownerExtensionId,
          row.ownerExtensionName,
          row.ownerEnabled,
        ]),
      ).toEqual([
        ["a-free", null, null, null],
        ["b-on", "e1", "ext-e1", 1],
        ["c-off", "e2", "ext-e2", 0],
        ["d-renamed", null, null, null],
      ]);
      expect(await repo.findOwnedById("on")).toMatchObject({ ownerExtensionId: "e1" });
      expect(await repo.findOwnedById("missing")).toBeNull();

      // A replaced row is the user's: the extension no longer manages it.
      await storage.repos.extensions.upsertAsset({
        id: "ignored",
        extensionId: "e1",
        kind: "agent-profile",
        assetId: "on",
        name: "b-on",
        seededHash: "seed",
        state: "replaced",
        enabledBefore: null,
        actor: null,
        now: T1,
      });
      expect(await repo.findOwnedById("on")).toMatchObject({
        ownerExtensionId: null,
        ownerEnabled: null,
      });
      // The tracking row keeps its kind and state through a read.
      expect(
        (await storage.repos.extensions.listAssets("e1")).map((row) => [row.kind, row.state]),
      ).toEqual([["agent-profile", "replaced"]]);
    });

    test("delete removes the profile and keeps the worker that copied it", async () => {
      await repo.insertProfile("p1", { ...content("coder"), actor: null, now: T0 });
      await storage.repos.agents.insertAgent({
        id: "w1",
        name: "worker-one",
        isLead: false,
        status: "offline",
        maxTasks: 3,
        provider: null,
        harnessProvider: null,
      });
      expect(await storage.repos.agents.findAgentById("w1")).toMatchObject({
        sourceAgentProfileId: null,
        sourceAgentProfileRevision: null,
      });
      await storage.repos.agents.setWorkerSource("w1", "p1", 1);
      expect(await repo.deleteProfile("p1")).toBe(true);
      expect(await repo.deleteProfile("p1")).toBe(false);
      expect(await storage.repos.agents.findAgentById("w1")).toMatchObject({
        sourceAgentProfileId: "p1",
        sourceAgentProfileRevision: 1,
      });
    });
  });
}
