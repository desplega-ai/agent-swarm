// Every Wrapped SQL text, one per dialect, with its params and a typed row parser.
//
// Params are positional and numbered: `?1` on SQLite, `$1` on PostgreSQL. Both
// engines read the same list, and a query lists only the params it uses
// (PostgreSQL rejects a param it cannot type). SQLite keeps timestamps as ISO
// text, so a range compares as text; `pages."createdAt"` is the exception
// (`YYYY-MM-DD HH:MM:SS`) and goes through `datetime()`. Local days and hours
// shift the UTC instant by the viewer's offset in minutes.

import type { DbQueryDialect } from "../../../api/types";

export type ParamName = "from" | "to" | "offset" | "user";

export interface WrappedSql<Row> {
  name: string;
  /** The value of `?n` / `$n` is `params[n - 1]`. */
  params: readonly ParamName[];
  sql: Record<DbQueryDialect, string>;
  parse: (row: Record<string, unknown>) => Row;
}

// ---- Row value parsers. PostgreSQL may send bigint and numeric as text. ----

export function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function num(value: unknown): number {
  return numOrNull(value) ?? 0;
}

export function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** `columns` + `rows` of a db-query answer as one object per row. */
export function rowObjects(columns: readonly string[], rows: readonly unknown[][]) {
  return rows.map((row) => Object.fromEntries(columns.map((column, i) => [column, row[i]])));
}

// ---- Shared SQL fragments ----

/** `createdAt` of `alias` inside [from, to). Params 1 and 2. */
const WINDOW = {
  sqlite: (alias = "") => `${alias}"createdAt" >= ?1 AND ${alias}"createdAt" < ?2`,
  postgres: (alias = "") =>
    `${alias}"createdAt" >= $1::timestamptz AND ${alias}"createdAt" < $2::timestamptz`,
};

/** `createdAt` of `alias` as a local timestamp, offset in param `p`. */
const LOCAL = {
  sqlite: (p: number, alias = "") => `datetime(${alias}"createdAt", ?${p} || ' minutes')`,
  postgres: (p: number, alias = "") =>
    `((${alias}"createdAt" AT TIME ZONE 'UTC') + make_interval(mins => $${p}::int))`,
};

const LOCAL_DAY = {
  sqlite: (p: number) => `date(${LOCAL.sqlite(p)})`,
  postgres: (p: number) => `to_char(${LOCAL.postgres(p)}, 'YYYY-MM-DD')`,
};

/** Weekday (0 = Sunday) and hour columns of a local timestamp `l`. */
const WEEKDAY_HOUR = {
  sqlite:
    "CAST(strftime('%w', l) AS INTEGER) AS weekday, CAST(strftime('%H', l) AS INTEGER) AS hour",
  postgres: "EXTRACT(DOW FROM l)::int AS weekday, EXTRACT(HOUR FROM l)::int AS hour",
};

const NOT_HUMAN_FREE = {
  sqlite: (alias = "") => `COALESCE(${alias}"isHumanFree", 0) = 0`,
  postgres: (alias = "") => `NOT COALESCE(${alias}"isHumanFree", false)`,
};

/** A task the user in param `p` started directly: not inherited, not human-free. */
const DIRECT_ASK = {
  sqlite: (p: number) =>
    `"requestedByUserId" = ?${p} AND COALESCE("requestedByUserIdInherited", 0) = 0 AND ${NOT_HUMAN_FREE.sqlite()}`,
  postgres: (p: number) =>
    `"requestedByUserId" = $${p} AND NOT COALESCE("requestedByUserIdInherited", false) AND ${NOT_HUMAN_FREE.postgres()}`,
};

/** GitHub pull URLs and GitLab merge-request URLs. `lower()` makes LIKE case-blind on both engines. */
const PR_URL =
  "(lower(a.url) LIKE '%github.com/%/pull/%' OR lower(a.url) LIKE '%/-/merge!_requests/%' ESCAPE '!')";

/** One Slack thread per (channel, thread ts); null when either is null. */
const SLACK_THREAD = `"slackChannelId" || ':' || "slackThreadTs"`;

// ---- Swarm queries ----

export interface DayCountRow {
  date: string;
  tasks: number;
  completed: number;
}

