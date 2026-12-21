// The SQL of the later chapters (models, together, memory, records) and of the
// person extras. Same rules as `queries.ts`: one text per dialect, positional
// params, a typed parser. A failed query makes only its own metric null.

import type { DbQueryDialect } from "../../../api/types";
import {
  DIRECT_ASK,
  HEAD_CHARS,
  LOCAL,
  LOCAL_DAY,
  NOT_HUMAN_FREE,
  num,
  numOrNull,
  PR_URL,
  strOrNull,
  TASK_HOURS,
  textOrNull,
  WINDOW,
  type WrappedSql,
} from "./queries";

/** `?n` on SQLite, `$n` on PostgreSQL. */
const p = (d: DbQueryDialect, n: number) => (d === "sqlite" ? `?${n}` : `$${n}`);

/** Every token of a `session_costs` row. */
const TOKENS = `COALESCE("inputTokens", 0) + COALESCE("outputTokens", 0) + COALESCE("cacheReadTokens", 0) + COALESCE("cacheWriteTokens", 0)`;

/**
 * `column` inside [from, to) for SQLite tables whose timestamps may be
 * `YYYY-MM-DD HH:MM:SS` (a `CURRENT_TIMESTAMP` default) as well as ISO text.
 * Only on small tables: `datetime()` skips the index.
 */
const DATETIME_WINDOW = {
  sqlite: (column: string) =>
    `datetime(${column}) >= datetime(?1) AND datetime(${column}) < datetime(?2)`,
  postgres: (column: string) => `${column} >= $1::timestamptz AND ${column} < $2::timestamptz`,
};

/** `kv_entries.created_at` (epoch milliseconds) inside [from, to). */
const KV_WINDOW = {
  sqlite: (alias = "") =>
    `${alias}created_at >= CAST(strftime('%s', ?1) AS INTEGER) * 1000 AND ${alias}created_at < CAST(strftime('%s', ?2) AS INTEGER) * 1000`,
  postgres: (alias = "") =>
    `${alias}created_at >= (EXTRACT(EPOCH FROM $1::timestamptz) * 1000)::bigint AND ${alias}created_at < (EXTRACT(EPOCH FROM $2::timestamptz) * 1000)::bigint`,
};

/** Typed NULLs: PostgreSQL types a bare NULL in a UNION arm as text. */
const NULL_TEXT = "CAST(NULL AS TEXT)";
const NULL_NUM = "CAST(NULL AS REAL)";

/** Wraps a statement with ORDER BY and LIMIT so it can be one arm of a UNION ALL on both engines. */
const arm = (sql: string, alias: string) => `SELECT * FROM (${sql}) AS ${alias}`;

// ---- Models ----

export interface ModelQuarterRow {
  /** 1 to 4. */
  quarter: number;
  model: string | null;
  sessions: number;
  tokens: number;
}

export interface ModelMonthRow extends ModelQuarterRow {
  /** 1 to 12, local. `quarter` is derived from it. */
  month: number;
}

function modelsByMonthSql(d: DbQueryDialect): string {
  const month =
    d === "sqlite"
      ? `CAST(strftime('%m', ${LOCAL.sqlite(3)}) AS INTEGER)`
      : `EXTRACT(MONTH FROM ${LOCAL.postgres(3)})::int`;
  // db-query returns at most 1000 rows: the smallest (month, model) pairs go first.
  return `SELECT ${month} AS month, model AS model, COUNT(*) AS sessions, COALESCE(SUM(${TOKENS}), 0) AS tokens FROM session_costs WHERE model IS NOT NULL AND ${WINDOW[d]()} GROUP BY 1, 2 ORDER BY 4 DESC LIMIT 1000`;
}

/**
 * Sessions and tokens per (local month, raw model id). The UI merges the
 * spellings. One query feeds the quarter journey and the monthly eras.
 */
export const modelsByMonth: WrappedSql<ModelMonthRow> = {
  name: "modelsByMonth",
  params: ["from", "to", "zone"],
  sql: { sqlite: modelsByMonthSql("sqlite"), postgres: modelsByMonthSql("postgres") },
  parse: (r) => {
    const month = num(r.month);
    return {
      month,
      quarter: Math.ceil(month / 3),
      model: strOrNull(r.model),
      sessions: num(r.sessions),
      tokens: num(r.tokens),
    };
  },
};

// ---- Tokens, words and the year heat ----

export interface TokenDayRow {
  /** `day`: one row per local day with tokens. `peak`: one row per raw model of the biggest day. */
  kind: string;
  /** Local `YYYY-MM-DD`. */
  day: string;
  /** Raw model id, `peak` rows only. */
  model: string | null;
  tokens: number;
}

function tokenDaysSql(d: DbQueryDialect): string {
  const dm = `dm AS (SELECT ${LOCAL_DAY[d](3)} AS day, model AS model, SUM(${TOKENS}) AS tokens FROM session_costs WHERE ${WINDOW[d]()} GROUP BY 1, 2)`;
  const days = `dd AS (SELECT day, SUM(tokens) AS tokens FROM dm GROUP BY 1)`;
  const peak = `pk AS (SELECT day FROM dd ORDER BY tokens DESC, day LIMIT 1)`;
  return `WITH ${dm}, ${days}, ${peak} SELECT 'day' AS kind, dd.day AS day, ${NULL_TEXT} AS model, dd.tokens AS tokens FROM dd UNION ALL SELECT 'peak' AS kind, dm.day AS day, dm.model AS model, dm.tokens AS tokens FROM dm JOIN pk ON pk.day = dm.day`;
}

