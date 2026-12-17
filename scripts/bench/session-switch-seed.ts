#!/usr/bin/env bun
/**
 * Deterministic 10,000+ session database seeder (and existing-DB manifest reader)
 * for session-switch benchmarks. Supports SQLite (--sqlite <path>) and Postgres
 * (--postgres <url>).
 *
 * When pointed at a DB that already contains >= --roots sessions, it reuses the
 * existing DB without writing (either its prior bench targets or read-only
 * sampled targets from an external 10k+ DB). Pass --force to always insert.
 *
 * Usage:
 *   bun scripts/bench/session-switch-seed.ts --sqlite /tmp/bench-switch.sqlite --roots 10000 --manifest /tmp/bench-manifest.json
 *   bun scripts/bench/session-switch-seed.ts --postgres postgres://... --roots 10000 --manifest /tmp/bench-manifest.json
 */
import { Database } from "bun:sqlite";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type SqlQuery, sql, sqlJoin } from "@desplega/storage";
import { defaultAssetKey } from "../../src/assets/key";
import { closeDatabase, getDb, getDbClient, initDb, startPostgres } from "../../src/be/db/runtime";
import { getStorage } from "../../src/be/storage";

function parseSeedArgs() {
  const { values } = parseArgs({
    options: {
      sqlite: { type: "string" },
      postgres: { type: "string" },
      "postgres-env": { type: "boolean", default: false },
      roots: { type: "string", default: "10000" },
      manifest: { type: "string" },
      "text-kb": { type: "string", default: "2" },
      force: { type: "boolean", default: false },
    },
  });
  return values;
}

type SeedArgs = ReturnType<typeof parseSeedArgs>;

let activePostgresUrl: string | undefined;
let isPostgres = false;
let ROOTS = 10000;
let TEXT_BYTES = 2048;
const USERS = 15;
const TARGET_COUNT = 24;
const NOW = Date.now();
const DAY = 86_400_000;
const HOUR = 3_600_000;
const BATCH = 50;

// Deterministic mulberry32 PRNG.
let seed = 0x5e55_2026;
function rand(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const iso = (ms: number) => new Date(ms).toISOString();
const uuid = () =>
  "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const n = Math.floor(rand() * 16);
    return (c === "x" ? n : (n & 0x3) | 0x8).toString(16);
  });

const log = (...parts: unknown[]) => console.error("[bench-seed]", ...parts);

const AGENTS = [
  { id: "10000000-0000-4000-8000-000000000001", name: "Lead", isLead: true, role: "lead" },
  { id: "10000000-0000-4000-8000-000000000002", name: "Coder", isLead: false, role: "coder" },
  {
    id: "10000000-0000-4000-8000-000000000003",
    name: "Researcher",
    isLead: false,
    role: "researcher",
  },
  {
    id: "10000000-0000-4000-8000-000000000004",
    name: "Reviewer",
    isLead: false,
    role: "reviewer",
  },
  { id: "10000000-0000-4000-8000-000000000005", name: "Tester", isLead: false, role: "tester" },
] as const;

const LEAD_ID = AGENTS[0].id;
const WORKER_IDS = AGENTS.slice(1).map((a) => a.id);

const ROOT_SOURCES = [
  "ui",
  "ui",
  "ui",
  "slack",
  "slack",
  "mcp",
  "schedule",
  "workflow",
  "system",
  "api",
] as const;
const CHILD_SOURCES = ["mcp", "mcp", "system", "workflow", "ui", "slack"] as const;
const STATUSES = [
  "completed",
  "completed",
  "completed",
  "completed",
  "failed",
  "cancelled",
] as const;

const GROUPS = [
  "shared/project-alpha/",
  "shared/project-beta/",
  "shared/project-gamma/",
  "shared/ops-triage/",
  "shared/customer-support/",
  "personal/benchuser00/scratch/",
  "personal/benchuser00/roadmap/",
] as const;

function markdownReply(sessionIdx: number, turnIdx: number, marker: string): string {
  return [
    `## Update ${turnIdx + 1} (${marker})`,
    "",
    `Completed analysis for **session ${sessionIdx}** turn ${turnIdx + 1}. Key findings:`,
    "",
    `- Checked query plans across both SQLite and Postgres backends [citation:1]`,
    `- Verified \`session_summaries\` and \`session_members\` row counts remain consistent`,
    `- Reviewed latency breakdown across sidebar lists, detail hydration, and timeline rendering`,
    "",
    "```ts",
    `export function benchmarkSample_${sessionIdx}_${turnIdx}(n: number): number {`,
    `  return n * 2 + ${turnIdx};`,
    "}",
    "```",
    "",
    `Next step: validate edge cases for ${marker} and confirm p95 stays below target.`,
  ].join("\n");
}

function backgroundChainSize(): number {
  const r = rand();
  if (r < 0.62) return 1;
  if (r < 0.88) return 2 + Math.floor(rand() * 5);
  if (r < 0.98) return 7 + Math.floor(rand() * 12);
  return 20 + Math.floor(rand() * 25);
}

interface TaskInsert {
  id: string;
  key: string;
  agentId: string;
  creatorAgentId: string | null;
  task: string;
  title: string | null;
  status: string;
  source: string;
  taskType: string | null;
  parentTaskId: string | null;
  requestedByUserId: string | null;
  requestedByUserIdInherited: boolean;
  slackChannelId: string | null;
  output: string | null;
  createdAt: string;
  acceptedAt: string;
  lastUpdatedAt: string;
  finishedAt: string | null;
}

