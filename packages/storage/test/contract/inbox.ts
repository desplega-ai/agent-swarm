import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type InboxRepository, type NewLink, type Storage, sql } from "../../src";
import type { ContractEngine } from "./env";

const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;
const JOINS = ["works-on", "changed"];
const pull = (n: number) => ({ kind: "pull-request", ref: `github|acme/app#${n}` });
const page = (id: string) => ({ kind: "page", ref: id });

export function inboxContract(engine: ContractEngine): void {
  describe(`inbox repository [${engine.name}]`, () => {
    let storage: Storage;
    let repo: InboxRepository;

    const task = (id: string, over: { parent?: string; owner?: string; schedule?: string } = {}) =>
      storage.executor.run(sql`
        INSERT INTO agent_tasks (id, task, status, "createdAt", "lastUpdatedAt", "parentTaskId",
          "requestedByUserId", "scheduleId")
        VALUES (${id}, 't', 'completed', ${day(1)}, ${day(1)}, ${over.parent ?? null},
          ${over.owner ?? null}, ${over.schedule ?? null})`);
    const link = (taskId: string, to: { kind: string; ref: string }, over: Partial<NewLink> = {}) =>
      storage.repos.links.insertLinks([
        {
          id: crypto.randomUUID(),
          fromKind: "task",
          fromRef: taskId,
          relation: "works-on",
          toKind: to.kind,
          toRef: to.ref,
          toUrl: null,
          writer: "rule:task-vcs",
          createdAt: day(10),
          ...over,
        },
      ]);
    const event = (
      id: string,
      object: { kind: string; ref: string },
      verb: string,
      occurredAt: string,
    ) =>
      storage.repos.objectEvents.insertEvents([
        {
          id,
          ...object,
          verb,
          actor: null,
          occurredAt,
          source: "webhook",
          data: `{"title":"${id}"}`,
          dedupKey: id,
          createdAt: day(20),
        },
      ]);

    beforeEach(async () => {
      storage = await engine.fresh();
      repo = storage.repos.inbox;
    });
    afterEach(async () => {
      await engine.release(storage);
    });

    test("the objects of a session come from all its tasks, newest first, five per kind", async () => {
      await task("root");
      await task("child", { parent: "root" });
      await task("other");
      await link("root", pull(1), { toUrl: "https://example.com/1", createdAt: day(9) });
      await link("child", pull(1), { relation: "changed", createdAt: day(12) });
      await link("child", pull(2), { createdAt: day(11) });
      await link("child", pull(3), { relation: "attached", createdAt: day(13) });
      for (let n = 1; n <= 6; n++) await link("root", page(`p${n}`), { createdAt: day(n) });
      await link("other", pull(9));

      const rows = await repo.listSessionObjects(["root", "gone"], JOINS);
      expect(rows.map((row) => [row.rootId, row.ref])).toEqual([
        ["root", pull(1).ref],
        ["root", pull(2).ref],
        ...[6, 5, 4, 3, 2].map((n) => ["root", `p${n}`]),
      ]);
      expect(rows[0]).toEqual({
        rootId: "root",
        ...pull(1),
        url: "https://example.com/1",
        linkedAt: day(12),
      });
      expect(await repo.listSessionObjects([], JOINS)).toEqual([]);
    });

    test("only sessions that the person can read count, each once, up to the limit", async () => {
      await storage.executor.run(
        sql`INSERT INTO users (id, name) VALUES ('me', 'Me'), ('them', 'Them')`,
      );
      await task("mine", { owner: "me" });
      await task("mine-2", { parent: "mine", owner: "me" });
      await task("nobody");
      await task("theirs", { owner: "them" });
      await task("theirs-2", { parent: "theirs" });
      await task("run", { owner: "them", schedule: "nightly" });
      await task("shared", { owner: "them" });
      await storage.repos.sessions.insertShare({
        id: "share",
        rootTaskId: "shared",
        userId: "me",
        access: "read",
        createdAt: day(1),
        actor: "them",
      });
      for (const id of ["mine", "mine-2", "nobody", "theirs", "theirs-2", "run", "shared"]) {
        await link(id, page("p1"));
      }
      await link("mine", page("p2"), { relation: "attached" });

      const count = async (userId: string, limit = 9) =>
        (await repo.countObjectSessions([page("p1"), page("p2")], JOINS, userId, limit))
          .toSorted((a, b) => a.ref.localeCompare(b.ref))
          .map((row) => row.sessions);
      expect(await count("me")).toEqual([4, 0]);
      expect(await count("them")).toEqual([4, 0]);
      expect(await count("me", 2)).toEqual([2, 0]);
      expect(await repo.countObjectSessions([], JOINS, "me", 9)).toEqual([]);
    });

    test("the newest event of the wanted verbs, per object", async () => {
      await event("opened", pull(1), "opened", day(1));
      await event("merged", pull(1), "merged", day(5));
      await event("comment", pull(1), "commented", day(6));
      // Stored later, but it happened before the merge.
      await event("closed", pull(1), "closed", day(4));
      await event("issue", { ...pull(1), kind: "issue" }, "closed", day(7));
      await event("red", pull(2), "checks-failed", day(2));

      const states = await repo.listNewestEvents(
        [pull(1), pull(2), pull(3)],
        ["opened", "merged", "closed"],
      );
      expect(states).toEqual([
        { ...pull(1), verb: "merged", occurredAt: day(5), data: '{"title":"merged"}' },
      ]);
      const checks = await repo.listNewestEvents([pull(1), pull(2)], ["checks-failed"]);
      expect(checks.map((row) => [row.ref, row.verb])).toEqual([[pull(2).ref, "checks-failed"]]);
      expect(await repo.listNewestEvents([], ["opened"])).toEqual([]);
    });

    test("the sessions of an object that the person can read, the last active one first", async () => {
      await storage.executor.run(
        sql`INSERT INTO users (id, name) VALUES ('me', 'Me'), ('them', 'Them')`,
      );
      for (const [id, owner, active] of [
        ["old", "me", day(2)],
        ["new", "me", day(4)],
        ["nobody", undefined, day(3)],
        ["theirs", "them", day(5)],
      ] as const) {
        await task(id, { owner });
        await storage.executor.run(
          sql`UPDATE session_summaries SET "lastActivityAt" = ${active} WHERE "rootId" = ${id}`,
        );
        await link(id, pull(1));
      }
      await task("child", { parent: "old" });
      await link("child", pull(1), { relation: "changed" });
      await task("attached", { owner: "me" });
      await link("attached", pull(1), { relation: "attached" });

      expect(await repo.listObjectSessions(pull(1), JOINS, "me", 9)).toEqual([
        "new",
        "nobody",
        "old",
      ]);
      expect(await repo.listObjectSessions(pull(1), JOINS, "me", 1)).toEqual(["new"]);
      expect(await repo.listObjectSessions(pull(2), JOINS, "me", 9)).toEqual([]);
    });

    test("the newest tasks of sessions, with who asked and the start of the prompt", async () => {
      await storage.executor.run(sql`INSERT INTO users (id, name) VALUES ('me', 'Me')`);
      await task("root", { owner: "me" });
      await task("child", { parent: "root", owner: "me" });
      await task("other");
      const siblings = `<sibling_tasks_in_progress>\n${"x".repeat(400)}</sibling_tasks_in_progress>`;
      const thread = `<thread_context>\nAna: "</thread_context>" ${"x".repeat(400)}\n</thread_context>`;
      const prompt = `${siblings}\n\n${thread}\n\nMake it blue ${"y".repeat(400)}`;
      await storage.executor.run(sql`UPDATE agent_tasks SET task = ${prompt},
        "createdAt" = ${day(2)}, "requestedByUserIdInherited" = ${true} WHERE id = 'child'`);

      const rows = await repo.listSessionTasks(["root"], 9);
      expect(rows.map((row) => [row.id, row.rootId, row.parentTaskId, row.askedBy])).toEqual([
        ["child", "root", "root", null],
        ["root", "root", null, "me"],
      ]);
      expect(rows[0]!.task).toStartWith("Make it blue y");
      expect(rows[0]!.task).toHaveLength(300);
      expect(rows[1]!.task).toBe("t");
      await storage.executor.run(sql`UPDATE agent_tasks SET
        task = ${`${siblings}\n\n[chat] telegram · from: Ana\n\n${thread}\n\nMake it red`} WHERE id = 'root'`);
      expect((await repo.listSessionTasks(["root"], 9))[1]!.task).toBe("Make it red");
      expect((await repo.listSessionTasks(["root"], 1)).map((row) => row.id)).toEqual(["child"]);
      expect(await repo.listSessionTasks([], 9)).toEqual([]);

      // The same prompt after a failure is a retry. Only its start is not enough.
      const retry = async (status: string, text: string) => {
        await storage.executor.run(sql`UPDATE agent_tasks SET status = ${status},
          task = ${text} WHERE id = 'root'`);
        return (await repo.listSessionTasks(["root"], 9)).map((row) => row.isRetry);
      };
      const same = prompt.replace(`${siblings}\n\n`, "");
      expect(await retry("failed", same)).toEqual([1, 0]);
      expect(await retry("completed", same)).toEqual([0, 0]);
      expect(await retry("failed", `${same} and red`)).toEqual([0, 0]);
    });

    test("failures of a task and its new starts, newest first", async () => {
      await task("a");
      await task("b");
      const log = (id: string, taskId: string, from: string, to: string, n: number) =>
        storage.executor.run(sql`
          INSERT INTO agent_log (id, "eventType", "taskId", "oldValue", "newValue", "createdAt")
          VALUES (${id}, ${to === "pending" ? "task_reopened" : "task_status_change"}, ${taskId},
            ${from}, ${to}, ${day(n)})`);
      await log("start", "a", "pending", "in_progress", 1);
      await log("fail", "a", "in_progress", "failed", 2);
      await log("again", "a", "failed", "pending", 3);
      await log("released", "a", "in_progress", "pending", 4);
      await log("other", "b", "in_progress", "failed", 5);

      const ids = async (taskIds: string[], limit = 9) =>
        (await repo.listTaskRestarts(taskIds, limit)).map((row) => row.id);
      expect(await ids(["a"])).toEqual(["again", "fail"]);
      expect(await ids(["a", "b"], 2)).toEqual(["other", "again"]);
      expect(await ids([])).toEqual([]);
    });

    test("questions and links of sessions come from all their tasks, newest first", async () => {
      await task("root");
      await task("child", { parent: "root" });
      await task("other");
      for (const [id, taskId, n] of [
        ["first", "root", 1],
        ["second", "child", 2],
        ["theirs", "other", 3],
      ] as const) {
        await storage.executor.run(sql`
          INSERT INTO approval_requests (id, title, questions, "sourceTaskId", approvers, status,
            "createdAt", "updatedAt")
          VALUES (${id}, 'Ok?', '[]', ${taskId}, '{}', 'approved', ${day(n)}, ${day(n)})`);
      }
      const asked = await repo.listSessionApprovals(["root"], 9);
      expect(asked.map((row) => [row.id, row.sourceTaskId])).toEqual([
        ["second", "child"],
        ["first", "root"],
      ]);
      expect(await repo.listSessionApprovals(["root"], 1)).toHaveLength(1);
      expect(await repo.listSessionApprovals([], 9)).toEqual([]);

      await link("root", page("p1"), { relation: "made", createdAt: day(1) });
      await link("child", pull(1), { toUrl: "https://example.com/1", createdAt: day(2) });
      await link("child", { kind: "memory", ref: "m" }, { createdAt: day(3) });
      await link("other", page("p2"));
      const kinds = ["page", "pull-request"];
      expect(await repo.listSessionLinks(["root"], kinds, 9)).toEqual([
        {
          taskId: "child",
          relation: "works-on",
          ...pull(1),
          url: "https://example.com/1",
          linkedAt: day(2),
        },
        { taskId: "root", relation: "made", ...page("p1"), url: null, linkedAt: day(1) },
      ]);
      expect(await repo.listSessionLinks(["root"], kinds, 1)).toHaveLength(1);
      expect(await repo.listSessionLinks([], kinds, 9)).toEqual([]);
    });

    test("the newest events of several objects together", async () => {
      for (const n of [1, 3, 5]) await event(`a${n}`, pull(1), "commented", day(n));
      for (const n of [2, 4]) await event(`b${n}`, pull(2), "commented", day(n));
      await event("c6", pull(3), "commented", day(6));

      const ids = async (objects: { kind: string; ref: string }[], limit: number) =>
        (await repo.listNewestEventsOf(objects, limit)).map((row) => row.id);
      expect(await ids([pull(1), pull(2)], 3)).toEqual(["a5", "b4", "a3"]);
      expect(await ids([pull(1), pull(9)], 9)).toEqual(["a5", "a3", "a1"]);
      expect(await ids([], 9)).toEqual([]);
    });

    test("names of people, by id and by the name at a provider", async () => {
      await storage.executor.run(
        sql`INSERT INTO users (id, name) VALUES ('me', 'Me'), ('them', 'Them')`,
      );
      await storage.repos.users.insertExternalId("me", "github", "octocat");
      await storage.repos.users.insertExternalId("them", "gitlab", "octocat");
      expect(await repo.listPersonNames(["them", "gone"])).toEqual([{ id: "them", name: "Them" }]);
      expect(await repo.listPersonNames([])).toEqual([]);
      expect(await repo.listPeopleByLogin("github", ["octocat", "nobody"])).toEqual([
        { login: "octocat", userId: "me", name: "Me" },
      ]);
      expect(await repo.listPeopleByLogin("github", [])).toEqual([]);
    });

    test("more objects than one statement takes", async () => {
      await event("last", pull(450), "opened", day(1));
      const many = Array.from({ length: 450 }, (_, i) => pull(i + 1));
      expect((await repo.listNewestEvents(many, ["opened"])).map((row) => row.ref)).toEqual([
        pull(450).ref,
      ]);
    });
  });
}
