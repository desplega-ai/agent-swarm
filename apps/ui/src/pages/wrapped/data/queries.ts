// Every Wrapped SQL text, one per dialect, with its params and a typed row parser.
//
// Params are positional and numbered: `?1` on SQLite, `$1` on PostgreSQL. Both
// engines read the same list, and a query lists only the params it uses
// (PostgreSQL rejects a param it cannot type). SQLite keeps timestamps as ISO
// text, so a range compares as text; `pages."createdAt"` is the exception
// (`YYYY-MM-DD HH:MM:SS`) and goes through `datetime()`. Local days and hours
// come from the `zone` param: see `LOCAL`.

import type { DbQueryDialect } from "../../../api/types";

/**
 * `zone` is the viewer's time zone: the IANA name on PostgreSQL, the current
 * UTC offset in minutes on SQLite (see `LOCAL` and `zoneParam`).
 */
export type ParamName = "from" | "to" | "zone" | "user";

/** The viewer's time zone, read from the browser. */
export interface ViewerZone {
  /** IANA name, for example "Europe/Madrid". */
  name: string;
  /** The UTC offset today, in minutes (UTC+1 is 60). */
  offsetMinutes: number;
  /** The UTC offset on January 1 of the Wrapped year: the window starts and ends in January. */
  januaryOffsetMinutes: number;
}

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
export const WINDOW = {
  sqlite: (alias = "") => `${alias}"createdAt" >= ?1 AND ${alias}"createdAt" < ?2`,
  postgres: (alias = "") =>
    `${alias}"createdAt" >= $1::timestamptz AND ${alias}"createdAt" < $2::timestamptz`,
};

/**
 * `createdAt` of `alias` as a local timestamp, the zone in param `p`.
 * PostgreSQL applies the zone's own rules, daylight saving time included.
 * SQLite has no zone database, so it shifts every row by one fixed offset
 * (the viewer's offset today): in a zone with daylight saving time, the hours
 * of the other half of the year read one hour off.
 */
export const LOCAL = {
  sqlite: (p: number, alias = "") => `datetime(${alias}"createdAt", ?${p} || ' minutes')`,
  postgres: (p: number, alias = "") => `(${alias}"createdAt" AT TIME ZONE $${p}::text)`,
};

/** The `zone` param value for `dialect`. */
export function zoneParam(dialect: DbQueryDialect, zone: ViewerZone): string | number {
  return dialect === "postgres" ? zone.name : zone.offsetMinutes;
}

/** The local `YYYY-MM-DD` of `createdAt`, the zone in param `p`. */
export const LOCAL_DAY = {
  sqlite: (p: number) => `date(${LOCAL.sqlite(p)})`,
  postgres: (p: number) => `to_char(${LOCAL.postgres(p)}, 'YYYY-MM-DD')`,
};

/** Weekday (0 = Sunday) and hour columns of a local timestamp `l`. */
const WEEKDAY_HOUR = {
  sqlite:
    "CAST(strftime('%w', l) AS INTEGER) AS weekday, CAST(strftime('%H', l) AS INTEGER) AS hour",
  postgres: "EXTRACT(DOW FROM l)::int AS weekday, EXTRACT(HOUR FROM l)::int AS hour",
};

export const NOT_HUMAN_FREE = {
  sqlite: (alias = "") => `COALESCE(${alias}"isHumanFree", 0) = 0`,
  postgres: (alias = "") => `NOT COALESCE(${alias}"isHumanFree", false)`,
};

/** A task the user in param `p` started directly: not inherited, not human-free. */
export const DIRECT_ASK = {
  sqlite: (p: number) =>
    `"requestedByUserId" = ?${p} AND COALESCE("requestedByUserIdInherited", 0) = 0 AND ${NOT_HUMAN_FREE.sqlite()}`,
  postgres: (p: number) =>
    `"requestedByUserId" = $${p} AND NOT COALESCE("requestedByUserIdInherited", false) AND ${NOT_HUMAN_FREE.postgres()}`,
};

/** GitHub pull URLs and GitLab merge-request URLs. `lower()` makes LIKE case-blind on both engines. */
export const PR_URL =
  "(lower(a.url) LIKE '%github.com/%/pull/%' OR lower(a.url) LIKE '%/-/merge!_requests/%' ESCAPE '!')";