interface CostInsert {
  id: string;
  sessionId: string;
  taskId: string;
  agentId: string;
  totalCostUsd: number;
  durationMs: number;
  model: string;
  createdAt: string;
}

interface InboxInsert {
  id: string;
  userId: string;
  itemId: string;
  status: string;
  snoozeUntil: string | null;
  lastReadAt: string | null;
  createdAt: string;
  lastUpdatedAt: string;
}

interface ShareInsert {
  id: string;
  rootTaskId: string;
  userId: string | null;
  access: "read" | "write";
  createdAt: string;
}

interface SteeringInsert {
  id: string;
  taskId: string;
  body: string;
  userId: string;
  createdAt: string;
}

interface CitationInsert {
  taskId: string;
  index: number;
  ref: string;
  label: string;
  url: string;
}

interface AttachmentInsert {
  id: string;
  taskId: string;
  agentId: string | null;
  name: string;
  url: string;
  intent: string;
  createdAt: string;
}

export interface TargetSessionInfo {
  id: string;
  title: string;
  taskCount: number;
  turns: number;
  initialReadState: "read" | "unread";
  marker: string;
}

export interface SeedManifest {
  backend: "sqlite" | "postgres";
  seedMs: number;
  reused?: boolean;
  userId: string;
  counts: {
    sessions: number;
    tasks: number;
    costs: number;
    inboxStates: number;
    shares: number;
    steering: number;
    citations: number;
    attachments: number;
  };
  targets: TargetSessionInfo[];
}

function extractMarker(taskText: string, title: string): string {
  const benchMatch = taskText.match(/BENCH_MARKER_\d+/);
  if (benchMatch) return benchMatch[0];
  const clean = taskText.replace(/\s+/g, " ").trim();
  if (clean.length >= 16) return clean.slice(0, 32);
  return title;
}

async function tryBuildExistingManifest(
  query: <T>(q: SqlQuery) => Promise<T[]>,
  get: <T>(q: SqlQuery) => Promise<T | null>,
): Promise<SeedManifest | null> {
  const sessionRow = await get<{ cnt: number | string }>(
    sql`SELECT COUNT(*) AS cnt FROM session_summaries`,
  );
  const existingSessions = Number(sessionRow?.cnt ?? 0);
  if (existingSessions < ROOTS) return null;

  const taskRow = await get<{ cnt: number | string }>(sql`SELECT COUNT(*) AS cnt FROM agent_tasks`);
  const costRow = await get<{ cnt: number | string }>(
    sql`SELECT COUNT(*) AS cnt FROM session_costs`,
  );
  const inboxRow = await get<{ cnt: number | string }>(
    sql`SELECT COUNT(*) AS cnt FROM inbox_item_state`,
  );
  const shareRow = await get<{ cnt: number | string }>(
    sql`SELECT COUNT(*) AS cnt FROM session_shares`,
  );
  const steeringRow = await get<{ cnt: number | string }>(
    sql`SELECT COUNT(*) AS cnt FROM task_steering_messages`,
  );
  const citationRow = await get<{ cnt: number | string }>(
    sql`SELECT COUNT(*) AS cnt FROM task_citations`,
  );
  const attachmentRow = await get<{ cnt: number | string }>(
    sql`SELECT COUNT(*) AS cnt FROM task_attachments`,
  );

  type TargetRow = {
    id: string;
    title: string | null;
    task: string;
    userId: string;
    taskCount: number | string;
    readState: "read" | "unread";
  };

  // Prefer previously seeded bench targets if present.
  let rows = await query<TargetRow>(sql`
    SELECT
      t.id AS id,
      t.title AS title,
      t.task AS task,
      t."requestedByUserId" AS "userId",
      s."chainCount" AS "taskCount",
      CASE WHEN i."lastReadAt" IS NOT NULL THEN 'read' ELSE 'unread' END AS "readState"
    FROM agent_tasks t
    JOIN session_summaries s ON s."rootId" = t.id
    LEFT JOIN inbox_item_state i
      ON i."userId" = t."requestedByUserId"
      AND i."itemType" = 'to_read'
      AND i."itemId" = t.id
    WHERE t."parentTaskId" IS NULL
      AND t."requestedByUserId" IS NOT NULL
      AND t.title LIKE 'Target Session %'
    ORDER BY s."lastActivityAt" DESC
    LIMIT 24`);

  let userId = rows[0]?.userId;

  // Otherwise sample open UI sessions from the busiest user in an external 10k+ DB (read-only).
  if (rows.length < 16) {
    const topUser = await get<{ userId: string; cnt: number | string }>(sql`
      SELECT t."requestedByUserId" AS "userId", COUNT(*) AS cnt
      FROM agent_tasks t
      LEFT JOIN inbox_item_state i
        ON i."userId" = t."requestedByUserId"
        AND i."itemType" = 'to_read'
        AND i."itemId" = t.id
      WHERE t."parentTaskId" IS NULL
        AND t.source = 'ui'
        AND t."requestedByUserId" IS NOT NULL
        AND t.title IS NOT NULL
        AND (i.status IS NULL OR i.status = 'open')
      GROUP BY t."requestedByUserId"
      ORDER BY cnt DESC
      LIMIT 1`);

    if (!topUser || Number(topUser.cnt) < 16) {
      throw new Error(
        `Existing DB has ${existingSessions} sessions but fewer than 16 open UI sessions for any single user. Point at a seeded bench DB or pass --force on an empty DB.`,
      );
    }
    userId = topUser.userId;
    rows = await query<TargetRow>(sql`
      SELECT
        t.id AS id,
        t.title AS title,
        t.task AS task,
        t."requestedByUserId" AS "userId",
        s."chainCount" AS "taskCount",
        CASE WHEN i."lastReadAt" IS NOT NULL THEN 'read' ELSE 'unread' END AS "readState"
      FROM agent_tasks t
      JOIN session_summaries s ON s."rootId" = t.id
      LEFT JOIN inbox_item_state i
        ON i."userId" = t."requestedByUserId"
        AND i."itemType" = 'to_read'
        AND i."itemId" = t.id
      WHERE t."parentTaskId" IS NULL
        AND t.source = 'ui'
        AND t."requestedByUserId" = ${userId}
        AND t.title IS NOT NULL
        AND (i.status IS NULL OR i.status = 'open')
      ORDER BY s."lastActivityAt" DESC
      LIMIT 24`);
  }

  // Order oldest -> newest so manifest.targets[targets.length - 1] is the newest top row.
  const ordered = [...rows].reverse();
  const targets: TargetSessionInfo[] = ordered.map((r) => {
    const title = r.title ?? r.id;
    const taskCount = Number(r.taskCount);
    return {
      id: r.id,
      title,
      taskCount,
      turns: Math.max(1, Math.round(taskCount / 3)),
      initialReadState: r.readState,
      marker: extractMarker(r.task, title),
    };
  });

  return {
    backend: isPostgres ? "postgres" : "sqlite",
    seedMs: 0,
    reused: true,
    userId: userId!,
    counts: {
      sessions: existingSessions,
      tasks: Number(taskRow?.cnt ?? 0),
      costs: Number(costRow?.cnt ?? 0),
      inboxStates: Number(inboxRow?.cnt ?? 0),
      shares: Number(shareRow?.cnt ?? 0),
      steering: Number(steeringRow?.cnt ?? 0),
      citations: Number(citationRow?.cnt ?? 0),
      attachments: Number(attachmentRow?.cnt ?? 0),
    },
    targets,
  };
}