/** Tokens per local day (the heat strip), and the models of the biggest day. At most 366 + a few rows. */
export const tokenDays: WrappedSql<TokenDayRow> = {
  name: "tokenDays",
  params: ["from", "to", "zone"],
  sql: { sqlite: tokenDaysSql("sqlite"), postgres: tokenDaysSql("postgres") },
  parse: (r) => ({
    kind: String(r.kind ?? ""),
    day: String(r.day ?? ""),
    model: strOrNull(r.model),
    tokens: num(r.tokens),
  }),
};

/**
 * Asks whose text is the person's own words: the dashboard and the chat. Slack
 * asks start with the thread history, and tracker, workflow, schedule and MCP
 * asks hold templates or agent prompts.
 */
const TYPED_SOURCES = "('ui', 'chat')";
/**
 * Page feedback (`task.page.feedback` in src/prompts/session-templates.ts) is a
 * `ui` task built from a template around the viewer's comments: not typed words.
 * This matches the template's fixed first words, never what a person wrote.
 */
const NOT_TEMPLATED = (alias = "") => `${alias}task NOT LIKE 'Feedback on the page "%'`;
/** A typed ask: an own-words source and no template. */
const TYPED = (alias = "") => `${alias}source IN ${TYPED_SOURCES} AND ${NOT_TEMPLATED(alias)}`;

/** Words of a text column, split on whitespace. 0 for blank text. */
const WORD_COUNT = {
  sqlite: (col: string) => {
    // SQLite has no regex: three passes fold runs of up to 8 spaces into one.
    let flat = `replace(replace(replace(${col}, char(13), ' '), char(10), ' '), char(9), ' ')`;
    for (let i = 0; i < 3; i++) flat = `replace(${flat}, '  ', ' ')`;
    flat = `trim(${flat})`;
    return `CASE WHEN length(${flat}) > 0 THEN length(${flat}) - length(replace(${flat}, ' ', '')) + 1 ELSE 0 END`;
  },
  postgres: (col: string) =>
    `COALESCE(array_length(regexp_split_to_array(NULLIF(btrim(${col}), ''), '\\s+'), 1), 0)`,
};

export interface TalliesRow {
  /** Typed asks (see `TYPED`) by people in the window. */
  typedAsks: number;
  typedWords: number;
  /** Output tokens of the sessions of those asks and of their direct child tasks. */
  writtenTokens: number;
  /** Completed tasks of the window with one or more sessions. */
  finishedTasks: number;
  /** Median tokens (all four kinds) over those tasks. Null when none. */
  medianTaskTokens: number | null;
  /** Steering messages people sent to running tasks. */
  steering: number;
  /** Approval requests a person answered (`resolvedBy` is a user id). */
  approvals: number;
}

function swarmTalliesSql(d: DbQueryDialect): string {
  const notInherited =
    d === "sqlite"
      ? `COALESCE("requestedByUserIdInherited", 0) = 0`
      : `NOT COALESCE("requestedByUserIdInherited", false)`;
  const typed = `ty AS (SELECT id, task FROM agent_tasks WHERE ${TYPED()} AND "requestedByUserId" IS NOT NULL AND ${notInherited} AND ${NOT_HUMAN_FREE[d]()} AND ${WINDOW[d]()})`;
  const family = `fam AS (SELECT id FROM ty UNION SELECT c.id FROM agent_tasks c JOIN ty ON c."parentTaskId" = ty.id)`;
  const perTask = `pt AS (SELECT sc."taskId" AS id, SUM(${TOKENS.replace(/"(\w+Tokens)"/g, 'sc."$1"')}) AS tok FROM session_costs sc JOIN agent_tasks t ON t.id = sc."taskId" WHERE t.status = 'completed' AND ${WINDOW[d]("t.")} GROUP BY 1)`;
  // Both engines take the lower middle, as `medianTask` does.
  const median =
    d === "sqlite"
      ? `(SELECT tok FROM pt ORDER BY tok LIMIT 1 OFFSET (SELECT (COUNT(*) - 1) / 2 FROM pt))`
      : `(SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY tok) FROM pt)`;
  const steering = `(SELECT COUNT(*) FROM task_steering_messages WHERE created_by_kind = 'user' AND ${DATETIME_WINDOW[d]("created_at")})`;
  const approvals = `(SELECT COUNT(*) FROM approval_requests WHERE "resolvedAt" IS NOT NULL AND "resolvedBy" IN (SELECT id FROM users) AND ${DATETIME_WINDOW[d]('"createdAt"')})`;
  return `WITH ${typed}, ${family}, ${perTask} SELECT (SELECT COUNT(*) FROM ty) AS "typedAsks", (SELECT COALESCE(SUM(${WORD_COUNT[d]("task")}), 0) FROM ty) AS "typedWords", (SELECT COALESCE(SUM(sc."outputTokens"), 0) FROM session_costs sc JOIN fam ON fam.id = sc."taskId") AS "writtenTokens", (SELECT COUNT(*) FROM pt) AS "finishedTasks", ${median} AS "medianTaskTokens", ${steering} AS steering, ${approvals} AS approvals`;
}

/** One row of swarm-wide tallies: typed words and the words written back, tokens per task, steering, approvals. */
export const swarmTallies: WrappedSql<TalliesRow> = {
  name: "swarmTallies",
  params: ["from", "to"],
  sql: { sqlite: swarmTalliesSql("sqlite"), postgres: swarmTalliesSql("postgres") },
  parse: (r) => ({
    typedAsks: num(r.typedAsks),
    typedWords: num(r.typedWords),
    writtenTokens: num(r.writtenTokens),
    finishedTasks: num(r.finishedTasks),
    medianTaskTokens: numOrNull(r.medianTaskTokens),
    steering: num(r.steering),
    approvals: num(r.approvals),
  }),
};

