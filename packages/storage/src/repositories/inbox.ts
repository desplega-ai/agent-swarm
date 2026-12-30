import type { SqlExecutor } from "../executor";
import {
  dialectFragment,
  EMPTY,
  type HistoryPage,
  type HistoryPlace,
  type SqlQuery,
  sql,
  sqlBefore,
  sqlJoin,
  sqlList,
} from "../sql";
import type { ObjectEventRow } from "./object-events";
import { SESSION_TEXT_CHARS } from "./sessions";
import { hiddenRootSql, TASK_PREVIEW_LENGTH, TASK_SIBLING_BLOCK } from "./tasks";

/** A thing that sessions worked on, with the kind and ref of `links`. */
export type InboxObject = { kind: string; ref: string };

export type SessionObjectRow = InboxObject & {
  rootId: string;
  url: string | null;
  linkedAt: string;
};

/** What a session was asked to do. */
export type SessionRequestRow = { id: string; title: string | null; request: string };

export type ObjectSessionCountRow = InboxObject & { sessions: number };

export type NewestEventRow = InboxObject & {
  verb: string;
  occurredAt: string;
  data: string | null;
};

export type PersonEventRow = NewestEventRow & {
  actor: string;
  /** When the swarm stored it. A provider can send an event again hours later. */
  createdAt: string;
};

/** Whose events count, and since when. */
export type PersonEventFilter = {
  since: string;
  /** Names at the provider that do not count, in lower case. */
  exceptActors: readonly string[];
};

/** A failed run, by its workflow. */
export type FailedWorkflowRow = {
  id: string;
  name: string;
  runId: string;
  /** The session of its failed step, else of the last task in it. A run without tasks has none. */
  rootId: string | null;
  /** The start of the error. */
  error: string | null;
  failedAt: string;
};

/** A failed run or a failed session, and the one thing that it is about. */
export type InboxFailure = { id: string; thing: InboxObject | null };

/** A task of a session, as far as the timeline tells it. */
export type SessionTaskRow = {
  id: string;
  rootId: string;
  parentTaskId: string | null;
  agentId: string | null;
  source: string;
  taskType: string | null;
  status: string;
  statusKind: string | null;
  title: string | null;
  /** The start of the prompt, after the blocks that the swarm puts before it. */
  task: string;
  /** 1 when the task before it failed and had the same prompt, else 0. */
  isRetry: number;
  /** The person who asked for this task, and not only for the one before it. */
  askedBy: string | null;
  failureReason: string | null;
  createdAt: string;
  finishedAt: string | null;
};

/** A failure of a task, or a new start after one. */
export type TaskRestartRow = {
  id: string;
  taskId: string;
  agentId: string | null;
  newValue: string;
  metadata: string | null;
  createdAt: string;
};

export type SessionApprovalRow = {
  id: string;
  title: string;
  status: string;
  sourceTaskId: string;
  createdByAgentId: string | null;
  /** JSON: who answered, and how. */
  approvals: string | null;
  resolvedBy: string | null;
  createdAt: string;
  resolvedAt: string | null;
};

export type SessionLinkRow = InboxObject & {
  taskId: string;
  relation: string;
  url: string | null;
  linkedAt: string;
};

/** Newest failures that one workflow returns. */
const FAILURES_PER_WORKFLOW = 10;
/** Newest objects that one session returns per kind. */
const OBJECTS_PER_KIND = 5;
/** Ids per statement. */
const BATCH_IDS = 200;
/** The start of a prompt that a search compares. The text index can know more of it. */
const SEARCHED_CHARS = 20_000;

function batches<T>(ids: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < ids.length; start += BATCH_IDS) {
    out.push(ids.slice(start, start + BATCH_IDS));
  }
  return out;
}

const asked = (objects: readonly InboxObject[]) =>
  sql`asked(kind, ref) AS (VALUES ${sqlJoin(
    objects.map(({ kind, ref }) => sql`(${kind}, ${ref})`),
    sql`, `,
  )})`;