/** One Slack thread per (channel, thread ts); null when either is null. */
export const SLACK_THREAD = `"slackChannelId" || ':' || "slackThreadTs"`;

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
  params: ["from", "to", "zone"],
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
  params: ["from", "to", "zone"],
  sql: {
    sqlite: `SELECT ${WEEKDAY_HOUR.sqlite}, COUNT(*) AS tasks FROM (SELECT ${LOCAL.sqlite(3)} AS l FROM agent_tasks WHERE ${WINDOW.sqlite()}) AS s GROUP BY 1, 2`,
    postgres: `SELECT ${WEEKDAY_HOUR.postgres}, COUNT(*) AS tasks FROM (SELECT ${LOCAL.postgres(3)} AS l FROM agent_tasks WHERE ${WINDOW.postgres()}) AS s GROUP BY 1, 2`,
  },
  parse: parseHourCell,
};

export interface TaskStatsRow {
  people: number;
  longestHours: number | null;
  repos: number;
  slackThreads: number;
  biggestCrew: number | null;
}

export const TASK_HOURS = {
  sqlite: `(julianday("finishedAt") - julianday("createdAt")) * 24.0`,
  postgres: `EXTRACT(EPOCH FROM ("finishedAt" - "createdAt")) / 3600.0`,
};

function taskStatsSql(d: DbQueryDialect): string {
  const w = WINDOW[d]();
  return `SELECT COUNT(DISTINCT "requestedByUserId") AS people, MAX(CASE WHEN status = 'completed' AND "finishedAt" IS NOT NULL THEN ${TASK_HOURS[d]} END) AS "longestHours", COUNT(DISTINCT NULLIF("vcsRepo", '')) AS repos, COUNT(DISTINCT ${SLACK_THREAD}) AS "slackThreads", (SELECT MAX(n) FROM (SELECT COUNT(*) AS n FROM agent_tasks WHERE "parentTaskId" IS NOT NULL AND ${w} GROUP BY "parentTaskId") AS crews) AS "biggestCrew" FROM agent_tasks WHERE ${w}`;
}

