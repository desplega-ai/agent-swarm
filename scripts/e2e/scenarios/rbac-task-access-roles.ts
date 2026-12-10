import { asRecord, asRecords, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  asUser,
  cancelQuietly,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
  withMcp,
} from "./core-helpers";
import { createUser } from "./platform-helpers";

const GHOST = "00000000-0000-4000-8000-00000000dead";

/** Hand-poll as `agentId` until it is dispatched `taskId`, and return that trigger. */
async function claimTrigger(
  ctx: ScenarioContext,
  agentId: string,
  taskId: string,
): Promise<Record<string, unknown>> {
  let claimed: Record<string, unknown> | undefined;
  await pollUntil(async () => {
    const response = await ctx.api("GET", "/api/poll", { agentId });
    expectStatus(response, [200], `poll as ${agentId}`);
    const trigger = asRecord(asRecord(response.json).trigger ?? {});
    if (trigger.taskId !== taskId) return false;
    claimed = trigger;
    return true;
  }, 15_000);
  expect(claimed !== undefined, `Agent ${agentId} was never dispatched task ${taskId}`);
  return claimed;
}

/**
 * The task prompt data carries each person's RBAC roles: the requester of any
 * task, and every person of a shared session with what they all may do. The
 * lead reads the same people with `user-roles` `action: "task"`.
 */
