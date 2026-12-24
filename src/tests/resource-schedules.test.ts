/**
 * The schedule pre-checks and operations (src/be/resources/schedules.ts).
 *
 * The authorization table runs on SQLite: each case x each principal kind, with
 * RESTRICT_WORKER_WRITES on and off, through the pre-check and the operation.
 * The transactional cases (write, rollback, race to 404, one audit row per
 * decision) run on SQLite, and on Postgres under STORAGE_TX_REPLAY when
 * STORAGE_TEST_POSTGRES_URL names a maintenance database (for example
 * postgres://postgres@127.0.0.1:5432/postgres), as in `bun run test:storage:postgres`.
 * Replay runs each transaction callback twice, so an audit written inside the
 * transaction would show up twice. (The SQLite client is a process singleton,
 * so a test file cannot turn replay on for it.)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTaskById,
  type UpdateScheduledTaskData,
} from "../be/db";
import { modelGroupRefError } from "../be/db/model-profiles";
import {
  ResourceConflictError,
  ResourceForbiddenError,
  ResourceNotFoundError,
} from "../be/resources/errors";
import {
  assertCanCreateSchedule,
  assertCanUpdateSchedule,
  createSchedule,
  deleteSchedule,
  updateSchedule,
} from "../be/resources/schedules";
import { clearAuditSink, type PermissionVerb, type RbacPrincipal } from "../rbac";
import { dispatchManualSchedule } from "../scheduler/scheduler";
import type { ScheduledTask } from "../types";
import {
  type Agents,
  ALL_OK,
  audited,
  createAgents,
  type Expected,
  type Outcome,
  outcome,
  postgres,
  principalsFor,
  recordAudits,
  saveEnv,
  sqlite,
  WHO,
  type Who,
  writersOnly,
} from "./resource-test-helpers";

/** RESTRICT_WORKER_WRITES on, an ordinary schedule: schedule.write.any. */
const WRITERS = writersOnly("schedule.write.any");
const OTHER_REFUSED = (verb: PermissionVerb): Expected => ({ ...ALL_OK, other: verb });

/** A recurring schedule that `owner` created. */
const recurring = (owner: string) =>
  createScheduledTask({
    name: `recurring-${crypto.randomUUID()}`,
    intervalMs: 3_600_000,
    taskTemplate: "check",
    createdByAgentId: owner,
  });

/** A deferral of `owner`, as defer-task books it. */
const deferral = (owner: string) =>
  createScheduledTask({
    name: `deferred-${crypto.randomUUID()}`,
    taskTemplate: "Resume task",
    targetType: "agent-task",
    scheduleType: "one_time",
    taskType: "deferred",
    nextRunAt: new Date(Date.now() + 600_000).toISOString(),
    targetAgentId: owner,
    createdByAgentId: owner,
  });

const newSchedule = () => ({
  name: `created-${crypto.randomUUID()}`,
  intervalMs: 60_000,
  taskTemplate: "t",
});