/** One row: people, the longest task, repos, Slack threads, the biggest crew. */
export const taskStats: WrappedSql<TaskStatsRow> = {
  name: "taskStats",
  params: ["from", "to"],
  sql: { sqlite: taskStatsSql("sqlite"), postgres: taskStatsSql("postgres") },
  parse: (r) => ({
    people: num(r.people),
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

export interface SessionRow {
  /** The root task's own title. */
  title: string | null;
  /** The first titled task of the session. */
  memberTitle: string | null;
  /** The first 300 characters of the root ask, raw. */
  head: string | null;
  source: string | null;
  tasks: number;
  hours: number | null;
}

const SESSION_HOURS = {
  sqlite: `(julianday(s."lastActivityAt") - julianday(s."createdAt")) * 24.0`,
  postgres: `EXTRACT(EPOCH FROM (s."lastActivityAt" - s."createdAt")) / 3600.0`,
};

/** A session needs at least this many tasks to count as long. */
const MIN_SESSION_TASKS = 2;
/** Characters of an ask read for a title: the first line is enough. */
export const HEAD_CHARS = 300;

/** A text column that is null when blank. */
export function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// The top 3 come from the narrow summaries table first; only those 3 rows read the wide task table.
function longestSessionsSql(d: DbQueryDialect): string {
  const top = `SELECT s."rootId" AS "rootId", s.source AS source, s."chainCount" AS tasks, ${SESSION_HOURS[d]} AS hours FROM session_summaries s WHERE ${WINDOW[d]("s.")} AND s."chainCount" >= ${MIN_SESSION_TASKS} ORDER BY s."chainCount" DESC, s."rootId" LIMIT 3`;
  const memberTitle = `(SELECT c.title FROM session_members m JOIN agent_tasks c ON c.id = m."taskId" WHERE m."rootId" = top."rootId" AND c.title IS NOT NULL AND c.title <> '' ORDER BY c."createdAt", c.id LIMIT 1)`;
  return `SELECT t.title AS title, ${memberTitle} AS "memberTitle", substr(t.task, 1, ${HEAD_CHARS}) AS head, top.source AS source, top.tasks AS tasks, top.hours AS hours FROM (${top}) AS top LEFT JOIN agent_tasks t ON t.id = top."rootId" ORDER BY top.tasks DESC, top."rootId"`;
}

/** The 3 sessions that started in the year with the most tasks. Fails on an API without `session_summaries`. */
export const longestSessions: WrappedSql<SessionRow> = {
  name: "longestSessions",
  params: ["from", "to"],
  sql: { sqlite: longestSessionsSql("sqlite"), postgres: longestSessionsSql("postgres") },
  parse: (r) => {
    const hours = numOrNull(r.hours);
    return {
      title: textOrNull(r.title),
      memberTitle: textOrNull(r.memberTitle),
      head: textOrNull(r.head),
      source: strOrNull(r.source),
      tasks: num(r.tasks),
      hours: hours === null ? null : Math.max(0, hours),
    };
  },
};

export interface ShipTasksRow {
  emails: number;
  issues: number;
  scheduledRuns: number;
  workflowTasks: number;
  reports: number;
  research: number;
  reviews: number;
  bugs: number;
  features: number;
}

/** Task sources that are issue trackers (`AgentTaskSourceSchema` in src/types.ts). */
const ISSUE_SOURCES = "('linear', 'jira')";

const countIf = (condition: string, alias: string) =>
  `SUM(CASE WHEN ${condition} THEN 1 ELSE 0 END) AS "${alias}"`;
const completedOfType = (types: string, alias: string) =>
  countIf(`status = 'completed' AND "taskType" IN (${types})`, alias);

function shipTasksSql(d: DbQueryDialect): string {
  return `SELECT COUNT(DISTINCT NULLIF("agentmailThreadId", '')) AS emails, ${[
    countIf(`source IN ${ISSUE_SOURCES}`, "issues"),
    countIf(`"scheduleId" IS NOT NULL`, "scheduledRuns"),
    countIf(`source = 'workflow'`, "workflowTasks"),
    completedOfType("'report'", "reports"),
    completedOfType("'research'", "research"),
    completedOfType("'review', 'github-review'", "reviews"),
    completedOfType("'bug'", "bugs"),
    completedOfType("'feature'", "features"),
  ].join(", ")} FROM agent_tasks WHERE ${WINDOW[d]()}`;
}

/** One row over the tasks of the year: the ship log kinds that are not attachments. */
export const shipTasks: WrappedSql<ShipTasksRow> = {
  name: "shipTasks",
  params: ["from", "to"],
  sql: { sqlite: shipTasksSql("sqlite"), postgres: shipTasksSql("postgres") },
  parse: (r) => ({
    emails: num(r.emails),
    issues: num(r.issues),
    scheduledRuns: num(r.scheduledRuns),
    workflowTasks: num(r.workflowTasks),
    reports: num(r.reports),
    research: num(r.research),
    reviews: num(r.reviews),
    bugs: num(r.bugs),
    features: num(r.features),
  }),
};

export interface ShipAttachmentsRow {
  delivered: number;
  files: number;
}

/** Attachments added in the year: all of them, and the files among them. `created_at` is ISO text on SQLite. */
export const shipAttachments: WrappedSql<ShipAttachmentsRow> = {
  name: "shipAttachments",
  params: ["from", "to"],
  sql: {
    sqlite: `SELECT COUNT(*) AS delivered, ${countIf("kind IN ('agent-fs', 'shared-fs')", "files")} FROM task_attachments WHERE created_at >= ?1 AND created_at < ?2`,
    postgres: `SELECT COUNT(*) AS delivered, ${countIf("kind IN ('agent-fs', 'shared-fs')", "files")} FROM task_attachments WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz`,
  },
  parse: (r) => ({ delivered: num(r.delivered), files: num(r.files) }),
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

function prLinksSql(d: DbQueryDialect): string {
  return `SELECT COUNT(DISTINCT a.url) AS "prLinks" FROM task_attachments a JOIN agent_tasks t ON t.id = a.task_id WHERE ${WINDOW[d]("t.")} AND ${PR_URL}`;
}

/** Distinct PR and MR links attached to the tasks of the year. */
export const prLinks: WrappedSql<number> = {
  name: "prLinks",
  params: ["from", "to"],
  sql: { sqlite: prLinksSql("sqlite"), postgres: prLinksSql("postgres") },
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
  params: ["from", "to", "zone"],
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
  params: ["from", "to", "zone", "user"],
  sql: {
    sqlite: `SELECT ${LOCAL_DAY.sqlite(3)} AS day, COUNT(*) AS tasks, 0 AS completed FROM agent_tasks WHERE ${DIRECT_ASK.sqlite(4)} AND ${WINDOW.sqlite()} GROUP BY 1 ORDER BY 1`,
    postgres: `SELECT ${LOCAL_DAY.postgres(3)} AS day, COUNT(*) AS tasks, 0 AS completed FROM agent_tasks WHERE ${DIRECT_ASK.postgres(4)} AND ${WINDOW.postgres()} GROUP BY 1 ORDER BY 1`,
  },
  parse: parseDay,
};

/** Direct asks of one person per local (weekday, hour). */
export const personHourly: WrappedSql<HourCellRow> = {
  name: "personHourly",
  params: ["from", "to", "zone", "user"],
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
}

function personStatsSql(d: DbQueryDialect): string {
  const p = d === "sqlite" ? "?3" : "$3";
  return `SELECT COUNT(*) AS "totalTasks", COUNT(DISTINCT "agentId") AS agents, COUNT(DISTINCT NULLIF("vcsRepo", '')) AS repos, COUNT(DISTINCT ${SLACK_THREAD}) AS "slackThreads" FROM agent_tasks WHERE "requestedByUserId" = ${p} AND ${NOT_HUMAN_FREE[d]()} AND ${WINDOW[d]()}`;
}

/** One row over every task of the person, direct and inherited. */
export const personStats: WrappedSql<PersonStatsRow> = {
  name: "personStats",
  params: ["from", "to", "user"],
  sql: { sqlite: personStatsSql("sqlite"), postgres: personStatsSql("postgres") },
  parse: (r) => ({
    totalTasks: num(r.totalTasks),
    agents: num(r.agents),
    repos: num(r.repos),
    slackThreads: num(r.slackThreads),
  }),
};

export interface SourceCountRow {
  source: string | null;
  asks: number;
}

/** Direct asks of one person per task source: a few rows. */
export const personSources: WrappedSql<SourceCountRow> = {
  name: "personSources",
  params: ["from", "to", "user"],
  sql: {
    sqlite: `SELECT source AS source, COUNT(*) AS asks FROM agent_tasks WHERE ${DIRECT_ASK.sqlite(3)} AND ${WINDOW.sqlite()} GROUP BY 1`,
    postgres: `SELECT source AS source, COUNT(*) AS asks FROM agent_tasks WHERE ${DIRECT_ASK.postgres(3)} AND ${WINDOW.postgres()} GROUP BY 1`,
  },
  parse: (r) => ({ source: strOrNull(r.source), asks: num(r.asks) }),
};

export interface PersonAttachmentsRow {
  prLinks: number;
  delivered: number;
}

function personAttachmentsSql(d: DbQueryDialect): string {
  const p = d === "sqlite" ? "?3" : "$3";
  return `SELECT COUNT(DISTINCT CASE WHEN ${PR_URL} THEN a.url END) AS "prLinks", COUNT(*) AS delivered FROM task_attachments a JOIN agent_tasks t ON t.id = a.task_id WHERE ${WINDOW[d]("t.")} AND t."requestedByUserId" = ${p} AND ${NOT_HUMAN_FREE[d]("t.")}`;
}

/** Attachments on the tasks of one person: distinct PR and MR links, and every attachment. */
export const personAttachments: WrappedSql<PersonAttachmentsRow> = {
  name: "personAttachments",
  params: ["from", "to", "user"],
  sql: { sqlite: personAttachmentsSql("sqlite"), postgres: personAttachmentsSql("postgres") },
  parse: (r) => ({ prLinks: num(r.prLinks), delivered: num(r.delivered) }),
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
  longestSessions,
  shipTasks,
  shipAttachments,
  castTasks,
  castCost,
  prLinks,
  pages,
  costByMonth,
  people,
  personDaily,
  personHourly,
  personStats,
  personSources,
  personAttachments,
  personValue,
];
