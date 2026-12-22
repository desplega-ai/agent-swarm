#!/usr/bin/env bun
/**
 * Deterministic 10,000+ session database seeder for session-switch benchmarks.
 * `session-switch.ts` runs it against a database it owns: a new SQLite file
 * (--sqlite <path>) or a new Postgres database (--postgres-env, URL in
 * BENCH_POSTGRES_URL) that this script creates itself via CREATE DATABASE.
 * It refuses any existing Postgres database or non-empty SQLite file before
 * migrations touch it.
 *
 * Usage:
 *   bun scripts/bench/session-switch-seed.ts --sqlite /tmp/new-bench.sqlite --roots 10000 --manifest /tmp/bench-manifest.json
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type SqlQuery, sql, sqlJoin } from "@desplega/storage";
import { SQL } from "bun";
import { defaultAssetKey } from "../../src/assets/key";
import { closeDatabase, getDb, getDbClient, initDb, startPostgres } from "../../src/be/db/runtime";
import { getStorage } from "../../src/be/storage";

function parseSeedArgs() {
  const { values } = parseArgs({
    options: {
      sqlite: { type: "string" },
      "postgres-env": { type: "boolean", default: false },
      roots: { type: "string", default: "10000" },
      manifest: { type: "string" },
      "text-kb": { type: "string", default: "2" },
    },
  });
  return values;
}

type SeedArgs = ReturnType<typeof parseSeedArgs>;

let activePostgresUrl: string | undefined;
let activeTargetPostgresUrl: string | undefined;
let activeAdminPostgresUrl: string | undefined;
let isPostgres = false;
let ROOTS = 10000;
let TEXT_BYTES = 2048;
const USERS = 15;
const TARGET_COUNT = 24;
/**
 * Long sessions for the cold long-switch case: four of 30 tasks and four of 90 tasks.
 * Two workers per turn, so a session of `turns` turns holds `turns * 3` tasks.
 */
const LONG_TURNS = [10, 10, 10, 10, 30, 30, 30, 30];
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

/** The size of a real lead answer (~1.5 KB): the short reply plus a table and prose. */
function longReply(sessionIdx: number, turnIdx: number, marker: string): string {
  return [
    markdownReply(sessionIdx, turnIdx, marker),
    "",
    "| Check | Before | After |",
    "|---|---|---|",
    ...Array.from({ length: 5 }, (_, n) => `| Route ${n + 1} | ${n * 7 + 21} ms | ${n + 9} ms |`),
    "",
    "The [reference change](https://github.com/desplega-ai/agent-swarm/pull/4200) keeps `session_members` exact, so the count per root needs no scan. ".repeat(
      3,
    ),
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
  /** 30 and 90 task sessions. Their `marker` is only in the newest answer. */
  longTargets: TargetSessionInfo[];
}

/** Refuse a SQLite target that is not a new or zero-byte file, before `initDb` opens it. */
function assertEmptySqliteTarget(path: string): void {
  if (existsSync(path) && statSync(path).size > 0) {
    throw new Error(
      `Refusing to seed ${path}: the file is not empty. The bench seeds only a database it just created.`,
    );
  }
}

function parsePostgresTarget(url: string): {
  dbName: string;
  targetUrl: string;
  adminUrl: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid BENCH_POSTGRES_URL: expected a postgres:// or postgresql:// URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Invalid BENCH_POSTGRES_URL: expected a postgres:// or postgresql:// URL.");
  }
  let dbName: string;
  try {
    dbName = decodeURIComponent(parsed.pathname.slice(1));
  } catch {
    throw new Error("Invalid BENCH_POSTGRES_URL: malformed database name in URL path.");
  }
  if (!dbName || dbName.includes("/") || dbName.includes("\0")) {
    throw new Error("Invalid BENCH_POSTGRES_URL: URL must name a single target database.");
  }
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower === "dbname" || lower === "database") {
      throw new Error(
        "Invalid BENCH_POSTGRES_URL: database must be specified only in the URL path.",
      );
    }
  }
  const target = new URL(parsed.toString());
  target.pathname = `/${encodeURIComponent(dbName)}`;
  const admin = new URL(parsed.toString());
  admin.pathname = "/postgres";
  return { dbName, targetUrl: target.toString(), adminUrl: admin.toString() };
}

function pgSqlState(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as { errno?: unknown; code?: unknown; sqlstate?: unknown; cause?: unknown };
  if (typeof record.errno === "string") return record.errno;
  if (typeof record.sqlstate === "string") return record.sqlstate;
  if (typeof record.code === "string" && /^[0-9A-Z]{5}$/.test(record.code)) return record.code;
  return record.cause ? pgSqlState(record.cause) : undefined;
}

