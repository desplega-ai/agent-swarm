import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  asUser,
  cancelQuietly,
  createAssignedTask,
  createUser,
  registerWorker,
  retireAgent,
} from "./core-helpers";
import {
  createWorkflow,
  deleteWorkflowQuietly,
  triggerWorkflow,
  waitForApproval,
} from "./workflow-helpers";

const QUESTION = {
  id: "go",
  type: "approval",
  label: "Go?",
  description: "The first question says why.",
};
const PICK = {
  id: "next",
  type: "single-select",
  label: "What now?",
  options: [
    { value: "review", label: "Review it", description: "Robin looks at it" },
    { value: "close", label: "Close" },
  ],
};
const WEEK = 7 * 86_400_000;

/**
 * `GET /api/inbox` gives one person what waits for them: the approvals they can answer, then
 * agents without credentials. An approval that names nobody belongs to the people of its
 * session, or to everybody when no session has an owner.
 */
export const inboxRead: Scenario = {
  name: "inbox-read",
  order: 710,
  async run(ctx) {
    const createUserWithRole = async (label: string, role: string) => {
      const id = await createUser(ctx, label);
      expectStatus(
        await ctx.api("PUT", `/api/users/${id}/roles`, { body: { roles: [role] } }),
        [200],
        `make ${label} a ${role}`,
      );
      return id;
    };
    const userA = await createUserWithRole("inbox-a", "admin");
    const userB = await createUserWithRole("inbox-b", "admin");
    const workerId = await registerWorker(ctx, "inbox");
    const sessionOfB = await createAssignedTask(ctx, workerId, `Inbox session ${ctx.nonce}`, {
      requestedByUserId: userB,
      source: "linear",
    });

    const approval = async (label: string, extra: Record<string, unknown> = {}) => {
      const response = await ctx.api("POST", "/api/approval-requests", {
        body: {
          title: `Inbox ${label} ${ctx.nonce}`,
          questions: [QUESTION],
          approvers: { policy: "any" },
          ...extra,
        },
      });
      expectStatus(response, [201], `create the approval ${label}`);
      return asString(asRecord(asRecord(response.json).approvalRequest).id, "approval id");
    };
    const inbox = async (headers: Record<string, string>, query = "", apiKey?: string) => {
      const response = await ctx.api("GET", `/api/inbox?limit=200${query}`, { headers, apiKey });
      expectStatus(response, [200], "read the inbox");
      return asRecord(response.json);
    };

    const forA = await approval("for A", { approvers: { users: [userA], policy: "any" } });
    const forB = await approval("for B", { approvers: { users: [userB], policy: "any" } });
    const inSession = await approval("in a session of B", { sourceTaskId: sessionOfB });
    const forAll = await approval("for everybody");
    const quorum = await approval("for A and B", {
      approvers: { users: [userA, userB], policy: "all" },
    });
    const mine = [forA, forB, inSession, forAll, quorum];
    const watch = await createWorkflow(ctx, "pr-watch", {
      nodes: [
        {
          id: "ask",
          type: "human-in-the-loop",
          config: {
            title: `PR stalled ${ctx.nonce}`,
            questions: [PICK],
            approvers: { policy: "any" },
            timeout: { seconds: 3600, action: "reject" },
          },
        },
      ],
    });
    /** The approvals of this run in a person's inbox, in the order of the inbox. */
    const waiting = async (headers: Record<string, string>, query = "", apiKey?: string) =>
      asRecords(await inbox(headers, query, apiKey), "items")
        .map((item) => String(item.id).replace("approval:", ""))
        .filter((id) => mine.includes(id));
    const expectWaiting = async (
      actual: Promise<string[]> | string[],
      expected: string[],
      why: string,
    ) => {
      const ids = await actual;
      const names = ids.map((id) => mine.indexOf(id));
      expect(Bun.deepEquals(ids, expected), `${why}: got the approvals ${names.join(", ")}`);
    };

    try {
      // Who sees what, oldest first.
      await expectWaiting(waiting(asUser(userA)), [forA, forAll, quorum], "inbox of A");
      await expectWaiting(
        waiting(asUser(userB)),
        [forB, inSession, forAll, quorum],
        "inbox of B, the owner of the session",
      );
      await expectWaiting(
        waiting({ ...asUser(userA), "X-Swarm-Session-Scope": "all" }),
        [forA, forAll, quorum],
        "the all-users scope does not widen an inbox",
      );
      expectStatus(
        await ctx.api("PUT", `/api/sessions/${sessionOfB}/shares`, {
          headers: asUser(userB),
          body: { everyone: "none", users: [{ userId: userA, access: "read" }] },
        }),
        [200],
        "B shares the session with A",
      );
      await expectWaiting(
        waiting(asUser(userA)),
        [forA, inSession, forAll, quorum],
        "inbox of A with the shared session",
      );

      // The fields of one item.
      const items = asRecords(await inbox(asUser(userB)), "items");
      const item = items.find(({ id }) => id === `approval:${inSession}`);
      expect(
        item !== undefined &&
          item.lane === "blocking" &&
          item.source === "linear" &&
          item.title === `Inbox in a session of B ${ctx.nonce}` &&
          item.why === QUESTION.description &&
          asRecord(item.agent).id === workerId &&
          asRecord(item.approval).id === inSession &&
          Bun.deepEquals(item.seeds, [`approval:${inSession}`, `task:${sessionOfB}`]) &&
          Bun.deepEquals(item.marks, [{ itemType: "to_read", itemId: sessionOfB }]) &&
          item.question === QUESTION.label &&
          Bun.deepEquals(item.choice, { questionId: "go", type: "approval", options: [] }) &&
          Date.parse(String(item.endsAt)) === Date.parse(String(item.at)) + WEEK &&
          item.asker === null &&
          item.about === null,
        `an item of a session: ${JSON.stringify(item)}`,
      );
      expect(
        items.find(({ id }) => id === `approval:${quorum}`)?.choice === null,
        "one pick does not answer a question for two people",
      );
      const alone = items.find(({ id }) => id === `approval:${forAll}`);
      expect(
        Bun.deepEquals(alone?.marks, [{ itemType: "approval", itemId: forAll }]),
        `an approval without a session: ${JSON.stringify(alone)}`,
      );

      // An agent without credentials comes after the approvals.
      expectStatus(
        await ctx.api("PUT", `/api/agents/${workerId}/credential-status`, {
          body: { ready: false, missing: ["KEY_A", "KEY_B", "KEY_C", "KEY_D"] },
        }),
        [200],
        "the worker misses credentials",
      );
      const withAgent = asRecords(await inbox(asUser(userA)), "items");
      const agentAt = withAgent.findIndex(({ id }) => id === `agent:${workerId}`);
      const agentItem = withAgent[agentAt];
      expect(
        agentItem?.title === `core-inbox-${ctx.nonce} waits for credentials` &&
          agentItem.why === "Missing KEY_A, KEY_B, KEY_C, +1" &&
          agentItem.approval === null &&
          ["asker", "about", "question", "choice", "endsAt"].every(
            (name) => agentItem[name] === null,
          ),
        `an agent without credentials: ${JSON.stringify(agentItem)}`,
      );
      expect(
        withAgent.slice(agentAt).every(({ approval }) => approval === null),
        "approvals come before agents",
      );

      // The limit, the counts and the other shelves.
      const total = Number(asRecord((await inbox(asUser(userA))).counts).queue);
      const cut = await ctx.api("GET", "/api/inbox?limit=1", { headers: asUser(userA) });
      expectStatus(cut, [200], "read one item");
      const cutBody = asRecord(cut.json);
      expect(
        asRecords(cutBody, "items").length === 1 &&
          cutBody.truncated === true &&
          cutBody.queueTruncated === true &&
          Number(asRecord(cutBody.counts).queue) === total,
        `a limit cuts the list and not the count: ${JSON.stringify(cutBody.counts)}`,
      );
      for (const shelf of ["working", "later", "closed"]) {
        const body = await inbox(asUser(userA), `&shelf=${shelf}`);
        expect(asRecords(body, "items").length === 0, `the shelf ${shelf} is empty`);
      }

      // One vote of two: the item leaves for the person who voted, and stays for the other.
      const minted = await ctx.api("POST", `/api/users/${userA}/mcp-tokens`, { body: {} });
      expectStatus(minted, [200], "mint a token for A");
      const tokenOfA = asString(asRecord(minted.json).plaintext, "token of A");
      const respond = async (id: string, apiKey?: string) =>
        expectStatus(
          await ctx.api("POST", `/api/approval-requests/${id}/respond`, {
            apiKey,
            body: { responses: { go: { approved: true } } },
          }),
          [200],
          `answer ${mine.indexOf(id)}`,
        );
      await respond(quorum, tokenOfA);
      await expectWaiting(
        waiting({}, "", tokenOfA),
        [forA, inSession, forAll],
        "inbox of A, by token, after the vote",
      );
      await expectWaiting(
        waiting(asUser(userB)),
        [forB, inSession, forAll, quorum],
        "inbox of B after the vote of A",
      );

      // An answer removes the item for everybody.
      await respond(forAll);
      await expectWaiting(waiting(asUser(userA)), [forA, inSession], "A after the answer");
      await expectWaiting(waiting(asUser(userB)), [forB, inSession, quorum], "B after the answer");

      // A role that cannot answer approvals gets none.
      const reader = await createUserWithRole("inbox-requester", "requester");
      const readerInbox = await inbox(asUser(reader));
      expect(
        asRecords(readerInbox, "items").every(({ approval }) => approval === null),
        `a requester gets no approval: ${JSON.stringify(readerInbox)}`,
      );

      // A question of a workflow. A role without Workflows does not get its name.
      const role = `inbox-approvals-${ctx.nonce}`;
      const created = await ctx.api("POST", "/api/rbac/roles", {
        body: { name: role, areas: { approvals: "manage" }, sections: ["approvals"] },
      });
      expectStatus(created, [201], "create a role without Workflows");
      const outsider = await createUserWithRole("inbox-outsider", role);
      const { runId } = await triggerWorkflow(ctx, watch);
      const request = await waitForApproval(ctx, runId);
      mine.push(String(request.id));
      const asked = `approval:${request.id}`;
      for (const [user, name] of [
        [userA, `pr-watch-${ctx.nonce}`],
        [outsider, null],
      ] as const) {
        const question = asRecords(await inbox(asUser(user)), "items").find(
          ({ id }) => id === asked,
        );
        expect(
          question?.source === "workflow" &&
            Bun.deepEquals(question.asker, { kind: "workflow", id: watch, name }) &&
            question.why === null &&
            question.question === PICK.label &&
            Bun.deepEquals(question.choice, {
              questionId: "next",
              type: "single-select",
              options: PICK.options.map(({ value, label }) => ({ value, label })),
            }) &&
            question.endsAt === request.expiresAt,
          `a question of a workflow, with the name ${name}: ${JSON.stringify(question)}`,
        );
        const story = await ctx.api("GET", `/api/inbox/items/approval/${request.id}`, {
          headers: asUser(user),
        });
        expectStatus(story, [200], "read the question of a workflow");
        expect(
          Bun.deepEquals(asRecord(story.json).next, [`${name ?? "Workflow"} continues`]),
          `what follows its answer: ${JSON.stringify(asRecord(story.json).next)}`,
        );
      }

      // To mute the workflow changes the inbox of one person, and only `muted`.
      const mute = async (user: string, status: string) =>
        expectStatus(
          await ctx.api("PATCH", "/api/inbox-state", {
            headers: asUser(user),
            body: { userId: user, itemType: "workflow", itemId: watch, status },
          }),
          [200],
          `write ${status}`,
        );
      const expectMuted = async (user: string, expected: unknown[], why: string) => {
        const { muted } = await inbox(asUser(user));
        expect(Bun.deepEquals(muted, expected), `${why}: ${JSON.stringify(muted)}`);
      };
      const named = { id: watch, name: `pr-watch-${ctx.nonce}` };
      const loud = await inbox(asUser(userA));
      await mute(userA, "dismissed");
      const quiet = await inbox(asUser(userA));
      expect(
        Bun.deepEquals(quiet, { ...loud, muted: [named] }),
        `a mute changes more than itself: ${JSON.stringify(quiet)}`,
      );
      await expectMuted(userB, [], "the mute of A for B");
      await mute(outsider, "dismissed");
      await expectMuted(outsider, [{ id: watch, name: null }], "a mute without Workflows");
      await mute(userA, "open");
      await expectMuted(userA, [], "after Unmute");
      await expectMuted(outsider, [{ id: watch, name: null }], "after Unmute by A");
      await mute(userA, "dismissed");
      await deleteWorkflowQuietly(ctx, watch);
      await expectMuted(userA, [], "a workflow that does not exist any more");

      // Only a person has an inbox.
      expectStatus(await ctx.api("GET", "/api/inbox"), [400], "the key without a person");
      expectStatus(await ctx.api("GET", "/api/inbox", { agentId: workerId }), [403], "an agent");
      expectStatus(
        await ctx.api("GET", "/api/inbox", { agentId: workerId, headers: asUser(userA) }),
        [403],
        "an agent that names a person",
      );
      expectStatus(await ctx.api("GET", "/api/inbox", { apiKey: null }), [401], "no key");
    } finally {
      for (const id of mine) {
        await ctx.api("POST", `/api/approval-requests/${id}/cancel`, { body: {} });
      }
      await deleteWorkflowQuietly(ctx, watch);
      await cancelQuietly(ctx, sessionOfB);
      await retireAgent(ctx, workerId);
    }
  },
};
