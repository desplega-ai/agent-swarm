import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { SessionCostSummaryFilter, Storage } from "@desplega/storage";
import {
  createPostgresClient,
  createPostgresStorage,
  type PostgresClient,
  runPostgresMigrations,
} from "../src";
import { createScratchDatabase, type ScratchDatabase } from "./scratch";

// The query rewrites of the Postgres 18 query audit return what the statements
// they replace returned: each test runs the old statement, verbatim, next to
// the repository method on the same seeded rows.

const CHAIN_DIR = join(import.meta.dir, "..", "..", "..", "src", "be", "migrations", "postgres");
const CUTOFF = "2026-10-08T00:00:00.000Z"; // when migration 307 applied, in this seed

let scratch: ScratchDatabase;
let db: PostgresClient;
let storage: Storage;

beforeAll(async () => {
  scratch = await createScratchDatabase("query_audit");
  db = createPostgresClient(scratch.url, { max: 2 });
  await runPostgresMigrations(db, { migrationsDir: CHAIN_DIR, log: () => {}, warn: () => {} });
  storage = createPostgresStorage(db, { vectorSearch: false, queryReader: null });
  // 400 tasks over 80 days: roots and children (two levels), some human-free,
  // some with no requester, outputs and attachments that do and do not link a
  // PR or MR (other hosts and letter case included).
  await db.run(`
    INSERT INTO users (id, name, email, role, status, "createdAt", "lastUpdatedAt")
    SELECT 'u' || g, 'U' || g, 'u' || g || '@example.com', 'member', 'active', now(), now()
      FROM generate_series(1, 4) g`);
  await db.run(`
    INSERT INTO agent_tasks (id, task, status, source, "taskType", tags, "parentTaskId",
      "requestedByUserId", "isHumanFree", output, "credentialKeyType", "credentialKeySuffix",
      "createdAt", "lastUpdatedAt")
    SELECT 't' || g, 'task ' || g,
      (ARRAY['completed', 'failed', 'cancelled', 'in_progress'])[1 + g % 4], 'api', 'general', '[]'::jsonb,
      CASE WHEN g > 150 THEN 't' || (1 + (g * 7) % (g - 1)) END,
      CASE WHEN g % 5 <> 0 THEN 'u' || (1 + g % 4) END,
      g % 9 = 0,
      CASE g % 6
        WHEN 0 THEN 'opened https://github.com/o/r/pull/' || g
        WHEN 1 THEN 'see https://GITHUB.com/o/r/PULL/' || g
        WHEN 2 THEN 'https://gitlab.example/o/r/-/merge_requests/' || g
        WHEN 3 THEN 'https://github.example/o/r/pull/' || g
        ELSE 'no link' END,
      CASE WHEN g % 3 = 0 THEN 'CLAUDE_CODE_OAUTH_TOKEN' WHEN g % 3 = 1 THEN 'OPENROUTER_API_KEY' END,
      's' || g % 4,
      timestamptz '2026-09-20T00:00:00Z' + g * interval '4 hours 48 minutes',
      timestamptz '2026-09-20T00:00:00Z' + g * interval '4 hours 48 minutes'
      FROM generate_series(1, 400) g`);
  await db.run(`
    INSERT INTO task_attachments (id, task_id, agent_id, name, kind, url, created_at)
    SELECT 'att' || g, 't' || (1 + (g * 13) % 400), NULL, 'a' || g,
      (ARRAY['page', 'url', 'url', 'agent-fs'])[1 + g % 4],
      CASE g % 4 WHEN 1 THEN 'https://github.com/o/r/pull/' || g WHEN 2 THEN 'https://example.com/x' END,
      now()
      FROM generate_series(1, 60) g`);
  await db.run(`
    INSERT INTO agents (id, name, "isLead", status, role, "claudeMd", "createdAt", "lastUpdatedAt")
    VALUES ('lead', 'Lead', true, 'idle', 'lead', repeat('x', 5000), now(), now()),
           ('w1', 'Worker', false, 'busy', NULL, NULL, now(), now()),
           ('a0', 'A0', false, 'idle', NULL, NULL, now(), now()),
           ('a1', 'A1', false, 'idle', NULL, NULL, now(), now()),
           ('a2', 'A2', false, 'idle', NULL, NULL, now(), now())`);
  // Sessions on both sides of the migration-307 cutoff; legacy rows carry no credential.
  await db.run(`
    INSERT INTO _migrations (version, name, applied_at, checksum)
    VALUES (307, '307_session_costs_credential', '${CUTOFF}', 'seed')`);
  await db.run(`
    INSERT INTO session_costs (id, "sessionId", "taskId", "agentId", "totalCostUsd", "inputTokens",
      "outputTokens", "cacheReadTokens", "cacheWriteTokens", "durationMs", "numTurns", model, "isError",
      "credentialKeyType", "credentialKeySuffix", harness, "createdAt")
    SELECT 'sc' || g, 's' || g, CASE WHEN g % 11 <> 0 THEN 't' || (1 + g % 400) END,
      'a' || g % 3, 0.01 * (g % 17), g, g % 50, 0, 0, 1000, 1, 'm', false,
      CASE WHEN g % 4 = 0 THEN 'CLAUDE_CODE_OAUTH_TOKEN' WHEN g % 4 = 1 THEN 'OPENROUTER_API_KEY' END,
      's' || g % 4, 'claude',
      timestamptz '2026-09-20T00:00:00Z' + g * interval '3 hours 7 minutes'
      FROM generate_series(1, 600) g`);
  await db.run(`
    INSERT INTO session_tokens (id, "tokenHash", "tokenPreview", "agentId", "expiresAt", "revokedAt", "createdAt", depth)
    VALUES ('k1', 'hash-live', 'p', 'w1', now() + interval '1 day', NULL, now(), 0),
           ('k2', 'hash-revoked', 'p', 'w1', now() + interval '1 day', now(), now(), 0)`);
});

