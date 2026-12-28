import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type HistoryPlace,
  type InboxObject,
  type InboxRepository,
  jsonText,
  type NewLink,
  type Storage,
  sql,
} from "../../src";
import type { ContractEngine } from "./env";

const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;
const JOINS = ["works-on", "changed"];
/** The read cursor of a session that a person brought back. */
const BACK = "1970-01-01T00:00:00.000Z";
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

    const workflow = (id: string) =>
      storage.executor.run(
        sql`INSERT INTO workflows (id, name, definition) VALUES (${id}, ${`The ${id}`}, '{}')`,
      );
    /** A run that started on day `n`. */
    const run = (
      id: string,
      workflowId: string,
      status: string,
      n: number,
      over: { end?: number; schedule?: string; input?: object } = {},
    ) =>
      storage.executor.run(sql`
        INSERT INTO workflow_runs (id, "workflowId", status, error, "scheduleId", "triggerData",
          "startedAt", "finishedAt")
        VALUES (${id}, ${workflowId}, ${status}, ${`${id} broke`}, ${over.schedule ?? null},
          ${jsonText(over.input ? JSON.stringify(over.input) : null)}, ${day(n)}, ${day(over.end ?? n)})`);
    /** The step of a node in a run. An `agent-task` also needs a task. */
    const node = (
      id: string,
      runId: string,
      nodeId: string,
      status: string,
      { n = 2, retries = 0, type = "script" } = {},
    ) =>
      storage.executor.run(sql`
        INSERT INTO workflow_run_steps (id, "runId", "nodeId", "nodeType", status, "startedAt",
          "retryCount")
        VALUES (${id}, ${runId}, ${nodeId}, ${type}, ${status}, ${day(n)}, ${retries})`);
    /** A task that a run started, or with `parent` that an agent gave to another one. */
    const step = (
      id: string,
      runId: string | null,
      over: { status?: string; stepId?: string; parent?: string; n?: number } = {},
    ) =>
      storage.executor.run(sql`
        INSERT INTO agent_tasks (id, task, status, "createdAt", "lastUpdatedAt", "parentTaskId",
          "workflowRunId", "workflowRunStepId")
        VALUES (${id}, 't', ${over.status ?? "failed"}, ${day(1)}, ${day(over.n ?? 1)},
          ${over.parent ?? null}, ${runId}, ${over.stepId ?? null})`);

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

    test("the failed runs, the newest one of each workflow first", async () => {
      for (const id of ["report", "sync", "old", "good"]) await workflow(id);
      await run("report-1", "report", "completed", 4);
      await run("report-2", "report", "failed", 5);
      await run("report-3", "report", "failed", 6);
      await run("report-4", "report", "skipped", 7);
      await run("report-5", "report", "cancelled", 8);
      await run("sync-1", "sync", "failed", 1, { end: 9 });
      await run("old-1", "old", "failed", 2);
      await run("good-1", "good", "failed", 6);
      await run("good-2", "good", "completed", 7);
      // The failed step tells what the run was about, also when another task ended after it.
      await step("report-ok", "report-3", { status: "completed", n: 9 });
      await step("report-broke", "report-3");
      await step("sync-ok", "sync-1", { status: "completed" });

      const list = async (limit: number) =>
        (await repo.listFailedRuns(day(5), limit)).map((row) => row.runId);
      expect(await list(9)).toEqual(["sync-1", "good-1", "report-3", "report-2"]);
      expect(await list(1)).toEqual(["sync-1"]);
      const [sync, good, report] = await repo.listFailedRuns(day(5), 9);
      expect(sync).toEqual({
        id: "sync",
        name: "The sync",
        runId: "sync-1",
        error: "sync-1 broke",
        failedAt: day(9),
        rootId: "sync-ok",
      });
      expect([good?.rootId, report?.rootId]).toEqual([null, "report-broke"]);

      // By their id, however old they are. A good run after it does not take its place.
      const failures = await repo.listFailures([
        ...["report-2", "report-3", "report-4", "sync-1", "old-1", "good-1", "good-2"],
      ]);
      expect(failures.map((row) => [row.runId, row.stands]).toSorted()).toEqual([
        ["good-1", 1],
        ["old-1", 1],
        ["report-2", 0],
        ["report-3", 1],
        ["sync-1", 1],
      ]);
      expect(await repo.listFailures([])).toEqual([]);

      // One workflow that fails all the time does not take the place of the others.
      for (let n = 1; n <= 12; n++) await run(`many-${n}`, "old", "failed", 10 + n);
      const many = await list(99);
      expect(many.filter((id) => id.startsWith("many-"))).toHaveLength(10);
      expect(many[0]).toBe("many-12");
    });

    /** The ids of the repaired failures, each with the day on which the good run ended. */
    const repairs = async (failures: string[], about: Record<string, InboxObject> = {}) => {
      const rows = await repo.listRepairs(
        failures.map((id) => ({ id, thing: about[id] ?? null })),
        JOINS,
        { userId: "me", back: BACK },
      );
      return Object.fromEntries(rows.map(({ id, at }) => [id, Number(at.slice(8, 10))]));
    };

    test("a newer run repairs a failure with the same schedule, input or thing", async () => {
      for (const id of ["report", "onboard", "review", "other"]) await workflow(id);
      const nightly = { schedule: "nightly" };
      await run("night-0", "report", "completed", 1, nightly);
      await run("night-1", "report", "failed", 2, nightly);
      await run("night-2", "report", "failed", 3, nightly);
      await run("week-1", "report", "failed", 3, { schedule: "weekly" });
      await run("night-3", "report", "completed", 4, { ...nightly, end: 5 });
      await run("night-4", "report", "completed", 6, nightly);
      await step("night-step", "night-1");
      expect(await repairs(["night-1", "night-2", "week-1", "night-step"])).toEqual({
        "night-1": 5,
        "night-2": 5,
        "night-step": 5,
      });

      const [ana, ben] = [{ input: { who: "Ana" } }, { input: { who: "Ben" } }];
      await run("ana-0", "onboard", "completed", 1, ana);
      await run("ana-1", "onboard", "failed", 2, ana);
      await run("none-1", "onboard", "failed", 2);
      await run("ben-1", "onboard", "completed", 3, ben);
      await run("ana-other", "other", "completed", 3, ana);
      await run("ana-late", "onboard", "running", 3, ana);
      expect(await repairs(["ana-1", "none-1"])).toEqual({});
      await run("ana-2", "onboard", "completed", 7, ana);
      await run("none-2", "onboard", "completed", 8);
      expect(await repairs(["ana-1", "none-1"])).toEqual({ "ana-1": 7, "none-1": 8 });

      await run("pull-1", "review", "failed", 2, { input: { event: 1 } });
      await step("pull-step", "pull-1");
      const about = { "pull-1": pull(1), "pull-step": pull(1) };
      for (const [n, thing, relation] of [
        [3, pull(2), "works-on"],
        [4, pull(1), "attached"],
      ] as const) {
        await run(`pull-other-${n}`, "review", "completed", n, { input: { event: n } });
        await step(`pull-task-${n}`, `pull-other-${n}`, { status: "completed" });
        await link(`pull-task-${n}`, thing, { relation });
      }
      expect(await repairs(["pull-1", "pull-step"], about)).toEqual({});
      // The agent of the step gave the work to another one.
      await run("pull-2", "review", "completed", 9, { input: { event: 9 } });
      await step("pull-lead", "pull-2", { status: "completed" });
      await step("pull-child", null, { status: "completed", parent: "pull-lead" });
      await link("pull-child", pull(1), { relation: "changed" });
      expect(await repairs(["pull-1", "pull-step"], about)).toEqual({
        "pull-1": 9,
        "pull-step": 9,
      });
      expect(await repairs(["pull-1"])).toEqual({});
      expect(await repairs([])).toEqual({});
    });

    test("a retry in the same run repairs the attempt before it, and nothing else", async () => {
      await workflow("fan");
      await run("done", "fan", "completed", 2, { end: 6, input: { n: 1 } });
      await run("goes-on", "fan", "waiting", 2, { input: { n: 2 } });
      // A retry of the whole run: the old step waits for nothing, and the node has a new one.
      await node("old", "done", "retried", "pending");
      await node("new", "done", "retried", "completed", { n: 3, retries: 1 });
      await node("item", "done", "item", "failed");
      // Two rounds of a loop. The first one failed, and the run went on.
      await node("round-1", "done", "loop", "completed", { type: "agent-task" });
      await node("round-2", "done", "loop", "completed", { n: 3 });

      await step("detached", "done");
      await step("queued", "goes-on");
      await step("replaced", "done", { stepId: "old" });
      await step("for-good", "done", { stepId: "item" });
      await step("round", "done", { stepId: "round-1" });
      // The newest failure of this session is not a part of the run.
      await step("root", "done");
      await step("later", null, { parent: "root", n: 3 });
      expect(
        await repairs(["detached", "queued", "replaced", "for-good", "round", "root"]),
      ).toEqual({ detached: 6, replaced: 6 });

      // Back holds. A person who only opened the session did not bring it back.
      await storage.executor.run(sql`INSERT INTO users (id, name) VALUES ('me', 'Me')`);
      for (const [itemId, cursor] of [
        ["detached", BACK],
        ["replaced", day(1)],
      ] as const) {
        await storage.executor.run(sql`
          INSERT INTO inbox_item_state ("userId", "itemType", "itemId", status, "lastReadAt",
            "createdAt", "lastUpdatedAt")
          VALUES ('me', 'to_read', ${itemId}, 'open', ${cursor}, ${day(7)}, ${day(7)})`);
      }
      expect(await repairs(["detached", "replaced"])).toEqual({ replaced: 6 });
    });

    test("a run in which the same node failed for good repairs nothing", async () => {
      await workflow("review");
      const input = { input: { n: 1 } };
      /** A run that goes on after its failures. The nodes tell how their tasks ended. */
      const goesOn = async (n: number, nodes: Record<string, string>) => {
        await run(`run-${n}`, "review", "completed", n, input);
        for (const [name, status] of Object.entries(nodes)) {
          await node(`${name}-${n}`, `run-${n}`, name, "completed", { n, type: "agent-task" });
          await step(`task-${name}-${n}`, `run-${n}`, { status, stepId: `${name}-${n}` });
        }
      };
      await goesOn(1, { first: "failed", second: "failed" });
      // Both nodes failed in this one, so a run has to do both to repair it.
      await run("broke", "review", "failed", 1, input);
      for (const name of ["first", "second"]) await node(`broke-${name}`, "broke", name, "failed");
      await goesOn(2, { first: "failed", second: "cancelled" });
      const failures = ["task-first-1", "task-second-1", "broke"];
      expect(await repairs(failures)).toEqual({});
      await goesOn(3, { first: "completed", second: "superseded" });
      expect(await repairs(failures)).toEqual({ "task-first-1": 3 });
      // A validator can fail a step whose task worked.
      await run("run-4", "review", "completed", 4, input);
      await node("first-4", "run-4", "first", "completed", { n: 4 });
      await node("second-4", "run-4", "second", "failed", { n: 4 });
      expect(await repairs(failures)).toEqual({ "task-first-1": 3 });
      // The first try of this one failed, and a retry of the run took its place.
      await run("run-5", "review", "completed", 5, input);
      await node("first-5", "run-5", "first", "completed", { n: 5 });
      await node("second-5", "run-5", "second", "pending", { n: 5 });
      await step("task-second-5", "run-5", { stepId: "second-5" });
      await node("second-6", "run-5", "second", "completed", { n: 6 });
      const all = { "task-first-1": 3, "task-second-1": 5, broke: 5 };
      expect(await repairs(failures)).toEqual(all);

      // An attempt that a retry replaced, when the retry failed too and the run went on.
      const other = { input: { n: 2 } };
      await run("tried", "review", "completed", 2, other);
      await node("tried-step", "tried", "first", "completed", { retries: 1, type: "agent-task" });
      await step("attempt-1", "tried");
      await step("attempt-2", "tried", { stepId: "tried-step" });
      expect(await repairs(["attempt-1", "attempt-2"])).toEqual({});
      await run("tried-again", "review", "completed", 7, other);
      await node("tried-again-step", "tried-again", "first", "completed", { n: 7 });
      expect(await repairs(["attempt-1", "attempt-2"])).toEqual({ "attempt-1": 7, "attempt-2": 7 });
    });

    test("a good run that did not do the work of the node repairs nothing", async () => {
      for (const id of ["send", "child"]) await workflow(id);
      /** What the run that fails and the next good one have: a node, its state, and its type. */
      const isRepaired = async (
        name: string,
        old: [string, string, string?][],
        next: [string, string, string?][],
        arrange?: (runId: string) => Promise<unknown>,
      ) => {
        for (const [runId, status, n, nodes] of [
          [`${name}-old`, "failed", 2, old],
          [`${name}-next`, "completed", 3, next],
        ] as const) {
          await run(runId, "send", status, n, { input: { name } });
          for (const [i, [nodeId, state, type]] of nodes.entries()) {
            await node(`${runId}-${i}`, runId, nodeId, state, { n: n + i, type });
          }
          await arrange?.(runId);
        }
        return Object.keys(await repairs([`${name}-old`])).length === 1;
      };
      const broke: [string, string][] = [
        ["look", "completed"],
        ["send", "failed"],
      ];
      const good: [string, string][] = [
        ["look", "completed"],
        ["send", "completed"],
      ];
      const taskOf = (status: string) => (runId: string) =>
        runId.endsWith("next")
          ? step(`${runId}-task`, runId, { status, stepId: `${runId}-1` })
          : Promise.resolve();
      const agent = [good[0]!, [...good[1]!, "agent-task"]] as [string, string, string?][];
      /** The run of a sub-workflow that the second node of a run started. */
      const childWith = (next: [string, string][]) => async (runId: string) => {
        const isOld = runId.endsWith("old");
        await run(`${runId}-child`, "child", isOld ? "failed" : "completed", 2);
        await storage.executor.run(
          sql`UPDATE workflow_runs SET "parentStepId" = ${`${runId}-1`} WHERE id = ${`${runId}-child`}`,
        );
        for (const [nodeId, state] of isOld ? broke : next) {
          await node(`${runId}-${nodeId}`, `${runId}-child`, nodeId, state);
        }
      };
      const sub = (state: string): [string, string, string?][] => [
        ["look", "completed"],
        ["sub", state, "sub-workflow"],
      ];
      for (const [name, isGood, ...how] of [
        ["done", true, broke, good],
        ["branch not taken, or a node that is gone", false, broke, [good[0]!]],
        ["no steps at all", false, broke, []],
        ["cancelled", false, broke, [good[0]!, ["send", "cancelled"]]],
        [
          "another item",
          false,
          [["fan#a", "failed"]],
          [
            ["fan", "completed"],
            ["fan#b", "completed"],
          ],
        ],
        [
          "the same item",
          true,
          [["fan#a", "failed"]],
          [
            ["fan", "completed"],
            ["fan#a", "completed"],
          ],
        ],
        [
          "the list of a fan-out",
          false,
          [["fan", "failed", "foreach"]],
          [["fan", "completed", "foreach"]],
        ],
        ["the task worked", true, broke, agent, taskOf("completed")],
        ["the task was cancelled", false, broke, agent, taskOf("cancelled")],
        ["the task is gone", false, broke, agent],
        ["a run that stopped in the middle", false, [["send", "running"]], [good[0]!]],
        ["a run that stopped after its last step", false, good, good],
        ["a run that failed before its first step", true, [], [good[0]!]],
        ["the child did it", true, sub("failed"), sub("completed"), childWith(good)],
        [
          "the child did not get there",
          false,
          sub("failed"),
          sub("completed"),
          childWith([good[0]!]),
        ],
      ] as [
        string,
        boolean,
        ...(Parameters<typeof isRepaired> extends [string, ...infer R] ? R : never),
      ][]) {
        expect([name, await isRepaired(name, ...how)]).toEqual([name, isGood]);
      }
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
        task = ${`${before}\nMake it blue${"x".repeat(20_000)}`} WHERE id = 'new'`);
      const requests = await repo.listSessionRequests(["old", "new", "gone"]);
      const [blue, plain] = requests.toSorted((a, b) => a.id.localeCompare(b.id));
      expect(blue).toMatchObject({ id: "new", title: "Blue" });
      expect(blue!.request).toStartWith("Make it blue");
      expect(blue!.request).toHaveLength(20_000);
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