/*
 * SQLite has no statistics here, and then it can read all links of all tasks through the unique
 * index. So the sessions come first (it keeps the order of a CROSS JOIN), and the reads that start
 * at an object do not name `fromKind`: the join with `session_members` leaves only tasks.
 */
const linksOfSessions = (rootIds: readonly string[]) =>
  sql`session_members m CROSS JOIN links l
    WHERE l."fromKind" = 'task' AND l."fromRef" = m."taskId" AND m."rootId" IN (${sqlList(rootIds)})`;

/** The line that a chat channel puts first: where the message comes from, and who sent it. */
const CHAT_HEADER = { open: "[chat] ", close: "\n" };
/** The earlier messages of a thread. Its end is alone on a line: a quoted message can not have it. */
const THREAD_BLOCK = { open: "<thread_context>", close: "\n</thread_context>" };

/** `text` after the generated block that it starts with, or all of it. */
function afterBlock(text: SqlQuery, { open, close }: { open: string; close: string }) {
  const end = dialectFragment((dialect) =>
    dialect.name === "postgres" ? sql`strpos(${text}, ${close})` : sql`instr(${text}, ${close})`,
  );
  return sql`CASE WHEN substr(${text}, 1, ${open.length}) = ${open} AND ${end} > 0
          THEN ltrim(substr(${text}, ${end} + ${close.length}), ${"\n "}) ELSE ${text} END`;
}

/** What a person wrote in a chat, or all of the `prompt`. */
const MESSAGE = afterBlock(afterBlock(sql`prompt`, CHAT_HEADER), THREAD_BLOCK);

/** Who commented on a file: the swarm stores it for a person only. See `recordFileWebhook`. */
const personOf = (data: SqlQuery) =>
  dialectFragment((dialect) =>
    dialect.name === "postgres" ? sql`(${data}::jsonb ->> 'person')` : sql`(${data} ->> 'person')`,
  );

/** A `FailedWorkflowRow`, of the run `failed` and its workflow `w`. */
const FAILED_WORKFLOW = sql`w.id, w.name, failed.id AS "runId", failed."finishedAt" AS "failedAt",
  substr(failed.error, 1, ${SESSION_TEXT_CHARS}) AS error, (
    SELECT m."rootId" FROM agent_tasks t JOIN session_members m ON m."taskId" = t.id
    WHERE t."workflowRunId" = failed.id
    ORDER BY CASE t.status WHEN 'failed' THEN 0 ELSE 1 END, t."lastUpdatedAt" DESC, t.id LIMIT 1
  ) AS "rootId"`;

/** Whether the `step` did its work. It is completed too when a run goes on after a failed task. */
const isDone = (step: SqlQuery) => sql`(${step}.status = 'completed' AND (
  ${step}."nodeType" <> 'agent-task' OR EXISTS (SELECT 1 FROM agent_tasks x
    WHERE x."workflowRunStepId" = ${step}.id AND x.status = 'completed')))`;

/** Whether a retry of the run gave the node a new step. A loop does too, after a completed one. */
const isReplaced = (step: SqlQuery) => sql`(${step}.status <> 'completed' AND EXISTS (
  SELECT 1 FROM workflow_run_steps x WHERE x."runId" = ${step}."runId"
    AND x."nodeId" = ${step}."nodeId" AND x."startedAt" > ${step}."startedAt"))`;

const isOpen = (step: SqlQuery) => sql`NOT ${isDone(step)} AND NOT ${isReplaced(step)}`;

/** The run that a sub-workflow `step` started. */
const childOf = (step: SqlQuery) => sql`(SELECT c.id FROM workflow_runs c
  WHERE c."parentStepId" = ${step}.id AND c."parentStepAttempt" = ${step}."retryCount")`;