export const rbacTaskAccessRoles: Scenario = {
  name: "rbac-task-access-roles",
  order: 607.6,
  async run(ctx) {
    // On an empty database the first person is the only admin. Create a keeper first,
    // so the people below can take any role.
    await createUser(ctx, "Access Keeper", { email: `access-keeper-${ctx.nonce}@example.com` });
    const person = async (label: string, role: string) => {
      const user = await createUser(ctx, label, {
        email: `access-${role}-${ctx.nonce}@example.com`,
      });
      expectStatus(
        await ctx.api("PUT", `/api/users/${user.id}/roles`, { body: { roles: [role] } }),
        [200],
        `give ${label} the ${role} role`,
      );
      return user;
    };
    const owner = await person("Access Owner", "admin");
    const writer = await person("Access Writer", "requester");
    const reader = await person("Access Reader", "viewer");

    const worker = await registerWorker(ctx, "access-roles");
    const lead = await registerLead(ctx, "access-roles");
    const tasks: string[] = [];
    try {
      // One person: the requester projection lists their roles, and no participants block.
      const solo = await createAssignedTask(ctx, worker, `Access solo ${ctx.nonce}`, {
        requestedByUserId: reader.id,
      });
      tasks.push(solo);
      let trigger = await claimTrigger(ctx, worker, solo);
      expect(
        Bun.deepEquals(asRecord(trigger.requestedBy).accessRoles, ["viewer"]),
        `the requester lists their roles, got ${JSON.stringify(trigger.requestedBy)}`,
      );
      expect(trigger.threadParticipants === undefined, "one person gets no participants block");
      await cancelQuietly(ctx, solo);

      // A shared session: owner, one write share, one read share.
      const root = await createAssignedTask(ctx, worker, `Access shared ${ctx.nonce}`, {
        requestedByUserId: owner.id,
      });
      tasks.push(root);
      const sharesPath = `/api/sessions/${root}/shares`;
      expectStatus(
        await ctx.api("PUT", sharesPath, {
          headers: asUser(owner.id),
          body: {
            everyone: "none",
            users: [
              { userId: reader.id, access: "read" },
              { userId: writer.id, access: "write" },
            ],
          },
        }),
        [200],
        "share the session",
      );
      trigger = await claimTrigger(ctx, worker, root);
      expect(
        Bun.deepEquals(asRecord(trigger.requestedBy).accessRoles, ["admin"]),
        "the session owner lists the admin role",
      );
      let thread = asRecord(trigger.threadParticipants);
      expect(
        thread.source === "session" && thread.total === 3 && thread.more === 0,
        `the shared session lists three people, got ${JSON.stringify(thread)}`,
      );
      expect(
        Bun.deepEquals(
          asRecords(thread, "people").map((entry) => [
            entry.label,
            entry.newest === true,
            entry.access,
            entry.roles,
          ]),
          [
            [owner.name, true, "owner", ["admin"]],
            [writer.name, false, "write", ["requester"]],
            [reader.name, false, "read", ["viewer"]],
          ],
        ),
        `people are the sender, then write, then read, got ${JSON.stringify(thread.people)}`,
      );
      // The viewer's access is inside the requester's and the admin's.
      expect(
        thread.commonAccess === `same as ${reader.name} (viewer)` && thread.everyone === undefined,
        `common access is the viewer's, got ${String(thread.commonAccess)}`,
      );

      await withMcp(ctx, lead, async (conn) => {
        const outcome = await expectToolOk(conn, "user-roles", { action: "task", taskId: root });
        expect(outcome.data.taskId === root, "the task action echoes the task id");
        const people = asRecords(outcome.data, "people");
        expect(
          Bun.deepEquals(
            people.map((entry) => [entry.id, entry.relation, entry.roles, entry.grantsAll]),
            [
              [owner.id, "requester", ["admin"], true],
              [writer.id, "can write", ["requester"], false],
              [reader.id, "can read", ["viewer"], false],
            ],
          ),
          `the tool lists the same people, got ${JSON.stringify(people)}`,
        );
        const level = (areas: unknown, id: string) =>
          asRecords({ areas }, "areas").find((area) => area.id === id)?.level;
        expect(
          level(people[0]?.areas, "configuration") === "manage" &&
            level(people[2]?.areas, "configuration") === "none",
          "each person carries a level per permission area",
        );
        const common = asRecord(outcome.data.common);
        expect(
          common.kind === "lowest" &&
            common.summary === `same as ${reader.name} (viewer)` &&
            level(common.areas, "configuration") === "none",
          `common access is the lowest level per area, got ${JSON.stringify(common)}`,
        );
        const lookup = await expectToolOk(conn, "user-roles", { action: "user", userId: owner.id });
        expect(
          level(asRecord(lookup.data.user).areas, "apps") !== undefined,
          "the user action also lists the area levels",
        );
        await expectToolError(conn, "user-roles", { action: "task", taskId: GHOST }, "not found");
        // An MCP session with no task has no default.
        await expectToolError(conn, "user-roles", { action: "task" }, "taskId is required");
      });
      await withMcp(ctx, worker, async (conn) => {
        await expectToolError(
          conn,
          "user-roles",
          { action: "task", taskId: root },
          "Only the lead agent",
        );
      });
      await cancelQuietly(ctx, root);

      // Open to every user: the write share sends a follow-up, and the common access is unknown.
      expectStatus(
        await ctx.api("PUT", sharesPath, {
          headers: asUser(owner.id),
          body: { everyone: "read", users: [{ userId: writer.id, access: "write" }] },
        }),
        [200],
        "open the session to every user",
      );
      const followUp = await createAssignedTask(ctx, worker, `Access follow-up ${ctx.nonce}`, {
        parentTaskId: root,
        requestedByUserId: writer.id,
      });
      tasks.push(followUp);
      trigger = await claimTrigger(ctx, worker, followUp);
      thread = asRecord(trigger.threadParticipants);
      expect(
        Bun.deepEquals(
          asRecords(thread, "people").map((entry) => [
            entry.label,
            entry.newest === true,
            entry.access,
          ]),
          [
            [writer.name, true, "write"],
            [owner.name, false, "owner"],
          ],
        ),
        `the sender of the follow-up comes first, got ${JSON.stringify(thread.people)}`,
      );
      expect(
        thread.everyone === "read" &&
          thread.commonAccess === "unknown, not every person is listed here",
        `an open session has unknown common access, got ${JSON.stringify(thread)}`,
      );
    } finally {
      for (const task of tasks) await cancelQuietly(ctx, task);
      await retireAgent(ctx, worker);
      await retireAgent(ctx, lead);
    }
  },
};