const parseDay = (r: Record<string, unknown>): DayCountRow => ({
  date: String(r.day ?? ""),
  tasks: num(r.tasks),
  completed: num(r.completed),
});

/** Tasks and completed tasks per local day: the climb series. */
export const tasksDaily: WrappedSql<DayCountRow> = {
  name: "tasksDaily",
  params: ["from", "to", "offset"],
  sql: {
    sqlite: `SELECT ${LOCAL_DAY.sqlite(3)} AS day, COUNT(*) AS tasks, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed FROM agent_tasks WHERE ${WINDOW.sqlite()} GROUP BY 1 ORDER BY 1`,
    postgres: `SELECT ${LOCAL_DAY.postgres(3)} AS day, COUNT(*) AS tasks, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed FROM agent_tasks WHERE ${WINDOW.postgres()} GROUP BY 1 ORDER BY 1`,
  },
  parse: parseDay,
};

export interface HourCellRow {
  weekday: number;
  hour: number;
  tasks: number;
}

const parseHourCell = (r: Record<string, unknown>): HourCellRow => ({
  weekday: num(r.weekday),
  hour: num(r.hour),
  tasks: num(r.tasks),
});

/** Tasks per local (weekday, hour): at most 168 rows. */
export const tasksHourly: WrappedSql<HourCellRow> = {
  name: "tasksHourly",
  params: ["from", "to", "offset"],
  sql: {
    sqlite: `SELECT ${WEEKDAY_HOUR.sqlite}, COUNT(*) AS tasks FROM (SELECT ${LOCAL.sqlite(3)} AS l FROM agent_tasks WHERE ${WINDOW.sqlite()}) AS s GROUP BY 1, 2`,
    postgres: `SELECT ${WEEKDAY_HOUR.postgres}, COUNT(*) AS tasks FROM (SELECT ${LOCAL.postgres(3)} AS l FROM agent_tasks WHERE ${WINDOW.postgres()}) AS s GROUP BY 1, 2`,
  },
  parse: parseHourCell,
};

export interface TaskStatsRow {
  people: number;
  failed: number;
  longestHours: number | null;
  repos: number;
  slackThreads: number;
  biggestCrew: number | null;
}

const TASK_HOURS = {
  sqlite: `(julianday("finishedAt") - julianday("createdAt")) * 24.0`,
  postgres: `EXTRACT(EPOCH FROM ("finishedAt" - "createdAt")) / 3600.0`,
};

function taskStatsSql(d: DbQueryDialect): string {
  const w = WINDOW[d]();
  return `SELECT COUNT(DISTINCT "requestedByUserId") AS people, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, MAX(CASE WHEN status = 'completed' AND "finishedAt" IS NOT NULL THEN ${TASK_HOURS[d]} END) AS "longestHours", COUNT(DISTINCT NULLIF("vcsRepo", '')) AS repos, COUNT(DISTINCT ${SLACK_THREAD}) AS "slackThreads", (SELECT MAX(n) FROM (SELECT COUNT(*) AS n FROM agent_tasks WHERE "parentTaskId" IS NOT NULL AND ${w} GROUP BY "parentTaskId") AS crews) AS "biggestCrew" FROM agent_tasks WHERE ${w}`;
}

/** One row: people, failures, the longest task, repos, Slack threads, the biggest crew. */
export const taskStats: WrappedSql<TaskStatsRow> = {
  name: "taskStats",
  params: ["from", "to"],
  sql: { sqlite: taskStatsSql("sqlite"), postgres: taskStatsSql("postgres") },
  parse: (r) => ({
    people: num(r.people),
    failed: num(r.failed),
    longestHours: numOrNull(r.longestHours),
    repos: num(r.repos),
    slackThreads: num(r.slackThreads),
    biggestCrew: numOrNull(r.biggestCrew),
  }),
};

