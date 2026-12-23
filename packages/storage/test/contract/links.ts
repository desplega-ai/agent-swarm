import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { LinksRepository, NewLink, Storage } from "../../src";
import type { ContractEngine } from "./env";

const T0 = "2026-12-20T10:00:00.000Z";
const T1 = "2026-12-20T11:00:00.000Z";

const link = (id: string, over: Partial<NewLink> = {}): NewLink => ({
  id,
  fromKind: "task",
  fromRef: "t1",
  relation: "works-on",
  toKind: "pull-request",
  toRef: "github|acme/app#1",
  toUrl: "https://github.com/acme/app/pull/1",
  writer: "rule:task-vcs",
  createdAt: T0,
  ...over,
});

export function linksContract(engine: ContractEngine): void {
  describe(`links repository [${engine.name}]`, () => {
    let storage: Storage;
    let repo: LinksRepository;

    beforeEach(async () => {
      storage = await engine.fresh();
      repo = storage.repos.links;
    });
    afterEach(async () => {
      await engine.release(storage);
    });

    test("an edge is stored once, and the first writer wins", async () => {
      expect(await repo.insertLinks([link("a")])).toBe(1);
      expect(await repo.insertLinks([link("b", { writer: "batch:backfill", createdAt: T1 })])).toBe(
        0,
      );
      const stored = { ...link("a"), created_by: null, updated_by: null };
      expect(await repo.listLinksTo("pull-request", "github|acme/app#1")).toEqual([stored]);
      expect(await repo.listLinksFrom("task", "t1")).toEqual([stored]);
      expect(await repo.insertLinks([])).toBe(0);
    });

    test("one pair can have several relations, and one object several tasks", async () => {
      await repo.insertLinks([
        link("a"),
        link("b", { relation: "mentions", createdAt: T1 }),
        link("c", { fromRef: "t2", createdAt: T1 }),
        // An issue and a PR can share a number.
        link("d", { toKind: "issue" }),
      ]);
      const to = await repo.listLinksTo("pull-request", "github|acme/app#1");
      expect(to.map((row) => [row.fromRef, row.relation])).toEqual([
        ["t1", "works-on"],
        ["t1", "mentions"],
        ["t2", "works-on"],
      ]);
      expect((await repo.listLinksFrom("task", "t1")).map((row) => row.id)).toEqual([
        "a",
        "d",
        "b",
      ]);
    });

    test("an edge with a ref too long for an index row is skipped, not refused", async () => {
      // Random, because Postgres compresses a repeated text below the limit.
      const long = Array.from({ length: 200 }, () => crypto.randomUUID()).join("");
      expect(await repo.insertLinks([link("a", { toRef: long }), link("b")])).toBe(1);
      expect((await repo.listLinksFrom("task", "t1")).map((row) => row.id)).toEqual(["b"]);
    });

    test("more rows than one statement holds, with a duplicate inside the call", async () => {
      const many = Array.from({ length: 250 }, (_, i) => link(`l${i}`, { toRef: `r${i}` }));
      expect(await repo.insertLinks([...many, link("again", { toRef: "r0" })])).toBe(250);
      expect(await repo.listLinksFrom("task", "t1")).toHaveLength(250);
    });
  });
}
