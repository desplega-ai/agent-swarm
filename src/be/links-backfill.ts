/**
 * Links for the tasks that ran before the `links` table, or a kind of link, existed: the PR or
 * issue in the task's VCS columns, the sources it cites, and what its attachments point at.
 * Runs once per version of `DONE_KEY`, in small batches after boot, because the API serves
 * nothing while migrations run. An id cursor in `seed_state` resumes an interrupted run, and a
 * link that exists is skipped, so a new version can scan everything again.
 *
 * Tasks that an older image created after a rollback have no links: runbooks/release.md
 * says how to run it again.
 */
import type { NewLink } from "@desplega/storage";
import { type ObjectRef, type Relation, vcsRefOfUrl } from "../links/refs";
import { SERVER_GENERATED_ATTACHMENT_CAPABILITY } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import { normalizeDateRequired } from "./date-utils";
import { attachmentTarget, citationTarget, type DriveLookup, driveLookup } from "./db/links";
import { getStorage } from "./storage";

const DONE_KEY = "links-v2";
const BATCH_ROWS = 200;

type Row = Record<string, string | null>;
type Found = { taskId: string; relation: Relation; to: ObjectRef; at: string };

type Source = {
  name: string;
  table: string;
  columns: string[];
  find: (rows: Row[], driveOf: DriveLookup) => Promise<Found[]>;
};

const SOURCES: Source[] = [
  { name: "vcs", table: "agent_tasks", columns: ["vcsUrl", "createdAt"], find: vcsLinks },
  {
    name: "attachments",
    table: "task_attachments",
    columns: [
      "task_id",
      "agent_id",
      "kind",
      "url",
      "path",
      "page_id",
      "agent_fs_org_id",
      "agent_fs_drive_id",
      "capabilities",
      "created_at",
    ],
    find: async (rows, driveOf) =>
      (await Promise.all(rows.map((row) => attachmentLink(row, driveOf)))).flat(),
  },
  // Last: `owner/repo#N` is a PR when an earlier source linked that PR.
  {
    name: "citations",
    table: "agent_tasks",
    columns: ["agentId", "createdAt"],
    find: citationLinks,
  },
];

async function vcsLinks(rows: Row[]): Promise<Found[]> {
  return rows.flatMap((row) => {
    const to = row.vcsUrl ? vcsRefOfUrl(row.vcsUrl) : null;
    return to ? [{ taskId: row.id!, relation: "works-on", to, at: row.createdAt! }] : [];
  });
}

async function citationLinks(rows: Row[], driveOf: DriveLookup): Promise<Found[]> {
  const tasks = new Map(rows.map((row) => [row.id!, row]));
  const citations = await getStorage().repos.tasks.listTaskCitationsForTasks([...tasks.keys()]);
  const found: Found[] = [];
  for (const citation of citations) {
    const task = tasks.get(citation.taskId)!;
    const to = await citationTarget(citation, task.agentId ?? null, driveOf);
    if (to) found.push({ taskId: citation.taskId, relation: "cites", to, at: task.createdAt! });
  }
  return found;
}

async function attachmentLink(row: Row, driveOf: DriveLookup): Promise<Found[]> {
  const target = {
    kind: row.kind as "agent-fs" | "url" | "shared-fs" | "page",
    agentId: row.agent_id ?? null,
    url: row.url ?? undefined,
    path: row.path ?? undefined,
    pageId: row.page_id ?? undefined,
    orgId: row.agent_fs_org_id ?? undefined,
    driveId: row.agent_fs_drive_id ?? undefined,
  };
  const to = await attachmentTarget(target, driveOf);
  if (!to) return [];
  // The server made these rows from the task's output, so they only mention the PR.
  const generated = row.capabilities?.includes(SERVER_GENERATED_ATTACHMENT_CAPABILITY);
  const relation = generated ? "mentions" : "attached";
  return [{ taskId: row.task_id!, relation, to, at: row.created_at! }];
}

export async function runLinksBackfill(): Promise<void> {
  const { maintenance } = getStorage().repos;
  const driveOf = driveLookup();
  if (await maintenance.getState(DONE_KEY)) return;
  let scanned = 0;
  let linked = 0;
  for (const { name, table, columns, find } of SOURCES) {
    const cursorKey = `${DONE_KEY}:${name}`;
    let cursor = (await maintenance.getState(cursorKey)) ?? "";
    for (;;) {
      const rows = await maintenance.scanKeyedBatch(
        { table, idColumn: "id" },
        columns,
        cursor,
        BATCH_ROWS,
      );
      const last = rows.at(-1)?.id;
      if (!last) break;
      linked += await linkRows(rows, (some) => find(some, driveOf));
      scanned += rows.length;
      cursor = last;
      await maintenance.setState(cursorKey, cursor);
      await Bun.sleep(5);
    }
  }
  await maintenance.setState(DONE_KEY, "done");
  console.log(`[links-backfill] complete scanned=${scanned} linked=${linked}`);
}

/** One row that cannot be linked must not stop the rows after it. */
async function linkRows(rows: Row[], find: (rows: Row[]) => Promise<Found[]>): Promise<number> {
  try {
    return await getStorage().repos.links.insertLinks((await find(rows)).map(toLink));
  } catch (error) {
    if (rows.length === 1) {
      console.warn(`[links-backfill] skipped ${rows[0]!.id}: ${scrubSecrets(String(error))}`);
      return 0;
    }
    let linked = 0;
    for (const row of rows) linked += await linkRows([row], find);
    return linked;
  }
}

function toLink({ taskId, relation, to, at }: Found): NewLink {
  return {
    id: crypto.randomUUID(),
    fromKind: "task",
    fromRef: taskId,
    relation,
    toKind: to.kind,
    toRef: to.ref,
    toUrl: to.url ?? null,
    writer: "batch:backfill",
    createdAt: normalizeDateRequired(at),
  };
}
