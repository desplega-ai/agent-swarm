import { sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  asUser,
  cancelQuietly,
  createAssignedTask,
  createUser,
  registerWorker,
} from "./core-helpers";

const GHOST_USER = "f".repeat(32);

/**
 * A message can name people: `shareWithUserIds` on a create or a steer gives
 * them edit access to the session, in the transaction that accepts the message.
 */
export const sessionMentionShare: Scenario = {
  name: "session-mention-share",
  order: 244,
  async run(ctx) {
    const workerId = await registerWorker(ctx, "mention-share", { maxTasks: 3 });
    const owner = await createUser(ctx, "mention-owner");
    const ana = await createUser(ctx, "mention-ana");
    const sam = await createUser(ctx, "mention-sam");
    const text = (label: string) => `Mention share ${label} ${ctx.nonce}`;
    const tasks: string[] = [];

    // What the dashboard sends: the signed-in person as header and as requester.
    const as = (userId: string) => ({
      headers: asUser(userId),
      body: { requestedByUserId: userId },
    });
    const send = async (
      label: string,
      body: object,
      sender: { headers: Record<string, string>; body?: object },
    ) => {
      const response = await ctx.api("POST", "/api/tasks", {
        headers: sender.headers,
        body: {
          task: text(label),
          agentId: workerId,
          routingReason: "human_pinned",
          ...sender.body,
          ...body,
        },
      });
      if (response.status === 201) tasks.push(asString(asRecord(response.json).id, "task id"));
      return response;
    };
    const sent = (label: string) =>
      ctx.db.query(sql`SELECT id FROM agent_tasks WHERE task = ${text(label)}`).length;
    const shares = (rootId: string) =>
      ctx.db
        .query<{ userId: string; access: string; actor: string | null }>(
          sql`SELECT "userId", access, created_by AS actor FROM session_shares
              WHERE "rootTaskId" = ${rootId} AND "revokedAt" IS NULL`,
        )
        .map((row) => `${row.userId}:${row.access}:${row.actor}`)
        .sort();
    const history = (rootId: string) =>
      ctx.db.query(sql`SELECT id FROM session_shares WHERE "rootTaskId" = ${rootId}`).length;
    const setShares = async (rootId: string, everyone: string, users: object[]) =>
      expectStatus(
        await ctx.api("PUT", `/api/sessions/${rootId}/shares`, {
          headers: asUser(owner),
          body: { everyone, users },
        }),
        [200],
        "owner sets the shares",
      );
    const expectShares = (rootId: string, expected: string[], why: string) => {
      const actual = JSON.stringify(shares(rootId));
      expect(actual === JSON.stringify([...expected].sort()), `${why}: ${actual}`);
    };
    const anaWrites = `${ana}:write:${owner}`;

    // The first message of a new session: the session and the share exist together.
    const once = {
      ...as(owner),
      headers: { ...asUser(owner), "Idempotency-Key": `mention-share-${ctx.nonce}` },
    };
    let response = await send("first", { shareWithUserIds: [ana, ana, owner] }, once);
    expectStatus(response, [201], "owner starts a session and names Ana");
    const rootId = asString(asRecord(response.json).id, "root id");
    expectShares(rootId, [anaWrites], "the first message shares with Ana once, not with its owner");
    response = await ctx.api("GET", `/api/sessions/${rootId}`, { headers: asUser(ana) });
    expectStatus(response, [200], "Ana opens the session");
    expect(asRecord(response.json).access === "write", "Ana should be able to edit");
    await send("first", { shareWithUserIds: [ana, ana, owner] }, once);
    expect(history(rootId) === 1, "A replayed create wrote a second share");

    // A follow-up: access goes up, never down, and a revoked person comes back.
    const followUp = (label: string, ids: string[], sender = owner) =>
      send(label, { parentTaskId: rootId, shareWithUserIds: ids }, as(sender));
    await setShares(rootId, "none", [{ userId: ana, access: "read" }]);
    expectStatus(await followUp("raise", [ana]), [201], "owner names a reader");
    expectShares(rootId, [anaWrites], "a reader gets edit access");
    const rows = history(rootId);
    expectStatus(await followUp("again", [ana]), [201], "owner names an editor");
    expect(history(rootId) === rows, "Naming an editor again changed the shares");
    await setShares(rootId, "none", []);
    expectStatus(await followUp("return", [ana]), [201], "owner names a removed person");
    expectShares(rootId, [anaWrites], "a removed person comes back");
    await setShares(rootId, "write", []);
    expectStatus(await followUp("open", [ana]), [201], "owner names someone on an open session");
    expect(
      !shares(rootId).some((row) => row.startsWith(ana)),
      "everyone=write already covers Ana, so no row is due",
    );
    await setShares(rootId, "none", [{ userId: ana, access: "write" }]);

    // Refused sends leave neither a message nor a share.
    expectStatus(await followUp("by an editor", [sam], ana), [403], "an editor cannot share");
    expectStatus(await followUp("unknown", [sam, GHOST_USER]), [400], "an unknown user");
    expectStatus(
      await send("new unknown", { shareWithUserIds: [GHOST_USER] }, as(owner)),
      [400],
      "an unknown user on a new session",
    );
    expectStatus(
      await send(
        "by an agent",
        { shareWithUserIds: [sam] },
        { headers: { "X-Agent-ID": workerId } },
      ),
      [403],
      "an agent cannot share",
    );
    for (const label of ["by an editor", "unknown", "new unknown", "by an agent"]) {
      expect(sent(label) === 0, `The refused message "${label}" was sent`);
    }
    expectShares(rootId, [anaWrites], "a refused send shares nothing");

    // Ids come from the field only: a link in the text shares nothing.
    response = await ctx.api("POST", "/api/tasks", {
      headers: asUser(owner),
      body: {
        task: `${text("link")} [@Sam](/people/${sam})`,
        agentId: workerId,
        routingReason: "human_pinned",
        parentTaskId: rootId,
      },
    });
    expectStatus(response, [201], "a message with a person link");
    tasks.push(asString(asRecord(response.json).id, "task id"));
    expectShares(rootId, [anaWrites], "a person link shares nothing");

    // Steering a running task is a message too.
    const steer = (ids: string[], sender: string) =>
      ctx.api("POST", `/api/tasks/${rootId}/steer`, {
        headers: asUser(sender),
        body: { message: `Steer for ${ids.join()} ${ctx.nonce}`, shareWithUserIds: ids },
      });
    const steers = () =>
      ctx.db.query(sql`SELECT id FROM task_steering_messages WHERE task_id = ${rootId}`).length;
    const before = steers();
    expectStatus(await steer([sam], ana), [403], "an editor cannot share by steering");
    expectStatus(await steer([GHOST_USER], owner), [400], "steering with an unknown user");
    expect(steers() === before, "A refused steer was stored");
    expectStatus(await steer([sam], owner), [200], "owner steers and names Sam");
    expectShares(rootId, [anaWrites, `${sam}:write:${owner}`], "steering shares with Sam");

    // An ownerless session is open to everyone already.
    const ownerless = await createAssignedTask(ctx, workerId, text("ownerless"));
    tasks.push(ownerless);
    response = await send(
      "ownerless reply",
      { parentTaskId: ownerless, shareWithUserIds: [ana] },
      as(sam),
    );
    expectStatus(response, [201], "naming someone on an ownerless session");
    expect(history(ownerless) === 0, "An ownerless session got a share row");

    await roleWithoutShare(ctx, sam);
    for (const id of new Set(tasks.reverse())) await cancelQuietly(ctx, id);
    const steered = ctx.db.query<{ id: string }>(
      sql`SELECT id FROM agent_tasks WHERE "parentTaskId" = ${rootId}`,
    );
    for (const row of steered) await cancelQuietly(ctx, row.id);
  },
};