export const BENCH_FIXTURE_CONFIG_KEY = "SWARM_BENCH_FIXTURE";
export const BENCH_FIXTURE_CONFIG_VALUE = "session-switch";

export interface ExistingDbState {
  tasks: number;
  sessions: number;
  users: number;
  agents: number;
  config: number;
  workflows: number;
  schedules: number;
  hasBenchMarker: boolean;
  hasBenchOrgName: boolean;
  benchTargetTasks: number;
  nonBenchUsers: number;
  nonBenchAgents: number;
}

export function isDatabaseEmpty(state: ExistingDbState): boolean {
  return (
    state.tasks === 0 &&
    state.sessions === 0 &&
    state.users === 0 &&
    state.agents === 0 &&
    state.config === 0 &&
    state.workflows === 0 &&
    state.schedules === 0
  );
}

export function isVerifiedBenchDatabase(state: ExistingDbState): boolean {
  if (state.hasBenchMarker) return true;
  return (
    state.hasBenchOrgName &&
    state.nonBenchUsers === 0 &&
    state.nonBenchAgents === 0 &&
    state.workflows === 0 &&
    state.schedules === 0 &&
    (state.tasks === 0 || state.benchTargetTasks > 0)
  );
}

const REQUIRED_SWARM_TABLES = [
  "_migrations",
  "agent_tasks",
  "session_summaries",
  "users",
  "agents",
  "swarm_config",
  "workflows",
  "scheduled_tasks",
] as const;

/**
 * Inspect an existing SQLite file read-only before `initDb` opens it, so we
 * never apply migrations or write fixtures into an unrelated or populated
 * non-bench SQLite file (or a non-SQLite file).
 */