/** Median minutes from creation to finish. SQLite and `percentile_disc` both take the lower middle. */
export const medianTask: WrappedSql<number | null> = {
  name: "medianTask",
  params: ["from", "to"],
  sql: {
    sqlite: `WITH d AS (SELECT (julianday("finishedAt") - julianday("createdAt")) * 1440.0 AS m FROM agent_tasks WHERE "finishedAt" IS NOT NULL AND ${WINDOW.sqlite()}) SELECT m FROM d ORDER BY m LIMIT 1 OFFSET (SELECT (COUNT(*) - 1) / 2 FROM d)`,
    postgres: `SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ("finishedAt" - "createdAt")) / 60.0) AS m FROM agent_tasks WHERE "finishedAt" IS NOT NULL AND ${WINDOW.postgres()}`,
  },
  parse: (r) => numOrNull(r.m),
};

export interface HumanFreeRow {
  humanFree: number;
  total: number;
}

/** Its own query: `isHumanFree` exists from API 1.159 only. */
export const humanFree: WrappedSql<HumanFreeRow> = {
  name: "humanFree",
  params: ["from", "to"],
  sql: {
    sqlite: `SELECT SUM(CASE WHEN ${NOT_HUMAN_FREE.sqlite()} THEN 0 ELSE 1 END) AS "humanFree", COUNT(*) AS total FROM agent_tasks WHERE ${WINDOW.sqlite()}`,
    postgres: `SELECT SUM(CASE WHEN ${NOT_HUMAN_FREE.postgres()} THEN 0 ELSE 1 END) AS "humanFree", COUNT(*) AS total FROM agent_tasks WHERE ${WINDOW.postgres()}`,
  },
  parse: (r) => ({ humanFree: num(r.humanFree), total: num(r.total) }),
};

export interface LabelCountRow {
  label: string;
  count: number;
}

function failureReasonsSql(d: DbQueryDialect): string {
  return `SELECT substr("failureReason", 1, 80) AS label, COUNT(*) AS n FROM agent_tasks WHERE status = 'failed' AND "failureReason" IS NOT NULL AND "failureReason" <> '' AND ${WINDOW[d]()} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 3`;
}

/** The 3 most frequent failure reasons, cut to 80 characters. */
export const failureReasons: WrappedSql<LabelCountRow> = {
  name: "failureReasons",
  params: ["from", "to"],
  sql: { sqlite: failureReasonsSql("sqlite"), postgres: failureReasonsSql("postgres") },
  parse: (r) => ({ label: String(r.label ?? "").trim(), count: num(r.n) }),
};

export interface AgentTasksRow {
  agentId: string;
  tasks: number;
}

function castTasksSql(d: DbQueryDialect): string {
  return `SELECT "agentId" AS "agentId", COUNT(*) AS tasks FROM agent_tasks WHERE "agentId" IS NOT NULL AND ${WINDOW[d]()} GROUP BY 1 ORDER BY 2 DESC, 1`;
}

/** Tasks per agent, most first. */
export const castTasks: WrappedSql<AgentTasksRow> = {
  name: "castTasks",
  params: ["from", "to"],
  sql: { sqlite: castTasksSql("sqlite"), postgres: castTasksSql("postgres") },
  parse: (r) => ({ agentId: String(r.agentId ?? ""), tasks: num(r.tasks) }),
};

export interface AgentCostRow {
  agentId: string;
  costUsd: number;
}

function castCostSql(d: DbQueryDialect): string {
  return `SELECT "agentId" AS "agentId", COALESCE(SUM("totalCostUsd"), 0) AS "costUsd" FROM session_costs WHERE ${WINDOW[d]()} GROUP BY 1`;
}

/** List-price session cost per agent. */
export const castCost: WrappedSql<AgentCostRow> = {
  name: "castCost",
  params: ["from", "to"],
  sql: { sqlite: castCostSql("sqlite"), postgres: castCostSql("postgres") },
  parse: (r) => ({ agentId: String(r.agentId ?? ""), costUsd: num(r.costUsd) }),
};

function prLinksSql(d: DbQueryDialect, byUser: boolean): string {
  const user = byUser
    ? ` AND t."requestedByUserId" = ${d === "sqlite" ? "?3" : "$3"} AND ${NOT_HUMAN_FREE[d]("t.")}`
    : "";
  return `SELECT COUNT(DISTINCT a.url) AS "prLinks" FROM task_attachments a JOIN agent_tasks t ON t.id = a.task_id WHERE ${WINDOW[d]("t.")}${user} AND ${PR_URL}`;
}