export interface HarnessRow {
  harness: string | null;
  tasks: number;
  /** The same on every row: parent and child tasks on different harnesses. */
  handoffs: number;
}

function harnessMixSql(d: DbQueryDialect): string {
  const handoffs = `(SELECT COUNT(*) FROM agent_tasks c JOIN agent_tasks pt ON pt.id = c."parentTaskId" WHERE ${WINDOW[d]("c.")} AND c.provider IS NOT NULL AND pt.provider IS NOT NULL AND c.provider <> pt.provider)`;
  return `SELECT provider AS harness, COUNT(*) AS tasks, ${handoffs} AS handoffs FROM agent_tasks WHERE "agentId" IS NOT NULL AND ${WINDOW[d]()} GROUP BY 1`;
}

/** Tasks per harness (`provider`), and the cross-harness handoffs. */
export const harnessMix: WrappedSql<HarnessRow> = {
  name: "harnessMix",
  params: ["from", "to"],
  sql: { sqlite: harnessMixSql("sqlite"), postgres: harnessMixSql("postgres") },
  parse: (r) => ({ harness: strOrNull(r.harness), tasks: num(r.tasks), handoffs: num(r.handoffs) }),
};

// ---- Together ----

export interface ThreadsRow {
  threads: number;
  shared: number;
  /** The crowded thread: null when no thread has 2 people. */
  people: number | null;
  tasks: number | null;
  /** Comma-separated user ids of the crowded thread, most tasks first. */
  users: string | null;
  title: string | null;
  head: string | null;
}

/** Slack threads with the people behind their tasks (human tasks only). */
function threadPeopleCte(d: DbQueryDialect): string {
  return `tu AS (SELECT "slackChannelId" AS c, "slackThreadTs" AS ts, "requestedByUserId" AS u, COUNT(*) AS n FROM agent_tasks WHERE "slackThreadTs" IS NOT NULL AND "slackChannelId" IS NOT NULL AND "requestedByUserId" IS NOT NULL AND ${NOT_HUMAN_FREE[d]()} AND ${WINDOW[d]()} GROUP BY 1, 2, 3)`;
}

function threadsTogetherSql(d: DbQueryDialect): string {
  const th = `th AS (SELECT c, ts, COUNT(*) AS people, SUM(n) AS tasks FROM tu GROUP BY 1, 2)`;
  const top = `top AS (SELECT c, ts, people, tasks FROM th WHERE people >= 2 ORDER BY people DESC, tasks DESC, ts LIMIT 1)`;
  const inThread = `x."slackChannelId" = top.c AND x."slackThreadTs" = top.ts`;
  const users =
    d === "sqlite"
      ? `(SELECT group_concat(o.u, ',') FROM (SELECT u FROM tu WHERE tu.c = top.c AND tu.ts = top.ts ORDER BY n DESC, u) AS o)`
      : `(SELECT string_agg(tu.u, ',' ORDER BY tu.n DESC, tu.u) FROM tu WHERE tu.c = top.c AND tu.ts = top.ts)`;
  const title = `(SELECT x.title FROM agent_tasks x WHERE ${inThread} AND x.title IS NOT NULL AND x.title <> '' ORDER BY x."createdAt", x.id LIMIT 1)`;
  const head = `(SELECT substr(x.task, 1, ${HEAD_CHARS}) FROM agent_tasks x WHERE ${inThread} ORDER BY x."createdAt", x.id LIMIT 1)`;
  return `WITH ${threadPeopleCte(d)}, ${th}, ${top} SELECT (SELECT COUNT(*) FROM th) AS threads, (SELECT COUNT(*) FROM th WHERE people >= 2) AS shared, top.people AS people, top.tasks AS tasks, ${users} AS users, ${title} AS title, ${head} AS head FROM (SELECT 1 AS one) AS one LEFT JOIN top ON 1 = 1`;
}

/** One row: Slack threads with a person, threads with 2 or more, and the most crowded one. */
export const threadsTogether: WrappedSql<ThreadsRow> = {
  name: "threadsTogether",
  params: ["from", "to"],
  sql: { sqlite: threadsTogetherSql("sqlite"), postgres: threadsTogetherSql("postgres") },
  parse: (r) => ({
    threads: num(r.threads),
    shared: num(r.shared),
    people: numOrNull(r.people),
    tasks: numOrNull(r.tasks),
    users: strOrNull(r.users),
    title: textOrNull(r.title),
    head: textOrNull(r.head),
  }),
};

/** A pair needs this many shared Slack threads to count as buddies. */
export const MIN_BUDDY_THREADS = 5;

export interface PairRow {
  userA: string;
  userB: string;
  threads: number;
}

function buddyPairsSql(d: DbQueryDialect): string {
  return `WITH ${threadPeopleCte(d)} SELECT a.u AS "userA", b.u AS "userB", COUNT(*) AS threads FROM tu a JOIN tu b ON a.c = b.c AND a.ts = b.ts AND a.u < b.u GROUP BY 1, 2 HAVING COUNT(*) >= ${MIN_BUDDY_THREADS} ORDER BY 3 DESC, 1, 2 LIMIT 50`;
}

/** Pairs of people in 5 or more of the same Slack threads, most first. */
export const buddyPairs: WrappedSql<PairRow> = {
  name: "buddyPairs",
  params: ["from", "to"],
  sql: { sqlite: buddyPairsSql("sqlite"), postgres: buddyPairsSql("postgres") },
  parse: (r) => ({
    userA: String(r.userA ?? ""),
    userB: String(r.userB ?? ""),
    threads: num(r.threads),
  }),
};