/** Create the target Postgres database itself; refuse if it already exists (SQLSTATE 42P04). */
async function createFreshPostgresTarget(url: string): Promise<string> {
  const { dbName, targetUrl, adminUrl } = parsePostgresTarget(url);
  activeTargetPostgresUrl = targetUrl;
  activeAdminPostgresUrl = adminUrl;
  const quotedName = `"${dbName.replaceAll('"', '""')}"`;
  const client = new SQL(adminUrl);
  try {
    await client.unsafe(
      `CREATE DATABASE ${quotedName} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
    );
  } catch (err) {
    if (pgSqlState(err) === "42P04") {
      throw new Error(
        `Refusing to seed the Postgres target: database "${dbName}" already exists. The bench creates and seeds only a new database.`,
      );
    }
    throw err;
  } finally {
    await client.close().catch(() => {});
  }
  return targetUrl;
}

function redactPgError(text: string): string {
  let out = text;
  const urls = [activePostgresUrl, activeTargetPostgresUrl, activeAdminPostgresUrl]
    .filter((u): u is string => Boolean(u))
    .sort((a, b) => b.length - a.length);
  for (const url of urls) {
    out = out.split(url).join("<redacted-postgres-url>");
  }
  return out
    .replace(/postgres(?:ql)?:\/\/[^\s"'`<>]+/gi, "<redacted-postgres-url>")
    .replace(/\b(password|passwd|pwd|secret|token)=[^\s"'`&;]+/gi, "$1=<redacted>");
}

async function main(args: SeedArgs) {
  const postgresUrl = args["postgres-env"] ? process.env.BENCH_POSTGRES_URL : undefined;
  if (Boolean(args.sqlite) === Boolean(postgresUrl)) {
    console.error(
      "Specify exactly one of --sqlite <new path> or --postgres-env (with BENCH_POSTGRES_URL)",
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
    // Prevent ambient PGDATABASE / DATABASE_QUERY_URL from redirecting Postgres away from targetUrl.
    delete process.env.PGDATABASE;
    delete process.env.DATABASE_QUERY_URL;
    const targetUrl = await createFreshPostgresTarget(postgresUrl!);
    process.env.DATABASE_URL = targetUrl;
    await startPostgres();
  } else {
    // Prevent ambient DATABASE_URL / DATABASE_PASSWORD from hijacking SQLite mode.
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_PASSWORD;
    assertEmptySqliteTarget(args.sqlite!);
    initDb(args.sqlite!);
  }

  const db = getDbClient();
  const dialect = getStorage().dialect;
  const exec = (query: SqlQuery) => {
    const { text, params } = query.render(dialect);
    return db.run(text, params);
  };

  try {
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
    const longTargets: TargetSessionInfo[] = [];

    // 1. Build 24 rich target sessions owned by benchuser00 at the very top of Inbox.
    //    Vary chain lengths (12 to 48 tasks, 4 to 12 human turns) so switching exercises
    //    realistic multi-turn timelines with markdown, worker steps, citations, steering, attachments.
    //    Then the long sessions (`LONG_TURNS`), built the same way with real-sized texts.
    //    The Inbox shows 20 rows at most: the newest 12 targets, then the 8 long sessions.
    const longCount = ROOTS >= TARGET_COUNT + LONG_TURNS.length ? LONG_TURNS.length : 0;
    for (let i = 0; i < TARGET_COUNT + longCount; i++) {
      const longTurns = LONG_TURNS[i - TARGET_COUNT];
      const long = longTurns !== undefined;
      const rootId = uuid();
      const number = String((long ? i - TARGET_COUNT : i) + 1).padStart(2, "0");
      const title = long ? `Long Session ${number}` : `Target Session ${number}`;
      const marker = long ? `LONG_MARKER_${number}` : `BENCH_MARKER_${number}`;
      const turns = longTurns ?? 4 + (i % 5) * 2; // 4, 6, 8, 10, 12 turns
      const workersPerTurn = !long && i % 3 === 0 ? 3 : 2;
      const baseMs = long
        ? NOW - 1.5 * HOUR - turns * 55_000
        : NOW - (TARGET_COUNT - i) * 60_000 - 120_000 - (i < TARGET_COUNT / 2 ? 2 * HOUR : 0);
      const reply = (turn: number) =>
        long
          ? longReply(i, turn, turn === turns - 1 ? `${marker}_NEWEST` : marker)
          : markdownReply(i, turn, marker);
      const prompt = long ? ` ${filler.slice(0, 1400)}` : "";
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
        output: reply(0),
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
            task: `Worker slice ${w + 1} for ${title} turn ${turn + 1}${prompt}`,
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
            output: reply(turn + 1),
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
          // The newest answer of a long session carries a file, so its extras show in the viewport.
          if (long && turn === turns - 2) {
            attachments.push({
              id: uuid(),
              taskId: followUpId,
              agentId: LEAD_ID,
              name: `${marker}-report.md`,
              url: `https://example.com/reports/long-${number}`,
              intent: "deliverable",
              createdAt: iso(fEnd),
            });
          }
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

      const info = { id: rootId, title, taskCount, turns, initialReadState, marker };
      if (long) longTargets.push(info);
      else targets.push(info);
    }

    // 2. Build remaining (ROOTS - targets) sessions with realistic distribution.
    const bgRoots = Math.max(0, ROOTS - TARGET_COUNT - longCount);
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
        (${uuid()}, 'global', NULL, 'SWARM_ORG_NAME', 'Bench Organization', ${b(false)}, ${iso(NOW)}, ${iso(NOW)})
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
      longTargets,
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