/**
 * 1 when each node that `isAsked` of the run `old` ran in the run `next` and did its work in all
 * rounds, else 0. Only a run that failed before its first step asks for nothing. The unclear cases
 * are 0: a fan-out that failed before its items, and a sub-workflow inside of a sub-workflow.
 */
function isRedone(old: SqlQuery, next: SqlQuery, isAsked = isOpen, isChild = false): SqlQuery {
  const [o, n] = isChild ? [sql`o2`, sql`n2`] : [sql`o1`, sql`n1`];
  const child = isChild ? sql`0` : isRedone(childOf(o), childOf(n), isOpen, true);
  return sql`COALESCE((SELECT MIN(COALESCE((
      SELECT MIN(CASE WHEN NOT ${isDone(n)} OR ${o}."nodeType" = 'foreach' AND ${o}.status = 'failed'
        THEN 0 WHEN ${n}."nodeType" = 'sub-workflow' THEN ${child} ELSE 1 END)
      FROM workflow_run_steps ${n} WHERE ${n}."runId" = ${next}
        AND ${n}."nodeId" = ${o}."nodeId" AND NOT ${isReplaced(n)}), 0))
    FROM workflow_run_steps ${o} WHERE ${o}."runId" = ${old} AND ${isAsked(o)}),
    CASE WHEN EXISTS (SELECT 1 FROM workflow_run_steps x WHERE x."runId" = ${old}) THEN 0 ELSE 1 END)`;
}

/** What the failure `failed f` asks for. A retried task lost its step: it can be of each such node. */
const ofFailure = (step: SqlQuery) => sql`CASE WHEN f."nodeId" IS NOT NULL
  THEN ${step}."nodeId" = f."nodeId" WHEN f.id <> f."runId" THEN ${step}."retryCount" > 0
  ELSE ${isOpen(step)} END`;
const worksIn = (run: SqlQuery) => sql`${isRedone(sql`f."runId"`, run, ofFailure)} = 1`;

/** What the inbox reads about the things its sessions worked on. */
export class InboxRepository {
  constructor(private readonly db: SqlExecutor) {}

  /** What each session links to with one of the `relations`: the newest objects of each kind. */
  async listSessionObjects(
    rootIds: readonly string[],
    relations: readonly string[],
  ): Promise<SessionObjectRow[]> {
    const rows = await Promise.all(
      batches(rootIds).map((ids) =>
        this.db.query<SessionObjectRow>(sql`
          SELECT "rootId", kind, ref, url, "linkedAt" FROM (
            SELECT o.*, ROW_NUMBER() OVER (
              PARTITION BY o."rootId", o.kind ORDER BY o."linkedAt" DESC, o.ref) AS place
            FROM (
              SELECT m."rootId", l."toKind" AS kind, l."toRef" AS ref, MAX(l."toUrl") AS url,
                MAX(l."createdAt") AS "linkedAt"
              FROM ${linksOfSessions(ids)} AND l.relation IN (${sqlList(relations)})
              GROUP BY m."rootId", l."toKind", l."toRef"
            ) o
          ) ranked
          WHERE place <= ${OBJECTS_PER_KIND}
          ORDER BY "linkedAt" DESC, ref`),
      ),
    );
    return rows.flat();
  }

  /**
   * How many sessions that `userId` can read link to each object. It stops counting at `limit`.
   * A session of somebody else must not change what this person sees, so it does not count.
   */
  async countObjectSessions(
    objects: readonly InboxObject[],
    relations: readonly string[],
    userId: string,
    limit: number,
  ): Promise<ObjectSessionCountRow[]> {
    const rows = await Promise.all(
      batches(objects).map((some) =>
        this.db.query<ObjectSessionCountRow>(sql`
          WITH ${asked(some)}
          SELECT asked.kind, asked.ref, (SELECT COUNT(*) FROM (
            SELECT DISTINCT r.id FROM links l
            JOIN session_members m ON m."taskId" = l."fromRef"
            JOIN agent_tasks r ON r.id = m."rootId"
            WHERE l."toKind" = asked.kind AND l."toRef" = asked.ref
              AND l.relation IN (${sqlList(relations)}) AND NOT (${hiddenRootSql(userId)})
            LIMIT ${limit}) seen) AS sessions
          FROM asked`),
      ),
    );
    return rows.flat().map((row) => ({ ...row, sessions: Number(row.sessions) }));
  }

