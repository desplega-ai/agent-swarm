import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionCostSummaryFilter, Storage } from "@desplega/storage";
import {
  acquireProcessLock,
  createPostgresClient,
  createPostgresStorage,
  OwnershipLostError,
  type PostgresClient,
  runPostgresMigrations,
} from "../src";
import { PostgresMemoryIndexes } from "../src/memory-indexes";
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
      // A compact date PostgreSQL accepts and Date.parse rejects: October 7 is before the cutoff.
      [{ ...base, startDate: "20261007" }, `WHERE sc."createdAt" >= $1`, ["20261007"]],
    ];
    // A $12 legacy subscription session on October 7: no credential on the row, its task's is a subscription.
    await db.run(`
      INSERT INTO session_costs (id, "sessionId", "taskId", "agentId", "totalCostUsd", "inputTokens",
        "outputTokens", "cacheReadTokens", "cacheWriteTokens", "durationMs", "numTurns", model, "isError",
        harness, "createdAt")
      VALUES ('sc-oct7', 's-oct7', 't3', 'a0', 12, 1, 1, 0, 0, 1000, 1, 'm', false, 'claude',
              '2026-10-07T12:00:00.000Z')`);
    for (const [filter, where, params] of cases) {
      const now = await storage.repos.sessions.costSummaryDaily(filter);
      expect(now.length).toBeGreaterThan(0);
      expect(now).toEqual((await old(where, params)) as typeof now);
    }
    const oct7 = (
      await storage.repos.sessions.costSummaryDaily({ ...base, startDate: "20261007" })
    )[0];
    expect(oct7?.date).toBe("2026-10-07");
    expect(Number(oct7?.subscriptionCostUsd)).toBeGreaterThanOrEqual(12);
    // A cutoff inside the same millisecond as startDate: the session at the
    // start is still legacy (before applied_at by 500 microseconds).
    await db.run(`
      INSERT INTO session_costs (id, "sessionId", "taskId", "agentId", "totalCostUsd", "inputTokens",
        "outputTokens", "cacheReadTokens", "cacheWriteTokens", "durationMs", "numTurns", model, "isError",
        harness, "createdAt")
      VALUES ('sc-edge', 's-edge', 't3', 'a0', 7, 1, 1, 0, 0, 1000, 1, 'm', false, 'claude',
              '${CUTOFF}')`);
    await db.run(
      `UPDATE _migrations SET applied_at = '2026-10-08T00:00:00.000500Z' WHERE version = 307`,
    );
    try {
      const edge = { ...base, startDate: CUTOFF };
      const now = await storage.repos.sessions.costSummaryDaily(edge);
      expect(now).toEqual((await old(`WHERE sc."createdAt" >= $1`, [CUTOFF])) as typeof now);
      expect(Number(now[0]?.subscriptionCostUsd)).toBeGreaterThanOrEqual(7);
    } finally {
      await db.run(`UPDATE _migrations SET applied_at = '${CUTOFF}' WHERE version = 307`);
      await db.run(`DELETE FROM session_costs WHERE id IN ('sc-oct7', 'sc-edge')`);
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

  test("findAgentHeaderById returns the non-markdown columns and retirement status", async () => {
    for (const id of ["lead", "w1"]) {
      const full = await storage.repos.agents.findAgentById(id);
      const header = await storage.repos.agents.findAgentHeaderById(id);
      expect(header).toEqual({
        id: full?.id,
        retiredExtension: 0,
        sourceAgentProfileId: full?.sourceAgentProfileId,
        name: full?.name,
        isLead: full?.isLead,
        status: full?.status,
        role: full?.role,
        capabilities: full?.capabilities,
        maxTasks: full?.maxTasks,
        emptyPollCount: full?.emptyPollCount,
        provider: full?.provider,
        harness_provider: full?.harness_provider,
        lastUpdatedAt: full?.lastUpdatedAt,
      } as typeof header);
    }
    expect(await storage.repos.agents.findAgentHeaderById("missing")).toBeNull();
    // A changed role cannot reactivate a reserved identity.
    await db.run(`INSERT INTO extension_identity_retirements
      (id, "extensionName", "agentSnapshot", "createdAt") VALUES ('w1', 'legacy', '{}', '2026-01-01')`);
    try {
      expect((await storage.repos.agents.findAgentHeaderById("w1"))?.retiredExtension).toBe(1);
      expect((await storage.repos.agents.findAgentHeaderById("lead"))?.retiredExtension).toBe(0);
    } finally {
      await db.run("DELETE FROM extension_identity_retirements WHERE id = 'w1'");
    }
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

  test("a depth-12 objectChain of 256-character ids writes after the migration", async () => {
    const chain = await longObjectChain(db);
    // A new token, then a provenance update of a live one.
    await db.run(
      `INSERT INTO session_tokens (id, "tokenHash", "tokenPreview", "agentId", "expiresAt", "createdAt", depth, "objectChain")
       VALUES ('k-chain', 'hash-chain', 'p', 'w1', now() + interval '1 day', now(), 12, $1)`,
      [chain],
    );
    await storage.repos.sessions.setSessionTokenProvenance("k1", {
      sourceStepId: null,
      sourceScriptRunId: null,
      objectChain: chain,
      depth: 12,
    });
    expect((await storage.repos.sessions.findSessionTokenByHash("hash-chain"))?.objectChain).toBe(
      chain,
    );
    expect((await storage.repos.sessions.findSessionTokenByHash("hash-live"))?.objectChain).toBe(
      chain,
    );
  });
});

describe("channel @mention lookup [postgres]", () => {
  // Mentions in every shape the old ILIKE on the JSON text had to tell apart.
  const MENTIONS = [
    `'["a1"]'`,
    `'["A1"]'`,
    `'["a0", "a1", "a2"]'`,
    `'["a10"]'`,
    `'["xa1"]'`,
    `'["a1x", "A"]'`,
    // A quote inside a value opens a match: `"q\"a1"` holds `"a1"`.
    `'["q\\"a1"]'`,
    `'["a1\\"x", "y\\\\"]'`,
    `'["b\\\\\\"A1"]'`,
    `'[]'`,
    "NULL",
  ];
  const AGENTS = ["a1", "A1", "a0", "a10", "a", "1", "xa1", "x", "q", ", ", "missing"];

  beforeAll(async () => {
    await db.run(`
      INSERT INTO channels (id, name, type, participants, "createdAt")
      VALUES ('mc1', 'mentions-1', 'public', '[]', now()), ('mc2', 'mentions-2', 'public', '[]', now())`);
    await db.run(`
      INSERT INTO channel_messages (id, "channelId", "agentId", content, mentions, "createdAt")
      SELECT 'mm' || g, CASE WHEN g % 3 = 0 THEN 'mc2' ELSE 'mc1' END, NULL, 'm',
        (ARRAY[${MENTIONS.join(", ")}]::jsonb[])[1 + g % ${MENTIONS.length}],
        timestamptz '2026-12-01T00:00:00Z' + g * interval '1 minute'
        FROM generate_series(1, 240) g`);
  });

  test("counts and lists match the old ILIKE on the JSON text", async () => {
    const old = async (channelId: string, agentId: string) =>
      Number(
        (
          await db.get<{ count: number }>(
            `SELECT COUNT(*) AS count FROM channel_messages m
             WHERE m."channelId" = $1 AND CAST(m.mentions AS text) ILIKE $2 ESCAPE ''`,
            [channelId, `%"${agentId}"%`],
          )
        )?.count ?? 0,
      );
    const repo = storage.repos.messaging;
    for (const agentId of AGENTS) {
      for (const channelId of ["mc1", "mc2"]) {
        expect(await repo.countChannelMentions(channelId, agentId, null)).toBe(
          await old(channelId, agentId),
        );
      }
    }
    // Whole ids in any case: exact, upper case and inside a list; never a prefix or substring.
    expect(await old("mc1", "a1")).toBeGreaterThan(0);
    expect(await repo.countChannelMentions("mc1", "1", null)).toBe(0);
    expect((await repo.listMentionMessages("A1", {})).map((m) => m.mentions).sort()).toEqual(
      (await repo.listMentionMessages("a1", {})).map((m) => m.mentions).sort(),
    );
  });

  test("the mention match reads the mentions index", async () => {
    const statements: Array<[string, unknown[]]> = [];
    const traced = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (key === "query" || key === "get") {
          return (text: string, params: unknown[] = []) => {
            statements.push([text, params]);
            return value.call(target, text, params);
          };
        }
        return value.bind(target);
      },
    });
    const repo = createPostgresStorage(traced, { vectorSearch: false, queryReader: null }).repos
      .messaging;
    // Every mention statement shares one predicate; this one has no other index
    // to take (the channel-scoped ones may pick the channelId index on few rows).
    await repo.listMentionMessages("a1", {});
    expect(statements).toHaveLength(1);
    for (const [text, params] of statements) {
      const plan = await db.transaction(async (tx) => {
        await tx.run("SET LOCAL enable_seqscan = off");
        const rows = await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${text}`, params as never[]);
        return rows.map((row) => row["QUERY PLAN"]).join("\n");
      });
      expect(plan).toContain("idx_channel_messages_mentions_ci");
    }
  });
});

/**
 * A depth-12 chain of 256-character object ids as JSON (about 3.1 KB). The ids
 * are hex digests, which pglz cannot shrink below the B-tree entry cap.
 */
async function longObjectChain(client: PostgresClient): Promise<string> {
  const row = await client.get<{ chain: string }>(
    `SELECT json_agg(id)::text AS chain FROM (
       SELECT string_agg(md5(i || ':' || j), '') AS id
         FROM generate_series(1, 12) i, generate_series(1, 8) j GROUP BY i ORDER BY i) ids`,
  );
  const chain = row?.chain ?? "";
  expect((JSON.parse(chain) as string[]).map((id) => id.length)).toEqual(Array(12).fill(256));
  return chain;
}

describe("migration 434 on a database in use [postgres]", () => {
  test("an existing token with a long objectChain upgrades", async () => {
    const upgrade = await createScratchDatabase("query_audit_upgrade");
    const client = createPostgresClient(upgrade.url, { max: 2 });
    const before = mkdtempSync(join(tmpdir(), "query-audit-chain-"));
    try {
      for (const file of readdirSync(CHAIN_DIR)) {
        if (/^\d+_.+\.sql$/.test(file) && Number.parseInt(file, 10) < 434) {
          symlinkSync(join(CHAIN_DIR, file), join(before, file));
        }
      }
      await runPostgresMigrations(client, { migrationsDir: before, log: () => {}, warn: () => {} });
      await client.run(`
        INSERT INTO agents (id, name, "isLead", status, "createdAt", "lastUpdatedAt")
        VALUES ('w1', 'Worker', false, 'busy', now(), now())`);
      await client.run(
        `INSERT INTO session_tokens (id, "tokenHash", "tokenPreview", "agentId", "expiresAt", "createdAt", depth, "objectChain")
         VALUES ('k-old', 'hash-old', 'p', 'w1', now() + interval '1 day', now(), 12, $1)`,
        [await longObjectChain(client)],
      );
      const result = await runPostgresMigrations(client, {
        migrationsDir: CHAIN_DIR,
        log: () => {},
        warn: () => {},
      });
      expect(result.applied).toContain("434_query_audit_indexes");
      const index = await client.get<{ valid: unknown }>(
        `SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname = 'idx_session_tokens_active_hash'`,
      );
      expect(index?.valid).toBe(1);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await client.close();
      await upgrade.drop();
    }
  }, 60_000); // applies the full baseline: a budget, not a retry
});

// ---- memory vector search (pgvector) ----

/** A float32 vector as the blob the memory store passes, and as pgvector text. */
function vec(values: number[]): { bytes: Uint8Array; text: string } {
  const floats = Float32Array.from(values);
  return { bytes: new Uint8Array(floats.buffer), text: `[${Array.from(floats).join(",")}]` };
}

/** A deterministic pseudo-random coordinate in [-0.5, 0.5) for row g, dimension d (SQL). */
const COORD = `(sin(g * 12.9898 + d * 78.233) * 43758.5453 - floor(sin(g * 12.9898 + d * 78.233) * 43758.5453) - 0.5)`;

const agentScope = (agentId: string) => ({
  agentId,
  scope: "agent",
  isLead: false,
  includeExpired: true,
});

describe("memory vector search [postgres]", () => {
  let vectors: ScratchDatabase;
  let vdb: PostgresClient;
  let vstore: Storage;

  const insertMemories = (select: string) =>
    vdb.run(`
      INSERT INTO agent_memory (id, "agentId", scope, name, content, source, "createdAt", "accessedAt")
      ${select}`);

  beforeAll(async () => {
    vectors = await createScratchDatabase("query_audit_vec");
    vdb = createPostgresClient(vectors.url, { max: 2 });
    await runPostgresMigrations(vdb, { migrationsDir: CHAIN_DIR, log: () => {}, warn: () => {} });
    vstore = createPostgresStorage(vdb, { vectorSearch: true, queryReader: null });
  }, 60_000); // applies the full baseline: a budget, not a retry

  afterAll(async () => {
    await vdb?.close();
    await vectors?.drop();
  });

  test("exact search: more equal distances than the limit keep the lowest ids", async () => {
    // Ten identical 3-D embeddings (no index of that dimension), inserted in reverse id order.
    for (let i = 10; i >= 1; i--) {
      const id = `tie${String(i).padStart(2, "0")}`;
      await insertMemories(`SELECT '${id}', 'ties', 'agent', 'tie', 'tie', 'manual', now(), now()`);
      await vdb.run(`INSERT INTO memory_vec (memory_id, embedding) VALUES ($1, '[1,2,3]')`, [id]);
    }
    const query = vec([1, 2, 3]).bytes;
    const ids = async (limit: number) =>
      (await vstore.repos.memory.searchVecRows(query, agentScope("ties"), limit, limit)).map(
        (row) => row.id,
      );
    expect(await ids(2)).toEqual(["tie01", "tie02"]);
    expect(await ids(5)).toEqual(["tie01", "tie02", "tie03", "tie04", "tie05"]);
  });

  test("indexed search: more equal distances than the limit keep the lowest ids", async () => {
    // Ten equal 2-D embeddings among twenty others, inserted in id order, on
    // an HNSW index small enough that one scan visits every row (ef_search
    // 100): only the tie handling decides which equal rows come back. The
    // scan returns equal vectors in graph order: pgvector keeps up to ten in
    // one element and returns the last inserted first.
    await insertMemories(
      `SELECT 'dup' || lpad(g::text, 2, '0'), 'dupes', 'agent', 'd', 'd', 'manual', now(), now()
         FROM generate_series(1, 30) g`,
    );
    for (let g = 1; g <= 30; g++) {
      await vdb.run(`INSERT INTO memory_vec (memory_id, embedding) VALUES ($1, $2::vector)`, [
        `dup${String(g).padStart(2, "0")}`,
        g <= 10 ? "[1,2]" : `[${g},${-g}]`,
      ]);
    }
    await vdb.run(`
      CREATE INDEX idx_memory_vec_hnsw_2 ON memory_vec
        USING hnsw ((CAST(embedding AS vector(2))) vector_cosine_ops)
        WHERE vector_dims(embedding) = 2`);
    // Thirty rows: the planner would sort a sequential scan; take the index.
    const plans: string[] = [];
    const reader = {
      query: <T>(text: string, params: never[]) =>
        vdb.transaction(async (tx) => {
          await tx.run("SET LOCAL enable_seqscan = off");
          const plan = await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${text}`, params);
          plans.push(plan.map((row) => row["QUERY PLAN"]).join("\n"));
          return tx.query<T>(text, params);
        }),
      get: async <T>(text: string, params: never[]) => vdb.get<T>(text, params),
    };
    const query = vec([1, 2]).bytes;
    const dupes = agentScope("dupes");
    for (const limit of [1, 3, 5]) {
      plans.length = 0;
      const rows = await vstore.repos.memory.searchVecRows(query, dupes, limit, limit, reader);
      // One statement, on the index: the exact fallback did not run.
      expect(plans).toHaveLength(1);
      expect(plans[0]).toContain("idx_memory_vec_hnsw_2");
      expect(rows.map((row) => row.id)).toEqual(
        Array.from({ length: limit }, (_, i) => `dup${String(i + 1).padStart(2, "0")}`),
      );
    }
  });

  test("the HNSW build runs in autocommit through the fenced client: first boot and recovery", async () => {
    // A few 8-D rows; the API's client: the one-process lock and its write fence.
    await insertMemories(
      `SELECT 'f' || g, 'fence', 'agent', 'f', 'f', 'manual', now(), now() FROM generate_series(1, 20) g`,
    );
    await vdb.run(`
      INSERT INTO memory_vec (memory_id, embedding)
      SELECT 'f' || g, (SELECT array_agg(${COORD} ORDER BY d) FROM generate_series(1, 8) d)::vector
        FROM generate_series(1, 20) g`);
    const lock = await acquireProcessLock(vectors.url, { waitMs: 5_000 });
    const fenced = createPostgresClient(vectors.url, {
      max: 2,
      fence: { ownerPid: lock.pid, ownerBackendStart: lock.backendStart },
    });
    const valid = async () =>
      (
        await vdb.get<{ valid: unknown }>(
          `SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE c.relname = 'idx_memory_vec_hnsw_8'`,
        )
      )?.valid ?? null;
    try {
      const indexes = new PostgresMemoryIndexes(
        createPostgresStorage(fenced, { vectorSearch: true, queryReader: null }).repos.memory,
        true,
        fenced,
      );
      // First boot: ensureVectors starts the build in the background.
      indexes.ensureVectors(8);
      expect(await indexes.vectorIndexBuild).toBe(true);
      expect(await valid()).toBe(1);
      // A second boot finds it valid and builds nothing.
      expect(await indexes.buildVectorIndex(8)).toBe(false);
      // Recovery: a failed concurrent build leaves an INVALID index; the next boot replaces it.
      await vdb.run(
        `UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_memory_vec_hnsw_8'::regclass`,
      );
      expect(await valid()).toBe(0);
      expect(await indexes.buildVectorIndex(8)).toBe(true);
      expect(await valid()).toBe(1);
      // Another process building (it holds the build lock): this one leaves it alone.
      const other = new Bun.SQL({ url: vectors.url, max: 1 });
      try {
        await other.unsafe("SELECT pg_advisory_lock(7365420304)");
        expect(await indexes.buildVectorIndex(6)).toBe(false);
        expect(
          await vdb.get(`SELECT 1 AS one FROM pg_class WHERE relname = 'idx_memory_vec_hnsw_6'`),
        ).toBeNull();
      } finally {
        await other.close();
      }
    } finally {
      await fenced.close();
      await lock.release();
    }
    // A process that lost the lock builds nothing.
    const stale = createPostgresClient(vectors.url, { max: 1, fence: { ownerPid: 1 } });
    try {
      const indexes = new PostgresMemoryIndexes(vstore.repos.memory, true, stale);
      await expect(indexes.buildVectorIndex(7)).rejects.toBeInstanceOf(OwnershipLostError);
      expect(
        await vdb.get(`SELECT 1 AS one FROM pg_class WHERE relname = 'idx_memory_vec_hnsw_7'`),
      ).toBeNull();
    } finally {
      await stale.close();
    }
  });

  // A takeover while the old owner's CONCURRENTLY statement runs. A writer
  // transaction on memory_vec (with an xid) holds the statement at its first
  // wait; once it commits, the build also waits for every older snapshot.
  describe("an ownership handoff during the HNSW build", () => {
    type Lock = Awaited<ReturnType<typeof acquireProcessLock>>;
    const fenceKey = 7_365_420_303n; // OWNER_FENCE_KEY

    /** The old owner's build, held by a writer until `commit`, and the admin session. */
    async function startHeldBuild(dimensions: number, statement: "CREATE" | "DROP") {
      const lock = await acquireProcessLock(vectors.url, { waitMs: 5_000 });
      const fenced = createPostgresClient(vectors.url, {
        max: 2,
        fence: { ownerPid: lock.pid, ownerBackendStart: lock.backendStart },
      });
      const admin = new Bun.SQL({ url: vectors.url, max: 4 });
      // Admin transactions the test still holds open: `end` rolls them back.
      const open = new Set<Awaited<ReturnType<Bun.SQL["reserve"]>>>();
      const begin = async (...statements: string[]) => {
        const tx = await admin.reserve();
        open.add(tx);
        for (const text of statements) await tx.unsafe(text);
        return async () => {
          open.delete(tx);
          await tx.unsafe("COMMIT");
          tx.release();
        };
      };
      const commitWriter = await begin(
        "BEGIN",
        "LOCK TABLE memory_vec IN ROW EXCLUSIVE MODE",
        "SELECT txid_current()",
      );
      const indexes = new PostgresMemoryIndexes(vstore.repos.memory, true, fenced);
      let settled = false;
      const build = indexes.buildVectorIndex(dimensions).finally(() => {
        settled = true;
      });
      build.catch(() => {}); // awaited by the test
      let next: Promise<Lock> | undefined;
      // The statement is in flight once it waits on the writer's lock.
      const pattern = `${statement} INDEX CONCURRENTLY%idx_memory_vec_hnsw_${dimensions}%`;
      for (let i = 0; ; i++) {
        const [row] = await admin.unsafe(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE query LIKE $1 AND wait_event_type = 'Lock'`,
          [pattern],
        );
        if (row.n === 1) break;
        if (i > 200) throw new Error(`${statement} INDEX CONCURRENTLY never started`);
        await Bun.sleep(25);
      }
      return {
        lock,
        fenced,
        admin,
        build,
        settled: () => settled,
        begin,
        commitWriter,
        /** End the old lock session, as a database restart does, and start the new owner's boot. */
        async takeOver() {
          await admin.unsafe("SELECT pg_terminate_backend($1)", [lock.pid]);
          let acquiredAt = 0;
          next = acquireProcessLock(vectors.url, { waitMs: 5_000, pollMs: 25 }).then((l) => {
            acquiredAt = Date.now();
            return l;
          });
          next.catch(() => {}); // awaited by the test
          return { next, acquiredAt: () => acquiredAt };
        },
        /** Ends what the test left open, so a failed assertion does not hang the build. */
        async end() {
          for (const tx of open) {
            await tx.unsafe("ROLLBACK").catch(() => {});
            tx.release();
          }
          await build.catch(() => {});
          await (await next?.catch(() => undefined))?.release();
          await fenced.close();
          await lock.release();
          await admin.close();
        },
      };
    }

    const fenceHolders = async (admin: Bun.SQL) =>
      (
        await admin.unsafe(
          `SELECT count(*)::int AS n FROM pg_locks
            WHERE locktype = 'advisory' AND ((classid::bigint << 32) | objid::bigint) = $1`,
          [fenceKey],
        )
      )[0].n;

    test("the new owner waits for the in-flight CREATE, and both finish", async () => {
      const held = await startHeldBuild(5, "CREATE");
      try {
        // A snapshot older than the build's last phase: it holds the build there.
        const commitReader = await held.begin("BEGIN ISOLATION LEVEL REPEATABLE READ", "SELECT 1");
        const takeover = await held.takeOver();
        await Bun.sleep(300);
        expect(takeover.acquiredAt()).toBe(0);
        // The new owner started waiting while the writer ran: a waiting
        // statement of its own would now be an older snapshot the build
        // waits for, while it waits for the build (a deadlock).
        await held.commitWriter();
        await Bun.sleep(300);
        expect(held.settled()).toBe(false);
        expect(takeover.acquiredAt()).toBe(0);
        await commitReader();
        expect(await held.build).toBe(true);
        await takeover.next;
        const [state] = await held.admin.unsafe(
          `SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE c.relname = 'idx_memory_vec_hnsw_5'`,
        );
        expect(state?.valid).toBe(true);
        expect(await fenceHolders(held.admin)).toBe(0);
      } finally {
        await held.end();
      }
    }, 30_000);

    test("the new owner waits for the in-flight DROP of an INVALID index; the stale builder stops", async () => {
      await vdb.run(`
        CREATE INDEX idx_memory_vec_hnsw_4 ON memory_vec
          USING hnsw ((CAST(embedding AS vector(4))) vector_cosine_ops)
          WHERE vector_dims(embedding) = 4`);
      await vdb.run(
        `UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_memory_vec_hnsw_4'::regclass`,
      );
      const held = await startHeldBuild(4, "DROP");
      let rebuilt: PostgresClient | undefined;
      try {
        const takeover = await held.takeOver();
        await Bun.sleep(300);
        expect(takeover.acquiredAt()).toBe(0);
        await held.commitWriter();
        // The DROP finishes; the CREATE after it is refused.
        await expect(held.build).rejects.toBeInstanceOf(OwnershipLostError);
        const second = await takeover.next;
        const index = `SELECT 1 AS one FROM pg_class WHERE relname = 'idx_memory_vec_hnsw_4'`;
        expect(await vdb.get(index)).toBeNull();
        expect(await fenceHolders(held.admin)).toBe(0);
        // The new owner builds it.
        rebuilt = createPostgresClient(vectors.url, {
          max: 2,
          fence: { ownerPid: second.pid, ownerBackendStart: second.backendStart },
        });
        const indexes = new PostgresMemoryIndexes(vstore.repos.memory, true, rebuilt);
        expect(await indexes.buildVectorIndex(4)).toBe(true);
        expect(await vdb.get(index)).not.toBeNull();
      } finally {
        await rebuilt?.close();
        await held.end();
      }
    }, 30_000);
  });

  describe("on an HNSW index of 60k 64-D vectors", () => {
    const query = vec(Array.from({ length: 64 }, (_, i) => Math.sin(i * 1.7 + 0.3)));
    let expected: string[];

    beforeAll(async () => {
      await insertMemories(
        `SELECT 'v' || lpad(g::text, 5, '0'), 'crowd', 'agent', 'v', 'v', 'manual', now(), now()
           FROM generate_series(1, 60000) g`,
      );
      await vdb.run(`
        INSERT INTO memory_vec (memory_id, embedding)
        SELECT 'v' || lpad(g::text, 5, '0'),
               (SELECT array_agg(${COORD} ORDER BY d) FROM generate_series(1, 64) d)::vector
          FROM generate_series(1, 60000) g`);
      // The target agent owns the exact global ranks 3800-3809 and the bottom 11,
      // plus 30k memories with no embedding.
      const ranked = `SELECT memory_id, row_number() OVER (ORDER BY embedding <=> '${query.text}'::vector, memory_id) AS r
                        FROM memory_vec WHERE memory_id LIKE 'v%'`;
      await vdb.run(`
        UPDATE agent_memory SET "agentId" = 'target'
         WHERE id IN (SELECT memory_id FROM (${ranked}) x WHERE r BETWEEN 3800 AND 3809 OR r > 60000 - 11)`);
      expected = (
        await vdb.query<{ memory_id: string }>(
          `SELECT memory_id FROM (${ranked}) x WHERE r BETWEEN 3800 AND 3809 ORDER BY r`,
        )
      ).map((row) => row.memory_id);
      await insertMemories(
        `SELECT 'n' || g, 'target', 'agent', 'n', 'n', 'manual', now(), now() FROM generate_series(1, 30000) g`,
      );
      // The expression and predicate of PostgresMemoryIndexes' index, with a
      // cheaper graph. shortcut: m=8, ef_construction=16 builds in seconds where
      // the defaults take about 20 s; a sparser graph only lowers recall, which
      // is what these tests push on.
      // Serial: a parallel build needs shared memory a CI container may not have.
      await vdb.transaction(async (tx) => {
        await tx.run("SET LOCAL max_parallel_maintenance_workers = 0");
        await tx.run(`
          CREATE INDEX idx_memory_vec_hnsw_64 ON memory_vec
            USING hnsw ((CAST(embedding AS vector(64))) vector_cosine_ops) WITH (m = 8, ef_construction = 16)
            WHERE vector_dims(embedding) = 64`);
      });
      await vdb.run("ANALYZE agent_memory");
      await vdb.run("ANALYZE memory_vec");
    }, 120_000); // 90k rows and an index build: a budget, not a retry

    test("a selective agent scope still gets every eligible hit (short HNSW batch filled exactly)", async () => {
      expect(expected).toHaveLength(10);
      const rows = await vstore.repos.memory.searchVecRows(
        query.bytes,
        agentScope("target"),
        10,
        10,
      );
      expect(rows.map((row) => row.id)).toEqual(expected);
    });

    test("the indexed plan uses HNSW with the id tiebreaker, and results come in true distance order", async () => {
      const plans: string[] = [];
      const reader = {
        query: async <T>(text: string, params: never[]) => {
          const plan = await vdb.query<{ "QUERY PLAN": string }>(`EXPLAIN ${text}`, params);
          plans.push(plan.map((row) => row["QUERY PLAN"]).join("\n"));
          return vdb.query<T>(text, params);
        },
        get: async <T>(text: string, params: never[]) => vdb.get<T>(text, params),
      };
      const all = { agentId: "lead", scope: "all", isLead: true, includeExpired: true };
      const rows = await vstore.repos.memory.searchVecRows(query.bytes, all, 150, 150, reader);
      expect(rows).toHaveLength(150);
      expect(plans).toHaveLength(1);
      expect(plans[0]).toContain("idx_memory_vec_hnsw_64");
      // Relaxed iterative scans return rows roughly by distance: the outer sort is real.
      for (let i = 1; i < rows.length; i++) {
        const [a, b] = [rows[i - 1], rows[i]];
        expect(a.distance < b.distance || (a.distance === b.distance && a.id < b.id)).toBe(true);
      }
    });
  });
});