describe("schedule write authorization", () => {
  const engine = sqlite();
  const restore = saveEnv("RESTRICT_WORKER_WRITES");
  let agents: Agents;
  let principals: Record<Who, RbacPrincipal>;

  beforeAll(async () => {
    await engine.open();
    agents = await createAgents();
    principals = principalsFor(agents);
  });

  afterAll(async () => {
    await engine.close();
    restore();
  });

  type Case = {
    name: string;
    off: Expected;
    on: Expected;
    /** The outcomes of the pre-check (when the write has one) and of the operation. */
    run: (principal: RbacPrincipal) => Promise<Outcome[]>;
  };
  const update =
    (row: (owner: string) => Promise<ScheduledTask>, changes: UpdateScheduledTaskData) =>
    async (principal: RbacPrincipal) => {
      const existing = await row(agents.owner);
      return [
        await outcome(() => assertCanUpdateSchedule(principal, existing, changes, "mcp")),
        await outcome(() => updateSchedule(principal, existing.id, changes, { source: "mcp" })),
      ];
    };
  const remove =
    (row: (owner: string) => Promise<ScheduledTask>) => async (principal: RbacPrincipal) => {
      const existing = await row(agents.owner);
      return [await outcome(() => deleteSchedule(principal, existing.id, { source: "http" }))];
    };

  const CASES: Case[] = [
    {
      name: "create",
      off: ALL_OK,
      on: WRITERS,
      run: async (principal) => [
        await outcome(() => assertCanCreateSchedule(principal, "http")),
        await outcome(() => createSchedule(principal, newSchedule(), { source: "http" })),
      ],
    },
    {
      name: "update an ordinary field",
      off: ALL_OK,
      on: WRITERS,
      run: update(recurring, { description: "edited" }),
    },
    // A schedule fires as its creator: only the creator or a lead changes what it runs.
    {
      name: "update the target",
      off: OTHER_REFUSED("schedule.target.update.any"),
      on: WRITERS,
      run: update(recurring, { taskTemplate: "other work" }),
    },
    // A restated target is no change.
    {
      name: "restate the target",
      off: ALL_OK,
      on: WRITERS,
      run: update(recurring, { taskTemplate: "check" }),
    },
    // The owner keeps its own deferral, assigned to itself.
    {
      name: "update a deferral",
      off: OTHER_REFUSED("schedule.deferral.update.any"),
      on: { ...WRITERS, owner: "ok" },
      run: update(deferral, { description: "later" }),
    },
    {
      name: "move a deferral to another agent",
      off: OTHER_REFUSED("schedule.deferral.update.any"),
      on: WRITERS,
      run: update(deferral, { targetAgentId: null }),
    },
    {
      name: "turn a deferral into an ordinary task",
      off: OTHER_REFUSED("schedule.deferral.update.any"),
      on: WRITERS,
      run: update(deferral, { taskType: "work" }),
    },
    { name: "delete", off: ALL_OK, on: WRITERS, run: remove(recurring) },
    // A delete changes no assignee, so another worker is judged as a deferral writer.
    {
      name: "delete a deferral",
      off: ALL_OK,
      on: { ...WRITERS, owner: "ok", other: "schedule.deferral.update.any" },
      run: remove(deferral),
    },
  ];

  for (const restricted of [false, true]) {
    for (const { name, off, on, run } of CASES) {
      for (const who of WHO) {
        const expected = restricted ? on[who] : off[who];
        test(`RESTRICT_WORKER_WRITES=${restricted} ${name}: ${who} -> ${expected}`, async () => {
          process.env.RESTRICT_WORKER_WRITES = String(restricted);
          for (const result of await run(principals[who])) expect(result).toBe(expected);
        });
      }
    }
  }
});

