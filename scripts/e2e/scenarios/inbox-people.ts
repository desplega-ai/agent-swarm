import type WebSocket from "ws";
import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  asUser,
  claimTask,
  createAssignedTask,
  createUser,
  expectToolOk,
  registerWorker,
} from "./core-helpers";
import {
  codeHosts,
  FILES_ACCOUNT,
  FILES_DRIVE,
  FILES_ORG,
  pr,
  REPO,
  SECRET,
  startAgentFs,
} from "./inbox-helpers";
import { openSocket } from "./realtime-apps-guards";
import { createWorkflow, expectRunStatus, triggerWorkflow } from "./workflow-helpers";

type Row = Record<string, unknown>;
type Socket = Awaited<ReturnType<typeof openSocket>>;

const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

const PLAN = "docs/plan.md";
const WORDS = "please use the other color";

/**
 * What people say about finished work, and workflows that fail, come to the inbox. Every open
 * inbox hears that something changed, and nothing more.
 */
export const inboxPeople: Scenario = {
  name: "inbox-people",
  order: 715,
  async run(shared) {
    const ana: string = crypto.randomUUID();
    const weekly = { id: crypto.randomUUID(), runId: crypto.randomUUID() };
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "inbox-people",
      (db) => {
        const now = new Date().toISOString();
        db.run(
          `INSERT INTO users (id, name, status, createdAt, lastUpdatedAt)
           VALUES (?, 'Ana', 'active', ?, ?)`,
          [ana, now, now],
        );
        for (const [kind, id] of [
          ["github", "ana-dev"],
          ["agent-fs", "fs-ana"],
        ] as const) {
          db.run("INSERT INTO user_external_ids (userId, kind, externalId) VALUES (?, ?, ?)", [
            ana,
            kind,
            id,
          ]);
        }
        db.run("INSERT INTO workflows (id, name, definition) VALUES (?, 'weekly', ?)", [
          weekly.id,
          '{"nodes":[]}',
        ]);
        db.run(
          `INSERT INTO workflow_runs (id, workflowId, status, error, startedAt, finishedAt)
           VALUES (?, ?, 'failed', 'Too late', ?, ?)`,
          [weekly.runId, weekly.id, daysFromNow(-5), daysFromNow(-5)],
        );
      },
      { migrate: true },
    );
    const agentFs = startAgentFs();
    const sut = await shared.startFixtureSut(fixture, {
      ...agentFs.env,
      GITHUB_DISABLE: "false",
      GITHUB_WEBHOOK_SECRET: SECRET,
      GITHUB_BOT_NAME: "swarm-robot",
      VCS_LINK_POLL_MINUTES: "0",
    });
    const ctx: ScenarioContext = { ...shared, ...sut };
    const sockets: WebSocket[] = [];

    try {
      const setRole = async (user: string, role: string) =>
        expectStatus(
          await ctx.api("PUT", `/api/users/${user}/roles`, { body: { roles: [role] } }),
          [200],
          `give the role ${role}`,
        );
      const ben = await createUser(ctx, "inbox-people-ben");
      for (const id of [ana, ben]) await setRole(id, "admin");
      const lead = await registerWorker(ctx, "inbox-people", { isLead: true });
      const { github, pull } = codeHosts(ctx);

      const start = async (title: string, owner = ana) => {
        const id = await createAssignedTask(ctx, lead, title, {
          source: "ui",
          requestedByUserId: owner,
        });
        await claimTask(ctx, lead, id);
        return id;
      };
      const finish = async (id: string) => {
        const body = { status: "completed", output: "It works" };
        expectStatus(
          await ctx.api("POST", `/api/tasks/${id}/finish`, { agentId: lead, body }),
          [200],
          "finish a task",
        );
      };
      const read = async (user: string, shelf = "queue") => {
        const response = await ctx.api("GET", `/api/inbox?shelf=${shelf}`, {
          headers: asUser(user),
        });
        expectStatus(response, [200], `read the shelf ${shelf}`);
        expect(!response.text.includes(WORDS), `the text of a comment is in ${response.text}`);
        return asRecord(response.json);
      };
      const itemOf = async (seed: string, shelf?: string, user = ana) =>
        asRecords(await read(user, shelf), "items").find(({ seeds }) =>
          (seeds as string[]).includes(seed),
        );
      const expectNone = async (seed: string, why: string) => {
        const item = await itemOf(seed);
        expect(item === undefined, `${why}: ${JSON.stringify(item)}`);
      };
      const expectItem = async (seed: string, fields: Row, why: string, shelf?: string) => {
        const item = await itemOf(seed, shelf);
        expect(
          item !== undefined &&
            Object.entries(fields).every(([name, value]) => Bun.deepEquals(item[name], value)),
          `${why}: ${JSON.stringify(item)}`,
        );
        return item;
      };
      const mark = async (item: Row | undefined, state: Row) => {
        const items = (item?.marks as Row[]).map((row) => ({ ...row, ...state }));
        const body = { userId: ana, items };
        expectStatus(
          await ctx.api("PATCH", "/api/inbox-state/bulk", { headers: asUser(ana), body }),
          [200],
          `write ${JSON.stringify(state)}`,
        );
      };
      const DONE = { status: "done" };

      let comments = 0;
      const comment = (login: string, over: Row = {}) => {
        const id = ++comments;
        return {
          action: "created",
          issue: { ...pull(1), pull_request: {} },
          comment: {
            id,
            body: WORDS,
            user: { login },
            html_url: `${pr(1).vcsUrl}#issuecomment-${id}`,
            created_at: new Date().toISOString(),
            ...over,
          },
          sender: { login },
        };
      };
      const say = (event: Row) => github("issue_comment", event);
      const review = (login: string, state: string) =>
        github("pull_request_review", {
          action: "submitted",
          pull_request: pull(1),
          review: {
            id: ++comments,
            state,
            body: WORDS,
            user: { login },
            html_url: `${pr(1).vcsUrl}#pullrequestreview-${comments}`,
            submitted_at: new Date().toISOString(),
          },
          sender: { login },
        });

      // ── A comment on a pull request brings a Done item back, when another person wrote it. ──
      const work = await start("Fix the checkout");
      const seed = `task:${work}`;
      const vcs = await ctx.api("PATCH", `/api/tasks/${work}/vcs`, { body: pr(1) });
      expectStatus(vcs, [200], "set the PR");
      await github("pull_request", { action: "opened", pull_request: pull(1) });
      await finish(work);
      const before = await read(ben);
      await mark(await expectItem(seed, { lane: "review" }, "finished work"), DONE);
      for (const login of ["renovate[bot]", "Swarm-Robot", "Ana-Dev"]) {
        await say(comment(login));
        await expectNone(seed, `a comment by ${login}`);
      }
      const words = comment("robin");
      await say(words);
      const main = {
        kind: "pull-request",
        ref: `github|${REPO}#1`,
        title: "Fix the checkout, part 1",
        url: asRecord(words.comment).html_url,
        state: "open",
      };
      const marks = [{ itemType: "to_read", itemId: `pull-request ${main.ref}` }];
      const said = { lane: "outside", source: "github", title: "robin commented on shop#1" };
      const item = await expectItem(seed, { ...said, main, marks }, "a comment by a person");
      await say(comment("renovate[bot]"));
      await expectItem(seed, said, "a bot after the person");
      expect(
        Bun.deepEquals(await read(ben), before),
        "a comment on work that Ben can not read changed his inbox",
      );

      // ── Done, and the code host sends the same comment again. ──
      await mark(item, DONE);
      await expectNone(seed, "after Done");
      await say(words);
      await expectNone(seed, "the same comment again");

      // ── The next thing that a person does counts again, also after Later and after the merge. ──
      await review("robin", "approved");
      const approved = await expectItem(seed, { title: "robin approved shop#1" }, "an approval");
      const snoozeUntil = new Date(Date.now() + 3_600_000).toISOString();
      await mark(approved, { status: "snoozed", snoozeUntil });
      await expectNone(seed, "after Later");
      await expectItem(seed, { snoozeUntil, lane: null }, "Later", "later");
      await review("robin", "changes_requested");
      const asked = { lane: "outside", title: "robin asked for changes on shop#1" };
      await expectItem(seed, asked, "a request for changes");
      await github("pull_request", {
        action: "closed",
        pull_request: pull(1, { merged: true, closed_at: new Date().toISOString() }),
      });
      await expectNone(seed, "a merge after the request");
      await say(comment("robin"));
      await expectItem(seed, said, "a comment after the merge");
      // Ana answers: nothing waits for her any more, until somebody says something again.
      await say(comment("Ana-Dev"));
      await expectNone(seed, "Ana's answer");
      await say(comment("Swarm-Robot"));
      await expectNone(seed, "the swarm after Ana's answer");
      await say(comment("robin"));
      await expectItem(seed, said, "a comment after Ana's answer");

      // ── Work that waits for Ana already stays what it is. ──
      const open = await start("Fix the cart");
      const second = await ctx.api("PATCH", `/api/tasks/${open}/vcs`, { body: pr(2) });
      expectStatus(second, [200], "set the second PR");
      await finish(open);
      await say({ ...comment("robin"), issue: { ...pull(2), pull_request: {} } });
      await expectItem(`task:${open}`, { lane: "review" }, "a comment on work to review");

      // ── What gets too old for the inbox while it is in Later comes back all the same. ──
      const quiet = await start("Fix the search");
      const quietPr = await ctx.api("PATCH", `/api/tasks/${quiet}/vcs`, { body: pr(3) });
      expectStatus(quietPr, [200], "set the third PR");
      await finish(quiet);
      const quietSeed = `task:${quiet}`;
      await mark(await expectItem(quietSeed, { lane: "review" }, "the third PR"), DONE);
      const oldComment = comment("robin", { created_at: daysFromNow(-20) });
      await say({ ...oldComment, issue: { ...pull(3), pull_request: {} } });
      for (const [what, oldSeed, itemType, itemId, lane, days] of [
        ["comment", quietSeed, "to_read", `pull-request github|${REPO}#3`, "outside", 14],
        ["failure", `workflow:${weekly.id}`, "workflow_run", weekly.runId, "problem", 3],
      ] as const) {
        const old = { marks: [{ itemType, itemId }] };
        const snooze = async (wakesIn: number) => {
          const at = daysFromNow(wakesIn);
          await mark(old, { status: "snoozed", snoozeUntil: at });
          return at;
        };
        await expectNone(oldSeed, `an old ${what}`);
        const wakesAt = await snooze(6);
        await expectNone(oldSeed, `an old ${what} in Later is in the queue`);
        await expectItem(oldSeed, { snoozeUntil: wakesAt }, `an old ${what} in Later`, "later");
        await mark(old, { status: "open" });
        await expectItem(oldSeed, { lane }, `an old ${what} after Bring back`);
        await mark(old, DONE);
        await expectNone(oldSeed, `an old ${what} after Bring back and Done`);
        await snooze(1 - days);
        await expectItem(oldSeed, { lane }, `an old ${what} after Later`);
        await snooze(-1 - days);
        await expectNone(oldSeed, `an old ${what} long after Later`);
      }

      // ── A comment on a file. ──
      const filesReady = () =>
        ctx.db.get(sql`SELECT id FROM agent_fs_object_webhooks
          WHERE status = 'active' AND "driveId" = ${FILES_DRIVE}`) !== null;
      expect(await pollUntil(filesReady, 15_000), "no webhook of agent-fs");
      const writing = await start("Write the plan");
      const fileSeed = `task:${writing}`;
      const agent = { id: "fs-agent", email: `${lead}@swarm.local`, displayName: "Coder" };
      await agentFs.deliver(ctx, "file.changed", {
        path: `/${PLAN}`,
        version: 1,
        operation: "write",
        author: agent,
        source: fileSeed,
      });
      await finish(writing);
      await mark(await expectItem(fileSeed, { source: "file" }, "a written file"), DONE);
      const robin = { id: "fs-robin", email: "robin@example.test", displayName: "Robin" };
      const self = { id: "fs-ana", email: "ana@example.test", displayName: "Ana" };
      const discuss = (actor: Row) =>
        agentFs.deliver(ctx, "comment.created", {
          path: `/${PLAN}`,
          actor,
          comment: { id: `c${++comments}`, parentId: null, body: WORDS },
        });
      for (const actor of [
        agent,
        { id: FILES_ACCOUNT, email: "swarm@example.test", displayName: "Swarm" },
        self,
      ]) {
        await discuss(actor);
        await expectNone(fileSeed, `a comment on the file by ${actor.displayName}`);
      }
      await discuss(robin);
      const fileItem = await expectItem(
        fileSeed,
        {
          lane: "outside",
          source: "file",
          title: "Robin commented on plan.md",
          main: {
            kind: "file",
            ref: `agent-fs|${FILES_ORG}/${FILES_DRIVE}/${PLAN}`,
            title: "plan.md",
            url: null,
            state: null,
          },
        },
        "a comment on a file",
      );
      await mark(fileItem, DONE);
      await expectNone(fileSeed, "the file after Done");
      await discuss(robin);
      await expectItem(fileSeed, { lane: "outside" }, "the next comment on the file");
      await discuss(self);
      await expectNone(fileSeed, "Ana's answer on the file");

      // ── A workflow that fails, fails again, and works again: one item, one item, none. ──
      const inputSchema = {
        type: "object",
        required: ["trigger"],
        properties: { trigger: { type: "object", required: ["ready"] } },
      };
      const node = {
        id: "a",
        type: "script",
        config: { runtime: "bash", script: "echo hi" },
      };
      const nightly = await createWorkflow(ctx, "nightly", { nodes: [node] });
      const flow = `workflow:${nightly}`;
      /** Each run has the same input. A person repairs the workflow, or breaks it again. */
      const run = async (works: boolean) => {
        const definition = { nodes: [works ? node : { ...node, inputSchema }] };
        const edit = await ctx.api("PUT", `/api/workflows/${nightly}`, { body: { definition } });
        expectStatus(edit, [200], "change the workflow");
        const { runId } = await triggerWorkflow(ctx, nightly, {});
        await expectRunStatus(ctx, runId, works ? "completed" : "failed");
        return runId;
      };
      const failure = (runId: string) => ({
        id: flow,
        lane: "problem",
        source: "workflow",
        title: `nightly-${ctx.nonce} failed`,
        asker: { kind: "workflow", id: nightly, name: `nightly-${ctx.nonce}` },
        marks: [{ itemType: "workflow_run", itemId: runId }],
      });
      await expectItem(flow, failure(await run(false)), "the first failure");
      const failed = await expectItem(flow, failure(await run(false)), "the second failure");
      expect(String(failed.why).includes("schema"), `the reason: ${JSON.stringify(failed)}`);
      const all = asRecords(await read(ana), "items").filter(({ id }) => id === flow);
      expect(all.length === 1, `${all.length} items for one workflow`);
      const story = await ctx.api("GET", `/api/inbox/items/workflow/${nightly}`, {
        headers: asUser(ana),
      });
      expectStatus(story, [200], "the story of a failed workflow");
      await run(true);
      await expectNone(flow, "it works again");
      const third = await expectItem(flow, failure(await run(false)), "a failure after that");
      await mark(third, { status: "snoozed", snoozeUntil });
      await expectNone(flow, "a workflow after Later");
      await expectItem(flow, { snoozeUntil }, "a workflow in Later", "later");
      await mark(third, DONE);
      await expectNone(flow, "a workflow after Done");
      await expectItem(flow, failure(await run(false)), "the next failure after Done");

      // ── A role without Workflows gets neither the item nor its count. ──
      const cara = await createUser(ctx, "inbox-people-cara");
      for (const [page, count] of [
        ["workflows", 1],
        ["schedules", 0],
      ] as const) {
        const role = `inbox-${page}-${ctx.nonce}`;
        const areas = { "sessions-tasks": "view", automations: "view" };
        const created = await ctx.api("POST", "/api/rbac/roles", {
          body: { name: role, areas, sections: ["sessions", page] },
        });
        expectStatus(created, [201], `create a role with ${page}`);
        await setRole(cara, role);
        const { items, counts } = await read(cara);
        expect(
          (items as Row[]).length === count && asRecord(counts).queue === count,
          `a role with ${page}: ${JSON.stringify({ items, counts })}`,
        );
      }
      const hidden = await ctx.api("GET", `/api/inbox/items/workflow/${nightly}`, {
        headers: asUser(cara),
      });
      expectStatus(hidden, [404], "its story for a role without Workflows");

      // ── The channel: a signed-in person hears that something changed, and nothing else. ──
      const CHANNEL = { namespace: "inbox", name: "changed" };
      const connect = async (query: string, headers?: Record<string, string>) => {
        const socket = await openSocket(ctx.baseUrl, query, headers);
        sockets.push(socket.ws);
        return socket;
      };
      const withTicket = async (options: Parameters<typeof ctx.api>[2]) => {
        const ticket = await ctx.api("POST", "/api/realtime/ticket", options);
        expectStatus(ticket, [200], "get a ticket");
        return connect(`ticket=${asString(asRecord(ticket.json).ticket, "ticket")}`);
      };
      const subscribe = (socket: Socket, over: Row = {}) =>
        socket.request({ op: "subscribe", ...CHANNEL, ...over });
      const isEvent = (frame: Row) => frame.type === "channel" && frame.namespace === "inbox";

      const tokens: string[] = [];
      for (const user of [ana, cara]) {
        const minted = await ctx.api("POST", `/api/users/${user}/mcp-tokens`, { body: {} });
        expectStatus(minted, [200], "mint a token");
        tokens.push(asString(asRecord(minted.json).plaintext, "token"));
      }
      const page = async (authMode: string) => {
        const response = await ctx.api("POST", "/api/pages", {
          agentId: lead,
          body: {
            slug: `inbox-people-${authMode}`,
            title: "Numbers",
            contentType: "text/html",
            authMode,
            body: "<p>1</p>",
          },
        });
        expectStatus(response, [201], `create a page with ${authMode}`);
        return asString(asRecord(response.json).id, "page");
      };
      const [guestPage, ownPage] = [await page("public"), await page("authed")];
      const launched = await ctx.api("POST", `/api/pages/${ownPage}/launch`, {
        apiKey: tokens[0],
      });
      expectStatus(launched, [204], "Ana opens a page");
      const Cookie = launched.headers.getSetCookie()[0]!.split(";")[0]!;
      const others: [string, Socket][] = [
        [
          "an agent",
          await connect("", { Authorization: `Bearer ${ctx.apiKey}`, "X-Agent-ID": lead }),
        ],
        ["the API key without a person", await withTicket({})],
        ["a guest", await connect(`pageId=${guestPage}`)],
        ["a page that Ana opened", await connect(`pageId=${ownPage}`, { Cookie })],
      ];
      for (const [who, socket] of others) {
        const answer = await subscribe(socket);
        // Whatever a page asks for, it gets a channel of its own.
        const isPage = who.includes("page") || who === "a guest";
        expect(
          answer?.type === (isPage ? "result" : "error"),
          `${who} subscribes: ${JSON.stringify(answer)}`,
        );
      }
      const people = [
        await withTicket({ apiKey: tokens[0] }),
        await withTicket({ apiKey: tokens[1] }),
        await withTicket({ headers: asUser(ben) }),
      ];
      const [first] = people as [Socket, ...Socket[]];
      for (const socket of people) {
        const answer = await subscribe(socket);
        expect(answer?.type === "result", `a person subscribes: ${JSON.stringify(answer)}`);
        expect(await socket.next(isEvent), "no first event: the page would poll as before");
      }
      for (const [why, over] of [
        ["another channel", { name: "other" }],
        ["to publish", { op: "publish", data: { queue: 1 } }],
        ["to join it as a room", { op: "join", schemaVersion: 1 }],
      ] as const) {
        const answer = await subscribe(first, over);
        expect(answer?.type === "error", `${why} is allowed: ${JSON.stringify(answer)}`);
      }

      /** Waits until it is quiet, then expects one event for the action and nothing more. */
      const tells = async (why: string, action: () => Promise<unknown>) => {
        while (await first.next(isEvent, 1_300)) {}
        await action();
        const event = await first.next(isEvent);
        const { seq, ...rest } = event ?? {};
        expect(
          typeof seq === "number" && Bun.deepEquals(rest, { type: "channel", ...CHANNEL }),
          `the event after ${why}: ${JSON.stringify(event)}`,
        );
      };
      const ask = async (title: string) => {
        const response = await ctx.api("POST", "/api/approval-requests", {
          body: {
            title,
            questions: [{ id: "go", type: "approval", label: "Go?" }],
            approvers: { users: [ana], policy: "any" },
          },
        });
        expectStatus(response, [201], title);
        return asString(asRecord(asRecord(response.json).approvalRequest).id, "approval");
      };
      let question = "";
      await tells("a question", async () => {
        question = await ask("Ship it?");
      });
      await tells("an answer", async () =>
        expectStatus(
          await ctx.api("POST", `/api/approval-requests/${question}/respond`, {
            headers: asUser(ana),
            body: { responses: { go: { approved: true } } },
          }),
          [200],
          "answer the question",
        ),
      );
      const last = await start("Fix the footer");
      await tells("a finished task", () => finish(last));
      await tells("a failed workflow", () => run(false));
      await tells("a comment", () => say(comment("robin")));
      await tells("Done", async () => mark(await itemOf(seed), DONE));
      const unread = { status: "open", lastReadAt: "1970-01-01T00:00:00.000Z" };
      const session = { marks: [{ itemType: "to_read", itemId: work }] };
      await tells("Bring back", () => mark(session, unread));
      await tells("unread for a list of sessions", async () => {
        const body = { action: "unread", triage: "done" };
        const triage = await ctx.api("POST", "/api/session-triage", { headers: asUser(ana), body });
        expectStatus(triage, [200], "bring all sessions back");
        expect(Number(asRecord(triage.json).updated) > 0, `no session: ${triage.text}`);
      });
      await tells("Done for a list of sessions", async () => {
        const body = { action: "done", triage: "inbox" };
        const triage = await ctx.api("POST", "/api/session-triage", { headers: asUser(ana), body });
        expectStatus(triage, [200], "put all sessions away");
        expect(Number(asRecord(triage.json).updated) > 0, `no session: ${triage.text}`);
      });
      await tells("five questions", async () => {
        for (let n = 1; n <= 5; n++) await ask(`Question ${n}`);
      });
      const more = await first.next(isEvent, 1_300);
      expect(more === null, `five quick questions make two events: ${JSON.stringify(more)}`);

      // A step of a running task is not news for an inbox, and neither is a person who reads it.
      const running = await start("Fix the header");
      while (await first.next(isEvent, 1_300)) {}
      const mcp = await ctx.connectMcp(lead, { headers: { "X-Source-Task-Id": running } });
      try {
        await expectToolOk(mcp, "store-progress", { taskId: running, progress: "Half of it" });
      } finally {
        await mcp.close();
      }
      const cursor = { status: "open", lastReadAt: new Date().toISOString() };
      await mark({ marks: [{ itemType: "to_read", itemId: running }] }, cursor);
      const step = await first.next(isEvent, 1_800);
      expect(step === null, `a step or a read is an event: ${JSON.stringify(step)}`);
      await finish(running);
      for (const [who, { frames }] of others)
        expect(!frames.some(isEvent), `${who} hears the inbox: ${JSON.stringify(frames)}`);
    } finally {
      for (const ws of sockets) ws.close();
      await sut.stop();
      agentFs.stop();
    }
  },
};
