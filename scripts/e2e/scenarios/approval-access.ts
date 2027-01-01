import {
  type ApiOptions,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario } from "../run";
import {
  asUser,
  cancelQuietly,
  createAssignedTask,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

const SLACK_CHANNEL = "C0GENERAL0";
const ANSWER = { responses: { go: { approved: true } } };

/**
 * Ana's session is private. Its approval requests are for the people who may read the session, and
 * for a person that a request is about: named by e-mail or role, asked for them, or answered by
 * them. The page, both lists, answer and cancel follow this rule. Agents, and the shared key with
 * nobody picked, see all. The storage contract has the other kinds of sessions.
 */
export const approvalAccess: Scenario = {
  name: "approval-access",
  // Next to workflow-approvals (340), on the default Socket Mode Slack mock.
  order: 340.7,
  async run(ctx) {
    const slackIdOfBen = `U0BEN${ctx.nonce
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 8)}`;
    ctx.slack.addUser({ id: slackIdOfBen, name: "ben" });
    ctx.slack.invite(SLACK_CHANNEL, [slackIdOfBen]);
    const person = async (label: string, roles: string[], extra: Record<string, unknown> = {}) => {
      const created = await ctx.api("POST", "/api/users", {
        body: { name: `${label} ${ctx.nonce}`, ...extra },
      });
      expectStatus(created, [200], `create ${label}`);
      const id = asString(asRecord(asRecord(created.json).user).id, `id of ${label}`);
      const assigned = await ctx.api("PUT", `/api/users/${id}/roles`, { body: { roles } });
      expectStatus(assigned, [200], `give ${label} the roles ${roles}`);
      const minted = await ctx.api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
      expectStatus(minted, [200], `mint a token for ${label}`);
      return { id, apiKey: asString(asRecord(minted.json).plaintext, `token of ${label}`) };
    };
    const emailOfBen = `ben-${ctx.nonce}@example.com`;
    const ana = await person("Ana", ["admin"]);
    const ben = await person("Ben", ["admin"], {
      email: emailOfBen,
      identities: [{ kind: "slack", externalId: slackIdOfBen }],
    });
    // Reads every session after an opt-in, and may answer approvals.
    const auditor = await person("Robin", ["admin", "auditor"]);
    const viewer = await person("Kim", ["viewer"]);
    const everySession = { "X-Swarm-Session-Scope": "all" };

    const workerId = await registerWorker(ctx, "approval-access");
    const session = await createAssignedTask(ctx, workerId, `Approval access ${ctx.nonce}`, {
      requestedByUserId: ana.id,
    });
    // Ben writes in the thread of Ana, and it is not shared with him.
    const turnOfBen = await createAssignedTask(ctx, workerId, `Ben asks ${ctx.nonce}`, {
      requestedByUserId: ben.id,
      parentTaskId: session,
    });
    const asked: string[] = [];
    const ask = async (label: string, body: object = {}, caller: ApiOptions = {}) => {
      const response = await ctx.api("POST", "/api/approval-requests", {
        ...caller,
        body: {
          title: `Access ${label} ${ctx.nonce}`,
          questions: [{ id: "go", type: "approval", label: "Go?" }],
          approvers: { policy: "any" },
          sourceTaskId: session,
          ...body,
        },
      });
      expectStatus(response, [201], `ask ${label}`);
      const id = asString(asRecord(asRecord(response.json).approvalRequest).id, "approval id");
      asked.push(id);
      return id;
    };
    const list = async (caller: ApiOptions, query = "") => {
      const response = await ctx.api("GET", `/api/approval-requests?limit=500${query}`, caller);
      expectStatus(response, [200], `list the requests${query}`);
      return asRecords(response.json, "approvalRequests");
    };
    const slimRow = async (caller: ApiOptions, id: string) =>
      (await list(caller, "&fields=slim")).find((row) => row.id === id);
    /** The page and both lists give the same answer. */
    const expectSees = async (caller: ApiOptions, id: string, sees: boolean, why: string) => {
      const page = await ctx.api("GET", `/api/approval-requests/${id}`, caller);
      expectStatus(page, [sees ? 200 : 403], why);
      const listed = (await list(caller)).some((row) => row.id === id);
      const slim = (await slimRow(caller, id)) !== undefined;
      expect(listed === sees && slim === sees, `${why}: in the lists ${listed}, ${slim}`);
      return asRecord(page.json);
    };
    const write = (caller: ApiOptions, id: string, action: "respond" | "cancel") =>
      ctx.api("POST", `/api/approval-requests/${id}/${action}`, {
        ...caller,
        body: action === "respond" ? ANSWER : {},
      });
    const expectNoWrite = async (caller: ApiOptions, id: string, why: string) => {
      for (const action of ["respond", "cancel"] as const) {
        const refused = await write(caller, id, action);
        expectStatus(refused, [403], `${why}: ${action}`);
        const { error } = asRecord(refused.json);
        expect(String(error).includes("Ask the owner to share it"), `${why}: ${error}`);
      }
    };
    const share = async (users: object[]) =>
      expectStatus(
        await ctx.api("PUT", `/api/sessions/${session}/shares`, {
          headers: asUser(ana.id),
          body: { everyone: "none", users },
        }),
        [200],
        "Ana changes who may read the session",
      );

    try {
      const first = await ask("first");
      // One answer does not end this request, so it is only a vote.
      const second = await ask("second", { approvers: { policy: { min: 2 } } });
      const picked = { headers: asUser(ben.id) };
      const byToken = { apiKey: ben.apiKey };
      await expectSees({ headers: asUser(ana.id) }, first, true, "the owner");
      await expectSees({ agentId: workerId }, first, true, "an agent");
      await expectSees({}, first, true, "the shared key with nobody picked");
      await expectSees(byToken, first, false, "a teammate");
      await expectSees(picked, first, false, "a teammate, picked on the shared key");
      await expectSees(
        { ...byToken, headers: everySession },
        first,
        false,
        "the all-users scope without the right to use it",
      );
      await expectNoWrite(byToken, first, "a teammate");
      await expectNoWrite(picked, first, "a teammate, picked on the shared key");
      for (const [method, path] of [
        ["GET", ""],
        ["POST", "/respond"],
        ["POST", "/cancel"],
      ] as const) {
        const unknown = await ctx.api(
          method,
          `/api/approval-requests/${crypto.randomUUID()}${path}`,
          { ...byToken, ...(method === "POST" && { body: path === "/respond" ? ANSWER : {} }) },
        );
        expectStatus(unknown, [404], `an unknown request${path}`);
      }

      // The all-users scope is for reading.
      await expectSees({ apiKey: auditor.apiKey }, first, false, "an auditor without the scope");
      const audit = { apiKey: auditor.apiKey, headers: everySession };
      const page = await expectSees(audit, first, true, "an auditor with the scope");
      expect(
        asRecord(page.approvalRequest).viewerCanRespond === false &&
          (await slimRow(audit, first))?.viewerCanRespond === false,
        `an auditor can not answer: ${JSON.stringify(page)}`,
      );
      await expectNoWrite(audit, first, "an auditor with the scope");

      // The request is about the person.
      const byEmail = { approvers: { users: [emailOfBen.toUpperCase()], policy: "any" } };
      await expectSees(byToken, await ask("by e-mail", byEmail), true, "a named person");
      const forRole = await ask("by role", { approvers: { roles: ["viewer"], policy: "any" } });
      const kim = { apiKey: viewer.apiKey };
      await expectSees(kim, first, false, "a person of a role");
      await expectSees(kim, forRole, true, "a person of a named role");
      expect(
        (await slimRow(kim, forRole))?.viewerCanRespond === false,
        "a named role without approval.respond can not answer",
      );
      const forBen = await ask("for Ben", { sourceTaskId: turnOfBen }, { agentId: workerId });
      await expectSees(byToken, forBen, true, "the person that an agent asks for");

      // A share opens the requests, also to answer. What a person answered stays open to them.
      await share([{ userId: ben.id, access: "read" }]);
      await expectSees(byToken, first, true, "a teammate with the shared session");
      expect(
        (await slimRow(byToken, first))?.viewerCanRespond === true,
        "a teammate who may read the session can answer",
      );
      const inbox = await ctx.api("GET", "/api/inbox?limit=200", byToken);
      expectStatus(inbox, [200], "read the inbox of Ben");
      const waiting = asRecords(inbox.json, "items").flatMap(({ approval }) =>
        approval ? [asRecord(approval).id] : [],
      );
      const listed = new Set((await list(byToken)).map(({ id }) => id));
      expect(
        waiting.length > 0 && waiting.every((id) => listed.has(id)),
        `the list has each approval of the inbox: ${JSON.stringify(waiting)}`,
      );
      expectStatus(await write(byToken, second, "respond"), [200], "Ben answers");
      await share([]);
      await expectSees(byToken, first, false, "a teammate after the share ended");
      await expectSees(byToken, second, true, "the person who answered");

      // A button in a chat works for the people of the channel.
      const leadId = await registerLead(ctx, "approval-access");
      const notifications = [{ channel: "slack", target: SLACK_CHANNEL }];
      const inChat = await ask("in chat", { notifications }, { agentId: leadId });
      await retireAgent(ctx, leadId);
      await expectSees(byToken, inChat, false, "a person of the channel");
      const card = await ctx.slack.waitForMessage(
        (message) => message.channel === SLACK_CHANNEL && JSON.stringify(message).includes(inChat),
        { timeoutMs: 15_000 },
      );
      await ctx.slack.clickButton({
        channel: SLACK_CHANNEL,
        ts: card.ts,
        action_id: "hitl_answer:y",
        value: inChat,
        user: slackIdOfBen,
      });
      const answered = await pollUntil(
        async () => (await slimRow({}, inChat))?.resolvedBy === ben.id,
        15_000,
      );
      expect(answered, "the click of Ben answers the request");
      await expectSees(byToken, inChat, true, "the person who answered in chat");
    } finally {
      for (const id of asked) await write({}, id, "cancel");
      for (const id of [turnOfBen, session]) await cancelQuietly(ctx, id);
      await retireAgent(ctx, workerId);
    }
  },
};
