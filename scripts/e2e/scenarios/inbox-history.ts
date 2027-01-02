import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { asUser, claimTask, createAssignedTask, createUser, registerWorker } from "./core-helpers";
import { codeHosts, pr, REPO, SECRET } from "./inbox-helpers";
import {
  createWorkflow,
  expectRunStatus,
  triggerWorkflow,
  waitForApproval,
} from "./workflow-helpers";

type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
const UNREAD = "1970-01-01T00:00:00.000Z";

const PICK = {
  id: "next",
  type: "single-select",
  label: "What now?",
  options: [
    { value: "review", label: "Review it" },
    { value: "close", label: "Close" },
  ],
};
const GO = { id: "go", type: "approval", label: "Go?" };

/**
 * `GET /api/inbox/history` has what left the inbox, the last one first, and `ended` tells how. What
 * waits again is not in it. The unread mark brings an item back for longer than a quiet day. `q`
 * finds what has all its words.
 */
export const inboxHistory: Scenario = {
  name: "inbox-history",
  order: 716,
  async run(shared) {
    const ana: string = crypto.randomUUID();
    const cleo: string = crypto.randomUUID();
    const labels = new Map<string, string>();
    const ofCleo = { owner: cleo, days: 8 };
    /** Sessions from before the test: their last activity, their read mark and their pull request. */
    const old: {
      label: string;
      days: number;
      title?: string;
      status?: string;
      mark?: string;
      pr?: number;
      owner?: string;
    }[] = [
      { label: "quiet for a week", days: 8 },
      { label: "opened, then a quiet day", days: 3, mark: daysAgo(2) },
      { label: "brought back 25 hours ago", days: 3, mark: UNREAD },
      { label: "quiet, merged", days: 9, pr: 30 },
      { label: "quiet, merged long ago", days: 30, pr: 31 },
      { label: "opened while it ran, merged", days: 25, mark: daysAgo(26), pr: 32 },
      { label: "brought back, then merged", days: 30, mark: UNREAD, pr: 33 },
      { label: "cancelled", days: 10, status: "cancelled" },
      { label: "The export broke", days: 10, status: "failed" },
      { label: "The backup broke", days: 11, status: "failed" },
      { label: "Make it blue, and pay for the paint", days: 12, title: "Colors of the menu" },
      { label: "Change the écran of the CAFÉ", days: 13 },
      { label: "A plain ecran", days: 14 },
      { label: 'Say "hi", 100%_off* NEAR(x) ^y: \\z', days: 15 },
      { label: "Rename the help page", days: 16, pr: 4711 },
      // One search reads 200 sessions, and gives 30 items.
      ...Array.from({ length: 40 }, () => ({ ...ofCleo, label: "Paint the shop", pr: 40 })),
      ...Array.from({ length: 165 }, () => ({ ...ofCleo, label: "Paint a wall" })),
      { ...ofCleo, label: "Name the shop", days: 9, pr: 7 },
    ];
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "inbox-history",
      (db) => {
        const at = daysAgo(40);
        db.run(
          `INSERT INTO users (id, name, email, status, createdAt, lastUpdatedAt)
           VALUES (?, 'Ana', 'ana@example.test', 'active', ?, ?),
             (?, 'Cleo', 'cleo@example.test', 'active', ?, ?)`,
          [ana, at, at, cleo, at, at],
        );
        for (const { label, days, title, status, mark, pr: number, owner = ana } of old) {
          const id = crypto.randomUUID();
          const active = daysAgo(days);
          labels.set(id, label);
          db.run(
            `INSERT INTO agent_tasks
               (id, task, title, status, source, requestedByUserId, output, createdAt, lastUpdatedAt, finishedAt)
             VALUES (?, ?, ?, ?, 'ui', ?, 'It works', ?, ?, ?)`,
            [id, label, title ?? null, status ?? "completed", owner, active, active, active],
          );
          if (mark) {
            db.run(
              `INSERT INTO inbox_item_state (userId, itemType, itemId, status, lastReadAt, createdAt, lastUpdatedAt)
               VALUES (?, 'to_read', ?, 'open', ?, ?, ?)`,
              [ana, id, mark, daysAgo(25 / 24), daysAgo(25 / 24)],
            );
          }
          if (number) {
            db.run(
              `INSERT INTO links (id, fromKind, fromRef, relation, toKind, toRef, writer, createdAt)
               VALUES (?, 'task', ?, 'works-on', 'pull-request', ?, 'rule:task-vcs', ?)`,
              [crypto.randomUUID(), id, `github|${REPO}#${number}`, active],
            );
          }
        }
        // The export worked on the next day. Its failure left by itself after a week.
        db.run("INSERT INTO workflows (id, name, definition) VALUES ('export', 'export', '{}')");
        for (const [id, status, days] of [
          ["export-1", "failed", 10],
          ["export-2", "completed", 9],
        ] as const) {
          db.run(
            `INSERT INTO workflow_runs (id, workflowId, status, startedAt, finishedAt)
             VALUES (?, 'export', ?, ?, ?)`,
            [id, status, daysAgo(days), daysAgo(days)],
          );
        }
        db.run("UPDATE agent_tasks SET workflowRunId = 'export-1' WHERE task = 'The export broke'");
        db.run(
          `INSERT INTO approval_requests (id, title, questions, approvers, status, createdAt, updatedAt)
           VALUES (?, 'Nobody answers', ?, ?, 'pending', ?, ?)`,
          [
            crypto.randomUUID(),
            JSON.stringify([GO]),
            JSON.stringify({ users: [ana], policy: "any" }),
            daysAgo(8),
            daysAgo(8),
          ],
        );
        // One read of the history takes 200 questions. All of these are for Cleo, only the last is not.
        for (let n = 0; n <= 201; n++) {
          const id = crypto.randomUUID();
          const isLast = n === 201;
          const ended = daysAgo(isLast ? 7 : 6);
          if (isLast) labels.set(id, "behind 201 others");
          db.run(
            `INSERT INTO approval_requests
               (id, title, questions, approvers, status, resolvedBy, resolvedAt, createdAt, updatedAt)
             VALUES (?, 'An old question', ?, ?, 'approved', ?, ?, ?, ?)`,
            [
              id,
              JSON.stringify([GO]),
              JSON.stringify({ users: [isLast ? ana : cleo], policy: "any" }),
              cleo,
              ended,
              at,
              ended,
            ],
          );
        }
      },
      { migrate: true },
    );
    const idOf = (label: string) => [...labels].find(([, name]) => name === label)![0];
    const sut = await shared.startFixtureSut(fixture, {
      GITHUB_DISABLE: "false",
      GITHUB_WEBHOOK_SECRET: SECRET,
      VCS_LINK_POLL_MINUTES: "0",
      // The boot sweep, 5 s after start, would cancel "Nobody answers" before the test reads it.
      // Only the POST /api/heartbeat/sweep below sweeps.
      HEARTBEAT_DISABLE: "true",
    });
    const ctx: ScenarioContext = { ...shared, ...sut };

    try {
      const ben = await createUser(ctx, "inbox-history-ben");
      const token = async (user: string, roles: string[]) => {
        expectStatus(
          await ctx.api("PUT", `/api/users/${user}/roles`, { body: { roles } }),
          [200],
          "give a role",
        );
        const minted = await ctx.api("POST", `/api/users/${user}/mcp-tokens`, { body: {} });
        expectStatus(minted, [200], "mint a token");
        return asString(asRecord(minted.json).plaintext, "token");
      };
      const tokens = {
        [ana]: await token(ana, ["admin"]),
        [ben]: await token(ben, ["admin"]),
        [cleo]: await token(cleo, ["admin"]),
      };
      const benName = `Core inbox-history-ben ${ctx.nonce}`;
      const lead = await registerWorker(ctx, "inbox-history", { isLead: true });
      const { github, pull } = codeHosts(ctx);
      const merge = (n: number, days = 0) =>
        github("pull_request", {
          action: "closed",
          pull_request: pull(n, { merged: true, closed_at: daysAgo(days) }),
        });

      const work = async (
        label: string,
        over: { owner?: string; pr?: number; parent?: string },
      ) => {
        const id = await createAssignedTask(ctx, lead, label, {
          source: "ui",
          requestedByUserId: over.owner ?? ana,
          ...(over.parent ? { parentTaskId: over.parent, routingReason: "continuity" } : {}),
        });
        if (!over.parent) labels.set(id, label);
        await claimTask(ctx, lead, id);
        if (over.pr) {
          const vcs = await ctx.api("PATCH", `/api/tasks/${id}/vcs`, { body: pr(over.pr) });
          expectStatus(vcs, [200], `set the PR of ${label}`);
        }
        return id;
      };
      const finish = async (id: string) =>
        expectStatus(
          await ctx.api("POST", `/api/tasks/${id}/finish`, {
            agentId: lead,
            body: { status: "completed", output: "It works" },
          }),
          [200],
          "finish a task",
        );
      const session = async (label: string, over: Parameters<typeof work>[1] = {}) => {
        const id = await work(label, over);
        await finish(id);
        return id;
      };

      const read = async (path: string, user = ana) => {
        const response = await ctx.api("GET", path, { apiKey: tokens[user] });
        expectStatus(response, [200], path);
        return asRecord(response.json);
      };
      const itemsOf = async (user = ana, limit = 100) => {
        const items: Row[] = [];
        let cursor = "";
        do {
          const page = await read(`/api/inbox/history?limit=${limit}${cursor}`, user);
          items.push(...asRecords(page, "items"));
          expect(items.length <= 200, `pages of ${limit} do not end`);
          cursor = page.nextCursor ? `&cursor=${page.nextCursor}` : "";
        } while (cursor);
        return items;
      };
      const labelsOf = (item: Row) =>
        (item.seeds as string[]).map((seed) => labels.get(seed.split(":")[1]!) ?? "?").sort();
      /** The search has these items, in this order. Sessions of one item are joined with a plus. */
      const expectFound = async (q: string, expected: string[], user = ana, truncated = false) => {
        const page = await read(`/api/inbox/history?q=${encodeURIComponent(q)}`, user);
        const found = asRecords(page, "items").map((item) => labelsOf(item).join(" + "));
        expect(
          Bun.deepEquals(found, expected) &&
            page.nextCursor === null &&
            page.truncated === truncated,
          `the search ${q}: ${JSON.stringify([found, page.nextCursor, page.truncated])}`,
        );
      };
      const find = (items: Row[], label: string) =>
        items.find((item) => labelsOf(item).includes(label));
      const queued = async (label: string, shelf = "queue") =>
        find(asRecords(await read(`/api/inbox?limit=200&shelf=${shelf}`), "items"), label);
      const mark = async (items: unknown, state: Row) => {
        const rows = (items as Row[]).map((row) => ({ ...row, ...state }));
        const response = await ctx.api("PATCH", "/api/inbox-state/bulk", {
          headers: asUser(ana),
          body: { userId: ana, items: rows },
        });
        expectStatus(response, [200], `write ${JSON.stringify(state)}`);
        return asRecords(response.json, "items");
      };
      const DONE = { status: "done" };
      const BACK = { status: "open", lastReadAt: UNREAD };
      const done = async (...ofLabels: string[]) => {
        const items = await Promise.all(ofLabels.map((label) => queued(label)));
        return mark(
          items.flatMap((item) => item?.marks as Row[]),
          DONE,
        );
      };
      const expectEnd = async (label: string, how: string, by: string | null, answer?: string) => {
        const item = find(await itemsOf(), label);
        const ended = asRecord(item?.ended ?? {});
        expect(
          ended.how === how &&
            ended.by === by &&
            ended.answer === (answer ?? null) &&
            item?.lane === null,
          `the end of "${label}": ${JSON.stringify(item)}`,
        );
        return { ...item, ended } as Row & { ended: Row };
      };
      const expectNot = async (label: string, why: string, user = ana) => {
        const item = find(await itemsOf(user), label);
        expect(item === undefined, `${why}: ${JSON.stringify(item)}`);
      };

      // ── What left by itself, at its last activity, and what a merge ended. ──
      const quiet = await expectEnd("quiet for a week", "quiet", null);
      const quietId = idOf("quiet for a week");
      expect(
        quiet.ended.at === quiet.at,
        `a quiet session ends at its last activity: ${JSON.stringify(quiet)}`,
      );
      await expectEnd("opened, then a quiet day", "quiet", null);
      await expectNot("cancelled", "a cancelled session never waited");
      for (const [label, repaired] of [
        ["The export broke", true],
        ["The backup broke", undefined],
      ] as const) {
        const { ended } = await expectEnd(label, "quiet", null);
        expect(ended.repaired === repaired, `${label}: ${JSON.stringify(ended)}`);
      }
      await merge(30, 2);
      const merged = await expectEnd("quiet, merged", "merged", null);
      expect(
        String(merged.ended.at) > daysAgo(3) &&
          asRecord(merged.main).state === "merged" &&
          (await queued("quiet, merged", "closed")) !== undefined,
        `a merge ends it at its own time: ${JSON.stringify(merged)}`,
      );
      for (const n of [31, 32, 33]) await merge(n, 20);
      const longAgo = await expectEnd("quiet, merged long ago", "merged", null);
      expect(String(longAgo.ended.at) < daysAgo(29), "an old merge stays at the last activity");
      // Sessions never counts these as Done, because they have an unread result.
      for (const label of ["opened while it ran, merged", "brought back, then merged"]) {
        const { ended } = await expectEnd(label, "merged", null);
        const at = String(ended.at);
        expect(at > daysAgo(21) && at < daysAgo(19), `${label}: ${at}`);
      }
      const ranOver = await work("Explain the change", { pr: 34 });
      await merge(34);
      const mergedAt = new Date().toISOString();
      await finish(ranOver);
      const late = await expectEnd("Explain the change", "merged", null);
      expect(String(late.ended.at) >= mergedAt, "work after a merge ends with the work");

      await session("Try another font", { pr: 6 });
      await github("pull_request", { action: "closed", pull_request: pull(6) });
      await expectEnd("Try another font", "closed", null);

      // ── "Bring back" with the unread mark holds, also after 25 quiet hours. ──
      expect(
        (await queued("brought back 25 hours ago")) !== undefined,
        "it left after a quiet day",
      );
      await expectNot("brought back 25 hours ago", "it waits");
      const [stored] = await mark(quiet.marks, BACK);
      expect(
        stored?.status === "open" && stored.lastReadAt === UNREAD,
        `the state that holds for 25 hours: ${JSON.stringify(stored)}`,
      );
      expect((await queued("quiet for a week")) !== undefined, "Bring back brought nothing back");
      await expectNot("quiet for a week", "it waits again");
      await mark(merged.marks, BACK);
      expect((await queued("quiet, merged")) !== undefined, "a merged one does not come back");

      // ── Done by hand. All sessions of one pull request are one row, at its last end. ──
      await session("Fix the cart");
      await done("Fix the cart");
      const cart = await expectEnd("Fix the cart", "done", "You");
      expect(cart.title === "Fix the cart" && cart.why === "It works", JSON.stringify(cart));
      const search = await session("Fix the search", { pr: 2 });
      await done("Fix the search");
      await session("Test the search", { pr: 2 });
      await expectEnd("Fix the search", "done", "You");
      await done("Test the search");
      const both = await expectEnd("Test the search", "done", "You");
      expect(
        Bun.deepEquals(labelsOf(both), ["Fix the search", "Test the search"]) &&
          both.sessionCount === 2,
        `two sessions of one PR: ${JSON.stringify(both)}`,
      );
      // A person writes in it: it waits again until its next Done.
      const more = await work("follow-up", { parent: search });
      await expectNot("Fix the search", "a session that runs again");
      await finish(more);
      await expectNot("Fix the search", "a session that waits again");
      await done("Fix the search");
      await expectEnd("Fix the search", "done", "You");

      // Done on the Closed shelf marks the pull request too, and one press has one time.
      await session("Fix the menu", { pr: 5 });
      await merge(5);
      await expectEnd("Fix the menu", "merged", null);
      await mark((await queued("Fix the menu", "closed"))?.marks, DONE);
      const menu = await expectEnd("Fix the menu", "done", "You");
      expect(menu.title === "Fix the menu", `Done on Closed: ${JSON.stringify(menu)}`);
      await mark(menu.marks, BACK);
      expect((await queued("Fix the menu")) !== undefined, "Done on Closed does not come back");

      // ── What a person said about a pull request: after its Done, it shows as the pull request. ──
      const said = await session("Fix the checkout", { pr: 1 });
      await github("pull_request", { action: "opened", pull_request: pull(1) });
      await done("Fix the checkout");
      const before = await expectEnd("Fix the checkout", "done", "You");
      // Its pull request is open: a mark on it would bring old comments back too.
      expect(
        before.title === "Fix the checkout" && (before.marks as Row[]).length === 1,
        `before the comment: ${JSON.stringify(before)}`,
      );
      await github("issue_comment", {
        action: "created",
        issue: { ...pull(1), pull_request: {} },
        comment: {
          id: 1,
          body: "Please use the other color",
          user: { login: "robin" },
          html_url: `${pr(1).vcsUrl}#issuecomment-1`,
          created_at: new Date().toISOString(),
        },
        sender: { login: "robin" },
      });
      await expectNot("Fix the checkout", "a comment on it waits");
      await done("Fix the checkout");
      const thing = await expectEnd("Fix the checkout", "done", "You");
      expect(
        thing.id === `task:${said}` && thing.title === "Fix the checkout, part 1",
        `a pull request that a person talked about: ${JSON.stringify(thing)}`,
      );
      await expectFound("part checkout", ["Fix the checkout"]);
      await mark(thing.marks, BACK);
      expect(
        (await queued("Fix the checkout")) !== undefined,
        "the pull request does not come back",
      );
      await done("Fix the checkout");

      // ── A failed workflow comes back until a newer failure has its place. ──
      const nightly = await createWorkflow(ctx, "nightly", {
        nodes: [
          {
            id: "a",
            type: "script",
            config: { runtime: "bash", script: "echo hi" },
            inputSchema: {
              type: "object",
              required: ["trigger"],
              properties: { trigger: { type: "object", required: ["ready"] } },
            },
          },
        ],
      });
      const run = async (works: boolean) => {
        const { runId } = await triggerWorkflow(ctx, nightly, works ? { ready: true } : {});
        await expectRunStatus(ctx, runId, works ? "completed" : "failed");
        return runId;
      };
      const failedRun = await run(false);
      labels.set(failedRun, "nightly failed");
      await mark([{ itemType: "workflow_run", itemId: failedRun }], DONE);
      const failure = await expectEnd("nightly failed", "done", "You");
      expect(
        failure.title === `nightly-${ctx.nonce} failed` && (failure.marks as Row[]).length === 1,
        `a failure that stands: ${JSON.stringify(failure)}`,
      );
      await run(true);
      const alone = await expectEnd("nightly failed", "done", "You");
      expect((alone.marks as Row[]).length === 1, "it does not come back after other work");
      await run(false);
      const past = await expectEnd("nightly failed", "done", "You");
      expect((past.marks as Row[]).length === 0, "a failure with a newer one can come back");

      // ── Questions: who ended each one, and how. ──
      const ask = async (title: string, over: Row = {}) => {
        const response = await ctx.api("POST", "/api/approval-requests", {
          body: { title, questions: [PICK], approvers: { policy: "any" }, ...over },
        });
        expectStatus(response, [201], title);
        const request = asRecord(asRecord(response.json).approvalRequest);
        labels.set(asString(request.id, "approval"), title);
        return String(request.id);
      };
      const answer = async (id: string, responses: Row, body: Row & { apiKey?: string } = {}) => {
        const { apiKey, ...rest } = body;
        return ctx.api("POST", `/api/approval-requests/${id}/respond`, {
          apiKey,
          body: { responses, ...rest },
        });
      };
      const byAna = { apiKey: tokens[ana] };
      const byBen = { apiKey: tokens[ben] };
      const answered = async (title: string, by: Row, responses: Row, over: Row = {}) =>
        expectStatus(await answer(await ask(title, over), responses, by), [200], title);
      const discard = async (id: string, by: Parameters<typeof ctx.api>[2]) =>
        expectStatus(
          await ctx.api("POST", `/api/approval-requests/${id}/cancel`, { ...by, body: {} }),
          [200],
          `cancel ${labels.get(id)}`,
        );
      const close = { next: "close" };
      await answered("answered by Ana", byAna, close);
      const question = await expectEnd("answered by Ana", "answered", "You", "Close");
      expect(
        Bun.deepEquals(question.marks, []) && question.endsAt === null && question.main === null,
        `an answered question can not come back: ${JSON.stringify(question)}`,
      );
      await answered("answered by Ben", byBen, close);
      await expectEnd("answered by Ben", "answered", benName, "Close");
      // The shared key has only the name that comes with the answer.
      await answered("with the key, for Ana", { respondedBy: "ana@example.test" }, close);
      await expectEnd("with the key, for Ana", "answered", "You", "Close");
      const byCleo = { respondedBy: "cleo@example.test" };
      await answered("with the key, for Cleo", byCleo, close);
      await expectEnd("with the key, for Cleo", "answered", "Cleo", "Close");
      await answered("with the key, for Robin", { respondedBy: "Robin" }, close);
      await expectEnd("with the key, for Robin", "answered", "Robin", "Close");
      await answered("rejected", byAna, { go: { approved: false } }, { questions: [GO] });
      await expectEnd("rejected", "answered", "You", "Reject");
      const yes = { ...GO, type: "boolean" };
      await answered("yes or no", byAna, { go: true }, { questions: [yes] });
      await expectEnd("yes or no", "answered", "You", "Yes");
      const note = { id: "note", type: "text", label: "When?" };
      await answered("in words", byAna, { note: "On Monday" }, { questions: [note] });
      await expectEnd("in words", "answered", "You", "On Monday");
      await answered("two", byAna, { go: true, ...close }, { questions: [yes, PICK] });
      await expectEnd("two", "answered", "You");

      await discard(await ask("discarded by Ana"), byAna);
      await expectEnd("discarded by Ana", "discarded", "You");
      await discard(await ask("discarded by Ben"), byBen);
      await expectEnd("discarded by Ben", "discarded", benName);
      await discard(await ask("discarded with the key"), {});
      await expectEnd("discarded with the key", "discarded", null);
      await discard(await ask("taken back"), { agentId: lead });
      await expectEnd("taken back", "withdrawn", `core-inbox-history-${ctx.nonce}`);

      const short = await ask("one second", { timeoutSeconds: 1 });
      await Bun.sleep(1_100);
      expectStatus(await answer(short, close, byAna), [409], "an answer after the end");
      await expectEnd("one second", "expired", null);
      const [forgotten] = ctx.db.query<{ id: string }>(
        sql`SELECT id FROM approval_requests WHERE title = 'Nobody answers'`,
      );
      labels.set(forgotten!.id, "Nobody answers");
      await expectNot("Nobody answers", "it still waits");
      expectStatus(await ctx.api("POST", "/api/heartbeat/sweep"), [200], "sweep the old questions");
      await expectEnd("Nobody answers", "expired", null);

      // ── A question of a workflow, and one of a session with its pull request. ──
      const watch = await createWorkflow(ctx, "pr-watch", {
        nodes: [
          {
            id: "ask",
            type: "human-in-the-loop",
            config: { title: "PR stalled", questions: [PICK], approvers: { policy: "any" } },
          },
        ],
      });
      const stalled = async (label: string) => {
        const { runId } = await triggerWorkflow(ctx, watch);
        const { id } = await waitForApproval(ctx, runId);
        labels.set(String(id), label);
        return { runId, id: String(id) };
      };
      const stopped = await stalled("the run stopped");
      const cancelled = await ctx.api("POST", `/api/workflow-runs/${stopped.runId}/cancel`, {
        body: { reason: "Not needed" },
      });
      expectStatus(cancelled, [200], "cancel the run");
      await expectEnd("the run stopped", "withdrawn", `pr-watch-${ctx.nonce}`);
      const [loud, own] = [await stalled("muted, Ben"), await stalled("muted, Ana")];
      const keyed = await stalled("muted, Cleo");
      await mark([{ itemType: "workflow", itemId: watch }], { status: "dismissed" });
      expectStatus(await answer(loud.id, close, byBen), [200], "Ben answers");
      expectStatus(await answer(keyed.id, close, byCleo), [200], "Cleo answers");
      expectStatus(await answer(own.id, close, byAna), [200], "Ana answers");
      await expectNot("muted, Ben", "a question of a muted workflow");
      await expectNot("muted, Cleo", "a question of a muted workflow, answered with the key");
      await expectEnd("muted, Ana", "answered", "You", "Close");

      const footer = await session("Fix the footer", { pr: 4 });
      // An answer would start the session again.
      await discard(await ask("in a session", { sourceTaskId: footer }), byAna);
      const inSession = await expectEnd("in a session", "discarded", "You");
      expect(
        inSession.source === "github" &&
          asRecord(inSession.main).ref === `github|${REPO}#4` &&
          (await queued("Fix the footer")) !== undefined,
        `a question in a session: ${JSON.stringify(inSession)}`,
      );

      // ── What Ana may not see. ──
      const secret = await session("Private work of Ben", { owner: ben });
      expectStatus(
        await ctx.api("PATCH", "/api/inbox-state", {
          apiKey: tokens[ben],
          body: { userId: ben, itemType: "to_read", itemId: secret, ...DONE },
        }),
        [200],
        "Ben marks his work Done",
      );
      const onlyBen = { approvers: { users: [ben], policy: "any" } };
      await answered("a question for Ben", byBen, close, onlyBen);
      await discard(await ask("in the session of Ben", { sourceTaskId: secret }), byBen);
      for (const label of ["Private work of Ben", "a question for Ben", "in the session of Ben"]) {
        await expectNot(label, "Ana sees it");
        expect(find(await itemsOf(ben), label) !== undefined, `Ben does not see "${label}"`);
      }
      await expectFound("private work", []);
      await expectFound("private work", ["Private work of Ben"], ben);
      await expectFound("question ben", []);
      await expectFound("question ben", ["a question for Ben"], ben);
      const role = `inbox-history-${ctx.nonce}`;
      const areas = { approvals: "manage" };
      const created = await ctx.api("POST", "/api/rbac/roles", {
        body: { name: role, areas, sections: ["approvals"] },
      });
      expectStatus(created, [201], "create a role with only Approvals");
      await token(ben, [role]);
      const limited = await itemsOf(ben);
      expect(
        limited.length > 0 && limited.every((item) => String(item.id).startsWith("approval:")),
        `a role without Sessions: ${JSON.stringify(limited.map(({ id }) => id))}`,
      );
      await expectFound("private work", [], ben);

      // ── Pages: each item once, in one order, also when many ended at one time. ──
      const names = ["one", "two at once", "three", "four", "five"];
      for (const name of names) await session(name);
      const times = await done(...names);
      expect(new Set(times.map(({ doneAt }) => doneAt)).size === 1, "one press has several times");
      const all = await itemsOf();
      const ends = all.map((item) => String(asRecord(item.ended).at));
      expect(Bun.deepEquals(ends, ends.toSorted().reverse()), `the order: ${ends.join(" ")}`);
      expect(find(all, "behind 201 others") !== undefined, "a question behind 201 others");
      for (const limit of [1, 3, 7]) {
        const paged = await itemsOf(ana, limit);
        expect(
          Bun.deepEquals(
            paged.map(({ id }) => id),
            all.map(({ id }) => id),
          ),
          `pages of ${limit}: ${paged.map(labelsOf).join(" | ")}, and not ${all.map(labelsOf).join(" | ")}`,
        );
      }
      expect(new Set(all.map(({ id }) => id)).size === all.length, "an item is there twice");

      // ── The search: all words, in any order, each at the start of a word. ──
      const blue = "Make it blue, and pay for the paint";
      const signs = old.find(({ days }) => days === 15)!.label;
      // The item has only the first 400 characters of it.
      const backups = { ...PICK, label: `May the ${"old ".repeat(100)}backups go?` };
      await answered("Which door", byAna, close, { questions: [backups] });
      for (const [q, expected] of [
        ["pay blue", [blue]],
        // One word is in the title, and the other one in the prompt.
        ["blue menu", [blue]],
        ["aint", []],
        ["zebra", []],
        ["blue zebra", []],
        // The index is not for one letter.
        ["m c t", [blue]],
        ["blue x", []],
        // Only the first 10 different words count.
        ["make it blue and pay for the paint blue colors zebra", []],
        ["make it blue and pay for the paint blue colors menu zebra", [blue]],
        // Only one of the two sessions has these words.
        ["search test", ["Fix the search + Test the search"]],
        ["quiet merged ago", ["quiet, merged long ago"]],
        ["opened ran", ["opened while it ran, merged"]],
        ["brought hours", []],
        // Capitals do not count, accents do.
        ["ÉCRAN", ["Change the écran of the CAFÉ"]],
        ["café", ["Change the écran of the CAFÉ"]],
        ["Ecran", ["A plain ecran"]],
        // The signs of a search language only separate words.
        [signs, [signs]],
        ['"hi" OR', []],
        ["100%", [signs]],
        ["hi* say", [signs]],
        // The number of its pull request.
        ["4711", ["Rename the help page"]],
        ["help #4711", ["Rename the help page"]],
        ["471", []],
        ["4711 zebra", []],
        ["nightly failed", ["nightly failed"]],
        ["backups door", ["Which door"]],
      ] as [string, string[]][]) {
        await expectFound(q, expected);
      }
      const plain = await read("/api/inbox/history");
      for (const q of ["", "%20", "%25"]) {
        const noWords = await read(`/api/inbox/history?q=${q}`);
        expect(Bun.deepEquals(noWords, plain), `a search without words is no search: "${q}"`);
      }
      // All sessions of one pull request are one of the 30 items.
      const painted = Array(40).fill("Paint the shop").join(" + ");
      await expectFound("shop", [painted, "Name the shop"], cleo);
      // The index is not for one digit, and the session is older than the newest 200.
      await expectFound("#7", ["Name the shop"], cleo, true);
      // Cleo has 201 of them. A search gives 30, and has no second page.
      const many = await read("/api/inbox/history?limit=100&q=question+old", cleo);
      expect(
        asRecords(many, "items").length === 30 &&
          many.truncated === true &&
          many.nextCursor === null,
        `more than a search gives: ${asRecords(many, "items").length}, ${many.truncated}`,
      );

      // ── One old item, with its story. Without `ended=true` it stays a 404. ──
      const [askedId] = (question.seeds as string[])[0]!.split(":").slice(1);
      for (const [path, label] of [
        [`task/${idOf("Fix the cart")}`, "Fix the cart"],
        [`task/${idOf("opened while it ran, merged")}`, "opened while it ran, merged"],
        [`approval/${askedId}`, "answered by Ana"],
        [`workflow/${failedRun}`, "nightly failed"],
      ] as const) {
        const url = `/api/inbox/items/${path}`;
        expectStatus(await ctx.api("GET", url, byAna), [404], `${label} without ended=true`);
        const story = await read(`${url}?ended=true`);
        const listed = find(all, label);
        expect(
          Object.entries(listed ?? {}).every(([name, value]) =>
            Bun.deepEquals(story[name], value),
          ) && Bun.deepEquals(story.next, []),
          `${label} alone: ${JSON.stringify(story)}, and in the list: ${JSON.stringify(listed)}`,
        );
      }
      const waits = await read(`/api/inbox/items/task/${quietId}?ended=true`);
      expect(waits.lane === "review" && !("ended" in waits), "what waits has an end");
      const inThread = String((inSession.seeds as string[])[0]).split(":")[1];
      const { events } = await read(`/api/inbox/items/approval/${inThread}?ended=true`);
      expect(
        (events as Row[]).some(({ verb }) => verb === "cancelled"),
        `the story of a question that ended: ${JSON.stringify(events)}`,
      );
      for (const path of [`task/${secret}`, `approval/${loud.id}x`]) {
        const url = `/api/inbox/items/${path}?ended=true`;
        expectStatus(await ctx.api("GET", url, byAna), [404], `${path} for Ana`);
      }

      // ── Bad requests. ──
      const url = "/api/inbox/history";
      expectStatus(await ctx.api("GET", `${url}?cursor=abc`, byAna), [400], "an unknown cursor");
      const long = `${url}?q=${"a".repeat(201)}`;
      expectStatus(await ctx.api("GET", long, byAna), [400], "a search that is too long");
      expectStatus(await ctx.api("GET", url), [400], "the key without a person");
      expectStatus(await ctx.api("GET", url, { agentId: lead }), [403], "an agent");
      expectStatus(await ctx.api("GET", url, { apiKey: null }), [401], "no key");
    } finally {
      await sut.stop();
    }
  },
};
