import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  getContextVersion,
  getLatestContextVersion,
  initDb,
  updateAgentProfile,
} from "../be/db";
import type { ProfileSyncConflict } from "../types";
import { IDENTITY_FIELD_BUDGETS } from "../utils/identity-field-budget";

const TEST_DB_PATH = "./test-context-versioning.sqlite";

function sha256(content: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(content);
  return hasher.digest("hex");
}

describe("Context Versioning", () => {
  const leadId = "aaaa0000-0000-4000-8000-000000000001";
  const workerId = "bbbb0000-0000-4000-8000-000000000002";

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {
        // File doesn't exist
      }
    }

    initDb(TEST_DB_PATH);

    await createAgent({ id: leadId, name: "Test Lead", isLead: true, status: "idle" });
    await createAgent({ id: workerId, name: "Test Worker", isLead: false, status: "idle" });
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {
        // File doesn't exist
      }
    }
  });

  // ============================================================================
  // updateAgentProfile — SHA-256 content hash dedup
  // ============================================================================

  describe("updateAgentProfile with versioning", () => {
    const dedupAgentId = "dddd0000-0000-4000-8000-000000000004";

    beforeAll(async () => {
      await createAgent({ id: dedupAgentId, name: "Dedup Agent", isLead: false, status: "idle" });
    });

    test("creates a version when content changes", async () => {
      await updateAgentProfile(dedupAgentId, { soulMd: "soul content A" }, { changeSource: "api" });

      const latest = await getLatestContextVersion(dedupAgentId, "soulMd");
      expect(latest).not.toBeNull();
      expect(latest!.content).toBe("soul content A");
      expect(latest!.version).toBe(1);
      expect(latest!.changeSource).toBe("api");
    });

    test("creates a new version when content changes again", async () => {
      await updateAgentProfile(
        dedupAgentId,
        { soulMd: "soul content B" },
        { changeSource: "self_edit", changedByAgentId: dedupAgentId },
      );

      const latest = await getLatestContextVersion(dedupAgentId, "soulMd");
      expect(latest).not.toBeNull();
      expect(latest!.content).toBe("soul content B");
      expect(latest!.version).toBe(2);
      expect(latest!.changeSource).toBe("self_edit");
      expect(latest!.changedByAgentId).toBe(dedupAgentId);
    });

    test("skips version creation when content is unchanged (dedup)", async () => {
      // Update with the same content
      await updateAgentProfile(
        dedupAgentId,
        { soulMd: "soul content B" },
        { changeSource: "session_sync" },
      );

      const latest = await getLatestContextVersion(dedupAgentId, "soulMd");
      expect(latest).not.toBeNull();
      // Version should still be 2 — no new version created
      expect(latest!.version).toBe(2);
      expect(latest!.changeSource).toBe("self_edit"); // unchanged from before
    });

    test("chains previousVersionId correctly", async () => {
      // soulMd already has v1 and v2, create v3
      await updateAgentProfile(
        dedupAgentId,
        { soulMd: "soul content C" },
        { changeSource: "self_edit" },
      );

      const v3 = await getLatestContextVersion(dedupAgentId, "soulMd");
      expect(v3).not.toBeNull();
      expect(v3!.version).toBe(3);
      expect(v3!.previousVersionId).not.toBeNull();

      // The previous version should be v2
      const v2 = await getContextVersion(v3!.previousVersionId!);
      expect(v2).not.toBeNull();
      expect(v2!.version).toBe(2);
    });
  });

  // ============================================================================
  // Compare-and-set (expectedHashes)
  // ============================================================================

  describe("compare-and-set via expectedHashes", () => {
    const casAgentId = "cccc0000-0000-4000-8000-000000000004";
    const v1 = "# CLAUDE.md\n\nversion one";
    const v2 = "# CLAUDE.md\n\nversion two — the Lead added a rule";
    const v3 = "# CLAUDE.md\n\nversion three — edited in a session";

    beforeAll(async () => {
      await createAgent({ id: casAgentId, name: "CAS Agent", isLead: false, status: "idle" });
      await updateAgentProfile(casAgentId, { claudeMd: v1 }, { changeSource: "self_edit" });
      await updateAgentProfile(casAgentId, { claudeMd: v2 }, { changeSource: "self_edit" });
    });

    test("drops a copy based on a superseded version and reports the conflict", async () => {
      // The 2026-09-11 incident: a session materialized v1, the Lead moved the
      // DB to v2 meanwhile, and the session's end-of-run sync carried v1 back.
      const conflicts: ProfileSyncConflict[] = [];
      const agent = await updateAgentProfile(
        casAgentId,
        { claudeMd: v3 },
        { changeSource: "session_sync" },
        { expectedHashes: { claudeMd: sha256(v1) }, onConflict: (c) => conflicts.push(c) },
      );

      expect(agent!.claudeMd).toBe(v2);
      expect((await getLatestContextVersion(casAgentId, "claudeMd"))!.version).toBe(2);
      expect(conflicts).toEqual([
        { field: "claudeMd", expectedHash: sha256(v1), currentHash: sha256(v2) },
      ]);
    });

    test("applies a deliberate session_sync revert to an earlier version", async () => {
      // The session was based on the current value (v2) and restored v1 on
      // purpose. Its hash is in the history, and that must not matter.
      const agent = await updateAgentProfile(
        casAgentId,
        { claudeMd: v1 },
        { changeSource: "session_sync" },
        { expectedHashes: { claudeMd: sha256(v2) } },
      );

      expect(agent!.claudeMd).toBe(v1);
      const latest = await getLatestContextVersion(casAgentId, "claudeMd");
      expect(latest!.version).toBe(3);
      expect(latest!.content).toBe(v1);
      expect(latest!.changeSource).toBe("session_sync");
    });

    test("the drop is per field: other fields in the same update land", async () => {
      const soul = "s".repeat(600);
      const agent = await updateAgentProfile(
        casAgentId,
        { claudeMd: v3, soulMd: soul },
        { changeSource: "session_sync" },
        { expectedHashes: { claudeMd: sha256(v2) } }, // stale: the DB is at v1 now
      );

      expect(agent!.claudeMd).toBe(v1);
      expect(agent!.soulMd).toBe(soul);
      expect((await getLatestContextVersion(casAgentId, "claudeMd"))!.version).toBe(3);
      expect((await getLatestContextVersion(casAgentId, "soulMd"))!.version).toBe(1);
    });

    test("a stale copy over the budget is dropped, not rejected", async () => {
      // The profile has since been shortened under the budget. A stale copy of
      // the old, oversized value must be dropped by the compare-and-set — not
      // throw IdentityFieldBudgetError and roll back the other fields too.
      const longAgentId = "cccc0000-0000-4000-8000-000000000005";
      const oversized = "x".repeat(IDENTITY_FIELD_BUDGETS.claudeMd + 500);
      const shortened = "# CLAUDE.md\n\nshortened below the budget";
      await createAgent({
        id: longAgentId,
        name: "Long CAS Agent",
        isLead: false,
        status: "idle",
      });
      await updateAgentProfile(longAgentId, { claudeMd: shortened }, { changeSource: "self_edit" });

      const soul = "t".repeat(600);
      const agent = await updateAgentProfile(
        longAgentId,
        { claudeMd: oversized, soulMd: soul },
        { changeSource: "session_sync" },
        { expectedHashes: { claudeMd: sha256(oversized) } },
      );

      expect(agent!.claudeMd).toBe(shortened);
      expect(agent!.soulMd).toBe(soul);
    });
  });
});