/** Distinct PR and MR links attached to the tasks of the year. */
export const prLinks: WrappedSql<number> = {
  name: "prLinks",
  params: ["from", "to"],
  sql: { sqlite: prLinksSql("sqlite", false), postgres: prLinksSql("postgres", false) },
  parse: (r) => num(r.prLinks),
};

export interface PagesRow {
  count: number;
  views: number;
}

/** Pages created in the year and their lifetime views. */
export const pages: WrappedSql<PagesRow> = {
  name: "pages",
  params: ["from", "to"],
  sql: {
    sqlite: `SELECT COUNT(*) AS count, COALESCE(SUM(view_count), 0) AS views FROM pages WHERE datetime("createdAt") >= datetime(?1) AND datetime("createdAt") < datetime(?2)`,
    postgres: `SELECT COUNT(*) AS count, COALESCE(SUM(view_count), 0) AS views FROM pages WHERE ${WINDOW.postgres()}`,
  },
  parse: (r) => ({ count: num(r.count), views: num(r.views) }),
};

export interface CostMonthRow {
  /** 1 to 12. */
  month: number;
  costUsd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Null when no session of the month recorded turns. */
  turns: number | null;
}

const COST_MONTH_SUMS = `COALESCE(SUM("totalCostUsd"), 0) AS "costUsd", COALESCE(SUM("inputTokens"), 0) AS input, COALESCE(SUM("outputTokens"), 0) AS output, COALESCE(SUM("cacheReadTokens"), 0) AS "cacheRead", COALESCE(SUM("cacheWriteTokens"), 0) AS "cacheWrite", SUM("numTurns") AS turns`;

/** Session list-price value and tokens per local month: at most 12 rows. */
export const costByMonth: WrappedSql<CostMonthRow> = {
  name: "costByMonth",
  params: ["from", "to", "offset"],
  sql: {
    sqlite: `SELECT CAST(strftime('%m', ${LOCAL.sqlite(3)}) AS INTEGER) AS month, ${COST_MONTH_SUMS} FROM session_costs WHERE ${WINDOW.sqlite()} GROUP BY 1`,
    postgres: `SELECT EXTRACT(MONTH FROM ${LOCAL.postgres(3)})::int AS month, ${COST_MONTH_SUMS} FROM session_costs WHERE ${WINDOW.postgres()} GROUP BY 1`,
  },
  parse: (r) => ({
    month: num(r.month),
    costUsd: num(r.costUsd),
    input: num(r.input),
    output: num(r.output),
    cacheRead: num(r.cacheRead),
    cacheWrite: num(r.cacheWrite),
    turns: numOrNull(r.turns),
  }),
};

// ---- People queries ----

export interface PersonAsksRow {
  userId: string;
  asks: number;
}

function peopleSql(d: DbQueryDialect): string {
  const notInherited =
    d === "sqlite"
      ? `COALESCE("requestedByUserIdInherited", 0) = 0`
      : `NOT COALESCE("requestedByUserIdInherited", false)`;
  return `SELECT "requestedByUserId" AS "userId", COUNT(*) AS asks FROM agent_tasks WHERE "requestedByUserId" IS NOT NULL AND ${notInherited} AND ${NOT_HUMAN_FREE[d]()} AND ${WINDOW[d]()} GROUP BY 1 ORDER BY 2 DESC, 1`;
}

/** Direct asks per person, most first. */
export const people: WrappedSql<PersonAsksRow> = {
  name: "people",
  params: ["from", "to"],
  sql: { sqlite: peopleSql("sqlite"), postgres: peopleSql("postgres") },
  parse: (r) => ({ userId: String(r.userId ?? ""), asks: num(r.asks) }),
};

/** Direct asks of one person per local day. */
export const personDaily: WrappedSql<DayCountRow> = {
  name: "personDaily",
  params: ["from", "to", "offset", "user"],
  sql: {
    sqlite: `SELECT ${LOCAL_DAY.sqlite(3)} AS day, COUNT(*) AS tasks, 0 AS completed FROM agent_tasks WHERE ${DIRECT_ASK.sqlite(4)} AND ${WINDOW.sqlite()} GROUP BY 1 ORDER BY 1`,
    postgres: `SELECT ${LOCAL_DAY.postgres(3)} AS day, COUNT(*) AS tasks, 0 AS completed FROM agent_tasks WHERE ${DIRECT_ASK.postgres(4)} AND ${WINDOW.postgres()} GROUP BY 1 ORDER BY 1`,
  },
  parse: parseDay,
};

