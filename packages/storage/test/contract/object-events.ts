import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ObjectEventRow, ObjectEventsRepository, Storage } from "../../src";
import type { ContractEngine } from "./env";

const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;

const event = (id: string, over: Partial<ObjectEventRow> = {}): ObjectEventRow => ({
  id,
  kind: "pull-request",
  ref: "github|acme/app#1",
  verb: "commented",
  actor: "octocat",
  occurredAt: day(10),
  source: "webhook",
  data: '{"title":"Fix"}',
  dedupKey: `key-${id}`,
  createdAt: day(10),
  ...over,
});

export function objectEventsContract(engine: ContractEngine): void {
  describe(`object events repository [${engine.name}]`, () => {
    let storage: Storage;
    let repo: ObjectEventsRepository;

    beforeEach(async () => {
      storage = await engine.fresh();
      repo = storage.repos.objectEvents;
    });
    afterEach(async () => {
      await engine.release(storage);
    });

    test("a known key is not stored again, and events come in the order they happened", async () => {
      expect(await repo.insertEvents([event("b"), event("a", { occurredAt: day(9) })])).toBe(2);
      expect(await repo.insertEvents([event("c", { dedupKey: "key-a" }), event("d")])).toBe(1);
      expect(await repo.insertEvents([])).toBe(0);
      expect(await repo.insertEvents([event("long", { ref: "x".repeat(2_001) })])).toBe(0);
      const stored = await repo.listEventsOf("pull-request", "github|acme/app#1");
      expect(stored).toEqual([event("a", { occurredAt: day(9) }), event("b"), event("d")]);
      expect(await repo.listEventsOf("issue", "github|acme/app#1")).toEqual([]);
      expect(await repo.hasEvent("key-a")).toBe(true);
      expect(await repo.hasEvent("key-c")).toBe(false);
    });

    test("the cleanup deletes only events of its window whose object has no link", async () => {
      const link = {
        relation: "works-on",
        toUrl: null,
        writer: "rule:task-vcs",
        createdAt: day(1),
      };
      await storage.repos.links.insertLinks([
        {
          ...link,
          id: "to",
          fromKind: "task",
          fromRef: "t1",
          toKind: "pull-request",
          toRef: "linked",
        },
        { ...link, id: "from", fromKind: "issue", fromRef: "source", toKind: "url", toRef: "u" },
      ]);
      await repo.insertEvents([
        event("linked", { ref: "linked" }),
        event("source", { kind: "issue", ref: "source" }),
        // The issue with the ref of a linked PR is another thing.
        event("other-kind", { kind: "issue", ref: "linked" }),
        event("unlinked", { ref: "alone" }),
        event("before", { ref: "alone", createdAt: day(1) }),
        event("fresh", { ref: "alone", createdAt: day(20) }),
      ]);
      expect(await repo.deleteUnlinkedEvents(day(5), day(15), 1)).toBe(1);
      expect(await repo.deleteUnlinkedEvents(day(5), day(15), 10)).toBe(1);
      expect(await repo.deleteUnlinkedEvents(day(5), day(15), 10)).toBe(0);
      const kept = [];
      for (const id of ["linked", "source", "other-kind", "unlinked", "before", "fresh"]) {
        if (await repo.hasEvent(`key-${id}`)) kept.push(id);
      }
      expect(kept).toEqual(["linked", "source", "before", "fresh"]);
    });

    test("links tell if an object, or a kind of object, is linked", async () => {
      const { links } = storage.repos;
      await links.insertLinks([
        {
          id: "a",
          fromKind: "task",
          fromRef: "t1",
          relation: "works-on",
          toKind: "pull-request",
          toRef: "github|acme/app#1",
          toUrl: null,
          writer: "rule:task-vcs",
          createdAt: day(10),
        },
      ]);
      expect(await links.isLinked("pull-request", "github|acme/app#1")).toBe(true);
      expect(await links.isLinked("task", "t1")).toBe(true);
      expect(await links.isLinked("issue", "github|acme/app#1")).toBe(false);
      expect(await links.hasLinksSince("pull-request", "github|", day(10))).toBe(true);
      expect(await links.hasLinksSince("pull-request", "github|", day(11))).toBe(false);
      expect(await links.hasLinksSince("pull-request", "gitlab|", day(1))).toBe(false);
    });
  });
}
