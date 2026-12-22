import { sql } from "../db";
import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { asUser } from "./core-helpers";
import { claim, findSlackTask, finish, registerLead } from "./slack-helpers";

type ShareRow = { userId: string | null; access: string; revokedAt: string | null };

/**
 * A registered user and a Slack user with the same email, so Slack links them.
 * They resolve as internal unless `metadata` sets another audience.
 */
async function teammate(ctx: ScenarioContext, label: string, metadata?: Record<string, unknown>) {
  const email = `auto-share-${label}-${ctx.nonce}@example.test`;
  const response = await ctx.api("POST", "/api/users", {
    body: { name: `Auto share ${label} ${ctx.nonce}`, email, status: "active", metadata },
  });
  expectStatus(response, [200], `create user ${label}`);
  const userId = String(asRecord(asRecord(response.json).user).id);
  const slackId = ctx.slack.addUser({ name: `${label}-${ctx.nonce}`, email }).id;
  return { userId, slackId };
}

/** Post a mention in `general` as `slackId`, then let the lead finish the task it creates. */
async function say(
  ctx: ScenarioContext,
  leadId: string,
  slackId: string,
  text: string,
  threadTs?: string,
): Promise<{ ts: string; taskId: string }> {
  const message = await ctx.slack.postMessage({
    channel: "general",
    user: slackId,
    text: `<@${ctx.slack.bot.userId}> ${text}`,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  });
  const taskId = String((await findSlackTask(ctx, message.ts)).id);
  await claim(ctx, leadId, taskId);
  await finish(ctx, leadId, taskId, { status: "completed", output: `Done: ${text}` });
  return { ts: message.ts, taskId };
}

function shareRows(ctx: ScenarioContext, rootId: string): ShareRow[] {
  return ctx.db.query<ShareRow>(
    sql`SELECT "userId", access, "revokedAt" FROM session_shares WHERE "rootTaskId" = ${rootId} ORDER BY "createdAt"`,
  );
}

function rootOf(ctx: ScenarioContext, taskId: string): string {
  let id = taskId;
  for (;;) {
    const row = ctx.db.get<{ parentTaskId: string | null }>(
      sql`SELECT "parentTaskId" FROM agent_tasks WHERE id = ${id}`,
    );
    if (!row?.parentTaskId) return id;
    id = row.parentTaskId;
  }
}

/**
 * A session that started in a Slack thread is shared, with write access, with the
 * registered internal people who posted in that thread, including a post that steers
 * the running Lead task instead of creating one. Outside senders (registered or not),
 * people who never posted, and users whose share was revoked by hand are left out,
 * and repeat posts add no rows.
 */
