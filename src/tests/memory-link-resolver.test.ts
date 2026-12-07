import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { refreshLinks, storeLinks, storeSequelLink } from "../be/memory/link-resolver";
import { getLinksForMemory } from "../be/memory/links-store";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";

// ─── DB-write surface + traversal reads (DES-639b) ──────────────────────────

const TEST_DB_PATH = "./test-memory-link-resolver.sqlite";
const agentX = "aaaa0000-0000-4000-8000-000000000301";
const agentY = "bbbb0000-0000-4000-8000-000000000302";

type LinkRow = {
  id: string;
  linkType: string;
  targetKind: string;
  targetId: string;
  sourceText: string | null;
};

function linkRowsFor(memoryId: string): Promise<LinkRow[]> {
  return getDbClient().query<LinkRow>(
    `SELECT id, linkType, targetKind, targetId, sourceText
         FROM memory_link WHERE from_memory_id = ? ORDER BY linkType, targetId`,
    [memoryId],
  );
}

describe("memory_link DB surface", () => {
  let store: SqliteMemoryStore;

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    await createAgent({ id: agentX, name: "Link Agent X", isLead: false, status: "idle" });
    await createAgent({ id: agentY, name: "Link Agent Y", isLead: false, status: "idle" });
    store = new SqliteMemoryStore();
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {}
    }
  });

  beforeEach(async () => {
    await getDbClient().run("DELETE FROM memory_link");
    await getDbClient().run("DELETE FROM agent_memory");
  });

  function seed(name: string, content: string, opts: { agentId?: string; scope?: string } = {}) {
    return store.store({
      agentId: opts.agentId ?? agentX,
      scope: (opts.scope ?? "agent") as "agent" | "swarm",
      name,
      content,
      source: "manual",
    });
  }

  test("storeLinks persists rows and resolves wikilinks to memory ids", async () => {
    const b = await seed("b-target", "target memory B");
    const a = await seed("a-source", "See [[b-target]] and PR #123 for details.");

    await storeLinks(a.id, agentX, a.content);

    const rows = await linkRowsFor(a.id);
    const wikilink = rows.find((r) => r.linkType === "wikilink");
    const pr = rows.find((r) => r.linkType === "pr");
    expect(wikilink?.targetId).toBe(b.id);
    expect(wikilink?.targetKind).toBe("memory");
    expect(pr?.targetId).toBe("pr:123");
  });

  test("refreshLinks drops removed links, keeps surviving and sequel links", async () => {
    const b = await seed("b-target", "target memory B");
    const c = await seed("c-target", "target memory C");
    const a = await seed("a-source", "See [[b-target]] and [[c-target]], fixed in #77.");

    await storeLinks(a.id, agentX, a.content);
    await storeSequelLink(a.id, b.id);
    expect(await linkRowsFor(a.id)).toHaveLength(4);
    const survivorId = (await linkRowsFor(a.id)).find(
      (r) => r.linkType === "wikilink" && r.targetId === b.id,
    )?.id;

    await refreshLinks(a.id, agentX, "See [[b-target]] only now.");

    const rows = await linkRowsFor(a.id);
    expect(rows).toHaveLength(2);
    const wikilink = rows.find((r) => r.linkType === "wikilink");
    expect(wikilink?.targetId).toBe(b.id);
    // Surviving row is kept, not recreated (INSERT OR IGNORE hits the UNIQUE key).
    expect(wikilink?.id).toBe(survivorId!);
    expect(rows.find((r) => r.linkType === "sequel")?.targetId).toBe(b.id);
    expect(rows.some((r) => r.targetId === c.id)).toBe(false);
    expect(rows.some((r) => r.targetId === "pr:77")).toBe(false);
  });

  test("cross-agent agent-scoped backlink is not leaked to other agents", async () => {
    const b = await seed("b-target", "shared memory B", { scope: "swarm" });
    const yMem = await seed("y-source", "Private note about [[b-target]].", { agentId: agentY });
    await storeLinks(yMem.id, agentY, yMem.content);

    // agentX must not learn about agentY's private memory.
    expect((await getLinksForMemory(b.id, { viewerAgentId: agentX })).backlinks).toHaveLength(0);
    // The owner sees it.
    const forOwner = (await getLinksForMemory(b.id, { viewerAgentId: agentY })).backlinks;
    expect(forOwner).toHaveLength(1);
    expect(forOwner[0]?.from.id).toBe(yMem.id);
    // Leads see all.
    expect(
      (await getLinksForMemory(b.id, { viewerAgentId: agentX, isLead: true })).backlinks,
    ).toHaveLength(1);
  });

  test("agent-scoped link target metadata is hidden from other agents", async () => {
    const priv = await seed("x-private", "agent X private target");
    const a = await seed("a-shared", "See [[x-private]].", { scope: "swarm" });
    await storeLinks(a.id, agentX, a.content);

    const forOwner = (await getLinksForMemory(a.id, { viewerAgentId: agentX })).links;
    expect(forOwner[0]?.resolved).toBe(true);
    expect(forOwner[0]?.target?.id).toBe(priv.id);

    // Other agents see the link row but no target metadata — indistinguishable
    // from an unresolved link, so nothing leaks.
    const forOther = (await getLinksForMemory(a.id, { viewerAgentId: agentY })).links;
    expect(forOther[0]?.resolved).toBe(false);
    expect(forOther[0]?.target).toBeUndefined();
    // The resolved UUID must be redacted to the unresolved-row form (the
    // wikilink name) so private memory ids don't leak.
    expect(forOther[0]?.targetId).toBe("x-private");
    expect(forOther[0]?.targetId).not.toBe(priv.id);

    // Leads see all.
    const forLead = (await getLinksForMemory(a.id, { viewerAgentId: agentY, isLead: true })).links;
    expect(forLead[0]?.resolved).toBe(true);
    expect(forLead[0]?.target?.id).toBe(priv.id);
  });
});