// ---- Records ----

/** One record candidate. `head` is the raw start of a task, or the last version for `versions`. */
export interface RecordRow {
  kind: string;
  title: string | null;
  head: string | null;
  source: string | null;
  value: number | null;
  detail: number | null;
}

const parseRecord = (r: Record<string, unknown>): RecordRow => ({
  kind: String(r.kind ?? ""),
  title: textOrNull(r.title),
  head: textOrNull(r.head),
  source: strOrNull(r.source),
  value: numOrNull(r.value),
  detail: numOrNull(r.detail),
});

const RECORD_COLUMNS = (
  kind: string,
  title: string,
  head: string,
  source: string,
  value: string,
  detail: string,
) =>
  `'${kind}' AS kind, ${title} AS title, ${head} AS head, ${source} AS source, ${value} AS value, ${detail} AS detail`;

function taskRecordsSql(d: DbQueryDialect): string {
  const w = WINDOW[d]();
  const head = `substr(task, 1, ${HEAD_CHARS})`;
  const hours = TASK_HOURS[d];
  const longest = `SELECT ${RECORD_COLUMNS("longest-task", "title", head, "source", hours, NULL_NUM)} FROM agent_tasks WHERE status = 'completed' AND "finishedAt" IS NOT NULL AND ${w} ORDER BY 5 DESC LIMIT 1`;
  // The fastest answer to a person: a finished ask that ran a model session (a no-op task has none).
  const fastest = `SELECT ${RECORD_COLUMNS("fastest-task", "title", head, "source", `${hours} * 3600.0`, NULL_NUM)} FROM agent_tasks t WHERE status = 'completed' AND "agentId" IS NOT NULL AND "finishedAt" > "createdAt" AND "requestedByUserId" IS NOT NULL AND ${NOT_HUMAN_FREE[d]()} AND ${w} AND EXISTS (SELECT 1 FROM session_costs sc WHERE sc."taskId" = t.id) ORDER BY 5 LIMIT 1`;
  const costliest = `SELECT ${RECORD_COLUMNS("costliest-task", "t.title", `substr(t.task, 1, ${HEAD_CHARS})`, "t.source", "c.usd", "c.sessions")} FROM (SELECT "taskId", SUM("totalCostUsd") AS usd, COUNT(*) AS sessions FROM session_costs WHERE "taskId" IS NOT NULL AND ${w} GROUP BY 1 ORDER BY 2 DESC LIMIT 1) AS c LEFT JOIN agent_tasks t ON t.id = c."taskId"`;
  const schedule = `SELECT ${RECORD_COLUMNS("top-schedule", "s.name", NULL_TEXT, "'schedule'", "top.runs", NULL_NUM)} FROM (SELECT "scheduleId", COUNT(*) AS runs FROM agent_tasks WHERE "scheduleId" IS NOT NULL AND ${w} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 1) AS top LEFT JOIN scheduled_tasks s ON s.id = top."scheduleId"`;
  const version = (order: string) =>
    `(SELECT "swarmVersion" FROM agent_tasks WHERE "swarmVersion" IS NOT NULL AND "swarmVersion" <> '' AND ${w} ORDER BY "createdAt" ${order} LIMIT 1)`;
  const versions = `SELECT ${RECORD_COLUMNS("versions", version("ASC"), version("DESC"), NULL_TEXT, `COUNT(DISTINCT NULLIF("swarmVersion", ''))`, NULL_NUM)} FROM agent_tasks WHERE ${w}`;
  return [
    arm(longest, "a"),
    arm(fastest, "b"),
    arm(costliest, "c"),
    arm(schedule, "s"),
    arm(versions, "v"),
  ].join(" UNION ALL ");
}

/** The task records: longest, fastest, costliest, the busiest schedule, and the versions lived through. */
export const taskRecords: WrappedSql<RecordRow> = {
  name: "taskRecords",
  params: ["from", "to"],
  sql: { sqlite: taskRecordsSql("sqlite"), postgres: taskRecordsSql("postgres") },
  parse: parseRecord,
};

function buildRecordsSql(d: DbQueryDialect): string {
  const pagesWindow = DATETIME_WINDOW[d]('"createdAt"');
  const page = `SELECT ${RECORD_COLUMNS("most-viewed-page", "title", NULL_TEXT, NULL_TEXT, "view_count", NULL_NUM)} FROM pages WHERE ${pagesWindow} ORDER BY view_count DESC, id LIMIT 1`;
  // Columns over every model of the app's schema: apps have no relations, so models and columns are the data model.
  const app =
    d === "sqlite"
      ? `SELECT ${RECORD_COLUMNS("complex-app", "a.name", NULL_TEXT, NULL_TEXT, "(SELECT COUNT(*) FROM json_each(a.definition, '$.models') m, json_each(m.value, '$.columns') c)", "(SELECT COUNT(*) FROM json_each(a.definition, '$.models'))")} FROM apps a WHERE json_valid(a.definition) AND ${DATETIME_WINDOW.sqlite("a.created_at")} ORDER BY 5 DESC, 6 DESC LIMIT 1`
      : `SELECT ${RECORD_COLUMNS("complex-app", "a.name", NULL_TEXT, NULL_TEXT, "(SELECT COUNT(*) FROM jsonb_each(a.definition -> 'models') m, jsonb_object_keys(CASE WHEN jsonb_typeof(m.value -> 'columns') = 'object' THEN m.value -> 'columns' ELSE '{}'::jsonb END) c)", "(SELECT COUNT(*) FROM jsonb_each(a.definition -> 'models'))")} FROM apps a WHERE jsonb_typeof(a.definition -> 'models') = 'object' AND ${DATETIME_WINDOW.postgres("a.created_at")} ORDER BY 5 DESC, 6 DESC LIMIT 1`;
  return [arm(page, "pg"), arm(app, "ap")].join(" UNION ALL ");
}