for (const engine of [sqlite(), postgres()]) {
  describe.skipIf(engine.skip)(`schedule operations on ${engine.name}`, () => {
    const restore = saveEnv("RESTRICT_WORKER_WRITES");
    let agents: Agents;
    let principals: Record<Who, RbacPrincipal>;

    beforeAll(async () => {
      process.env.RESTRICT_WORKER_WRITES = "false";
      await engine.open();
      agents = await createAgents();
      principals = principalsFor(agents);
      recordAudits();
    }, 60_000);

    afterAll(async () => {
      clearAuditSink();
      await engine.close();
      restore();
    });

    test("update writes the changes, returns the new row and audits the allow once", async () => {
      const row = await deferral(agents.owner);
      let updated: ScheduledTask | undefined;
      const { rows } = await audited(async () => {
        updated = await updateSchedule(
          principals.owner,
          row.id,
          { description: "later" },
          {
            source: "http",
          },
        );
      });
      expect(updated?.description).toBe("later");
      expect((await getScheduledTaskById(row.id))?.description).toBe("later");
      expect(rows).toEqual([{ verb: "schedule.deferral.update.any", allow: true }]);
    });

    test("create and delete write and return their rows", async () => {
      const created = await createSchedule(principals.operator, newSchedule(), { source: "mcp" });
      expect(await getScheduledTaskById(created.id)).not.toBeNull();
      const deleted = await deleteSchedule(principals.operator, created.id, { source: "mcp" });
      expect(deleted.id).toBe(created.id);
      expect(await getScheduledTaskById(created.id)).toBeNull();
    });

    test("a refusal in the transaction writes nothing and audits the deny once", async () => {
      const row = await deferral(agents.owner);
      let error: unknown;
      const { rows } = await audited(async () => {
        await updateSchedule(
          principals.other,
          row.id,
          { description: "foreign" },
          {
            source: "mcp",
          },
        ).catch((caught) => {
          error = caught;
        });
      });
      expect(error).toBeInstanceOf(ResourceForbiddenError);
      expect((await getScheduledTaskById(row.id))?.description).toBe(row.description);
      expect(rows).toEqual([{ verb: "schedule.deferral.update.any", allow: false }]);
    });

    test("a pre-check refusal audits the deny once", async () => {
      const row = await deferral(agents.owner);
      const { rows } = await audited(async () =>
        assertCanUpdateSchedule(principals.other, row, { description: "foreign" }, "http"),
      );
      expect(rows).toEqual([{ verb: "schedule.deferral.update.any", allow: false }]);
    });

    test("a failed write rolls back and audits nothing", async () => {
      const row = await deferral(agents.owner);
      let error: unknown;
      const { rows } = await audited(async () => {
        await updateSchedule(
          principals.owner,
          row.id,
          { description: "lost", modelGroup: `missing-${crypto.randomUUID()}` },
          { source: "http" },
        ).catch((caught) => {
          error = caught;
        });
      });
      expect(modelGroupRefError(error)).toBe(true);
      expect((await getScheduledTaskById(row.id))?.description).toBe(row.description);
      expect(rows).toEqual([]);
    });

    test("a stale edit cannot rearm a one-time schedule after dispatch", async () => {
      const row = await createScheduledTask({
        name: crypto.randomUUID(),
        scheduleType: "one_time",
        taskTemplate: "Run once",
        nextRunAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const edit = { enabled: true, nextRunAt: new Date(Date.now() + 120_000).toISOString() };
      assertCanUpdateSchedule(principals.operator, row, edit, "http");

      // Run now commits between the caller's read and its write transaction.
      expect((await dispatchManualSchedule(row))?.task?.id).toBeDefined();
      const spent = await getScheduledTaskById(row.id);
      expect(spent?.enabled).toBe(false);
      expect(spent?.lastRunAt).toBeDefined();
      for (const source of ["http", "mcp"] as const) {
        await expect(
          updateSchedule(principals.operator, row.id, edit, { source }),
        ).rejects.toBeInstanceOf(ResourceConflictError);
        expect(await getScheduledTaskById(row.id)).toEqual(spent);
      }
    });

    test("an enable prepared before a concurrent pause restores the recurring deadline", async () => {
      const owner = principals.owner;
      const row = await createScheduledTask({
        ...newSchedule(),
        createdByAgentId: agents.owner,
        nextRunAt: new Date(Date.now() + 10_000).toISOString(),
      });
      // The caller saw an enabled schedule, so it prepared no replacement deadline.
      const enable = { enabled: true };
      assertCanUpdateSchedule(owner, row, enable, "http");
      const unchanged = await updateSchedule(owner, row.id, enable, { source: "http" });
      expect(unchanged.nextRunAt).toBe(row.nextRunAt);
      await updateSchedule(owner, row.id, { enabled: false, nextRunAt: null }, { source: "mcp" });

      const before = Date.now();
      await updateSchedule(owner, row.id, enable, { source: "http" });
      const saved = await getScheduledTaskById(row.id);
      expect(saved?.enabled).toBe(true);
      expect(saved?.nextRunAt).toBeDefined();
      const deadline = Date.parse(saved?.nextRunAt ?? "");
      expect(deadline).toBeGreaterThanOrEqual(before + 60_000);
      expect(deadline).toBeLessThanOrEqual(Date.now() + 60_000);
    });

    test("a row deleted after the pre-check is not found and audits nothing", async () => {
      const row = await recurring(agents.owner);
      assertCanUpdateSchedule(principals.owner, row, { taskTemplate: "own work" }, "http");
      await deleteScheduledTask(row.id);
      let error: unknown;
      const { rows } = await audited(async () => {
        await updateSchedule(
          principals.owner,
          row.id,
          { taskTemplate: "own work" },
          {
            source: "http",
          },
        ).catch((caught) => {
          error = caught;
        });
      });
      expect(error).toBeInstanceOf(ResourceNotFoundError);
      expect(rows).toEqual([]);
      await expect(
        deleteSchedule(principals.owner, row.id, { source: "http" }),
      ).rejects.toBeInstanceOf(ResourceNotFoundError);
    });
  });
}
