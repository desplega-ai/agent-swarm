import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  asUser,
  claimTask,
  createAssignedTask,
  createUser,
  expectToolOk,
  registerWorker,
} from "./core-helpers";
import { codeHosts, pr, REPO, SECRET } from "./inbox-helpers";

type Item = Record<string, unknown>;

const PROJECT = "https://gitlab.com/acme/app";
const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
const MR = {
  vcsProvider: "gitlab",
  vcsRepo: "acme/app",
  vcsNumber: 7,
  vcsUrl: `${PROJECT}/-/merge_requests/7`,
};

/**
 * `GET /api/inbox` puts the sessions about one thing into one item. A merged or closed PR takes it
 * to the Closed shelf until a person writes in it, and failed checks make it a problem. Sessions of
 * others change nothing.
 */
export const inboxThreads: Scenario = {
  name: "inbox-threads",
  order: 713,
  async run(shared) {
    const userA = crypto.randomUUID();
    const quiet = crypto.randomUUID();
    const doneByHand = crypto.randomUUID();
    const long = crypto.randomUUID();
    const early = crypto.randomUUID();
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "inbox-threads",
      (db) => {
        db.run("INSERT INTO users (id, name, status) VALUES (?, 'Ana', 'active')", [userA]);
        // Nobody touched them for 8 days: Sessions shows them as Done. But `long` worked for 16 days,
        // until now.
        for (const [id, prNumber, asked, ended] of [
          [quiet, 30, 8, 8],
          [doneByHand, 30, 8, 8],
          [long, 31, 16, 0],
          [early, 32, 8, 8],
        ] as const) {
          db.run(
            `INSERT INTO agent_tasks
               (id, task, status, source, requestedByUserId, output, createdAt, lastUpdatedAt, finishedAt)
             VALUES (?, 'Old work', 'completed', 'ui', ?, 'Done', ?, ?, ?)`,
            [id, userA, daysAgo(asked), daysAgo(ended), daysAgo(ended)],
          );
          db.run(
            `INSERT INTO links (id, fromKind, fromRef, relation, toKind, toRef, writer, createdAt)
             VALUES (?, 'task', ?, 'works-on', 'pull-request', ?, 'rule:task-vcs', ?)`,
            [crypto.randomUUID(), id, `github|${REPO}#${prNumber}`, daysAgo(asked)],
          );
        }
      },
      { migrate: true },
    );
    const sut = await shared.startFixtureSut(fixture, {
      GITHUB_DISABLE: "false",
      GITHUB_WEBHOOK_SECRET: SECRET,
      GITLAB_WEBHOOK_SECRET: SECRET,
      VCS_LINK_POLL_MINUTES: "0",
    });
    const ctx: ScenarioContext = { ...shared, ...sut };

    try {
      const userB = await createUser(ctx, "inbox-threads-b");
      for (const id of [userA, userB]) {
        expectStatus(
          await ctx.api("PUT", `/api/users/${id}/roles`, { body: { roles: ["admin"] } }),
          [200],
          "give a role",
        );
      }
      // A lead: the result of a worker first gives the lead a task, so its session would still run.
      const workerId = await registerWorker(ctx, "inbox-threads", { isLead: true, maxTasks: 2 });

      /** What a session does while its task runs. */
      type Work = { vcs?: Record<string, unknown>[]; page?: string; attach?: string };
      const start = async (title: string, owner: string, extra: Record<string, unknown> = {}) => {
        const id = await createAssignedTask(ctx, workerId, title, {
          source: "ui",
          requestedByUserId: owner,
          ...extra,
        });
        await claimTask(ctx, workerId, id);
        return id;
      };
      const finish = async (id: string, title: string, work: Work = {}, failureReason?: string) => {
        for (const vcs of work.vcs ?? []) {
          const response = await ctx.api("PATCH", `/api/tasks/${id}/vcs`, { body: vcs });
          expectStatus(response, [200], `set the PR of ${title}`);
        }
        if (work.page || work.attach) {
          const mcp = await ctx.connectMcp(workerId, { headers: { "X-Source-Task-Id": id } });
          try {
            if (work.page) {
              await expectToolOk(mcp, "create_page", {
                title: "Numbers of the week",
                slug: work.page,
                body: `<html><body>${title}</body></html>`,
                contentType: "text/html",
              });
            }
            if (work.attach) {
              await expectToolOk(mcp, "store-progress", {
                taskId: id,
                progress: "Attaches a file",
                attachments: [{ kind: "url", name: "notes", url: work.attach }],
              });
            }
          } finally {
            await mcp.close();
          }
        }
        const body = failureReason
          ? { status: "failed", failureReason }
          : { status: "completed", output: `Result of ${title}` };
        expectStatus(
          await ctx.api("POST", `/api/tasks/${id}/finish`, { agentId: workerId, body }),
          [200],
          `finish ${title}`,
        );
        return id;
      };
      const session = async (title: string, owner: string, work: Work, failureReason?: string) =>
        finish(await start(title, owner), title, work, failureReason);

      const read = async (user: string, shelf = "queue", limit = 200) => {
        const response = await ctx.api("GET", `/api/inbox?limit=${limit}&shelf=${shelf}`, {
          headers: asUser(user),
        });
        expectStatus(response, [200], `read the shelf ${shelf}`);
        return asRecord(response.json);
      };
      const itemOf = async (user: string, id: string, shelf?: string) => {
        const items = asRecords(await read(user, shelf), "items").filter(({ seeds }) =>
          (seeds as string[]).includes(`task:${id}`),
        );
        expect(items.length <= 1, `a session is in ${items.length} items`);
        return items[0];
      };
      const expectItem = (
        item: Item | undefined,
        fields: Item,
        sessions: string[],
        why: string,
      ) => {
        const seeds = sessions.map((id) => `task:${id}`);
        expect(
          item !== undefined &&
            Object.entries(fields).every(([name, value]) => Bun.deepEquals(item[name], value)) &&
            item.sessionCount === sessions.length &&
            Bun.deepEquals(
              (item.seeds as string[]).filter((seed) => seed.startsWith("task:")).sort(),
              seeds.sort(),
            ),
          `${why}: ${JSON.stringify(item)}`,
        );
      };
      const mark = async (item: Item | undefined, state: Record<string, unknown>) => {
        const items = (item?.marks as Item[]).map((row) => ({ ...row, ...state }));
        const body = { userId: userA, items };
        expectStatus(
          await ctx.api("PATCH", "/api/inbox-state/bulk", { headers: asUser(userA), body }),
          [200],
          `write ${JSON.stringify(state)}`,
        );
      };

      const hosts = codeHosts(ctx);
      const github = (n: number, action: string, over: Record<string, unknown> = {}) =>
        hosts.github("pull_request", { action, pull_request: hosts.pull(n, over) });
      const pipeline = (id: number, status: string) =>
        hosts.send(
          "/api/gitlab/webhook",
          { "X-Gitlab-Token": SECRET },
          JSON.stringify({
            object_kind: "pipeline",
            event_type: "pipeline",
            user: { id: 1, name: "Robin", username: "robin", avatar_url: "" },
            project: {
              id: 1,
              name: "app",
              path_with_namespace: "acme/app",
              web_url: PROJECT,
              default_branch: "main",
            },
            object_attributes: {
              id,
              ref: "fix",
              sha: `sha-${id}`,
              status,
              source: "push",
              detailed_status: status,
              finished_at: new Date().toISOString(),
            },
            merge_request: {
              id: 1,
              iid: 7,
              title: "Faster search",
              source_branch: "fix",
              target_branch: "main",
              url: MR.vcsUrl,
            },
          }),
        );

      // ── Two sessions on one PR are one item, with the text of the newest one. ──
      const first = await session("Find the bug", userA, { vcs: [pr(1)] });
      const second = await session("Fix the bug", userA, { vcs: [pr(1)] });
      const main = {
        kind: "pull-request",
        ref: `github|${REPO}#1`,
        title: null,
        url: pr(1).vcsUrl,
        state: null,
      };
      expectItem(
        await itemOf(userA, first),
        { id: `task:${second}`, lane: "review", source: "github", title: "Fix the bug", main },
        [first, second],
        "two sessions on one PR",
      );
      await github(1, "opened");
      const opened = { ...main, title: "Fix the checkout, part 1", state: "open" };
      expectItem(await itemOf(userA, first), { main: opened }, [first, second], "an open PR");

      // ── A private session of somebody else on the same PR changes nothing. ──
      const before = await read(userA);
      const ofB = await session("Private work of B", userB, { vcs: [pr(1)] });
      const after = await read(userA);
      expect(Bun.deepEquals(after, before), `B changed the inbox of A: ${JSON.stringify(after)}`);
      expectItem(await itemOf(userB, ofB), { title: "Private work of B" }, [ofB], "the item of B");

      // ── The newest PR of a session is its main one. The others pull in nothing. ──
      const both = await session("Work on two PRs", userA, { vcs: [pr(3), pr(2)] });
      const third = await session("Work on the third PR", userA, { vcs: [pr(3)] });
      const mainOf = (n: number) => ({ ...main, ref: `github|${REPO}#${n}`, url: pr(n).vcsUrl });
      expectItem(await itemOf(userA, both), { main: mainOf(2) }, [both], "a session on two PRs");
      expectItem(await itemOf(userA, third), { main: mainOf(3) }, [third], "the second PR of it");

      // ── To attach the same file joins nothing. ──
      const dashboard = (ctx.sutEnv.APP_URL ?? "https://app.agent-swarm.dev").split(",")[0];
      const file = `${dashboard}/file/~/org/drive/notes/week.md`;
      const attached = [];
      for (const title of ["Read the notes", "Read the notes again"]) {
        attached.push(await session(title, userA, { attach: file }));
      }
      const links = ctx.db.query(
        sql`SELECT id FROM links WHERE relation = 'attached' AND "toKind" = 'file'`,
      );
      expect(links.length === 2, `${links.length} links to the attached file`);
      for (const id of attached) {
        const alone = { main: null, source: "ui" };
        expectItem(await itemOf(userA, id), alone, [id], "a session that attached a file");
      }

      // ── A page joins up to 8 sessions. Only sessions that A may read count. ──
      const pages: string[] = [];
      for (let n = 1; n <= 8; n++) {
        pages.push(await session(`Numbers ${n}`, userA, { page: "week" }));
      }
      await session("Numbers of B", userB, { page: "week" });
      const page = await itemOf(userA, pages[0]!);
      expectItem(page, { source: "page", title: "Numbers 8" }, pages, "8 sessions on one page");
      expect(
        asRecord(page?.main).title === "Numbers of the week",
        `the name of the page: ${JSON.stringify(page?.main)}`,
      );
      pages.push(await session("Numbers 9", userA, { page: "week" }));
      for (const id of [pages[0]!, pages[8]!]) {
        const alone = { main: null, source: "ui" };
        expectItem(await itemOf(userA, id), alone, [id], "9 sessions on one page");
      }

      // ── Later, Done and a question act on the whole item. ──
      const later = { status: "snoozed", snoozeUntil: daysAgo(-1) };
      await mark(await itemOf(userA, first), later);
      expect((await itemOf(userA, first)) === undefined, "Later left the item in the queue");
      const snoozed = await itemOf(userA, first, "later");
      expectItem(snoozed, { snoozeUntil: later.snoozeUntil }, [first, second], "Later");
      // The one that comes back first is first, also when only one fits.
      await mark(await itemOf(userA, both), { status: "snoozed", snoozeUntil: daysAgo(-3) });
      await mark(await itemOf(userA, third), { status: "snoozed", snoozeUntil: daysAgo(-0.5) });
      const next = asRecords(await read(userA, "later", 1), "items");
      expect(
        next.length === 1 && next[0]!.id === `task:${third}`,
        `the first of Later: ${JSON.stringify(next)}`,
      );
      for (const id of [both, third]) {
        await mark(await itemOf(userA, id, "later"), { status: "open" });
      }
      await mark(snoozed, { status: "open" });
      const asked = await ctx.api("POST", "/api/approval-requests", {
        body: {
          title: "Ship it?",
          questions: [{ id: "go", type: "approval", label: "Go?" }],
          sourceTaskId: first,
          approvers: { users: [userA], policy: "any" },
        },
      });
      expectStatus(asked, [201], "ask in the first session");
      const approval = asString(asRecord(asRecord(asked.json).approvalRequest).id, "approval");
      expectItem(
        await itemOf(userA, second),
        { id: `approval:${approval}`, lane: "blocking", source: "github", main: opened },
        [first, second],
        "a question in one session of the PR",
      );
      await ctx.api("POST", `/api/approval-requests/${approval}/cancel`, { body: {} });

      // ── Failed checks are a problem until they pass, but not for a cancelled session alone. ──
      const dropped = await createAssignedTask(ctx, workerId, "Not needed any more", {
        source: "ui",
        requestedByUserId: userA,
      });
      expectStatus(
        await ctx.api("PATCH", `/api/tasks/${dropped}/vcs`, { body: MR }),
        [200],
        "set the merge request of the cancelled session",
      );
      const cancelled = await ctx.api("POST", `/api/tasks/${dropped}/cancel`, { body: {} });
      expectStatus(cancelled, [200], "cancel a session");
      await pipeline(1, "failed");
      expect((await itemOf(userA, dropped)) === undefined, "a cancelled session is a problem");
      const mr = await session("Make search faster", userA, { vcs: [MR] });
      expectItem(
        await itemOf(userA, mr),
        {
          id: `task:${mr}`,
          lane: "problem",
          source: "gitlab",
          title: "Checks failed on app!7",
          why: "Faster search",
          failedTaskId: null,
        },
        [dropped, mr],
        "failed checks",
      );
      await pipeline(2, "success");
      const passed = { lane: "review", title: "Make search faster" };
      expectItem(await itemOf(userA, mr), passed, [dropped, mr], "checks that pass again");

      // ── A merge or a close takes the item away, and a reopened PR brings it back. ──
      await github(1, "closed");
      const closed = await itemOf(userA, first, "closed");
      expectItem(closed, { lane: null, closedReason: "closed" }, [first, second], "a closed PR");
      expect((await itemOf(userA, first)) === undefined, "a closed PR is still in the queue");
      await github(1, "reopened");
      expectItem(await itemOf(userA, first), { lane: "review" }, [first, second], "a reopened PR");
      await github(1, "closed", { merged: true });
      const merged = await itemOf(userA, first, "closed");
      expectItem(merged, { closedReason: "merged" }, [first, second], "a merged PR");

      // ── "Back" keeps it in the queue. Done then removes all of it, also from Closed. ──
      await mark(merged, { status: "open" });
      const back = await itemOf(userA, first);
      expectItem(back, { lane: "review", closedReason: null }, [first, second], "back from Closed");
      await mark(back, { status: "done" });
      for (const shelf of ["queue", "closed"]) {
        expect((await itemOf(userA, first, shelf)) === undefined, `Done left it in ${shelf}`);
      }

      // ── A failed session on a merged PR stays a problem. After 14 days nothing is on Closed. ──
      const failed = await session("Deploy it", userA, { vcs: [pr(20)] }, "No access");
      await github(20, "closed", { merged: true });
      const problem = { lane: "problem", why: "No access", failedTaskId: failed };
      expectItem(await itemOf(userA, failed), problem, [failed], "a failure on a merged PR");
      expectItem(await itemOf(userA, long), { lane: "review" }, [long], "a long session");
      await github(31, "closed", { merged: true, closed_at: daysAgo(15) });
      for (const shelf of ["queue", "closed"]) {
        expect((await itemOf(userA, long, shelf)) === undefined, `an old merge is in ${shelf}`);
      }

      // ── Sessions that turned to Done by themselves show on Closed. Those done by hand do not. ──
      const row = { itemType: "to_read", itemId: doneByHand };
      await mark({ marks: [row] }, { status: "done" });
      await github(30, "closed", { merged: true, closed_at: daysAgo(2) });
      expectItem(
        await itemOf(userA, quiet, "closed"),
        { closedReason: "merged" },
        [quiet],
        "an old session on a merged PR",
      );
      expect(
        Number(asRecord((await read(userA)).counts).closed) === 1,
        `the count of Closed: ${JSON.stringify((await read(userA)).counts)}`,
      );
      await mark(await itemOf(userA, quiet, "closed"), { status: "open" });
      expectItem(await itemOf(userA, quiet), { lane: "review" }, [quiet], "back after 8 days");

      // ── Done on Closed does not take the PR back: a later result on it goes to Closed. ──
      const late = await start("Write the notes", userA);
      const slow = await start("Check the links", userA);
      await github(2, "closed", { merged: true });
      await mark(await itemOf(userA, both, "closed"), { status: "done" });
      await finish(late, "Write the notes", { vcs: [pr(2)] });
      expect((await itemOf(userA, late)) === undefined, "a result on a merged PR is in the queue");
      expectItem(await itemOf(userA, late, "closed"), { closedReason: "merged" }, [late], "late");

      // ── The answer to a message after the merge is in the queue, also from the older session. ──
      const reply = { parentTaskId: late, routingReason: "continuity" };
      await finish(await start("Make them shorter", userA, reply), "Make them shorter");
      await finish(slow, "Check the links", { vcs: [pr(2)] });
      const answer = {
        id: `task:${late}`,
        lane: "review",
        why: "Result of Make them shorter",
        closedReason: null,
      };
      expectItem(await itemOf(userA, late), answer, [late, slow], "an answer after the merge");
      const fresh = await session("Announce it", userA, { vcs: [pr(2)] });
      const all = [late, slow, fresh];
      const started = await itemOf(userA, late);
      expectItem(started, { id: `task:${fresh}` }, all, "a session that starts after the merge");
      await mark(started, { status: "done" });
      for (const shelf of ["queue", "closed"]) {
        expect((await itemOf(userA, late, shelf)) === undefined, `Done left it in ${shelf}`);
      }

      // ── Later and Done on it also take a session that turned to Done by itself. ──
      await github(32, "closed", { merged: true });
      const asker = await session("Explain it", userA, { vcs: [pr(32)] });
      const explained = await itemOf(userA, asker);
      await mark(explained, later);
      expectItem(
        await itemOf(userA, asker, "later"),
        { title: "Explain it" },
        [early, asker],
        "Later next to a quiet session",
      );
      await mark(explained, { status: "done" });
      for (const shelf of ["queue", "later", "closed"]) {
        for (const id of [early, asker]) {
          expect((await itemOf(userA, id, shelf)) === undefined, `Done left ${id} in ${shelf}`);
        }
      }
    } finally {
      await sut.stop();
    }
  },
};