/** `task.create.own` admits the route, so the role's own `session.share` decides here. */
async function roleWithoutShare(ctx: ScenarioContext, named: string) {
  const sender = await createUser(ctx, "mention-no-share");
  const role = `mention-no-share-${ctx.nonce}`;
  const created = await ctx.api("POST", "/api/rbac/roles", { body: { name: role, areas: {} } });
  expectStatus(created, [201], "create a role that cannot share");
  expectStatus(
    await ctx.api("PUT", `/api/users/${sender}/roles`, {
      body: { roles: [role, "obs-lite-integration"] },
    }),
    [200],
    "assign the role, with task.create.own from an extra one",
  );
  const minted = await ctx.api("POST", `/api/users/${sender}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], "mint a user token");
  const task = `Mention share without the role ${ctx.nonce}`;
  const response = await ctx.api("POST", "/api/tasks", {
    apiKey: asString(asRecord(minted.json).plaintext, "user token"),
    body: { task, shareWithUserIds: [named] },
  });
  expectStatus(response, [403], "a role without session.share cannot share");
  expect(
    asString(asRecord(response.json).error, "error").includes("role"),
    `Unexpected refusal ${response.text}`,
  );
  expect(
    ctx.db.query(sql`SELECT id FROM agent_tasks WHERE task = ${task}`).length === 0,
    "The refused message was sent",
  );
}