export const slackSessionAutoShare: Scenario = {
  name: "slack-session-auto-share",
  order: 91,
  async run(ctx) {
    const leadId = await registerLead(ctx, "e2e-lead-auto-share");
    const owner = await teammate(ctx, "owner");
    const mate = await teammate(ctx, "mate");
    const later = await teammate(ctx, "revoked");
    const silent = await teammate(ctx, "silent");
    // Registered and linked, but the user row marks them external (a partner).
    const partner = await teammate(ctx, "partner", { audience: "external" });
    ctx.slack.invite("general", [silent.slackId]);
    // A Slack user whose email matches no registered user: an outside sender.
    const customer = ctx.slack.addUser({
      name: `customer-${ctx.nonce}`,
      email: `customer-${ctx.nonce}@outside.test`,
    }).id;

    const start = await say(ctx, leadId, owner.slackId, "plan the release");
    const rootId = rootOf(ctx, start.taskId);
    const root = ctx.db.get<{ requestedByUserId: string | null }>(
      sql`SELECT "requestedByUserId" FROM agent_tasks WHERE id = ${rootId}`,
    );
    expect(root?.requestedByUserId === owner.userId, `Root ${rootId} is not owned by the owner`);
    expect(shareRows(ctx, rootId).length === 0, "A one-person thread has no share rows");

    // Rule 1 and 2: a registered teammate who posts gets write access; the customer gets nothing.
    await say(ctx, leadId, mate.slackId, "add the migration notes", start.ts);
    await say(ctx, leadId, customer, "what about our account?", start.ts);
    await say(ctx, leadId, partner.slackId, "our side is ready", start.ts);
    await say(ctx, leadId, later.slackId, "I can review it", start.ts);
    let rows = shareRows(ctx, rootId);
    const active = (userId: string) => rows.filter((row) => row.userId === userId);
    expect(
      active(mate.userId).length === 1 && active(mate.userId)[0]?.access === "write",
      `The teammate should hold one write share, rows ${JSON.stringify(rows)}`,
    );
    expect(
      active(later.userId).length === 1,
      `The reviewer should be shared, ${JSON.stringify(rows)}`,
    );
    expect(
      active(partner.userId).length === 0,
      `A registered external sender was shared, rows ${JSON.stringify(rows)}`,
    );
    expect(
      rows.every((row) => row.userId === mate.userId || row.userId === later.userId),
      `Only the two teammates who posted are shared (no owner, customer, partner or silent member), rows ${JSON.stringify(rows)}`,
    );
    const opened = await ctx.api("GET", `/api/sessions/${rootId}`, {
      headers: asUser(mate.userId),
    });
    expectStatus(opened, [200], "the teammate opens the auto-shared session");
    expect(asRecord(opened.json).access === "write", "The teammate can follow up");

    // Rule 3: the share writes no read state for the new viewer.
    const readRows = ctx.db.query<{ userId: string }>(
      sql`SELECT "userId" FROM inbox_item_state WHERE "itemId" = ${rootId} AND "userId" = ${mate.userId}`,
    );
    expect(readRows.length === 0, "The auto-share wrote inbox state for the teammate");

    // Rule 4: the owner revokes the reviewer; the reviewer posting again is not re-added.
    expectStatus(
      await ctx.api("PUT", `/api/sessions/${rootId}/shares`, {
        headers: asUser(owner.userId),
        body: { everyone: "none", users: [{ userId: mate.userId, access: "write" }] },
      }),
      [200],
      "the owner revokes the reviewer",
    );
    await say(ctx, leadId, later.slackId, "one more thing", start.ts);
    // Rule 5: the teammate posting again adds no row.
    await say(ctx, leadId, mate.slackId, "and the changelog", start.ts);
    rows = shareRows(ctx, rootId);
    expect(
      active(later.userId).length === 1 && active(later.userId)[0]?.revokedAt !== null,
      `The revoked reviewer was re-added, rows ${JSON.stringify(rows)}`,
    );
    expect(
      active(mate.userId).length === 1,
      `Repeat posts duplicated rows ${JSON.stringify(rows)}`,
    );

    // An ownerless session (started by an outside sender) is already open to all: no rows.
    const outside = await say(ctx, leadId, customer, "hello from outside");
    await say(ctx, leadId, mate.slackId, "hi there", outside.ts);
    const outsideRoot = rootOf(ctx, outside.taskId);
    expect(shareRows(ctx, outsideRoot).length === 0, "An ownerless session got share rows");

    // A post while the Lead works steers its task and creates none: still shared.
    // The base SUT turns thread steering off, so this leg restarts with it on, and
    // with a short thread buffer for the plain (non-mention) replies below.
    await ctx.restartSut({
      env: { SLACK_THREAD_STEERING: "lead", ADDITIVE_SLACK_BUFFER_MS: "1500" },
    });
    try {
      const steerer = await teammate(ctx, "steerer");
      const buffered = await teammate(ctx, "buffered");
      const live = await ctx.slack.postMessage({
        channel: "general",
        user: owner.slackId,
        text: `<@${ctx.slack.bot.userId}> run the long job`,
      });
      const liveId = String((await findSlackTask(ctx, live.ts)).id);
      await claim(ctx, leadId, liveId);
      const liveRoot = rootOf(ctx, liveId);
      const steer = await ctx.slack.postMessage({
        channel: "general",
        user: steerer.slackId,
        text: `<@${ctx.slack.bot.userId}> also check the docs`,
        thread_ts: live.ts,
      });
      const steered = await pollUntil(
        () =>
          ctx.db.query<{ id: string }>(
            sql`SELECT id FROM task_steering_messages WHERE task_id = ${liveId}`,
          ).length > 0,
        15_000,
      );
      expect(steered, `The teammate's post did not steer the running task ${liveId}`);
      const shared = await pollUntil(
        () => shareRows(ctx, liveRoot).some((row) => row.userId === steerer.userId),
        15_000,
      );
      rows = shareRows(ctx, liveRoot);
      expect(
        shared && rows.length === 1 && rows[0]?.access === "write" && rows[0]?.revokedAt === null,
        `The steering teammate should hold one write share, rows ${JSON.stringify(rows)}`,
      );
      const spawned = ctx.db.query<{ id: string }>(
        sql`SELECT id FROM agent_tasks WHERE "slackTriggerMessageTs" = ${steer.ts}`,
      );
      expect(spawned.length === 0, `The steering post created a task ${JSON.stringify(spawned)}`);

      // Plain replies go through the thread buffer. The partner (registered, external)
      // sends first, so the teammate steers through the buffer's remaining-sender flush.
      for (const [slackId, text] of [
        [partner.slackId, "partner note"],
        [buffered.slackId, "teammate note"],
      ] as const) {
        await ctx.slack.postMessage({
          channel: "general",
          user: slackId,
          text,
          thread_ts: live.ts,
        });
      }
      const bufferSteered = await pollUntil(
        () =>
          ctx.db.query<{ id: string }>(
            sql`SELECT id FROM task_steering_messages WHERE task_id = ${liveId}`,
          ).length >= 3,
        20_000,
      );
      expect(bufferSteered, `The buffered replies did not steer the running task ${liveId}`);
      // SLACK_THREAD_STEERING_MODE is unset here: mention and buffered replies both interrupt.
      const modes = ctx.db.query<{ mode: string }>(
        sql`SELECT mode FROM task_steering_messages WHERE task_id = ${liveId}`,
      );
      expect(
        modes.every((row) => row.mode === "steer"),
        `Slack replies should ask to interrupt by default, rows ${JSON.stringify(modes)}`,
      );
      const bufferShared = await pollUntil(
        () => shareRows(ctx, liveRoot).some((row) => row.userId === buffered.userId),
        15_000,
      );
      rows = shareRows(ctx, liveRoot);
      expect(
        bufferShared &&
          rows.length === 2 &&
          rows.every((row) => row.userId === steerer.userId || row.userId === buffered.userId),
        `A buffered steer should share the teammate and never the partner, rows ${JSON.stringify(rows)}`,
      );
      await finish(ctx, leadId, liveId, { status: "completed", output: "Done: long job" });
      // The steers nobody delivered are now tasks in the lead's queue. Cancel them: a later
      // scenario that reuses this lead would be served these first.
      const promoted = ctx.db.query<{ id: string }>(
        sql`SELECT promoted_task_id AS id FROM task_steering_messages
             WHERE task_id = ${liveId} AND promoted_task_id IS NOT NULL`,
      );
      expect(promoted.length === 3, `Expected 3 promoted steers, got ${promoted.length}`);
      for (const { id } of promoted) {
        expectStatus(
          await ctx.api("POST", `/api/tasks/${id}/cancel`, { body: { reason: "e2e cleanup" } }),
          [200],
          `cancel promoted steer ${id}`,
        );
      }
    } finally {
      await ctx.restartSut();
    }
  },
};
