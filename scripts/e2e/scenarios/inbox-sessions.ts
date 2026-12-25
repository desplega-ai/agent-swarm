import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  asUser,
  cancelQuietly,
  claimTask,
  createAssignedTask,
  createUser,
  expectToolOk,
  registerWorker,
  retireAgent,
} from "./core-helpers";

type Item = Record<string, unknown>;

const QUESTION = { id: "go", type: "approval", label: "Go?", description: "Why it asks." };
const TOMORROW = new Date(Date.now() + 86_400_000).toISOString();

/**
 * `GET /api/inbox` also holds sessions: failed ones as problems, finished ones to review, running
 * ones under Working. Done and Later are the rows that Sessions uses, so both pages agree.
 */
export const inboxSessions: Scenario = {
  name: "inbox-sessions",
  order: 712,
  async run(ctx) {
    const person = async (label: string, roles: string[]) => {
      const id = await createUser(ctx, label);
      expectStatus(
        await ctx.api("PUT", `/api/users/${id}/roles`, { body: { roles } }),
        [200],
        `give ${label} a role`,
      );
      return id;
    };
    const userA = await person("inbox-sessions-a", ["admin"]);
    const userB = await person("inbox-sessions-b", ["admin"]);
    // A lead: the result of a worker first gives the lead a task, so its session would still run.
    const workerId = await registerWorker(ctx, "inbox-sessions", { isLead: true });
    // Holds the tasks that stay open, so that the other one is always free.
    const busyId = await registerWorker(ctx, "inbox-sessions-busy");
    const labels = new Map<string, string>();

    /** Create one task, and run it when it gets an end. */
    const task = async (
      label: string,
      owner: string | null,
      end?: { status: "completed" | "failed"; output?: string; failureReason?: string },
      extra: Record<string, unknown> = {},
    ) => {
      const id = await createAssignedTask(ctx, workerId, `${label} ${ctx.nonce}`, {
        source: "ui",
        ...(owner ? { requestedByUserId: owner } : {}),
        ...extra,
      });
      labels.set(id, label);
      if (end) await finish(id, end);
      return id;
    };
    const finish = async (id: string, end: Record<string, unknown>) => {
      await claimTask(ctx, workerId, id);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/finish`, { agentId: workerId, body: end }),
        [200],
        `finish ${labels.get(id)}`,
      );
    };
    /** Finishes a task as an agent does, which can leave out the output. */
    const finishCiting = async (id: string, end: Record<string, unknown>) => {
      await claimTask(ctx, workerId, id);
      const mcp = await ctx.connectMcp(workerId, { headers: { "X-Source-Task-Id": id } });
      try {
        await expectToolOk(mcp, "store-progress", { taskId: id, ...end });
      } finally {
        await mcp.close();
      }
    };
    const read = async (user: string, shelf = "queue", apiKey?: string) => {
      const headers = apiKey ? {} : asUser(user);
      const query = `/api/inbox?limit=200&shelf=${shelf}`;
      const response = await ctx.api("GET", query, { headers, apiKey });
      expectStatus(response, [200], `read the shelf ${shelf}`);
      return asRecord(response.json);
    };
    /** The sessions of this run on one shelf, by label, in the order of the inbox. */
    const shelf = async (user: string, name?: string) =>
      asRecords(await read(user, name), "items").flatMap(({ seeds }) =>
        (seeds as string[]).flatMap((seed) => labels.get(seed.replace("task:", "")) ?? []),
      );
    const itemOf = async (user: string, id: string, name?: string, apiKey?: string) =>
      asRecords(await read(user, name, apiKey), "items").find(({ seeds }) =>
        (seeds as string[]).includes(`task:${id}`),
      );
    const expectShelf = async (user: string, name: string, expected: string[], why: string) => {
      const actual = await shelf(user, name);
      expect(Bun.deepEquals(actual, expected), `${why}: ${name} has ${JSON.stringify(actual)}`);
    };
    /** What the Sessions page lists for one person. */
    const sessions = async (user: string, triage: string) => {
      const response = await ctx.api("GET", `/api/sessions?limit=100&triage=${triage}`, {
        headers: asUser(user),
      });
      expectStatus(response, [200], `list the ${triage} sessions`);
      return asRecords(response.json, "sessions").flatMap(
        (row) => labels.get(String(asRecord(row.root).id)) ?? [],
      );
    };
    const mark = async (user: string, items: Item["marks"], state: Record<string, unknown>) =>
      expectStatus(
        await ctx.api("PATCH", "/api/inbox-state/bulk", {
          headers: asUser(user),
          body: {
            userId: user,
            items: (items as Item[]).map((row) => ({ ...row, ...state })),
          },
        }),
        [200],
        `write ${JSON.stringify(state)}`,
      );
    const approvals: string[] = [];

    try {
      const failure = {
        status: "failed",
        failureReason: "No access to the repo\nat step 3",
      } as const;
      const result = { status: "completed", output: "The report is ready" } as const;
      const failed = await task("failed of A", userA, failure);
      const failedOpen = await task("failed, no owner", null, failure);
      const done = await task("finished of A", userA, result);
      const running = await task("running of A", userA, undefined, { agentId: busyId });
      const before = asRecord((await read(userA)).counts);

      // What A may not read, and what nobody owns: not there, and not in a count.
      await task("finished, no owner", null, result);
      const doneOfB = await task("finished of B", userB, result);
      await task("failed of B", userB, failure);
      await task("running of B", userB, undefined, { agentId: busyId });
      await expectShelf(
        userA,
        "queue",
        ["failed, no owner", "failed of A", "finished of A"],
        "problems before results, newest first",
      );
      await expectShelf(userA, "working", ["running of A"], "a running session");
      expect(
        Bun.deepEquals(asRecord((await read(userA)).counts), before),
        `sessions of others change a count: ${JSON.stringify(before)}`,
      );
      expectStatus(
        await ctx.api("PUT", `/api/sessions/${doneOfB}/shares`, {
          headers: asUser(userB),
          body: { everyone: "none", users: [{ userId: userA, access: "read" }] },
        }),
        [200],
        "B shares a result with A",
      );
      await expectShelf(
        userA,
        "queue",
        ["failed, no owner", "failed of A", "finished of B", "finished of A"],
        "a shared result",
      );

      // The fields.
      const problem = await itemOf(userA, failed);
      expect(
        problem?.lane === "problem" &&
          problem.source === "ui" &&
          problem.title === `failed of A ${ctx.nonce}` &&
          problem.why === "No access to the repo" &&
          problem.failedTaskId === failed &&
          asRecord(problem.agent).id === workerId &&
          Bun.deepEquals(problem.marks, [{ itemType: "to_read", itemId: failed }]),
        `a failed session: ${JSON.stringify(problem)}`,
      );
      const review = await itemOf(userA, done);
      expect(
        review?.lane === "review" &&
          review.why === "The report is ready" &&
          review.failedTaskId === null &&
          review.approval === null,
        `a finished session: ${JSON.stringify(review)}`,
      );
      await claimTask(ctx, busyId, running);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${running}/progress`, {
          agentId: busyId,
          body: { progress: "Reads the logs" },
        }),
        [200],
        "report a step",
      );
      const working = await itemOf(userA, running, "working");
      expect(
        working?.lane === null && working.why === "Reads the logs",
        `a running session: ${JSON.stringify(working)}`,
      );

      // Only a person who may write in a session without an owner can start its task again.
      const member = await person("inbox-sessions-member", ["requester"]);
      const minted = await ctx.api("POST", `/api/users/${member}/mcp-tokens`, { body: {} });
      expectStatus(minted, [200], "mint a token for the member");
      const token = asString(asRecord(minted.json).plaintext, "token of the member");
      const ofMember = await itemOf(member, failedOpen, "queue", token);
      expect(
        ofMember !== undefined && ofMember.failedTaskId === null,
        `the failure without an owner, for a member: ${JSON.stringify(ofMember)}`,
      );

      // Done in the Inbox is Done in Sessions.
      await mark(userA, review.marks, { status: "done" });
      expect(!(await shelf(userA)).includes("finished of A"), "Done did not remove the result");
      expect((await sessions(userA, "done")).includes("finished of A"), "Sessions misses the Done");
      expect((await shelf(userB)).includes("finished of B"), "Done of A changed the inbox of B");

      // A message of a person brings a Done session back, first as running, then with its result.
      const followUp = await task("follow-up", userA, undefined, {
        parentTaskId: done,
        routingReason: "continuity",
      });
      expect(
        (await itemOf(userA, done, "working")) !== undefined,
        "a follow-up does not bring the session back",
      );
      await finish(followUp, { status: "completed", output: "The second report" });
      const again = await itemOf(userA, done);
      expect(
        again?.lane === "review" && again.why === "The second report",
        `the result of the follow-up: ${JSON.stringify(again)}`,
      );

      // An item has the sources that its text cites, of the task that wrote the text.
      const web = (index: number, name: string) => ({
        index,
        kind: "url",
        ref: `https://example.com/${name}`,
        label: name,
      });
      const cites = async (id: string) => {
        const item = await itemOf(userA, id);
        const found = item && "citations" in item ? asRecords(item, "citations") : [];
        return { why: item?.why, labels: found.map(({ label }) => label).join() };
      };
      const cited = await task("cited", userA);
      const long = `Runs [citation:1]. ${"x".repeat(360)} [citation:2] and [citation:4]`;
      await finishCiting(cited, {
        status: "completed",
        output: long,
        citations: [
          web(1, "plan"),
          web(2, "log"),
          { ...web(3, "all"), general: true },
          web(4, "late"),
        ],
      });
      const start = await cites(cited);
      expect(
        start.labels === "plan,log" && start.why === `${long.slice(0, 400)}…`,
        `the sources of a result: ${JSON.stringify(start)}`,
      );
      const silent = await task("cited, then silent", userA, undefined, {
        parentTaskId: cited,
        routingReason: "continuity",
      });
      const other = [{ ...web(1, "other"), general: true }];
      await finishCiting(silent, { status: "completed", citations: other });
      expect(
        Bun.deepEquals(await cites(cited), start),
        `the sources after a task without an output: ${JSON.stringify(await cites(cited))}`,
      );
      const broken = await task("cited, then failed", userA, undefined, {
        parentTaskId: cited,
        routingReason: "continuity",
      });
      const failureReason = "No access [citation:1]";
      await finishCiting(broken, { status: "failed", failureReason, citations: other });
      const reason = await cites(cited);
      expect(
        reason.labels === "" && reason.why === failureReason,
        `a reason has no sources: ${JSON.stringify(reason)}`,
      );
      expect(!("citations" in again), "a result without a marker has sources");
      await mark(userA, [{ itemType: "to_read", itemId: cited }], { status: "done" });

      // Later in the Inbox is Later in Sessions, until its time comes.
      const later = { status: "snoozed", snoozeUntil: TOMORROW };
      await mark(userA, again.marks, later);
      await mark(userA, [{ itemType: "to_read", itemId: failedOpen }], later);
      expect(
        (await itemOf(userA, done)) === undefined &&
          (await itemOf(userA, done, "later"))?.snoozeUntil === TOMORROW,
        "Later did not move the result to its shelf",
      );
      expect(
        (await shelf(userA, "later")).includes("failed, no owner"),
        "Later lost the failure without an owner",
      );
      expect((await sessions(userA, "later")).includes("finished of A"), "Sessions misses Later");
      await mark(userA, again.marks, {
        status: "snoozed",
        snoozeUntil: new Date(Date.now() - 1000).toISOString(),
      });
      expect((await itemOf(userA, done)) !== undefined, "a past Later stays away");

      // An approval and its session are one item, and Later keeps them together.
      const ask = async (approvers: Record<string, unknown>) => {
        const response = await ctx.api("POST", "/api/approval-requests", {
          body: {
            title: `Inbox session question ${ctx.nonce}`,
            questions: [QUESTION],
            sourceTaskId: failed,
            approvers,
          },
        });
        expectStatus(response, [201], "ask in the session of A");
        approvals.push(asString(asRecord(asRecord(response.json).approvalRequest).id, "approval"));
      };
      await ask({ users: [userB], policy: "any" });
      expect(
        (await itemOf(userA, failed, "working"))?.why === "Waits for the answer of another person",
        "a session that waits for B is not under Working for A",
      );
      await ask({ policy: "any" });
      await ask({ policy: "any" });
      const [, first, second] = approvals;
      const asks = await itemOf(userA, failed);
      expect(
        asks?.id === `approval:${first}` &&
          asks.lane === "blocking" &&
          Bun.deepEquals(asks.seeds, [
            `approval:${first}`,
            `approval:${second}`,
            `task:${failed}`,
          ]) &&
          Bun.deepEquals(asks.marks, [{ itemType: "to_read", itemId: failed }]),
        `two questions of one session: ${JSON.stringify(asks)}`,
      );
      expect(
        (await shelf(userA)).filter((label) => label === "failed of A").length === 1,
        "the session is in the queue twice",
      );
      await mark(userA, asks.marks, later);
      expect(
        (await itemOf(userA, failed)) === undefined &&
          (await itemOf(userA, failed, "later"))?.id === `approval:${first}`,
        "Later did not move the question",
      );

      // The reverse: what a person does in Sessions shows in the Inbox.
      await mark(userA, asks.marks, { status: "open" });
      expect((await itemOf(userA, failed))?.lane === "blocking", "Sessions did not bring it back");
      const cleared = await ctx.api("POST", "/api/session-triage", {
        headers: asUser(userA),
        body: { action: "done", triage: "inbox", show: "all" },
      });
      expectStatus(cleared, [200], "Done for the whole list in Sessions");
      await expectShelf(userA, "queue", ["failed of A"], "only the open question waits");
      const count = asRecord((await read(userA)).counts);
      expect(Number(count.closed) === 0, "a session without a pull request is on Closed");
    } finally {
      for (const id of approvals) {
        await ctx.api("POST", `/api/approval-requests/${id}/cancel`, { body: {} });
      }
      for (const id of labels.keys()) await cancelQuietly(ctx, id);
      await retireAgent(ctx, workerId);
      await retireAgent(ctx, busyId);
    }
  },
};
