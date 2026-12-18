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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTaskById,
  initDb,
  type UpdateScheduledTaskData,
} from "../be/db";
import { modelGroupRefError } from "../be/db/model-profiles";
import { closeDatabase, startPostgres } from "../be/db/runtime";
import { ResourceForbiddenError, ResourceNotFoundError } from "../be/resources/errors";
import {
  assertCanCreateSchedule,
  assertCanUpdateSchedule,
  createSchedule,
  deleteSchedule,
  updateSchedule,
} from "../be/resources/schedules";
import { clearAuditSink, type PermissionVerb, type RbacPrincipal, setAuditSink } from "../rbac";
import type { ScheduledTask } from "../types";

const WHO = ["lead", "owner", "other", "userGranted", "userNoGrant", "operator", "guest"] as const;
type Who = (typeof WHO)[number];
type Outcome = "ok" | PermissionVerb;
type Expected = Record<Who, Outcome>;

const ALL_OK: Expected = {
  lead: "ok",
  owner: "ok",
  other: "ok",
  userGranted: "ok",
  userNoGrant: "ok",
  operator: "ok",
  guest: "ok",
};
/** RESTRICT_WORKER_WRITES on, an ordinary schedule: schedule.write.any. */
const WRITERS: Expected = {
  lead: "ok",
  owner: "schedule.write.any",
  other: "schedule.write.any",
  userGranted: "ok",
  userNoGrant: "schedule.write.any",
  operator: "ok",
  guest: "schedule.write.any",
};
const OTHER_REFUSED = (verb: PermissionVerb): Expected => ({ ...ALL_OK, other: verb });

/** Fill in from the agents each suite creates: owner and other are workers. */
type Agents = { lead: string; owner: string; other: string };

function principalsFor(agents: Agents): Record<Who, RbacPrincipal> {
  return {
    lead: { kind: "agent", agentId: agents.lead, isLead: true },
    owner: { kind: "agent", agentId: agents.owner, isLead: false },
    other: { kind: "agent", agentId: agents.other, isLead: false },
    userGranted: { kind: "user", userId: "granted", grant: { grantsAll: true, verbs: new Set() } },
    userNoGrant: { kind: "user", userId: "plain", grant: { grantsAll: false, verbs: new Set() } },
    operator: { kind: "operator" },
    guest: { kind: "guest" },
  };
}

async function createAgents(): Promise<Agents> {
  const make = async (name: string, isLead: boolean) =>
    (await createAgent({ name: `${name}-${crypto.randomUUID()}`, isLead, status: "idle" })).id;
  return {
    lead: await make("lead", true),
    owner: await make("owner", false),
    other: await make("other", false),
  };
}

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

async function outcome(run: () => unknown): Promise<Outcome> {
  try {
    await run();
    return "ok";
  } catch (error) {
    if (error instanceof ResourceForbiddenError) return error.verb;
    throw error;
  }
}

/** Restore an environment variable to its value from before the suite. */
function saveEnv(...keys: string[]) {
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

describe("schedule write authorization", () => {
  const restore = saveEnv("DATABASE_URL", "RESTRICT_WORKER_WRITES");
  let agents: Agents;
  let principals: Record<Who, RbacPrincipal>;

  beforeAll(async () => {
    delete process.env.DATABASE_URL;
    initDb(":memory:");
    agents = await createAgents();
    principals = principalsFor(agents);
  });

  afterAll(() => {
    closeDb();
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

const pgAdminUrl = process.env.STORAGE_TEST_POSTGRES_URL;

type Engine = {
  name: string;
  skip: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
};

function sqlite(): Engine {
  const restore = saveEnv("DATABASE_URL");
  return {
    name: "SQLite",
    skip: false,
    async open() {
      delete process.env.DATABASE_URL;
      initDb(":memory:");
    },
    async close() {
      closeDb();
      restore();
    },
  };
}

function postgres(): Engine {
  const database = `st_resource_sched_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const restore = saveEnv("DATABASE_URL", "SWARM_DATA_DIR", "STORAGE_TX_REPLAY");
  let dataDir = "";
  return {
    name: "Postgres under tx replay",
    skip: !pgAdminUrl,
    async open() {
      const admin = new Bun.SQL(pgAdminUrl!);
      try {
        await admin.unsafe(
          `CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
        );
      } finally {
        await admin.close();
      }
      const url = new URL(pgAdminUrl!);
      url.pathname = `/${database}`;
      dataDir = mkdtempSync(join(tmpdir(), "resource-sched-pg-"));
      process.env.DATABASE_URL = url.toString();
      process.env.SWARM_DATA_DIR = dataDir;
      // Every transaction runs its callback twice: a side effect in it shows up twice.
      process.env.STORAGE_TX_REPLAY = "1";
      await startPostgres();
    },
    async close() {
      await closeDatabase();
      restore();
      rmSync(dataDir, { recursive: true, force: true });
      const admin = new Bun.SQL(pgAdminUrl!);
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      } finally {
        await admin.close();
      }
    },
  };
}

for (const engine of [sqlite(), postgres()]) {
  describe.skipIf(engine.skip)(`schedule operations on ${engine.name}`, () => {
    const restore = saveEnv("RESTRICT_WORKER_WRITES");
    const audit: { verb: string; allow: boolean }[] = [];
    let agents: Agents;
    let principals: Record<Who, RbacPrincipal>;

    /** The audit rows a call adds, once its afterCommit and afterRollback hooks ran. */
    async function audited(run: () => Promise<unknown>) {
      audit.length = 0;
      await run().catch(() => {});
      await Bun.sleep(50);
      return [...audit];
    }

    beforeAll(async () => {
      process.env.RESTRICT_WORKER_WRITES = "false";
      await engine.open();
      agents = await createAgents();
      principals = principalsFor(agents);
      setAuditSink((check, decision) => audit.push({ verb: check.verb, allow: decision.allow }));
    }, 60_000);

    afterAll(async () => {
      clearAuditSink();
      await engine.close();
      restore();
    });

    test("update writes the changes, returns the new row and audits the allow once", async () => {
      const row = await deferral(agents.owner);
      let updated: ScheduledTask | undefined;
      const rows = await audited(async () => {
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
      const rows = await audited(async () => {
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
      const rows = await audited(async () =>
        assertCanUpdateSchedule(principals.other, row, { description: "foreign" }, "http"),
      );
      expect(rows).toEqual([{ verb: "schedule.deferral.update.any", allow: false }]);
    });

    test("a failed write rolls back and audits nothing", async () => {
      const row = await deferral(agents.owner);
      let error: unknown;
      const rows = await audited(async () => {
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

    test("a row deleted after the pre-check is not found and audits nothing", async () => {
      const row = await recurring(agents.owner);
      assertCanUpdateSchedule(principals.owner, row, { taskTemplate: "own work" }, "http");
      await deleteScheduledTask(row.id);
      let error: unknown;
      const rows = await audited(async () => {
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