/** Built things: the most viewed page and the app with the largest data model, both made in the year. */
export const buildRecords: WrappedSql<RecordRow> = {
  name: "buildRecords",
  params: ["from", "to"],
  sql: { sqlite: buildRecordsSql("sqlite"), postgres: buildRecordsSql("postgres") },
  parse: parseRecord,
};

/** A forgotten skill: no use in this many days before the window end. */
export const FORGOTTEN_SKILL_DAYS = 30;

function skillRecordsSql(d: DbQueryDialect): string {
  const notSeeded =
    d === "sqlite"
      ? `COALESCE(s."systemDefault", 0) = 0`
      : `NOT COALESCE(s."systemDefault", false)`;
  const firstWeek =
    d === "sqlite"
      ? `(SELECT COUNT(*) FROM skill_invocations i WHERE i."skillId" = s.id AND julianday(i."createdAt") >= julianday(s."createdAt") AND julianday(i."createdAt") < julianday(s."createdAt") + 7)`
      : `(SELECT COUNT(*) FROM skill_invocations i WHERE i."skillId" = s.id AND i."createdAt" >= s."createdAt" AND i."createdAt" < s."createdAt" + interval '7 days')`;
  const fast = `SELECT ${RECORD_COLUMNS("fast-skill", "s.name", NULL_TEXT, NULL_TEXT, firstWeek, 's."invocationCount"')} FROM skills s WHERE ${notSeeded} AND ${DATETIME_WINDOW[d]('s."createdAt"')} ORDER BY 5 DESC, s.id LIMIT 1`;
  const idleDays =
    d === "sqlite"
      ? `(julianday(?2) - julianday(s."lastInvokedAt"))`
      : `(EXTRACT(EPOCH FROM ($2::timestamptz - s."lastInvokedAt")) / 86400.0)`;
  const forgotten = `SELECT ${RECORD_COLUMNS("forgotten-skill", "s.name", NULL_TEXT, NULL_TEXT, 's."invocationCount"', idleDays)} FROM skills s WHERE ${notSeeded} AND s."invocationCount" >= 20 AND ${DATETIME_WINDOW[d]('s."lastInvokedAt"')} AND ${idleDays} >= ${FORGOTTEN_SKILL_DAYS} ORDER BY 5 DESC, s.id LIMIT 1`;
  return [arm(fast, "f"), arm(forgotten, "g")].join(" UNION ALL ");
}

/**
 * Skills: the one used most in its first 7 days (created in the year), and the
 * one used most (all time) whose last use in the year was 30 or more days
 * before the window end. Seeded skills are left out.
 */
export const skillRecords: WrappedSql<RecordRow> = {
  name: "skillRecords",
  params: ["from", "to"],
  sql: { sqlite: skillRecordsSql("sqlite"), postgres: skillRecordsSql("postgres") },
  parse: parseRecord,
};

export interface CommentsRow {
  /** The person behind the review task the comments went to. Null when unknown. */
  userId: string | null;
  comments: number;
}

function combCommentsSql(d: DbQueryDialect): string {
  const taskId =
    d === "sqlite" ? `json_extract(k.value, '$.taskId')` : `(k.value::jsonb ->> 'taskId')`;
  return `SELECT t."requestedByUserId" AS "userId", COUNT(*) AS comments FROM kv_entries k LEFT JOIN agent_tasks t ON t.id = ${taskId} WHERE k.namespace = 'comb:sent' AND k.value_type = 'json' AND ${KV_WINDOW[d]("k.")} GROUP BY 1`;
}

/** agent-fs comments sent to the swarm for review, per person behind the review task. */
export const combComments: WrappedSql<CommentsRow> = {
  name: "combComments",
  params: ["from", "to"],
  sql: { sqlite: combCommentsSql("sqlite"), postgres: combCommentsSql("postgres") },
  parse: (r) => ({ userId: strOrNull(r.userId), comments: num(r.comments) }),
};

// ---- Memory ----

export interface MemoryFactRow {
  kind: string;
  title: string | null;
  value: number | null;
  extra: number | null;
  extra2: number | null;
}

function memoryFactsSql(d: DbQueryDialect): string {
  const to = d === "sqlite" ? "?2" : "$2::timestamptz";
  const live = (p = "") =>
    `(${p}"expiresAt" IS NULL OR ${p}"expiresAt" >= ${to}) AND ${p}"createdAt" < ${to} AND substr(COALESCE(${p}"agentId", ''), 1, 10) <> 'extension:'`;
  const cols = (kind: string, title: string, value: string, extra: string, extra2: string) =>
    `'${kind}' AS kind, ${title} AS title, ${value} AS value, ${extra} AS extra, ${extra2} AS extra2`;
  const ratings = (sign: string) =>
    `(SELECT COUNT(*) FROM memory_rating r WHERE r."memoryId" = m.id AND r.signal ${sign} 0)`;
  const stats = `SELECT ${cols("stats", NULL_TEXT, "COUNT(*)", `SUM(CASE WHEN ${WINDOW[d]()} THEN 1 ELSE 0 END)`, `SUM(CASE WHEN key LIKE '/longterm/%' THEN 1 ELSE 0 END)`)} FROM agent_memory WHERE ${live()}`;
  const recalled = `SELECT ${cols("recalled", "name", '"accessCount"', NULL_NUM, NULL_NUM)} FROM agent_memory WHERE ${live()} ORDER BY "accessCount" DESC, id LIMIT 1`;
  const useful = `SELECT ${cols("useful", "m.name", ratings(">"), "m.alpha", "m.beta")} FROM agent_memory m WHERE ${live("m.")} AND m.alpha > m.beta ORDER BY m.alpha DESC, m.id LIMIT 1`;
  const least = `SELECT ${cols("least", "m.name", ratings("<"), "m.alpha", "m.beta")} FROM agent_memory m WHERE ${live("m.")} AND m.alpha + m.beta >= 12 ORDER BY m.alpha / (m.alpha + m.beta), m.beta DESC, m.id LIMIT 1`;
  return [arm(stats, "s"), arm(recalled, "r"), arm(useful, "u"), arm(least, "l")].join(
    " UNION ALL ",
  );
}