/** Direct asks of one person per local (weekday, hour). */
export const personHourly: WrappedSql<HourCellRow> = {
  name: "personHourly",
  params: ["from", "to", "offset", "user"],
  sql: {
    sqlite: `SELECT ${WEEKDAY_HOUR.sqlite}, COUNT(*) AS tasks FROM (SELECT ${LOCAL.sqlite(3)} AS l FROM agent_tasks WHERE ${DIRECT_ASK.sqlite(4)} AND ${WINDOW.sqlite()}) AS s GROUP BY 1, 2`,
    postgres: `SELECT ${WEEKDAY_HOUR.postgres}, COUNT(*) AS tasks FROM (SELECT ${LOCAL.postgres(3)} AS l FROM agent_tasks WHERE ${DIRECT_ASK.postgres(4)} AND ${WINDOW.postgres()}) AS s GROUP BY 1, 2`,
  },
  parse: parseHourCell,
};

export interface PersonStatsRow {
  totalTasks: number;
  agents: number;
  repos: number;
  slackThreads: number;
  topSource: string | null;
}

function personStatsSql(d: DbQueryDialect): string {
  const p = d === "sqlite" ? "?3" : "$3";
  const w = WINDOW[d]();
  return `SELECT COUNT(*) AS "totalTasks", COUNT(DISTINCT "agentId") AS agents, COUNT(DISTINCT NULLIF("vcsRepo", '')) AS repos, COUNT(DISTINCT ${SLACK_THREAD}) AS "slackThreads", (SELECT source FROM agent_tasks WHERE ${DIRECT_ASK[d](3)} AND ${w} GROUP BY source ORDER BY COUNT(*) DESC, source LIMIT 1) AS "topSource" FROM agent_tasks WHERE "requestedByUserId" = ${p} AND ${NOT_HUMAN_FREE[d]()} AND ${w}`;
}

/** One row over every task of the person (direct and inherited), plus the top source of the direct asks. */
export const personStats: WrappedSql<PersonStatsRow> = {
  name: "personStats",
  params: ["from", "to", "user"],
  sql: { sqlite: personStatsSql("sqlite"), postgres: personStatsSql("postgres") },
  parse: (r) => ({
    totalTasks: num(r.totalTasks),
    agents: num(r.agents),
    repos: num(r.repos),
    slackThreads: num(r.slackThreads),
    topSource: strOrNull(r.topSource),
  }),
};

/** Distinct PR and MR links on the tasks of one person. */
export const personPrLinks: WrappedSql<number> = {
  name: "personPrLinks",
  params: ["from", "to", "user"],
  sql: { sqlite: prLinksSql("sqlite", true), postgres: prLinksSql("postgres", true) },
  parse: (r) => num(r.prLinks),
};

function personValueSql(d: DbQueryDialect): string {
  const p = d === "sqlite" ? "?3" : "$3";
  return `SELECT COALESCE(SUM(sc."totalCostUsd"), 0) AS "valueUsd" FROM session_costs sc JOIN agent_tasks t ON t.id = sc."taskId" WHERE t."requestedByUserId" = ${p} AND ${NOT_HUMAN_FREE[d]("t.")} AND ${WINDOW[d]("t.")}`;
}

/** List-price value of the sessions of the person's tasks. */
export const personValue: WrappedSql<number> = {
  name: "personValue",
  params: ["from", "to", "user"],
  sql: { sqlite: personValueSql("sqlite"), postgres: personValueSql("postgres") },
  parse: (r) => num(r.valueUsd),
};

export const ALL_QUERIES: readonly WrappedSql<unknown>[] = [
  tasksDaily,
  tasksHourly,
  taskStats,
  medianTask,
  humanFree,
  failureReasons,
  castTasks,
  castCost,
  prLinks,
  pages,
  costByMonth,
  people,
  personDaily,
  personHourly,
  personStats,
  personPrLinks,
  personValue,
];
