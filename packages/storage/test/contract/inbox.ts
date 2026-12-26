import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type HistoryPlace,
  type InboxRepository,
  type NewLink,
  type Storage,
  sql,
} from "../../src";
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
      over: { actor?: string; data?: string } = {},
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
          ...over,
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

    test("the newest event of a person, per object", async () => {
      const file = (path: string) => ({ kind: "file", ref: `agent-fs|org/drive/${path}` });
      const by = (actor: string, data?: string) => ({ actor, ...(data ? { data } : {}) });
      const said = async (object: { kind: string; ref: string }, since = day(1)) =>
        (
          await repo.listNewestPersonEvents([object], ["commented", "approved"], {
            since,
            exceptActors: ["swarm-bot"],
          })
        ).map((row) => `${row.actor} ${row.verb}`);

      await event("robin", pull(1), "commented", day(2), by("robin"));
      expect(await said(pull(1))).toEqual(["robin commented"]);
      // None of these hides what Robin said.
      await event("poll", pull(1), "approved", day(3));
      await event("app", pull(1), "commented", day(4), by("Renovate[bot]"));
      await event("swarm", pull(1), "commented", day(5), by("Swarm-Bot"));
      await event("merge", pull(1), "merged", day(7), by("robin"));
      expect(await said(pull(1))).toEqual(["robin commented"]);
      expect(await said(pull(1), day(3))).toEqual([]);
      // The text of a review is a second event at the same time.
      for (const verb of ["commented", "approved"]) {
        await event(verb, pull(1), verb, day(8), by("sam"));
      }
      expect(await said(pull(1))).toEqual(["sam approved"]);

      // The writer of a file comment has only a display name: the data tells who it is.
      await event("agent", file("a.md"), "commented", day(3), by("Coder"));
      expect(await said(file("a.md"))).toEqual([]);
      await event("theirs", file("a.md"), "commented", day(2), by("Robin", '{"person":"them"}'));
      expect(await said(file("a.md"))).toEqual(["Robin commented"]);

      const [row] = await repo.listNewestPersonEvents([pull(1)], ["commented"], {
        since: day(1),
        exceptActors: [],
      });
      expect(row).toEqual({
        ...pull(1),
        verb: "commented",
        actor: "sam",
        occurredAt: day(8),
        createdAt: day(20),
        data: '{"title":"commented"}',
      });
    });

    test("workflows whose newest run with a result failed, newest first", async () => {
      const workflow = (id: string) =>
        storage.executor.run(
          sql`INSERT INTO workflows (id, name, definition) VALUES (${id}, ${`The ${id}`}, '{}')`,
        );
      const run = (id: string, workflowId: string, status: string, n: number, end = n) =>
        storage.executor.run(sql`
          INSERT INTO workflow_runs (id, "workflowId", status, error, "startedAt", "finishedAt")
          VALUES (${id}, ${workflowId}, ${status}, ${`${id} broke`}, ${day(n)}, ${day(end)})`);
      for (const id of ["report", "sync", "old", "good"]) await workflow(id);
      await run("report-1", "report", "completed", 4);
      await run("report-2", "report", "failed", 5);
      await run("report-3", "report", "failed", 6);
      await run("report-4", "report", "skipped", 7);
      await run("report-5", "report", "cancelled", 8);
      await run("sync-1", "sync", "failed", 1, 9);
      await run("old-1", "old", "failed", 2);
      await run("good-1", "good", "failed", 6);
      await run("good-2", "good", "completed", 7);

      expect(await repo.listFailedWorkflows(day(5), 9)).toEqual([
        {
          id: "sync",
          name: "The sync",
          runId: "sync-1",
          error: "sync-1 broke",
          failedAt: day(9),
        },
        {
          id: "report",
          name: "The report",
          runId: "report-3",
          error: "report-3 broke",
          failedAt: day(6),
        },
      ]);
      expect((await repo.listFailedWorkflows(day(5), 1)).map((row) => row.id)).toEqual(["sync"]);

      // By their id, however old they are.
      const failures = await repo.listFailures([
        ...["report-2", "report-3", "report-4", "sync-1", "old-1", "good-1", "good-2"],
      ]);
      expect(failures.map((row) => [row.runId, row.stands]).toSorted()).toEqual([
        ["good-1", 0],
        ["old-1", 1],
        ["report-2", 0],
        ["report-3", 1],
        ["sync-1", 1],
      ]);
      expect(failures.find((row) => row.id === "old")).toEqual({
        id: "old",
        name: "The old",
        runId: "old-1",
        error: "old-1 broke",
        failedAt: day(2),
        stands: 1,
      });
      expect(await repo.listFailures([])).toEqual([]);
    });

    test("things and runs that a person marked Done, page by page", async () => {
      await storage.executor.run(
        sql`INSERT INTO users (id, name) VALUES ('me', 'Me'), ('them', 'Them')`,
      );
      const mark = (itemId: string, itemType: string, status: string, n: number, userId = "me") =>
        storage.executor.run(sql`
          INSERT INTO inbox_item_state ("userId", "itemType", "itemId", status, "doneAt",
            "dismissedAt", "createdAt", "lastUpdatedAt")
          VALUES (${userId}, ${itemType}, ${itemId}, ${status},
            ${status === "done" ? day(n) : null}, ${status === "dismissed" ? day(n) : null},
            ${day(1)}, ${day(20)})`);
      await mark("page p1", "to_read", "done", 3);
      await mark("page p2", "to_read", "dismissed", 5);
      await mark("page p3", "to_read", "done", 3);
      await mark("page p4", "to_read", "open", 6);
      await mark("session", "to_read", "done", 7);
      await mark("run-1", "workflow_run", "done", 4);
      await mark("flow", "workflow", "dismissed", 8);
      await mark("page p5", "to_read", "done", 9, "them");

      expect(await repo.listDoneMarks("me", "to_read", { before: null, limit: 1 })).toEqual([
        { id: "page p2", at: day(5) },
      ]);
      const list = async (before: HistoryPlace | null, type = "to_read", ids?: string[]) =>
        (await repo.listDoneMarks("me", type, { before, limit: 9 }, ids)).map(({ id }) => id);
      expect(await list(null)).toEqual(["page p2", "page p3", "page p1"]);
      expect(await list({ at: day(5), id: "page p2" })).toEqual(["page p3", "page p1"]);
      expect(await list({ at: day(3), id: "page p3" })).toEqual(["page p1"]);
      expect(await list(null, "workflow_run")).toEqual(["run-1"]);
      expect(await list(null, "to_read", ["page p1", "page p4", "page p5"])).toEqual(["page p1"]);
      expect(await list(null, "to_read", [])).toEqual([]);
    });

    test("the sessions of objects that the person can read, the last active one first", async () => {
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

      await task("other", { owner: "me" });
      await link("other", page("p1"));

      const list = (objects: Parameters<typeof repo.listObjectSessions>[0], limit = 9) =>
        repo.listObjectSessions(objects, JOINS, "me", limit);
      expect(await list([pull(1)])).toEqual(["new", "nobody", "old"]);
      expect(await list([pull(1)], 1)).toEqual(["new"]);
      expect(await list([pull(1), page("p1"), pull(1)])).toEqual(["new", "nobody", "old", "other"]);
      expect(await list([pull(2)])).toEqual([]);
      expect(await list([])).toEqual([]);
    });

    test("the sessions on a pull request or an issue with a number, and what they were asked", async () => {
      await task("old");
      await task("child", { parent: "old" });
      await task("new");
      await link("old", pull(12), { createdAt: day(1) });
      await link("child", { ...pull(12), kind: "issue" }, { createdAt: day(2) });
      await link("new", { ...pull(3), ref: "gitlab|acme/web#12" }, { createdAt: day(3) });
      await link("new", pull(212), { createdAt: day(4) });
      await link("new", pull(5), { relation: "attached" });
      await link("new", page("p#7"));

      const list = async (numbers: string[], limit = 9) =>
        (await repo.listNumberedSessions(numbers, JOINS, limit)).map(({ id, ref }) => [id, ref]);
      const [ours, theirs] = [
        ["old", pull(12).ref],
        ["new", "gitlab|acme/web#12"],
      ];
      expect(await list(["12"])).toEqual([theirs, ours]);
      expect(await list(["212", "12"])).toEqual([["new", pull(212).ref], theirs, ours]);
      expect(await list(["12"], 1)).toEqual([theirs]);
      expect(await list(["2", "5", "7"])).toEqual([]);
      expect(await list([])).toEqual([]);

      const before = [
        "<sibling_tasks_in_progress>\nPay it</sibling_tasks_in_progress>\n",
        "[chat] Telegram, direct message from Robin",
        "<thread_context>\nRobin: Pay it\n</thread_context>\n",
      ].join("\n");
      await storage.executor.run(sql`UPDATE agent_tasks SET title = 'Blue',
        task = ${`${before}\nMake it blue${"x".repeat(100_000)}`} WHERE id = 'new'`);
      const requests = await repo.listSessionRequests(["old", "new", "gone"]);
      const [blue, plain] = requests.toSorted((a, b) => a.id.localeCompare(b.id));
      expect(blue).toMatchObject({ id: "new", title: "Blue" });
      expect(blue!.request).toStartWith("Make it blue");
      expect(blue!.request).toHaveLength(100_000);
      expect(plain).toEqual({ id: "old", title: null, request: "t" });
      expect(await repo.listSessionRequests([])).toEqual([]);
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

    test("names of people, by id, email or name, and by the name at a provider", async () => {
      await storage.executor.run(
        sql`INSERT INTO users (id, name, email) VALUES ('me', 'Me', NULL), ('them', 'Them', 'them@example.test')`,
      );
      await storage.repos.users.insertExternalId("me", "github", "octocat");
      await storage.repos.users.insertExternalId("them", "gitlab", "octocat");
      const them = { id: "them", name: "Them", email: "them@example.test" };
      for (const key of Object.values(them)) {
        expect(await repo.listPersonNames([key, "gone"])).toEqual([them]);
      }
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