/**
 * Memory rows: `stats` (live, learned in the window, curated), the most
 * recalled, the most useful (highest alpha) and the least useful (lowest
 * Beta mean with 12+ rating weight). Live means not expired at the window end.
 */
export const memoryFacts: WrappedSql<MemoryFactRow> = {
  name: "memoryFacts",
  params: ["from", "to"],
  sql: { sqlite: memoryFactsSql("sqlite"), postgres: memoryFactsSql("postgres") },
  parse: (r) => ({
    kind: String(r.kind ?? ""),
    title: textOrNull(r.title),
    value: numOrNull(r.value),
    extra: numOrNull(r.extra),
    extra2: numOrNull(r.extra2),
  }),
};

export interface RatingRow {
  source: string;
  events: number;
  positive: number;
}

/** Rating events of the year per rater, with the positive ones. */
export const memoryRatings: WrappedSql<RatingRow> = {
  name: "memoryRatings",
  params: ["from", "to"],
  sql: {
    sqlite: `SELECT source AS source, COUNT(*) AS events, SUM(CASE WHEN signal > 0 THEN 1 ELSE 0 END) AS positive FROM memory_rating WHERE ${WINDOW.sqlite()} GROUP BY 1`,
    postgres: `SELECT source AS source, COUNT(*) AS events, SUM(CASE WHEN signal > 0 THEN 1 ELSE 0 END) AS positive FROM memory_rating WHERE ${WINDOW.postgres()} GROUP BY 1`,
  },
  parse: (r) => ({
    source: String(r.source ?? ""),
    events: num(r.events),
    positive: num(r.positive),
  }),
};

export interface DreamingRow {
  kind: string | null;
  changes: number;
  /** Sum of the negative `netChars` of the kind. */
  charsCut: number;
  /** Sum of the positive `netChars` of the kind. */
  charsAdded: number;
  /** The same on every row: nights with a ledger. */
  nights: number;
}

function dreamingLedgerSql(d: DbQueryDialect): string {
  const ledger = (alias: string) =>
    `${alias}.namespace = 'dreaming-v2' AND ${alias}.key LIKE 'ledger:%' AND ${KV_WINDOW[d](`${alias}.`)}`;
  const nights = `(SELECT COUNT(*) FROM kv_entries n WHERE ${ledger("n")})`;
  if (d === "sqlite") {
    const net = `CAST(json_extract(a.value, '$.netChars') AS REAL)`;
    return `SELECT json_extract(a.value, '$.kind') AS kind, COUNT(*) AS changes, COALESCE(SUM(CASE WHEN ${net} < 0 THEN ${net} ELSE 0 END), 0) AS "charsCut", COALESCE(SUM(CASE WHEN ${net} > 0 THEN ${net} ELSE 0 END), 0) AS "charsAdded", ${nights} AS nights FROM kv_entries k, json_each(k.value, '$.applied') a WHERE json_valid(k.value) AND ${ledger("k")} GROUP BY 1`;
  }
  const net = `(a.value ->> 'netChars')::numeric`;
  const applied = `CASE WHEN jsonb_typeof(k.value::jsonb -> 'applied') = 'array' THEN k.value::jsonb -> 'applied' ELSE '[]'::jsonb END`;
  return `SELECT a.value ->> 'kind' AS kind, COUNT(*) AS changes, COALESCE(SUM(CASE WHEN ${net} < 0 THEN ${net} ELSE 0 END), 0) AS "charsCut", COALESCE(SUM(CASE WHEN ${net} > 0 THEN ${net} ELSE 0 END), 0) AS "charsAdded", ${nights} AS nights FROM kv_entries k CROSS JOIN LATERAL jsonb_array_elements(${applied}) AS a(value) WHERE ${ledger("k")} GROUP BY 1`;
}

/** Changes the dreaming workflow applied, per kind, from its nightly ledgers in `kv_entries`. */
export const dreamingLedger: WrappedSql<DreamingRow> = {
  name: "dreamingLedger",
  params: ["from", "to"],
  sql: { sqlite: dreamingLedgerSql("sqlite"), postgres: dreamingLedgerSql("postgres") },
  parse: (r) => ({
    kind: strOrNull(r.kind),
    changes: num(r.changes),
    charsCut: num(r.charsCut),
    charsAdded: num(r.charsAdded),
    nights: num(r.nights),
  }),
};

// ---- Person ----

