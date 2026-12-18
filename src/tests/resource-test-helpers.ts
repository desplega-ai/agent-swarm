/**
 * Shared setup of the resource operation tests (src/tests/resource-*.test.ts):
 * the principal kinds, their expected outcomes, the audit rows, and the SQLite
 * and Postgres engines. Each test file keeps its own rows and cases.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, createAgent, initDb } from "../be/db";
import { closeDatabase, startPostgres } from "../be/db/runtime";
import { ResourceForbiddenError } from "../be/resources/errors";
import { type PermissionVerb, type RbacPrincipal, setAuditSink } from "../rbac";

/** The principal kinds. `owner` and `other` are workers: `owner` created the row under test. */
export const WHO = [
  "lead",
  "owner",
  "other",
  "userGranted",
  "userNoGrant",
  "operator",
  "guest",
] as const;
export type Who = (typeof WHO)[number];
/** "ok", or the verb of the refusal. */
export type Outcome = "ok" | PermissionVerb;
export type Expected = Record<Who, Outcome>;

export const ALL_OK: Expected = {
  lead: "ok",
  owner: "ok",
  other: "ok",
  userGranted: "ok",
  userNoGrant: "ok",
  operator: "ok",
  guest: "ok",
};

/** RESTRICT_WORKER_WRITES on: a lead, a granted user or the operator writes, the rest get `verb`. */
export const writersOnly = (verb: PermissionVerb): Expected => ({
  ...ALL_OK,
  owner: verb,
  other: verb,
  userNoGrant: verb,
  guest: verb,
});

export type Agents = { lead: string; owner: string; other: string };

export async function createAgents(): Promise<Agents> {
  const make = async (name: string, isLead: boolean) =>
    (await createAgent({ name: `${name}-${crypto.randomUUID()}`, isLead, status: "idle" })).id;
  return {
    lead: await make("lead", true),
    owner: await make("owner", false),
    other: await make("other", false),
  };
}

export function principalsFor(agents: Agents): Record<Who, RbacPrincipal> {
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

/** "ok" when `run` succeeds, the verb when it throws ResourceForbiddenError. Rethrows the rest. */
export async function outcome(run: () => unknown): Promise<Outcome> {
  try {
    await run();
    return "ok";
  } catch (error) {
    if (error instanceof ResourceForbiddenError) return error.verb;
    throw error;
  }
}

const auditRows: { verb: string; allow: boolean }[] = [];

/** Record the audit rows for `audited`. Call it in `beforeAll`, and `clearAuditSink` in `afterAll`. */
export function recordAudits(): void {
  setAuditSink((check, decision) => auditRows.push({ verb: check.verb, allow: decision.allow }));
}

/**
 * What `run` returned or threw, and the audit rows it added once its afterCommit and
 * afterRollback hooks ran.
 */
export async function audited<T>(run: () => T | Promise<T>) {
  auditRows.length = 0;
  let result: T | undefined;
  let error: unknown;
  try {
    result = await run();
  } catch (caught) {
    error = caught;
  }
  await Bun.sleep(50);
  return { result, error, rows: [...auditRows] };
}

/** Returns a function that restores the variables to their values at this call. */
export function saveEnv(...keys: string[]) {
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export type Engine = {
  name: string;
  skip: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
};

/** An in-memory SQLite database. The SQLite client is a process singleton, so it cannot replay. */
export function sqlite(): Engine {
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

/**
 * A new database under STORAGE_TX_REPLAY, created through STORAGE_TEST_POSTGRES_URL (a
 * maintenance database, for example postgres://postgres@127.0.0.1:5432/postgres) and
 * dropped on close. Skipped when the variable is unset.
 */
export function postgres(): Engine {
  const adminUrl = process.env.STORAGE_TEST_POSTGRES_URL;
  const database = `st_resource_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const restore = saveEnv("DATABASE_URL", "SWARM_DATA_DIR", "STORAGE_TX_REPLAY");
  let dataDir = "";
  return {
    name: "Postgres under tx replay",
    skip: !adminUrl,
    async open() {
      const admin = new Bun.SQL(adminUrl!);
      try {
        await admin.unsafe(
          `CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
        );
      } finally {
        await admin.close();
      }
      const url = new URL(adminUrl!);
      url.pathname = `/${database}`;
      dataDir = mkdtempSync(join(tmpdir(), "resource-pg-"));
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
      const admin = new Bun.SQL(adminUrl!);
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      } finally {
        await admin.close();
      }
    },
  };
}