export function assertSqliteTargetSafeBeforeInit(
  sqlitePath: string,
  opts: { roots: number; force: boolean },
): void {
  if (!existsSync(sqlitePath) || statSync(sqlitePath).size === 0) return;

  let ro: Database | undefined;
  let objects: Array<{ name: string; type: string }>;
  try {
    ro = new Database(sqlitePath, { readonly: true });
    objects = ro
      .query<{ name: string; type: string }, []>(
        "SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
      )
      .all();
  } catch (err) {
    ro?.close();
    throw new Error(
      `Refusing to seed existing non-SQLite or unreadable file (${sqlitePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    if (objects.length === 0) return;

    const tableNames = new Set(objects.filter((o) => o.type === "table").map((o) => o.name));
    const missing = REQUIRED_SWARM_TABLES.filter((t) => !tableNames.has(t));
    if (missing.length > 0) {
      throw new Error(
        `Refusing to seed unrelated existing SQLite database (${sqlitePath}): ` +
          `found ${objects.length} schema object(s) without required agent-swarm tables (${missing.join(", ")}). ` +
          `Point at a new or empty disposable SQLite path, or omit --sqlite to use a temporary file.`,
      );
    }

    const count = (query: string): number =>
      Number(ro.query<{ cnt: number }, []>(query).get()?.cnt ?? 0);
    const benchAgentIds = AGENTS.map((a) => `'${a.id}'`).join(", ");
    const state: ExistingDbState = {
      tasks: count("SELECT COUNT(*) AS cnt FROM agent_tasks"),
      sessions: count("SELECT COUNT(*) AS cnt FROM session_summaries"),
      users: count("SELECT COUNT(*) AS cnt FROM users"),
      agents: count("SELECT COUNT(*) AS cnt FROM agents"),
      config: count("SELECT COUNT(*) AS cnt FROM swarm_config"),
      workflows: count("SELECT COUNT(*) AS cnt FROM workflows"),
      schedules: count("SELECT COUNT(*) AS cnt FROM scheduled_tasks"),
      hasBenchMarker:
        count(
          `SELECT COUNT(*) AS cnt FROM swarm_config WHERE key = '${BENCH_FIXTURE_CONFIG_KEY}' AND value = '${BENCH_FIXTURE_CONFIG_VALUE}'`,
        ) > 0,
      hasBenchOrgName:
        count(
          "SELECT COUNT(*) AS cnt FROM swarm_config WHERE key = 'SWARM_ORG_NAME' AND value = 'Bench Organization'",
        ) > 0,
      benchTargetTasks: count(
        "SELECT COUNT(*) AS cnt FROM agent_tasks WHERE title LIKE 'Target Session %'",
      ),
      nonBenchUsers: count(
        "SELECT COUNT(*) AS cnt FROM users WHERE email IS NULL OR email NOT LIKE '%@bench.local' OR id NOT LIKE 'benchuser%'",
      ),
      nonBenchAgents: count(
        `SELECT COUNT(*) AS cnt FROM agents WHERE id NOT IN (${benchAgentIds})`,
      ),
    };

    if (!opts.force && state.sessions >= opts.roots) return;
    assertSafeToSeedFixtures(state, "sqlite");
  } finally {
    ro.close();
  }
}

export function assertSafeToSeedFixtures(
  state: ExistingDbState,
  backend: "sqlite" | "postgres",
): void {
  if (isDatabaseEmpty(state) || isVerifiedBenchDatabase(state)) return;
  throw new Error(
    `Refusing to write benchmark fixtures into a nonempty non-bench ${backend} database ` +
      `(tasks=${state.tasks}, sessions=${state.sessions}, users=${state.users}, ` +
      `agents=${state.agents}, config=${state.config}, workflows=${state.workflows}, ` +
      `schedules=${state.schedules}). Point at an empty disposable database or omit --sqlite/--postgres to use a temporary one.`,
  );
}

async function inspectExistingDbState(
  get: <T>(q: SqlQuery) => Promise<T | null>,
): Promise<ExistingDbState> {
  const countOf = async (q: SqlQuery): Promise<number> => {
    const row = await get<{ cnt: number | string }>(q);
    return Number(row?.cnt ?? 0);
  };
  const benchAgentIds = AGENTS.map((a) => sql`${a.id}`);
  const [
    tasks,
    sessions,
    users,
    agents,
    config,
    workflows,
    schedules,
    benchMarkerCnt,
    benchOrgCnt,
    benchTargetTasks,
    nonBenchUsers,
    nonBenchAgents,
  ] = await Promise.all([
    countOf(sql`SELECT COUNT(*) AS cnt FROM agent_tasks`),
    countOf(sql`SELECT COUNT(*) AS cnt FROM session_summaries`),
    countOf(sql`SELECT COUNT(*) AS cnt FROM users`),
    countOf(sql`SELECT COUNT(*) AS cnt FROM agents`),
    countOf(sql`SELECT COUNT(*) AS cnt FROM swarm_config`),
    countOf(sql`SELECT COUNT(*) AS cnt FROM workflows`),
    countOf(sql`SELECT COUNT(*) AS cnt FROM scheduled_tasks`),
    countOf(
      sql`SELECT COUNT(*) AS cnt FROM swarm_config WHERE key = ${BENCH_FIXTURE_CONFIG_KEY} AND value = ${BENCH_FIXTURE_CONFIG_VALUE}`,
    ),
    countOf(
      sql`SELECT COUNT(*) AS cnt FROM swarm_config WHERE key = 'SWARM_ORG_NAME' AND value = 'Bench Organization'`,
    ),
    countOf(sql`SELECT COUNT(*) AS cnt FROM agent_tasks WHERE title LIKE 'Target Session %'`),
    countOf(
      sql`SELECT COUNT(*) AS cnt FROM users WHERE email IS NULL OR email NOT LIKE '%@bench.local' OR id NOT LIKE 'benchuser%'`,
    ),
    countOf(
      sql`SELECT COUNT(*) AS cnt FROM agents WHERE id NOT IN (${sqlJoin(benchAgentIds, sql`, `)})`,
    ),
  ]);
  return {
    tasks,
    sessions,
    users,
    agents,
    config,
    workflows,
    schedules,
    hasBenchMarker: benchMarkerCnt > 0,
    hasBenchOrgName: benchOrgCnt > 0,
    benchTargetTasks,
    nonBenchUsers,
    nonBenchAgents,
  };
}

function redactPgError(text: string): string {
  let out = text;
  if (activePostgresUrl) out = out.split(activePostgresUrl).join("<redacted-postgres-url>");
  return out
    .replace(/postgres(?:ql)?:\/\/[^\s"'`<>]+/gi, "<redacted-postgres-url>")
    .replace(/\b(password|passwd|pwd|secret|token)=[^\s"'`&;]+/gi, "$1=<redacted>");
}

async function main(args: SeedArgs) {
  const postgresUrl =
    args.postgres ?? (args["postgres-env"] ? process.env.BENCH_POSTGRES_URL : undefined);
  if (args.postgres && args["postgres-env"]) {
    console.error("Specify only one of --postgres <url> or --postgres-env");
    process.exit(1);
  }
  if (Boolean(args.sqlite) === Boolean(postgresUrl)) {
    console.error(
      "Specify exactly one of --sqlite <path>, --postgres <url>, or --postgres-env (with BENCH_POSTGRES_URL)",
    );
    process.exit(1);
  }
  if (!args.manifest) {
    console.log = console.error;
  }

  activePostgresUrl = postgresUrl;
  isPostgres = Boolean(postgresUrl);
  ROOTS = Number(args.roots);
  TEXT_BYTES = Math.max(256, Number(args["text-kb"]) * 1024);

  const t0 = performance.now();
  if (isPostgres) {
    process.env.DATABASE_URL = postgresUrl!;
    await startPostgres();
  } else {
    // Prevent ambient DATABASE_URL / DATABASE_PASSWORD from hijacking SQLite mode.
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_PASSWORD;
    assertSqliteTargetSafeBeforeInit(args.sqlite!, {
      roots: ROOTS,
      force: Boolean(args.force),
    });
    initDb(args.sqlite!);
  }

  const db = getDbClient();
  const dialect = getStorage().dialect;
  const exec = (query: SqlQuery) => {
    const { text, params } = query.render(dialect);
    return db.run(text, params);
  };
  const queryAll = <T>(query: SqlQuery) => {
    const { text, params } = query.render(dialect);
    return db.query<T>(text, params);
  };
  const queryOne = <T>(query: SqlQuery) => {
    const { text, params } = query.render(dialect);
    return db.get<T>(text, params);
  };

  try {
    if (!args.force) {
      const existing = await tryBuildExistingManifest(queryAll, queryOne);
      if (existing) {
        log(
          `reusing existing ${existing.backend} DB (${existing.counts.sessions} sessions, ${existing.counts.tasks} tasks, ${existing.targets.length} targets)`,
        );
        const json = `${JSON.stringify(existing, null, 2)}\n`;
        if (args.manifest) {
          writeFileSync(args.manifest, json);
          log(`wrote manifest to ${args.manifest}`);
        } else {
          process.stdout.write(json);
        }
        return;
      }
    }

    const dbState = await inspectExistingDbState(queryOne);
    assertSafeToSeedFixtures(dbState, isPostgres ? "postgres" : "sqlite");

    if (!isPostgres) {
      getDb().run("DROP TABLE IF EXISTS sqlite_stat1");
    }

    const filler = "Session benchmark payload text for realistic row sizing. "
      .repeat(Math.ceil(TEXT_BYTES / 56))
      .slice(0, TEXT_BYTES);

    const userIds = Array.from(
      { length: USERS },
      (_, i) => `benchuser${String(i).padStart(2, "0")}`,
    );
    const primaryUser = userIds[0]!;

    const tasks: TaskInsert[] = [];
    const costs: CostInsert[] = [];
    const inboxRows: InboxInsert[] = [];
    const shares: ShareInsert[] = [];
    const steerings: SteeringInsert[] = [];
    const citations: CitationInsert[] = [];
    const attachments: AttachmentInsert[] = [];
    const targets: TargetSessionInfo[] = [];

    // 1. Build 24 rich target sessions owned by benchuser00 at the very top of Inbox.
    //    Vary chain lengths (12 to 48 tasks, 4 to 12 human turns) so switching exercises
    //    realistic multi-turn timelines with markdown, worker steps, citations, steering, attachments.
    for (let i = 0; i < TARGET_COUNT; i++) {
      const rootId = uuid();
      const title = `Target Session ${String(i + 1).padStart(2, "0")}`;
      const marker = `BENCH_MARKER_${String(i + 1).padStart(2, "0")}`;
      const turns = 4 + (i % 5) * 2; // 4, 6, 8, 10, 12 turns
      const workersPerTurn = i % 3 === 0 ? 3 : 2;
      const baseMs = NOW - (TARGET_COUNT - i) * 60_000 - 120_000;
      const key = defaultAssetKey("task", rootId);

      let prevLeadId = rootId;
      let cursorMs = baseMs;
      let taskCount = 0;

      // Root task = Turn 0 (human prompt + lead reply)
      const rootFinishMs = cursorMs + 45_000;
      tasks.push({
        id: rootId,
        key,
        agentId: LEAD_ID,
        creatorAgentId: null,
        task: `Please investigate ${title} (${marker}) and summarize findings across services.`,
        title,
        status: "completed",
        source: "ui",
        taskType: null,
        parentTaskId: null,
        requestedByUserId: primaryUser,
        requestedByUserIdInherited: false,
        slackChannelId: null,
        output: markdownReply(i, 0, marker),
        createdAt: iso(cursorMs),
        acceptedAt: iso(cursorMs + 1000),
        lastUpdatedAt: iso(rootFinishMs),
        finishedAt: iso(rootFinishMs),
      });
      costs.push({
        id: uuid(),
        sessionId: `sess-${rootId}`,
        taskId: rootId,
        agentId: LEAD_ID,
        totalCostUsd: 0.042,
        durationMs: 44_000,
        model: "claude-opus-4-6",
        createdAt: iso(rootFinishMs),
      });
      citations.push({
        taskId: rootId,
        index: 1,
        ref: "desplega-ai/agent-swarm#4200",
        label: "Benchmark reference",
        url: "https://github.com/desplega-ai/agent-swarm/pull/4200",
      });
      attachments.push({
        id: uuid(),
        taskId: rootId,
        agentId: LEAD_ID,
        name: `summary-${i + 1}.md`,
        url: `https://example.com/reports/${i + 1}`,
        intent: "deliverable",
        createdAt: iso(rootFinishMs),
      });
      taskCount++;

      for (let turn = 0; turn < turns; turn++) {
        // Worker steps delegated under prevLeadId
        for (let w = 0; w < workersPerTurn; w++) {
          const wId = uuid();
          const wStart = cursorMs + 5_000 + w * 2_000;
          const wEnd = wStart + 18_000;
          const workerId = WORKER_IDS[(i + turn + w) % WORKER_IDS.length]!;
          tasks.push({
            id: wId,
            key,
            agentId: workerId,
            creatorAgentId: LEAD_ID,
            task: `Worker slice ${w + 1} for ${title} turn ${turn + 1}`,
            title: null,
            status: "completed",
            source: "mcp",
            taskType: w % 2 === 0 ? "implementation" : "research",
            parentTaskId: prevLeadId,
            requestedByUserId: primaryUser,
            requestedByUserIdInherited: true,
            slackChannelId: null,
            output: `Completed worker slice ${w + 1} for ${marker} turn ${turn + 1}. Checked 4 files and ran tests.`,
            createdAt: iso(wStart),
            acceptedAt: iso(wStart + 500),
            lastUpdatedAt: iso(wEnd),
            finishedAt: iso(wEnd),
          });
          costs.push({
            id: uuid(),
            sessionId: `sess-${wId}`,
            taskId: wId,
            agentId: workerId,
            totalCostUsd: 0.015,
            durationMs: 17_500,
            model: "claude-sonnet-4-6",
            createdAt: iso(wEnd),
          });
          taskCount++;
        }

        if (turn < turns - 1) {
          // Next human follow-up -> lead task
          cursorMs += 55_000;
          const followUpId = uuid();
          const fEnd = cursorMs + 35_000;
          tasks.push({
            id: followUpId,
            key,
            agentId: LEAD_ID,
            creatorAgentId: null,
            task: `Follow-up ${turn + 1} on ${title}: dig deeper into step ${turn + 2} (${marker}).`,
            title: null,
            status: "completed",
            source: "ui",
            taskType: null,
            parentTaskId: prevLeadId,
            requestedByUserId: primaryUser,
            requestedByUserIdInherited: false,
            slackChannelId: null,
            output: markdownReply(i, turn + 1, marker),
            createdAt: iso(cursorMs),
            acceptedAt: iso(cursorMs + 1000),
            lastUpdatedAt: iso(fEnd),
            finishedAt: iso(fEnd),
          });
          costs.push({
            id: uuid(),
            sessionId: `sess-${followUpId}`,
            taskId: followUpId,
            agentId: LEAD_ID,
            totalCostUsd: 0.031,
            durationMs: 34_000,
            model: "claude-opus-4-6",
            createdAt: iso(fEnd),
          });
          citations.push({
            taskId: followUpId,
            index: 1,
            ref: `desplega-ai/agent-swarm#${4201 + turn}`,
            label: `Turn ${turn + 2} note`,
            url: `https://github.com/desplega-ai/agent-swarm/pull/${4201 + turn}`,
          });
          if (turn === 0) {
            steerings.push({
              id: uuid(),
              taskId: followUpId,
              body: `Keep scope tight for ${marker}.`,
              userId: primaryUser,
              createdAt: iso(cursorMs + 5_000),
            });
          }
          prevLeadId = followUpId;
          taskCount++;
        }
      }

      const lastAt = iso(cursorMs + 40_000);
      // Alternate read and unread across targets so top Inbox rows cover both paths.
      const initialReadState: "read" | "unread" = i % 2 === 0 ? "read" : "unread";
      if (initialReadState === "read") {
        inboxRows.push({
          id: uuid(),
          userId: primaryUser,
          itemId: rootId,
          status: "open",
          snoozeUntil: null,
          lastReadAt: iso(cursorMs + 60_000),
          createdAt: lastAt,
          lastUpdatedAt: lastAt,
        });
      }
      if (i % 4 === 0) {
        shares.push({
          id: uuid(),
          rootTaskId: rootId,
          userId: userIds[1]!,
          access: "read",
          createdAt: lastAt,
        });
      }

      targets.push({ id: rootId, title, taskCount, turns, initialReadState, marker });
    }

    // 2. Build remaining (ROOTS - TARGET_COUNT) sessions with realistic distribution.
    const bgRoots = Math.max(0, ROOTS - TARGET_COUNT);
    for (let i = 0; i < bgRoots; i++) {
      const rootId = uuid();
      const source = pick(ROOT_SOURCES);
      const human = source === "ui" || source === "slack" || source === "api";
      // ~22% owned by primaryUser so primaryUser has >2,000 sessions in their view.
      const user =
        rand() < 0.22 ? primaryUser : human || rand() < 0.5 ? pick(userIds.slice(1)) : null;
      const channel = source === "slack" ? `C${Math.floor(rand() * 30)}` : null;
      const key = channel
        ? `shared/slack/${channel.toLowerCase()}/thread:${Math.floor(rand() * 1500)}.1/`
        : rand() < 0.35
          ? pick(GROUPS)
          : defaultAssetKey("task", rootId);

      // Keep background sessions older than target sessions so targets sit at top of Inbox.
      const createdMs = NOW - 3 * HOUR - Math.floor(rand() ** 2 * 90 * DAY);
      const size = backgroundChainSize();
      const members: { id: string; at: number }[] = [{ id: rootId, at: createdMs }];
      let lastMs = createdMs + Math.floor(rand() * 300_000);
      const rootStatus = size === 1 ? pick(STATUSES) : "completed";

      tasks.push({
        id: rootId,
        key,
        agentId: LEAD_ID,
        creatorAgentId: null,
        task: `Session ${i} prompt: ${filler}`,
        title: `Bench Session ${i}`,
        status: rootStatus,
        source,
        taskType: null,
        parentTaskId: null,
        requestedByUserId: user,
        requestedByUserIdInherited: false,
        slackChannelId: channel,
        output: rand() < 0.75 ? `Completed session ${i} summary.` : null,
        createdAt: iso(createdMs),
        acceptedAt: iso(createdMs + 1000),
        lastUpdatedAt: iso(lastMs),
        finishedAt: iso(lastMs),
      });
      costs.push({
        id: uuid(),
        sessionId: `sess-${rootId}`,
        taskId: rootId,
        agentId: LEAD_ID,
        totalCostUsd: 0.02,
        durationMs: 12_000,
        model: "claude-sonnet-4-6",
        createdAt: iso(lastMs),
      });

      for (let c = 1; c < size; c++) {
        const id = uuid();
        const parent = rand() < 0.5 ? members[members.length - 1]! : pick(members);
        const at = parent.at + Math.floor(rand() * 1_800_000) + 1000;
        const doneAt = at + Math.floor(rand() * 300_000) + 1000;
        lastMs = Math.max(lastMs, doneAt);
        const childSource = pick(CHILD_SOURCES);
        const explicit = (childSource === "ui" || childSource === "slack") && user !== null;
        const childAgent = childSource === "ui" ? LEAD_ID : pick(WORKER_IDS);
        tasks.push({
          id,
          key,
          agentId: childAgent,
          creatorAgentId: childSource === "mcp" ? LEAD_ID : null,
          task: `Child task ${c} of session ${i}: ${filler.slice(0, 512)}`,
          title: null,
          status: c === size - 1 ? pick(STATUSES) : "completed",
          source: childSource,
          taskType: childSource === "mcp" ? "implementation" : null,
          parentTaskId: parent.id,
          requestedByUserId: user,
          requestedByUserIdInherited: !explicit,
          slackChannelId: null,
          output: rand() < 0.7 ? `Child ${c} finished.` : null,
          createdAt: iso(at),
          acceptedAt: iso(at + 500),
          lastUpdatedAt: iso(doneAt),
          finishedAt: iso(doneAt),
        });
        costs.push({
          id: uuid(),
          sessionId: `sess-${id}`,
          taskId: id,
          agentId: childAgent,
          totalCostUsd: 0.01,
          durationMs: 8_000,
          model: "claude-sonnet-4-6",
          createdAt: iso(doneAt),
        });
        members.push({ id, at });
      }

      if (user && rand() < 0.35) {
        const status = pick(["done", "done", "snoozed", "open"]);
        inboxRows.push({
          id: uuid(),
          userId: user,
          itemId: rootId,
          status,
          snoozeUntil: status === "snoozed" ? iso(NOW + DAY) : null,
          lastReadAt: iso(lastMs),
          createdAt: iso(lastMs),
          lastUpdatedAt: iso(lastMs),
        });
      }
      if (user && rand() < 0.025) {
        const targetUser = user === primaryUser ? pick(userIds.slice(1)) : primaryUser;
        shares.push({
          id: uuid(),
          rootTaskId: rootId,
          userId: targetUser,
          access: "read",
          createdAt: iso(lastMs),
        });
      }
    }

    log(
      `generated ${ROOTS} roots, ${tasks.length} tasks, ${costs.length} costs, ${inboxRows.length} inbox rows, ${shares.length} shares`,
    );

    const b = (v: boolean) => (isPostgres ? v : v ? 1 : 0);

    await db.transaction(async () => {
      // Org name prevents the first-run "Name your organization" modal from blocking Playwright clicks.
      await exec(sql`
      INSERT INTO swarm_config (id, scope, "scopeId", key, value, "isSecret", "createdAt", "lastUpdatedAt")
      VALUES
        (${uuid()}, 'global', NULL, 'SWARM_ORG_NAME', 'Bench Organization', ${b(false)}, ${iso(NOW)}, ${iso(NOW)}),
        (${uuid()}, 'global', NULL, ${BENCH_FIXTURE_CONFIG_KEY}, ${BENCH_FIXTURE_CONFIG_VALUE}, ${b(false)}, ${iso(NOW)}, ${iso(NOW)})
      ON CONFLICT DO NOTHING`);

      // Users
      const userValues = userIds.map(
        (id) =>
          sql`(${id}, ${id}, ${`${id}@bench.local`}, 'member', 'active', ${iso(NOW - 365 * DAY)}, ${iso(NOW)})`,
      );
      await exec(sql`
      INSERT INTO users (id, name, email, role, status, "createdAt", "lastUpdatedAt")
      VALUES ${sqlJoin(userValues, sql`, `)}
      ON CONFLICT (id) DO NOTHING`);

      // Agents
      const agentValues = AGENTS.map(
        (a) =>
          sql`(${a.id}, ${a.name}, ${b(a.isLead)}, 'idle', ${a.role}, 2, 'claude', ${iso(NOW - 365 * DAY)}, ${iso(NOW)})`,
      );
      await exec(sql`
      INSERT INTO agents (id, name, "isLead", status, role, "maxTasks", provider, "createdAt", "lastUpdatedAt")
      VALUES ${sqlJoin(agentValues, sql`, `)}
      ON CONFLICT (id) DO NOTHING`);

      // Tasks in batches (triggers keep session_summaries + session_members exact)
      for (let i = 0; i < tasks.length; i += BATCH) {
        const slice = tasks.slice(i, i + BATCH);
        const values = slice.map(
          (t) =>
            sql`(${t.id}, ${t.key}, ${t.agentId}, ${t.creatorAgentId}, ${t.task}, ${t.title}, ${t.status}, ${t.source}, ${t.taskType}, ${t.parentTaskId}, ${t.requestedByUserId}, ${b(t.requestedByUserIdInherited)}, ${t.slackChannelId}, ${t.output}, ${t.createdAt}, ${t.acceptedAt}, ${t.lastUpdatedAt}, ${t.finishedAt})`,
        );
        await exec(sql`
        INSERT INTO agent_tasks (
          id, "key", "agentId", "creatorAgentId", task, title, status, source, "taskType",
          "parentTaskId", "requestedByUserId", "requestedByUserIdInherited", "slackChannelId",
          output, "createdAt", "acceptedAt", "lastUpdatedAt", "finishedAt"
        )
        VALUES ${sqlJoin(values, sql`, `)}`);
        if ((i / BATCH) % 100 === 0 && i > 0) {
          log(`inserted ${i}/${tasks.length} tasks...`);
        }
      }

      // Session costs
      for (let i = 0; i < costs.length; i += BATCH) {
        const slice = costs.slice(i, i + BATCH);
        const values = slice.map(
          (c) =>
            sql`(${c.id}, ${c.sessionId}, ${c.taskId}, ${c.agentId}, ${c.totalCostUsd}, ${c.durationMs}, ${c.model}, ${c.createdAt})`,
        );
        await exec(sql`
        INSERT INTO session_costs (id, "sessionId", "taskId", "agentId", "totalCostUsd", "durationMs", model, "createdAt")
        VALUES ${sqlJoin(values, sql`, `)}`);
      }

      // Inbox state
      for (let i = 0; i < inboxRows.length; i += BATCH) {
        const slice = inboxRows.slice(i, i + BATCH);
        const values = slice.map(
          (r) =>
            sql`(${r.id}, ${r.userId}, 'to_read', ${r.itemId}, ${r.status}, ${r.snoozeUntil}, ${r.lastReadAt}, ${r.createdAt}, ${r.lastUpdatedAt})`,
        );
        await exec(sql`
        INSERT INTO inbox_item_state (id, "userId", "itemType", "itemId", status, "snoozeUntil", "lastReadAt", "createdAt", "lastUpdatedAt")
        VALUES ${sqlJoin(values, sql`, `)}`);
      }

      // Shares
      for (let i = 0; i < shares.length; i += BATCH) {
        const slice = shares.slice(i, i + BATCH);
        const values = slice.map(
          (s) => sql`(${s.id}, ${s.rootTaskId}, ${s.userId}, ${s.access}, ${s.createdAt})`,
        );
        await exec(sql`
        INSERT INTO session_shares (id, "rootTaskId", "userId", access, "createdAt")
        VALUES ${sqlJoin(values, sql`, `)}`);
      }

      // Steering messages
      if (steerings.length > 0) {
        const values = steerings.map(
          (s) =>
            sql`(${s.id}, ${s.taskId}, ${s.body}, 'queue', 'handled', 'ui', 'user', ${s.userId}, ${s.createdAt})`,
        );
        await exec(sql`
        INSERT INTO task_steering_messages (id, task_id, body, mode, status, source, created_by_kind, created_by_user_id, created_at)
        VALUES ${sqlJoin(values, sql`, `)}`);
      }

      // Citations
      if (citations.length > 0) {
        const values = citations.map(
          (c) =>
            sql`(${c.taskId}, ${c.index}, 'github', ${c.ref}, ${c.label}, ${c.url}, 'true', ${b(false)})`,
        );
        await exec(sql`
        INSERT INTO task_citations (task_id, citation_index, kind, ref, label, resolved_url, verified, general)
        VALUES ${sqlJoin(values, sql`, `)}`);
      }

      // Attachments
      if (attachments.length > 0) {
        const values = attachments.map(
          (a) =>
            sql`(${a.id}, ${a.taskId}, ${a.agentId}, ${a.name}, 'url', ${a.url}, ${a.intent}, ${b(false)}, ${a.createdAt})`,
        );
        await exec(sql`
        INSERT INTO task_attachments (id, task_id, agent_id, name, kind, url, intent, is_primary, created_at)
        VALUES ${sqlJoin(values, sql`, `)}`);
      }
    });

    if (isPostgres) {
      await exec(sql`ANALYZE`);
    }

    const seedMs = Math.round(performance.now() - t0);
    const manifest: SeedManifest = {
      backend: isPostgres ? "postgres" : "sqlite",
      seedMs,
      userId: primaryUser,
      counts: {
        sessions: ROOTS,
        tasks: tasks.length,
        costs: costs.length,
        inboxStates: inboxRows.length,
        shares: shares.length,
        steering: steerings.length,
        citations: citations.length,
        attachments: attachments.length,
      },
      targets,
    };

    log(`seeded ${ROOTS} sessions (${tasks.length} tasks) in ${seedMs} ms`);
    const json = `${JSON.stringify(manifest, null, 2)}\n`;
    if (args.manifest) {
      writeFileSync(args.manifest, json);
      log(`wrote manifest to ${args.manifest}`);
    } else {
      process.stdout.write(json);
    }
  } finally {
    await closeDatabase();
  }
}

if (import.meta.main) {
  const args = parseSeedArgs();
  main(args).catch((err) => {
    const raw = err instanceof Error ? err.message : String(err);
    console.error(redactPgError(raw));
    process.exit(1);
  });
}