function personModelsSql(d: DbQueryDialect): string {
  return `SELECT sc.model AS model, COUNT(*) AS sessions, COALESCE(SUM(${TOKENS.replace(/"(\w+Tokens)"/g, 'sc."$1"')}), 0) AS tokens FROM session_costs sc JOIN agent_tasks t ON t.id = sc."taskId" WHERE t."requestedByUserId" = ${p(d, 3)} AND ${NOT_HUMAN_FREE[d]("t.")} AND ${WINDOW[d]("t.")} AND sc.model IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 100`;
}

export interface ModelRow {
  model: string | null;
  sessions: number;
  tokens: number;
}

/** Sessions and tokens per raw model id on the tasks of one person. */
export const personModels: WrappedSql<ModelRow> = {
  name: "personModels",
  params: ["from", "to", "user"],
  sql: { sqlite: personModelsSql("sqlite"), postgres: personModelsSql("postgres") },
  parse: (r) => ({ model: strOrNull(r.model), sessions: num(r.sessions), tokens: num(r.tokens) }),
};

function personTopAgentSql(d: DbQueryDialect): string {
  return `SELECT "agentId" AS "agentId", COUNT(*) AS tasks FROM agent_tasks WHERE "requestedByUserId" = ${p(d, 3)} AND "agentId" IS NOT NULL AND ${NOT_HUMAN_FREE[d]()} AND ${WINDOW[d]()} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${TOP_AGENT_ROWS}`;
}

/** Enough rows to step past the lead agents, which the caller drops. */
const TOP_AGENT_ROWS = 10;

/** The agents that ran the most tasks of one person, most first. */
export const personTopAgent: WrappedSql<{ agentId: string; tasks: number }> = {
  name: "personTopAgent",
  params: ["from", "to", "user"],
  sql: { sqlite: personTopAgentSql("sqlite"), postgres: personTopAgentSql("postgres") },
  parse: (r) => ({ agentId: String(r.agentId ?? ""), tasks: num(r.tasks) }),
};

export interface AskMixRow {
  source: string | null;
  /** `auto` (from a schedule or workflow), `research` (research or report), `bug`, or `other`. */
  bucket: string;
  asks: number;
  /** Asks with no repository. */
  noRepo: number;
  /** Characters of the typed asks (dashboard and chat, no page feedback template). 0 in the swarm query. */
  chars: number;
  /** Words of the typed asks (`WORD_COUNT`). 0 in the swarm query. */
  words: number;
}

function askMixSql(d: DbQueryDialect, person: boolean): string {
  const bucket = `CASE WHEN "scheduleId" IS NOT NULL OR "workflowRunId" IS NOT NULL THEN 'auto' WHEN "taskType" IN ('research', 'report') THEN 'research' WHEN "taskType" = 'bug' THEN 'bug' ELSE 'other' END`;
  const who = person
    ? DIRECT_ASK[d](3)
    : `"requestedByUserId" IS NOT NULL AND ${d === "sqlite" ? `COALESCE("requestedByUserIdInherited", 0) = 0` : `NOT COALESCE("requestedByUserIdInherited", false)`} AND ${NOT_HUMAN_FREE[d]()}`;
  // CASE reads `task` only for the typed rows, so the wide column stays unread elsewhere.
  const typed = person
    ? `SUM(CASE WHEN ${TYPED()} THEN length(task) ELSE 0 END) AS chars, SUM(CASE WHEN ${TYPED()} THEN ${WORD_COUNT[d]("task")} ELSE 0 END) AS words`
    : "0 AS chars, 0 AS words";
  return `SELECT source AS source, ${bucket} AS bucket, COUNT(*) AS asks, SUM(CASE WHEN NULLIF("vcsRepo", '') IS NULL THEN 1 ELSE 0 END) AS "noRepo", ${typed} FROM agent_tasks WHERE ${who} AND ${WINDOW[d]()} GROUP BY 1, 2`;
}

const parseAskMix = (r: Record<string, unknown>): AskMixRow => ({
  source: strOrNull(r.source),
  bucket: String(r.bucket ?? "other"),
  asks: num(r.asks),
  noRepo: num(r.noRepo),
  chars: num(r.chars),
  words: num(r.words),
});

/** Direct asks of one person per (source, bucket), with the words of the typed ones. */
export const personAskMix: WrappedSql<AskMixRow> = {
  name: "personAskMix",
  params: ["from", "to", "user"],
  sql: { sqlite: askMixSql("sqlite", true), postgres: askMixSql("postgres", true) },
  parse: parseAskMix,
};

/** Direct asks of everyone per (source, bucket): the team a persona must stand out from. */
export const swarmAskMix: WrappedSql<AskMixRow> = {
  name: "swarmAskMix",
  params: ["from", "to"],
  sql: { sqlite: askMixSql("sqlite", false), postgres: askMixSql("postgres", false) },
  parse: parseAskMix,
};

export interface EngagementRow {
  steering: number;
  approvals: number;
}

function personEngagementSql(d: DbQueryDialect): string {
  const user = p(d, 3);
  const steering = `(SELECT COUNT(*) FROM task_steering_messages WHERE created_by_kind = 'user' AND created_by_user_id = ${user} AND ${DATETIME_WINDOW[d]("created_at")})`;
  // `resolvedBy` holds a user id only when a person answered (also "operator" or an agent name).
  const approvals = `(SELECT COUNT(*) FROM approval_requests WHERE "resolvedBy" = ${user} AND "resolvedAt" IS NOT NULL AND ${DATETIME_WINDOW[d]('"createdAt"')})`;
  return `SELECT ${steering} AS steering, ${approvals} AS approvals`;
}