  /** The newest event with one of the `verbs` of each object that has one. */
  async listNewestEvents(
    objects: readonly InboxObject[],
    verbs: readonly string[],
  ): Promise<NewestEventRow[]> {
    const rows = await Promise.all(
      batches(objects).map((some) =>
        this.db.query<NewestEventRow>(sql`
          WITH ${asked(some)}
          SELECT e.kind, e.ref, e.verb, e."occurredAt", e.data FROM asked
          JOIN object_events e ON e.id = (
            SELECT n.id FROM object_events n
            WHERE n.kind = asked.kind AND n.ref = asked.ref AND n.verb IN (${sqlList(verbs)})
            ORDER BY n."occurredAt" DESC, n."createdAt" DESC, n.id DESC LIMIT 1)`),
      ),
    );
    return rows.flat();
  }

  /**
   * The newest event with one of the `verbs` of each object that a person caused. The filter is
   * in the query: a comment of a bot must not hide the one of a person before it.
   */
  async listNewestPersonEvents(
    objects: readonly InboxObject[],
    verbs: readonly string[],
    { since, exceptActors }: PersonEventFilter,
  ): Promise<PersonEventRow[]> {
    const isExcepted = exceptActors.length
      ? sql`lower(n.actor) IN (${sqlList(exceptActors)})`
      : sql`1 = 0`;
    const rows = await Promise.all(
      batches(objects).map((some) =>
        // A review with a text is two events of one time. By name, its result comes first.
        this.db.query<PersonEventRow>(sql`
          WITH ${asked(some)}
          SELECT e.kind, e.ref, e.verb, e.actor, e."occurredAt", e."createdAt", e.data FROM asked
          JOIN object_events e ON e.id = (
            SELECT n.id FROM object_events n
            WHERE n.kind = asked.kind AND n.ref = asked.ref AND n."occurredAt" >= ${since}
              AND n.verb IN (${sqlList(verbs)}) AND n.actor IS NOT NULL
              AND lower(n.actor) NOT LIKE '%[bot]' AND NOT (${isExcepted})
              AND (n.kind <> 'file' OR ${personOf(sql`n.data`)} IS NOT NULL)
            ORDER BY n."occurredAt" DESC, n.verb, n."createdAt" DESC, n.id DESC LIMIT 1)`),
      ),
    );
    return rows.flat();
  }

  /**
   * The runs that failed after `since`: the newest one of each workflow comes first, then the
   * second ones, and so on. It starts at the failures, which are few. The list of statuses is the
   * condition of the partial index: without it SQLite reads every failure ever.
   */
  listFailedRuns(since: string, limit: number): Promise<FailedWorkflowRow[]> {
    return this.db.query<FailedWorkflowRow>(sql`
      SELECT ${FAILED_WORKFLOW} FROM (
        SELECT r.id, r."workflowId", r.error, r."finishedAt", ROW_NUMBER() OVER (
          PARTITION BY r."workflowId" ORDER BY r."startedAt" DESC, r.id DESC) AS place
        FROM workflow_runs r WHERE r.status = 'failed' AND r."finishedAt" >= ${since}
          AND r.status IN ('completed', 'failed', 'skipped', 'cancelled')
      ) failed
      JOIN workflows w ON w.id = failed."workflowId"
      WHERE failed.place <= ${FAILURES_PER_WORKFLOW}
      ORDER BY failed.place, failed."finishedAt" DESC, failed.id LIMIT ${limit}`);
  }

