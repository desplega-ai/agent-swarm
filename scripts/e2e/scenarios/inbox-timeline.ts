import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  asUser,
  claimTask,
  createAssignedTask,
  createUser,
  expectToolOk,
  readTask,
  registerWorker,
} from "./core-helpers";
import { codeHosts, pr, REPO, SECRET } from "./inbox-helpers";

type Row = Record<string, unknown>;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const DEFINITION = {
  models: { customer: { columns: { name: { kind: "string" } } } },
  queries: { all: { model: "customer" } },
  pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
  defaultPage: "main",
};

/**
 * `GET /api/inbox/items/{kind}/{id}`: the story of one item. Each fact is one event, and what the
 * person may not read is in no part of the answer.
 */
export const inboxTimeline: Scenario = {
  name: "inbox-timeline",
  order: 714,
  async run(shared) {
    const [userA, carl] = [crypto.randomUUID(), crypto.randomUUID()];
    const [long, polled, filed] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const stuck = crypto.randomUUID();
    const file = "agent-fs|org/drive/notes/plan.md";
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "inbox-timeline",
      (db) => {
        db.run("INSERT INTO users (id, name, status) VALUES (?, 'Ana', 'active')", [userA]);
        db.run(
          "INSERT INTO user_external_ids (userId, kind, externalId) VALUES (?, 'github', 'ana-dev')",
          [userA],
        );
        for (const [id, kind, ref] of [
          [long, "pull-request", `github|${REPO}#30`],
          [polled, "pull-request", `github|${REPO}#40`],
          [filed, "file", file],
        ] as const) {
          db.run(
            `INSERT INTO agent_tasks
               (id, task, status, source, requestedByUserId, output, createdAt, lastUpdatedAt, finishedAt)
             VALUES (?, 'Old work', 'completed', 'ui', ?, 'Done', ?, ?, ?)`,
            [id, userA, minutesAgo(600), minutesAgo(5), minutesAgo(5)],
          );
          db.run(
            `INSERT INTO links (id, fromKind, fromRef, relation, toKind, toRef, writer, createdAt)
             VALUES (?, 'task', ?, 'changed', ?, ?, 'rule:task-vcs', ?)`,
            [crypto.randomUUID(), id, kind, ref, minutesAgo(500)],
          );
        }
        // Carl has one new result, and more old ones in Done than one answer reads.
        db.run("INSERT INTO users (id, name, status) VALUES (?, 'Carl', 'active')", [carl]);
        for (let n = 0; n <= 201; n++) {
          const at = minutesAgo(n === 0 ? 5 : 10 * 24 * 60 + n);
          db.run(
            `INSERT INTO agent_tasks
               (id, task, status, source, requestedByUserId, createdAt, lastUpdatedAt, finishedAt)
             VALUES (?, 'Count the orders', 'completed', 'ui', ?, ?, ?, ?)`,
            [crypto.randomUUID(), carl, at, at, at],
          );
        }
        // Old failures in a group never go to Done by themselves. They are no problem any more.
        for (let n = 0; n <= 201; n++) {
          const at = minutesAgo(20 * 24 * 60 + n);
          db.run(
            `INSERT INTO agent_tasks
               (id, "key", task, status, source, createdAt, lastUpdatedAt, finishedAt)
             VALUES (?, 'shared/nightly/', 'Count the stock', 'failed', 'schedule', ?, ?, ?)`,
            [crypto.randomUUID(), at, at, at],
          );
        }
        // 21 sessions on one PR. The oldest one failed, and it is the one that needs Ana.
        for (let n = 0; n <= 20; n++) {
          const [id, end] = n === 0 ? [stuck, 300] : [crypto.randomUUID(), 100 - n];
          db.run(
            `INSERT INTO agent_tasks
               (id, task, status, source, requestedByUserId, createdAt, lastUpdatedAt, finishedAt)
             VALUES (?, 'Move the cart', ?, 'ui', ?, ?, ?, ?)`,
            [
              id,
              n === 0 ? "failed" : "completed",
              userA,
              minutesAgo(400),
              minutesAgo(end),
              minutesAgo(end),
            ],
          );
          db.run(
            `INSERT INTO links (id, fromKind, fromRef, relation, toKind, toRef, writer, createdAt)
             VALUES (?, 'task', ?, 'works-on', 'pull-request', ?, 'rule:task-vcs', ?)`,
            [crypto.randomUUID(), id, `github|${REPO}#50`, minutesAgo(400)],
          );
        }
        const event = (
          [kind, ref]: [string, string],
          verb: string,
          minutes: number,
          over: { source?: string; actor?: string; data?: Row } = {},
        ) => {
          const { source = "webhook", actor = null, data = {} } = over;
          const id = crypto.randomUUID();
          db.run(
            `INSERT INTO object_events
               (id, kind, ref, verb, actor, occurredAt, source, data, dedupKey, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              id,
              kind,
              ref,
              verb,
              actor,
              minutesAgo(minutes),
              source,
              JSON.stringify(data),
              id,
              minutesAgo(0),
            ],
          );
        };
        for (let n = 1; n <= 120; n++) {
          event(["pull-request", `github|${REPO}#30`], "commented", 200 - n, { actor: `dev-${n}` });
        }
        // The poll and the webhook both saw this close, and the poll read the checks after it.
        const closed: [string, string] = ["pull-request", `github|${REPO}#40`];
        event(closed, "opened", 90, { source: "poll" });
        event(closed, "checks-passed", 10, { source: "poll" });
        event(closed, "closed", 30);
        event(closed, "closed", 30.1, { source: "poll" });
        event(["file", file], "commented", 60, { actor: "Robin" });
        event(["file", file], "changed", 50, { actor: "Coder", data: { version: 3, taskId: "x" } });
      },
      { migrate: true },
    );
    const sut = await shared.startFixtureSut(fixture, {
      GITHUB_DISABLE: "false",
      GITHUB_WEBHOOK_SECRET: SECRET,
      VCS_LINK_POLL_MINUTES: "0",
      APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS: "0",
    });
    const ctx: ScenarioContext = { ...shared, ...sut };

    try {
      const setRole = async (user: string, role: string) =>
        expectStatus(
          await ctx.api("PUT", `/api/users/${user}/roles`, { body: { roles: [role] } }),
          [200],
          `give the role ${role}`,
        );
      const userB = await createUser(ctx, "inbox-timeline-b");
      for (const id of [userA, userB, carl]) await setRole(id, "admin");
      const lead = await registerWorker(ctx, "inbox-timeline", { isLead: true });
      const { github, pull } = codeHosts(ctx);

      const start = async (title: string, owner: string, extra: Row = {}) => {
        const id = await createAssignedTask(ctx, lead, title, {
          source: "ui",
          requestedByUserId: owner,
          ...extra,
        });
        await claimTask(ctx, lead, id);
        return id;
      };
      const finish = async (id: string, failureReason?: string) => {
        // A task that started again takes a result only with its number of the try.
        const { claimEpoch } = await readTask(ctx, id);
        const result = failureReason
          ? { status: "failed", failureReason }
          : { status: "completed", output: "It works" };
        const body = { ...result, claimEpoch };
        const response = await ctx.api("POST", `/api/tasks/${id}/finish`, { agentId: lead, body });
        expectStatus(response, [200], "finish a task");
      };
      const setPr = async (id: string, n: number) =>
        expectStatus(await ctx.api("PATCH", `/api/tasks/${id}/vcs`, { body: pr(n) }), [200], "PR");
      const withTask = async (
        id: string,
        use: (mcp: Awaited<ReturnType<typeof ctx.connectMcp>>) => Promise<void>,
      ) => {
        const mcp = await ctx.connectMcp(lead, { headers: { "X-Source-Task-Id": id } });
        try {
          await use(mcp);
        } finally {
          await mcp.close();
        }
      };
      const share = async (id: string, users: string[]) =>
        expectStatus(
          await ctx.api("PUT", `/api/sessions/${id}/shares`, {
            headers: asUser(userA),
            body: {
              everyone: "none",
              users: users.map((userId) => ({ userId, access: "read" })),
            },
          }),
          [200],
          "share a session",
        );

      const detail = (user: string, seed: string) =>
        ctx.api("GET", `/api/inbox/items/${seed.replace(":", "/")}`, { headers: asUser(user) });
      const read = async (user: string, seed: string) => {
        const response = await detail(user, seed);
        expectStatus(response, [200], `read ${seed}`);
        const item = asRecord(response.json);
        return {
          item,
          text: response.text,
          events: asRecords(item, "events"),
          things: asRecords(item, "things"),
          verbs: asRecords(item, "events")
            .map((event) => event.verb)
            .join(),
        };
      };
      const expectStory = async (user: string, seed: string, verbs: string[], why: string) => {
        const story = await read(user, seed);
        expect(story.verbs === verbs.join(), `${why}: ${story.text}`);
        const times = story.events.map((event) => asString(event.at, "time"));
        expect(Bun.deepEquals(times, times.toSorted()), `${why}: not in time order: ${times}`);
        return story;
      };

      // ── The story of a PR, from the start of the session to the merge. ──
      const work = await start("Fix the checkout", userA);
      await setPr(work, 1);
      await github("pull_request", { action: "opened", pull_request: pull(1) });
      await github("check_suite", {
        action: "completed",
        check_suite: {
          head_sha: "sha-1",
          conclusion: "failure",
          updated_at: new Date().toISOString(),
          pull_requests: [{ number: 1, head: { sha: "sha-1" } }],
        },
      });
      const sees = (verb: string) =>
        ctx.db.get(sql`SELECT id FROM object_events WHERE verb = ${verb}
          AND ref = ${`github|${REPO}#1`}`) !== null;
      expect(await pollUntil(() => sees("checks-failed"), 5_000), "no event of the failed checks");
      const ask = async (title: string, over: Row = {}) => {
        const response = await ctx.api("POST", "/api/approval-requests", {
          body: {
            title,
            questions: [{ id: "go", type: "approval", label: "Go?" }],
            approvers: { users: [userA], policy: "any" },
            ...over,
          },
        });
        expectStatus(response, [201], title);
        return asString(asRecord(asRecord(response.json).approvalRequest).id, "approval");
      };
      const approval = await ask("Change the cart too?", { sourceTaskId: work });
      await finish(work);
      const before = ["started", "opened", "checks-failed"];
      // The open question is the item itself. It is not a part of the history.
      const waits = await expectStory(
        userA,
        `approval:${approval}`,
        [...before, "finished"],
        "an open question",
      );
      expect(
        Bun.deepEquals(waits.item.next, ["Agent continues"]) && waits.item.endsAt === null,
        `a question of an agent, without a time limit: ${waits.text}`,
      );
      const answered = await ctx.api("POST", `/api/approval-requests/${approval}/respond`, {
        body: { responses: { go: { approved: false } }, respondedBy: "Ana" },
      });
      expectStatus(answered, [200], "answer the question");
      const next = ctx.db.get<{ id: string }>(
        sql`SELECT id FROM agent_tasks WHERE "parentTaskId" = ${work}`,
      );
      await claimTask(ctx, lead, next!.id);
      await finish(next!.id);
      const after = [...before, "asked", "finished", "answered", "finished"];
      const open = await expectStory(userA, `task:${work}`, after, "finished work");
      const merged = { merged: true, title: "Fix the checkout for all" };
      for (const over of [merged, { ...merged, body: "Sent again" }]) {
        await github("pull_request", {
          action: "closed",
          pull_request: pull(1, over),
          sender: { login: "ana-dev" },
        });
      }
      const story = await expectStory(userA, `task:${work}`, [...after, "merged"], "a merged PR");
      const said = story.events.map(({ who, verb, tone, detail: extra }) =>
        [who, verb, tone, extra].join("|"),
      );
      const agent = asString(asRecord(open.item.agent).name, "agent");
      expect(
        Bun.deepEquals(said, [
          "You|started||",
          "octocat|opened||",
          "|checks-failed|bad|",
          `${agent}|asked||`,
          `${agent}|finished|good|`,
          "You|answered||Rejected",
          `${agent}|finished|good|`,
          "You|merged|good|",
        ]),
        `who did what: ${JSON.stringify(said)}`,
      );
      const titles = story.events.map(({ thing }) => asRecord(thing).title);
      expect(
        titles[0] === "Fix the checkout" &&
          titles[1] === "Fix the checkout for all" &&
          titles[3] === "Change the cart too?",
        `the things of the events: ${JSON.stringify(titles)}`,
      );

      // ── A private session of B on the same PR is in no part of the answer. B has the PR too. ──
      const secret = await start("Private work of B", userB);
      await setPr(secret, 1);
      await finish(secret);
      expect((await read(userA, `task:${work}`)).text === story.text, "B changed the item of A");
      const ofB = await read(userB, `task:${secret}`);
      expect(
        ofB.verbs === "opened,checks-failed,merged,started,finished" &&
          !ofB.text.includes("Change the cart too?"),
        `the item of B: ${ofB.text}`,
      );
      const refused = await detail(userA, `task:${secret}`);
      const unknown = await detail(userA, `task:${crypto.randomUUID()}`);
      expectStatus(refused, [404], "a session of B");
      expectStatus(unknown, [404], "a session that does not exist");
      expect(refused.text === unknown.text, `404 tells them apart: ${refused.text}`);
      expectStatus(await ctx.api("GET", `/api/inbox/items/task/${work}`), [400], "for no person");
      expectStatus(
        await ctx.api("GET", `/api/inbox/items/task/${work}`, { agentId: lead }),
        [403],
        "for an agent",
      );

      // ── A message, a failure, a new start and a retry. ──
      const chain = await start("Deploy it", userA);
      await finish(chain, "No access\nto the server");
      const failed = await read(userA, `task:${chain}`);
      expect(
        failed.verbs === "started,failed" &&
          failed.item.lane === "problem" &&
          // The card has the reason already.
          failed.events[1]!.detail === null &&
          Bun.deepEquals(failed.item.next, ["Starts again"]),
        `a failed session: ${failed.text}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${chain}/reopen`, { body: {} }),
        [200],
        "reopen",
      );
      await claimTask(ctx, lead, chain);
      await finish(chain, "Still no access");
      const retry = await start("Deploy it", userA, { parentTaskId: chain });
      await finish(retry);
      const message = await start("Now the docs", userA, { parentTaskId: chain });
      await finish(message);
      const long1 = ["started", "failed", "restarted", "failed", "restarted", "finished"];
      const restarted = await expectStory(
        userA,
        `task:${chain}`,
        [...long1, "wrote", "finished"],
        "a session with more than one try",
      );
      expect(
        restarted.events[1]!.detail === "No access" &&
          restarted.events[3]!.detail === "Still no access" &&
          restarted.events[6]!.detail === "Now the docs" &&
          restarted.events[6]!.who === "You",
        `the texts of it: ${restarted.text}`,
      );

      // ── A message in a thread comes after the earlier messages, and only the message is told. ──
      const thread = `<thread_context>\nAna: ${"Please look at the cart. ".repeat(20)}\n</thread_context>`;
      const asked = await start("Fix the cart", userA);
      await finish(asked);
      const test = await start(`${thread}\n\nAdd a test for it`, userA, { parentTaskId: asked });
      await finish(test, "No runner");
      // Other chat channels put a line with the sender before them.
      const docs = await start(
        `[chat] telegram · private · from: Ana\n\n${thread}\n\nOnly update the docs`,
        userA,
        { parentTaskId: test, source: "chat" },
      );
      await finish(docs);
      const talk = await expectStory(
        userA,
        `task:${asked}`,
        ["started", "finished", "wrote", "failed", "wrote", "finished"],
        "messages in a thread",
      );
      expect(
        talk.events[2]!.detail === "Add a test for it" &&
          talk.events[4]!.detail === "Only update the docs",
        `the messages: ${talk.text}`,
      );

      // ── 21 sessions on one PR: the one that needs Ana is among the 20. ──
      const crowd = await read(userA, `task:${stuck}`);
      expect(
        crowd.item.id === `task:${stuck}` &&
          crowd.item.sessionCount === 21 &&
          asRecords(crowd.item, "sessions").length === 20 &&
          crowd.verbs.split(",").filter((verb) => verb === "failed").length === 1 &&
          crowd.item.eventsTruncated === true,
        `21 sessions on one PR: ${crowd.text}`,
      );

      // ── 120 events: the newest 100. ──
      const many = await read(userA, `task:${long}`);
      expect(
        many.events.length === 100 &&
          many.item.eventsTruncated === true &&
          many.events[98]!.who === "dev-120" &&
          story.item.eventsTruncated === false,
        `the limit: ${many.events.length} ${many.item.eventsTruncated}`,
      );

      // ── What the poll saw late: one close, and checks before it. ──
      const late = await read(userA, `task:${polled}`);
      expect(
        late.verbs === "started,opened,closed,checks-passed,finished" &&
          Bun.deepEquals(
            late.events.map((event) => event.approximate),
            [false, true, false, true, false],
          ),
        `the poll: ${late.text}`,
      );

      // ── A change of the file by a session that this story does not have is not told. ──
      const notes = await read(userA, `task:${filed}`);
      expect(
        notes.verbs === "started,changed,commented,finished" &&
          notes.events[2]!.who === "Robin" &&
          Bun.deepEquals(notes.item.next, ["Moves to Done"]),
        `the story of a file: ${notes.text}`,
      );

      // ── A question without a session is about the one PR that its text names. ──
      const go = { id: "go", type: "approval" };
      const link = pr(1).vcsUrl;
      const label = `May [this](${link}/files) go? It is ${link}. `;
      const toBoth = { users: [userA, carl], policy: "any" };
      const longQuestion = [{ ...go, label: label.repeat(20) }];
      const onePr = `approval:${await ask("One PR", { questions: longQuestion, approvers: toBoth })}`;
      const alone = await read(userA, onePr);
      expect(
        Bun.deepEquals(alone.item.about, {
          kind: "pull-request",
          ref: `github|${REPO}#1`,
          title: "Fix the checkout for all",
          url: `${link}/files`,
          state: "merged",
        }) &&
          alone.item.main === null &&
          String(alone.item.question).length === 400 &&
          label.repeat(20).startsWith(String(alone.item.question)) &&
          // Nobody waits for the answer.
          Bun.deepEquals(alone.item.next, []),
        `a question about one PR: ${alone.text}`,
      );
      // Carl can read no session about it: he gets its state, and not its title.
      const { item: forCarl, text } = await read(carl, onePr);
      const seen = asRecord(forCarl.about);
      expect(
        seen.title === null &&
          seen.state === "merged" &&
          !text.includes("Fix the checkout for all"),
        `a question about a PR that Carl does not know: ${text}`,
      );
      // The inbox of Carl is read again below, with one thing in it.
      const ended = await ctx.api("POST", `/api/approval-requests/${onePr.split(":")[1]}/cancel`, {
        body: {},
      });
      expectStatus(ended, [200], "cancel the question about one PR");
      const description = `Compare it with ${pr(2).vcsUrl}`;
      const both = await read(
        userA,
        `approval:${await ask(`${link} or not?`, { questions: [{ ...go, label: "Go?", description }] })}`,
      );
      expect(both.item.about === null, `a question about two PRs: ${both.text}`);

      // ── A question that two people must answer: nothing follows the first answer. ──
      const pair = { users: [userA, userB], policy: "all" };
      const joint = `approval:${await ask("Ship it?", { sourceTaskId: asked, approvers: pair })}`;
      const { item: forTwo } = await read(userA, joint);
      expect(
        forTwo.agent !== null && Bun.deepEquals(forTwo.next, []),
        `a question for two people: ${JSON.stringify(forTwo)}`,
      );

      // ── Old sessions that one answer leaves out do not make the queue longer. ──
      const list = await ctx.api("GET", "/api/inbox", { headers: asUser(carl) });
      expectStatus(list, [200], "read the inbox of Carl");
      const ofCarl = asRecord(list.json);
      expect(
        asRecord(ofCarl.counts).queue === 1 &&
          ofCarl.truncated === true &&
          ofCarl.queueTruncated === false,
        `the queue before many old sessions: ${list.text}`,
      );

      // ── The things around it. A memory never shows, and an app only to who may open it. ──
      const around = await start("Set up the numbers", userA);
      let app = "";
      await withTask(around, async (mcp) => {
        const made = await expectToolOk(mcp, "app-upsert", {
          name: "Ledger of the shop",
          definition: DEFINITION,
        });
        app = asString(made.data.appId, "app");
        await expectToolOk(mcp, "create_page", {
          title: "Numbers of the week",
          slug: "week",
          body: "<html><body>1</body></html>",
          contentType: "text/html",
        });
        const memory = await expectToolOk(mcp, "memory-store", {
          key: "/longterm/facts/shop-note",
          name: "Note of the shop",
          content: "Only for agents",
        });
        const [memoryId] = memory.data.memoryIds as string[];
        for (const to of [
          { kind: "memory", ref: memoryId },
          { kind: "task", ref: secret },
          { kind: "task", ref: work },
          { url: "https://example.com/spec" },
        ]) {
          await expectToolOk(mcp, "link-add", {
            from: { kind: "task", ref: around },
            relation: "about",
            to,
          });
        }
      });
      await setPr(around, 2);
      await github("pull_request", { action: "opened", pull_request: pull(2) });
      await setPr(around, 3);
      await finish(around);
      const refs = ({ things }: { things: Row[] }) =>
        things.map((thing) => `${thing.relation} ${thing.kind} ${thing.title}`).sort();
      const full = await read(userA, `task:${around}`);
      const rest = [
        "about task Fix the checkout",
        "about url null",
        "made page Numbers of the week",
        "made pull-request Fix the checkout, part 2",
      ];
      expect(
        Bun.deepEquals(refs(full), [...rest, "made app Ledger of the shop"].sort()) &&
          full.verbs.includes("made") &&
          !full.text.includes("Private work of B") &&
          !full.text.includes("Note of the shop"),
        `the things of A: ${full.text}`,
      );

      const role = `no-apps-${ctx.nonce}`;
      const created = await ctx.api("POST", "/api/rbac/roles", {
        body: { name: role, areas: { "sessions-tasks": "view" }, sections: ["sessions"] },
      });
      expectStatus(created, [201], "create a role without apps");
      const readers: { user: string; opens: boolean }[] = [];
      for (const [name, opens] of [
        ["viewer", true],
        [role, false],
      ] as const) {
        const user = await createUser(ctx, `inbox-timeline-${name}`);
        await setRole(user, name);
        readers.push({ user, opens });
      }
      const appOnly = await start("Make the ledger", userA);
      await withTask(appOnly, async (mcp) => {
        await expectToolOk(mcp, "app-row-create", {
          appId: app,
          model: "customer",
          values: { name: "Acme" },
        });
      });
      await finish(appOnly);
      for (const id of [around, appOnly])
        await share(
          id,
          readers.map(({ user }) => user),
        );
      for (const { user, opens } of readers) {
        // The inbox has the rule of the app itself.
        const minted = await ctx.api("POST", `/api/users/${user}/mcp-tokens`, { body: {} });
        expectStatus(minted, [200], "mint a token");
        const apiKey = asString(asRecord(minted.json).plaintext, "token");
        expectStatus(
          await ctx.api("GET", `/api/apps/${app}`, { apiKey }),
          [opens ? 200 : 403],
          "app",
        );

        const seen = await read(user, `task:${around}`);
        expect(
          refs(seen).includes("made app Ledger of the shop") === opens &&
            seen.text.includes("Ledger") === opens &&
            !seen.text.includes('Fix the checkout"'),
          `the things, apps ${opens}: ${seen.text}`,
        );
        const own = await read(user, `task:${appOnly}`);
        const main = own.item.main ? asRecord(own.item.main) : null;
        expect(
          (opens
            ? main?.title === "Ledger of the shop"
            : main === null && own.item.source === "ui") &&
            own.verbs === (opens ? "started,changed,finished" : "started,finished"),
          `a session about an app, apps ${opens}: ${own.text}`,
        );
        const list = await ctx.api("GET", "/api/inbox", { headers: asUser(user) });
        expectStatus(list, [200], "read the queue");
        expect(list.text.includes("Ledger") === opens, `the list, apps ${opens}: ${list.text}`);
      }
    } finally {
      await sut.stop();
    }
  },
};