/** Steering messages one person sent to running tasks, and the approvals they answered. */
export const personEngagement: WrappedSql<EngagementRow> = {
  name: "personEngagement",
  params: ["from", "to", "user"],
  sql: { sqlite: personEngagementSql("sqlite"), postgres: personEngagementSql("postgres") },
  parse: (r) => ({ steering: num(r.steering), approvals: num(r.approvals) }),
};

export interface HabitsRow {
  userId: string;
  /** Direct asks. */
  asks: number;
  /** Direct asks from 00:00 to 06:00, local. */
  night: number;
  /** Direct asks from 05:00 to 09:00, local. */
  early: number;
  /** Direct asks on Saturday or Sunday, local. */
  weekend: number;
  /** Local days with a direct ask. */
  activeDays: number;
  /** Direct asks on the person's biggest local day. */
  biggestDay: number;
  /** Every task of the person, direct and inherited. */
  tasks: number;
  /** Distinct agents on those tasks. */
  agents: number;
  /** Distinct PR and MR links on those tasks. */
  prLinks: number;
  /** Steering messages the person sent to running tasks. */
  steering: number;
}

function habitsSql(d: DbQueryDialect): string {
  const notInherited =
    d === "sqlite"
      ? `COALESCE("requestedByUserIdInherited", 0) = 0`
      : `NOT COALESCE("requestedByUserIdInherited", false)`;
  const hour = d === "sqlite" ? "CAST(strftime('%H', l) AS INTEGER)" : "EXTRACT(HOUR FROM l)";
  const weekday = d === "sqlite" ? "CAST(strftime('%w', l) AS INTEGER)" : "EXTRACT(DOW FROM l)";
  const day = d === "sqlite" ? "date(l)" : "to_char(l, 'YYYY-MM-DD')";
  const someone = `"requestedByUserId" IS NOT NULL AND ${NOT_HUMAN_FREE[d]()} AND ${WINDOW[d]()}`;
  return [
    `WITH d AS (SELECT "requestedByUserId" AS u, ${LOCAL[d](3)} AS l FROM agent_tasks WHERE ${someone} AND ${notInherited})`,
    `, h AS (SELECT u, COUNT(*) AS asks, SUM(CASE WHEN ${hour} < 6 THEN 1 ELSE 0 END) AS night, SUM(CASE WHEN ${hour} >= 5 AND ${hour} < 9 THEN 1 ELSE 0 END) AS early, SUM(CASE WHEN ${weekday} IN (0, 6) THEN 1 ELSE 0 END) AS weekend, COUNT(DISTINCT ${day}) AS "activeDays" FROM d GROUP BY u)`,
    `, b AS (SELECT u, MAX(n) AS "biggestDay" FROM (SELECT u, ${day} AS day, COUNT(*) AS n FROM d GROUP BY 1, 2) AS x GROUP BY u)`,
    `, k AS (SELECT "requestedByUserId" AS u, COUNT(*) AS tasks, COUNT(DISTINCT "agentId") AS agents FROM agent_tasks WHERE ${someone} GROUP BY 1)`,
    `, pr AS (SELECT t."requestedByUserId" AS u, COUNT(DISTINCT CASE WHEN ${PR_URL} THEN a.url END) AS "prLinks" FROM task_attachments a JOIN agent_tasks t ON t.id = a.task_id WHERE t."requestedByUserId" IS NOT NULL AND ${NOT_HUMAN_FREE[d]("t.")} AND ${WINDOW[d]("t.")} GROUP BY 1)`,
    `, s AS (SELECT created_by_user_id AS u, COUNT(*) AS steering FROM task_steering_messages WHERE created_by_kind = 'user' AND created_by_user_id IS NOT NULL AND ${DATETIME_WINDOW[d]("created_at")} GROUP BY 1)`,
    ` SELECT h.u AS "userId", h.asks AS asks, h.night AS night, h.early AS early, h.weekend AS weekend, h."activeDays" AS "activeDays", b."biggestDay" AS "biggestDay", COALESCE(k.tasks, 0) AS tasks, COALESCE(k.agents, 0) AS agents, COALESCE(pr."prLinks", 0) AS "prLinks", COALESCE(s.steering, 0) AS steering`,
    ` FROM h LEFT JOIN b ON b.u = h.u LEFT JOIN k ON k.u = h.u LEFT JOIN pr ON pr.u = h.u LEFT JOIN s ON s.u = h.u ORDER BY 2 DESC, 1`,
  ].join("");
}

/**
 * The persona signals of every person with a direct ask, one row each: the
 * team a persona is measured against. Same definitions as the person queries.
 */
export const peopleHabits: WrappedSql<HabitsRow> = {
  name: "peopleHabits",
  params: ["from", "to", "zone"],
  sql: { sqlite: habitsSql("sqlite"), postgres: habitsSql("postgres") },
  parse: (r) => ({
    userId: String(r.userId ?? ""),
    asks: num(r.asks),
    night: num(r.night),
    early: num(r.early),
    weekend: num(r.weekend),
    activeDays: num(r.activeDays),
    biggestDay: num(r.biggestDay),
    tasks: num(r.tasks),
    agents: num(r.agents),
    prLinks: num(r.prLinks),
    steering: num(r.steering),
  }),
};

export const EXTRA_QUERIES: readonly WrappedSql<unknown>[] = [
  modelsByMonth,
  tokenDays,
  swarmTallies,
  harnessMix,
  threadsTogether,
  buddyPairs,
  taskRecords,
  buildRecords,
  skillRecords,
  combComments,
  memoryFacts,
  memoryRatings,
  dreamingLedger,
  personModels,
  personTopAgent,
  personAskMix,
  swarmAskMix,
  personEngagement,
  peopleHabits,
];