  /** Those of the runs that failed. `stands`: 1 for the newest failure of its workflow, else 0. */
  async listFailures(
    runIds: readonly string[],
  ): Promise<(FailedWorkflowRow & { stands: number })[]> {
    if (runIds.length === 0) return [];
    return this.db.query<FailedWorkflowRow & { stands: number }>(sql`
      SELECT ${FAILED_WORKFLOW}, CASE WHEN EXISTS (
        SELECT 1 FROM workflow_runs n WHERE n."workflowId" = failed."workflowId"
          AND n.status = 'failed'
          AND (n."startedAt" > failed."startedAt"
            OR (n."startedAt" = failed."startedAt" AND n.id > failed.id))) THEN 0 ELSE 1 END AS stands
      FROM workflow_runs failed JOIN workflows w ON w.id = failed."workflowId"
      WHERE failed.id IN (${sqlList(runIds)}) AND failed.status = 'failed'`);
  }

  /**
   * Which of the failures are repaired, and when the run ended that repaired each: a newer run of the
   * workflow for the same schedule, with the same input or on the same thing, in which each node that
   * failed did its work. After a retry it can be the same run. A session counts by its newest task.
   * `back` is the read cursor of a session that `userId` brought back: such a one is not repaired.
   */
  async listRepairs(
    failures: readonly InboxFailure[],
    relations: readonly string[],
    { userId, back }: { userId: string; back: string },
  ): Promise<HistoryPlace[]> {
    if (failures.length === 0) return [];
    const asked = failures.map(
      ({ id, thing }) => sql`(${id}, ${thing?.kind ?? null}, ${thing?.ref ?? null})`,
    );
    // Without MATERIALIZED, SQLite repeats `failed` for each use: 22 s, and not 28 ms. Of the failures
    // with the same input and node, only the first one, their `twin`, looks for runs. The input of a
    // schedule has its time in it. An agent can give the work of its step to another task.
    return this.db.query<HistoryPlace>(sql`
      WITH asked(id, kind, ref) AS (VALUES ${sqlJoin(asked, sql`, `)}),
      failed AS MATERIALIZED (
        SELECT b.*, r."workflowId", r."scheduleId", r."startedAt", FIRST_VALUE(b.id) OVER w AS twin,
          CASE WHEN r."scheduleId" IS NULL AND ROW_NUMBER() OVER w = 1
            THEN COALESCE(r."triggerData", 'null') END AS input
        FROM (
          SELECT id, id AS "runId", NULL AS "nodeId"
          FROM workflow_runs WHERE id IN (SELECT id FROM asked)
          UNION ALL
          SELECT s."rootId", t."workflowRunId", o."nodeId"
          FROM session_summaries s CROSS JOIN session_members m CROSS JOIN agent_tasks t
          LEFT JOIN workflow_run_steps o ON o.id = t."workflowRunStepId"
          WHERE s."rootId" IN (SELECT id FROM asked) AND m."rootId" = s."rootId"
            AND t.id = m."taskId" AND t.status = 'failed' AND t."lastUpdatedAt" = s."lastActivityAt"
            AND NOT EXISTS (SELECT 1 FROM inbox_item_state i
              WHERE i."userId" = ${userId} AND i."itemType" = 'to_read' AND i."itemId" = s."rootId"
                AND i.status = 'open' AND i."lastReadAt" = ${back})
        ) b JOIN workflow_runs r ON r.id = b."runId"
        WINDOW w AS (PARTITION BY r."workflowId", r."scheduleId", r."triggerData",
          COALESCE(b."nodeId", b.id) ORDER BY r."startedAt", b.id)
      ),
      same AS MATERIALIZED (
        SELECT f.twin, r."startedAt", r."finishedAt" FROM workflow_runs r CROSS JOIN failed f
        WHERE r."workflowId" IN (SELECT "workflowId" FROM failed WHERE input IS NOT NULL)
          AND r.status = 'completed'
          AND r."startedAt" > (SELECT MIN("startedAt") FROM failed WHERE input IS NOT NULL)
          AND f."workflowId" = r."workflowId" AND f.input = COALESCE(r."triggerData", 'null')
          AND f."startedAt" < r."startedAt" AND ${worksIn(sql`r.id`)}
      )
      SELECT id, MIN(at) AS at FROM (
        SELECT f.id, n."finishedAt" AS at FROM same n JOIN failed f ON f.twin = n.twin
        WHERE n."startedAt" > f."startedAt"
        UNION ALL
        SELECT f.id, (
          SELECT n."finishedAt" FROM workflow_runs n
          WHERE n."workflowId" = f."workflowId" AND n."scheduleId" = f."scheduleId"
            AND n.status = 'completed' AND n."startedAt" > f."startedAt" AND ${worksIn(sql`n.id`)}
          ORDER BY n."startedAt" LIMIT 1)
        FROM failed f WHERE f."scheduleId" IS NOT NULL
        UNION ALL
        SELECT f.id, n."finishedAt" FROM (
          SELECT id, "runId" FROM failed
          UNION ALL
          SELECT a.id, t."workflowRunId" FROM asked a
          CROSS JOIN links l JOIN session_members m ON m."taskId" = l."fromRef"
          JOIN agent_tasks t ON t.id IN (m."taskId", m."rootId")
          WHERE l."toKind" = a.kind AND l."toRef" = a.ref AND l.relation IN (${sqlList(relations)})
        ) c JOIN failed f ON f.id = c.id JOIN workflow_runs n ON n.id = c."runId"
        WHERE n."workflowId" = f."workflowId" AND n.status = 'completed'
          AND (n."startedAt" > f."startedAt" OR n.id = f."runId") AND ${worksIn(sql`n.id`)}
      ) worked GROUP BY id HAVING MIN(at) IS NOT NULL`);
  }