afterAll(async () => {
  await db?.close();
  await scratch?.drop();
});

describe("query audit rewrites return the old results [postgres]", () => {
  test("listAttributionRoots", async () => {
    // The statement before the rewrite: parameters, no MATERIALIZED.
    const old = (host: string, where: string, params: unknown[]) =>
      db.query(
        `WITH RECURSIVE selected_roots(id, "requestedByUserId", status) AS (
          SELECT t.id, t."requestedByUserId", t.status FROM agent_tasks t
          WHERE t."requestedByUserId" IS NOT NULL${where} AND t."parentTaskId" IS NULL AND t."isHumanFree" = $1),
        task_tree("rootId", "taskId") AS (
          SELECT id, id FROM selected_roots
          UNION ALL
          SELECT tree."rootId", child.id FROM agent_tasks child JOIN task_tree tree ON child."parentTaskId" = tree."taskId"),
        shipped_roots("rootId") AS (
          SELECT tree."rootId" FROM task_tree tree JOIN task_attachments ta ON ta.task_id = tree."taskId"
          WHERE ta.kind = 'page' OR (ta.kind = 'url' AND (ta.url ILIKE $2 ESCAPE '' OR ta.url ILIKE $3 ESCAPE ''))
          UNION
          SELECT tree."rootId" FROM task_tree tree JOIN agent_tasks described ON described.id = tree."taskId"
          WHERE described.output ILIKE $2 ESCAPE '' OR described.output ILIKE $3 ESCAPE '')
        SELECT t."requestedByUserId" AS "userId", COUNT(*) AS initiated,
          SUM(CASE WHEN t.status = 'completed' AND s."rootId" IS NOT NULL THEN 1 ELSE 0 END) AS shipped
        FROM selected_roots t LEFT JOIN shipped_roots s ON s."rootId" = t.id
        GROUP BY t."requestedByUserId" ORDER BY 1`,
        [false, `%${host}/%/pull/%`, "%/-/merge_requests/%", ...params],
      );
    const cases: [
      Parameters<Storage["repos"]["tasks"]["listAttributionRoots"]>[0],
      string,
      unknown[],
    ][] = [
      [{}, "", []],
      [
        { startDate: "2026-10-01T00:00:00.000Z", endBefore: "2026-11-01T00:00:00.000Z" },
        ` AND t."createdAt" >= $4 AND t."createdAt" < $5`,
        ["2026-10-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z"],
      ],
      [
        { endAtOrBefore: "2026-10-15T00:00:00.000Z" },
        ` AND t."createdAt" <= $4`,
        ["2026-10-15T00:00:00.000Z"],
      ],
    ];
    let shipped = 0;
    for (const host of ["github.com", "github.example"]) {
      for (const [window, where, params] of cases) {
        const now = (await storage.repos.tasks.listAttributionRoots(window, host)).sort((a, b) =>
          a.userId.localeCompare(b.userId),
        );
        const before = await old(host, where, params);
        expect(now).toEqual(before as typeof now);
        shipped += now.reduce((sum, row) => sum + Number(row.shipped), 0);
      }
    }
    expect(shipped).toBeGreaterThan(0);
  });

  test("costSummaryDaily, with and without the task join", async () => {
    const legacy = `(sc."credentialKeyType" IS NULL AND sc."createdAt" < (SELECT applied_at FROM _migrations WHERE version = 307))`;
    const type = `CASE WHEN ${legacy} THEN t."credentialKeyType" ELSE sc."credentialKeyType" END`;
    const old = (where: string, params: unknown[]) =>
      db.query(
        `SELECT to_char(sc."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
          COALESCE(SUM(sc."totalCostUsd"), 0) AS "costUsd",
          COALESCE(SUM(sc."inputTokens"), 0) AS "inputTokens",
          COALESCE(SUM(sc."outputTokens"), 0) AS "outputTokens",
          COUNT(*) AS sessions,
          COALESCE(SUM(CASE WHEN ${type} IN ('CLAUDE_CODE_OAUTH_TOKEN') THEN sc."totalCostUsd" ELSE 0 END), 0) AS "subscriptionCostUsd",
          COALESCE(SUM(CASE WHEN ${type} IS NULL THEN sc."totalCostUsd" ELSE 0 END), 0) AS "credentialUnattributedCostUsd",
          COUNT(CASE WHEN ${type} IS NULL THEN 1 END) AS "credentialUnattributedSessions"
        FROM session_costs sc LEFT JOIN agent_tasks t ON t.id = sc."taskId" ${where}
        GROUP BY 1 ORDER BY date ASC`,
        params,
      );
    const base = { subscriptionKeyTypes: ["CLAUDE_CODE_OAUTH_TOKEN"] };
    const cases: [SessionCostSummaryFilter, string, unknown[]][] = [
      [base, "", []],
      // Starts after the cutoff: no task join.
      [
        { ...base, startDate: "2026-10-20T00:00:00.000Z" },
        `WHERE sc."createdAt" >= $1`,
        ["2026-10-20T00:00:00.000Z"],
      ],
      // Starts before it: legacy rows read their task's credential.
      [
        { ...base, startDate: "2026-09-25T00:00:00.000Z", endDate: "2026-10-30T00:00:00.000Z" },
        `WHERE sc."createdAt" >= $1 AND sc."createdAt" <= $2`,
        ["2026-09-25T00:00:00.000Z", "2026-10-30T00:00:00.000Z"],
      ],
      [
        { ...base, startDate: "2026-10-20T00:00:00.000Z", agentId: "a1" },
        `WHERE sc."createdAt" >= $1 AND sc."agentId" = $2`,
        ["2026-10-20T00:00:00.000Z", "a1"],
      ],
      [
        { ...base, startDate: "2026-10-20T00:00:00.000Z", user: { kind: "user", userId: "u2" } },
        `WHERE sc."createdAt" >= $1 AND (t."requestedByUserId" = $2 AND NOT (COALESCE(t."isHumanFree", false)))`,
        ["2026-10-20T00:00:00.000Z", "u2"],
      ],
      [
        { ...base, user: { kind: "unattributed" } },
        `WHERE (t."requestedByUserId" IS NULL OR (COALESCE(t."isHumanFree", false)))`,
        [],
      ],
    ];
    for (const [filter, where, params] of cases) {
      const now = await storage.repos.sessions.costSummaryDaily(filter);
      expect(now.length).toBeGreaterThan(0);
      expect(now).toEqual((await old(where, params)) as typeof now);
    }
    // With no migration-307 row no session is legacy: the join is skipped and the result holds.
    await db.run("DELETE FROM _migrations WHERE version = 307");
    try {
      expect(await storage.repos.sessions.costSummaryDaily(base)).toEqual(
        (await old("", [])) as Awaited<
          ReturnType<Storage["repos"]["sessions"]["costSummaryDaily"]>
        >,
      );
    } finally {
      await db.run(
        `INSERT INTO _migrations VALUES (307, '307_session_costs_credential', '${CUTOFF}', 'seed')`,
      );
    }
  });

  test("findAgentHeaderById is the identity columns of findAgentById", async () => {
    for (const id of ["lead", "w1"]) {
      const full = await storage.repos.agents.findAgentById(id);
      const header = await storage.repos.agents.findAgentHeaderById(id);
      expect(header).toEqual({
        id: full?.id,
        name: full?.name,
        isLead: full?.isLead,
        status: full?.status,
        role: full?.role,
      } as typeof header);
    }
    expect(await storage.repos.agents.findAgentHeaderById("missing")).toBeNull();
  });

  test("findSessionTokenByHash: live, revoked and unknown hashes", async () => {
    const old = (hash: string) =>
      db.get(
        `SELECT s.id, s."agentId", s."taskId", s."runtimeId", s."controllerId", s."expiresAt", s."revokedAt",
        s."sourceStepId", s."sourceScriptRunId", s."objectChain", s.depth, c.placement FROM session_tokens s LEFT JOIN runtime_controllers c ON c.id = s."controllerId"
        WHERE s."tokenHash" = $1`,
        [hash],
      );
    for (const hash of ["hash-live", "hash-revoked", "hash-unknown"]) {
      expect(await storage.repos.sessions.findSessionTokenByHash(hash)).toEqual(
        (await old(hash)) as Awaited<
          ReturnType<Storage["repos"]["sessions"]["findSessionTokenByHash"]>
        >,
      );
    }
    expect(
      (await storage.repos.sessions.findSessionTokenByHash("hash-revoked"))?.revokedAt,
    ).toBeTruthy();
  });
});