  /**
   * What the person marked Done, the last one first: failed runs, or with `to_read` things. A thing
   * has the type of a session, and only its key has a space. `listDoneSessions` has the sessions.
   */
  async listDoneMarks(
    userId: string,
    itemType: string,
    { before, limit }: HistoryPage,
    itemIds?: readonly string[],
  ): Promise<HistoryPlace[]> {
    if (itemIds?.length === 0) return [];
    const at = sql`COALESCE("doneAt", "dismissedAt", "lastUpdatedAt")`;
    return this.db.query<HistoryPlace>(sql`
      SELECT "itemId" AS id, ${at} AS at FROM inbox_item_state
      WHERE "userId" = ${userId} AND "itemType" = ${itemType} AND status IN ('done', 'dismissed')
        ${itemIds ? sql`AND "itemId" IN (${sqlList(itemIds)})` : EMPTY}
        ${itemType === "to_read" ? sql`AND "itemId" LIKE '% %'` : EMPTY}
        AND ${sqlBefore(at, sql`"itemId"`, before)}
      ORDER BY at DESC, id DESC LIMIT ${limit}`);
  }

  /**
   * The sessions that link to one of the objects and that `userId` can read, the last active one
   * first.
   */
  async listObjectSessions(
    objects: readonly InboxObject[],
    relations: readonly string[],
    userId: string,
    limit: number,
  ): Promise<string[]> {
    if (objects.length === 0) return [];
    const rows = await this.db.query<{ rootId: string }>(sql`
      WITH ${asked(objects)}
      SELECT s."rootId" FROM session_summaries s
      JOIN agent_tasks r ON r.id = s."rootId"
      WHERE s."rootId" IN (
          SELECT m."rootId" FROM asked CROSS JOIN links l JOIN session_members m ON m."taskId" = l."fromRef"
          WHERE l."toKind" = asked.kind AND l."toRef" = asked.ref
            AND l.relation IN (${sqlList(relations)}))
        AND NOT (${hiddenRootSql(userId)})
      ORDER BY s."lastActivityAt" DESC, s."rootId" LIMIT ${limit}`);
    return rows.map((row) => row.rootId);
  }

  /** The sessions that link to a pull request or an issue with one of the numbers, newest link first. */
  async listNumberedSessions(
    numbers: readonly string[],
    relations: readonly string[],
    limit: number,
  ): Promise<{ id: string; ref: string }[]> {
    if (numbers.length === 0) return [];
    const isNumbered = numbers.map((number) => sql`l."toRef" LIKE ${`%#${number}`}`);
    return this.db.query<{ id: string; ref: string }>(sql`
      SELECT m."rootId" AS id, l."toRef" AS ref
      FROM links l CROSS JOIN session_members m
      WHERE l."toKind" IN ('pull-request', 'issue') AND (${sqlJoin(isNumbered, sql` OR `)})
        AND l.relation IN (${sqlList(relations)}) AND m."taskId" = l."fromRef"
      GROUP BY m."rootId", l."toRef"
      ORDER BY MAX(l."createdAt") DESC, m."rootId" LIMIT ${limit}`);
  }

  /** The title and the first message of each session, as a search reads them. In no order. */
  async listSessionRequests(rootIds: readonly string[]): Promise<SessionRequestRow[]> {
    const rows = await Promise.all(
      batches(rootIds).map((ids) =>
        this.db.query<SessionRequestRow>(sql`
          SELECT id, title, substr(${MESSAGE}, 1, ${SEARCHED_CHARS}) AS request
          FROM (
            SELECT id, title, ${afterBlock(sql`task`, TASK_SIBLING_BLOCK)} AS prompt
            FROM agent_tasks WHERE id IN (${sqlList(ids)})
          ) asked`),
      ),
    );
    return rows.flat();
  }

  /** The newest tasks of the sessions, newest first. */
  async listSessionTasks(rootIds: readonly string[], limit: number): Promise<SessionTaskRow[]> {
    if (rootIds.length === 0) return [];
    return this.db.query<SessionTaskRow>(sql`
      SELECT id, "rootId", "parentTaskId", "agentId", source, "taskType", status, "statusKind",
        title, substr(${MESSAGE}, 1, ${TASK_PREVIEW_LENGTH}) AS task,
        CASE WHEN "parentStatus" = 'failed' AND prompt = "parentPrompt" THEN 1 ELSE 0 END AS "isRetry",
        "askedBy", "failureReason", "createdAt", "finishedAt"
      FROM (
        SELECT t.id, newest."rootId", t."parentTaskId", t."agentId", t.source, t."taskType",
          t.status, t."statusKind", t.title, ${afterBlock(sql`t.task`, TASK_SIBLING_BLOCK)} AS prompt,
          p.status AS "parentStatus", ${afterBlock(sql`p.task`, TASK_SIBLING_BLOCK)} AS "parentPrompt",
          CASE WHEN t."requestedByUserIdInherited" = ${false} THEN t."requestedByUserId" END AS "askedBy",
          substr(t."failureReason", 1, ${SESSION_TEXT_CHARS}) AS "failureReason",
          t."createdAt", t."finishedAt"
        FROM (
          SELECT t.id, m."rootId" FROM session_members m JOIN agent_tasks t ON t.id = m."taskId"
          WHERE m."rootId" IN (${sqlList(rootIds)})
          ORDER BY t."createdAt" DESC, t.id DESC LIMIT ${limit}
        ) newest
        JOIN agent_tasks t ON t.id = newest.id
        LEFT JOIN agent_tasks p ON p.id = t."parentTaskId"
      ) told
      ORDER BY "createdAt" DESC, id DESC`);
  }

  /**
   * When the tasks failed, and when they started again after that, newest first. A task that
   * starts again keeps no end of its own. No filter on `eventType`: with one, SQLite can read all
   * status changes of all tasks through its index.
   */
  async listTaskRestarts(taskIds: readonly string[], limit: number): Promise<TaskRestartRow[]> {
    if (taskIds.length === 0) return [];
    return this.db.query<TaskRestartRow>(sql`
      SELECT id, "taskId", "agentId", "newValue", metadata, "createdAt" FROM agent_log
      WHERE "taskId" IN (${sqlList(taskIds)}) AND ("newValue" = 'failed'
        OR ("oldValue" = 'failed' AND "newValue" IN ('pending', 'unassigned')))
      ORDER BY "createdAt" DESC, id DESC LIMIT ${limit}`);
  }

  /** The newest questions that tasks of the sessions asked, in any state, newest first. */
  async listSessionApprovals(
    rootIds: readonly string[],
    limit: number,
  ): Promise<SessionApprovalRow[]> {
    if (rootIds.length === 0) return [];
    return this.db.query<SessionApprovalRow>(sql`
      SELECT a.id, a.title, a.status, a."sourceTaskId", a."createdByAgentId", a.approvals,
        a."resolvedBy", a."createdAt", a."resolvedAt"
      FROM session_members m JOIN approval_requests a ON a."sourceTaskId" = m."taskId"
      WHERE m."rootId" IN (${sqlList(rootIds)})
      ORDER BY a."createdAt" DESC, a.id DESC LIMIT ${limit}`);
  }

  /** The newest links from the sessions to things of these kinds, newest first. */
  async listSessionLinks(
    rootIds: readonly string[],
    kinds: readonly string[],
    limit: number,
  ): Promise<SessionLinkRow[]> {
    if (rootIds.length === 0) return [];
    return this.db.query<SessionLinkRow>(sql`
      SELECT l."fromRef" AS "taskId", l.relation, l."toKind" AS kind, l."toRef" AS ref,
        l."toUrl" AS url, l."createdAt" AS "linkedAt"
      FROM ${linksOfSessions(rootIds)} AND l."toKind" IN (${sqlList(kinds)})
      ORDER BY l."createdAt" DESC, l.id DESC LIMIT ${limit}`);
  }

  /** The newest events of all the objects together, newest first. */
  async listNewestEventsOf(
    objects: readonly InboxObject[],
    limit: number,
  ): Promise<ObjectEventRow[]> {
    if (objects.length === 0) return [];
    // One index range per object: a file that changes each minute has thousands of events.
    const ranges = objects.map(
      ({ kind, ref }) => sql`
        SELECT * FROM (
          SELECT id, kind, ref, verb, actor, "occurredAt", source, data, "dedupKey", "createdAt"
          FROM object_events WHERE kind = ${kind} AND ref = ${ref}
          ORDER BY "occurredAt" DESC, "createdAt" DESC, id DESC LIMIT ${limit}) newest`,
    );
    return this.db.query<ObjectEventRow>(sql`
      SELECT * FROM (${sqlJoin(ranges, sql` UNION ALL `)}) found
      ORDER BY "occurredAt" DESC, "createdAt" DESC, id DESC LIMIT ${limit}`);
  }

  /** The people with one of `keys` as their id, their email or their name. */
  async listPersonNames(
    keys: readonly string[],
  ): Promise<{ id: string; name: string; email: string | null }[]> {
    if (keys.length === 0) return [];
    const some = sqlList([...new Set(keys)]);
    return this.db.query(
      sql`SELECT id, name, email FROM users WHERE id IN (${some}) OR email IN (${some}) OR name IN (${some})`,
    );
  }

  /** The people behind the names that a provider uses. */
  async listPeopleByLogin(
    kind: string,
    logins: readonly string[],
  ): Promise<{ login: string; userId: string; name: string }[]> {
    if (logins.length === 0) return [];
    return this.db.query<{ login: string; userId: string; name: string }>(sql`
      SELECT x."externalId" AS login, u.id AS "userId", u.name
      FROM user_external_ids x JOIN users u ON u.id = x."userId"
      WHERE x.kind = ${kind} AND x."externalId" IN (${sqlList(logins)})`);
  }
}
