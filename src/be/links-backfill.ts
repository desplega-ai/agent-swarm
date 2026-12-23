/**
 * Links for the tasks that ran before the `links` table existed: the PR or issue in the
 * task's VCS columns, and what its attachments point at. Runs once, in small batches after
 * boot, because the API serves nothing while migrations run. An id cursor in `seed_state`
 * resumes an interrupted run, and a link that exists is skipped.
 *
 * Tasks that an older image created after a rollback have no links: runbooks/release.md
 * says how to run it again.
 */
import type { NewLink } from "@desplega/storage";
import { type ObjectRef, objectRefFromUrl, type Relation } from "../links/refs";
import { SERVER_GENERATED_ATTACHMENT_CAPABILITY } from "../types";
import { normalizeDateRequired } from "./date-utils";
import { attachmentTarget } from "./db/links";
import { getStorage } from "./storage";

const DONE_KEY = "links-v1";
const BATCH_ROWS = 200;

type Row = Record<string, string | null>;
type Found = { taskId: string; relation: Relation; to: ObjectRef; at: string };

const SOURCES: { table: string; columns: string[]; find: (row: Row) => Promise<Found | null> }[] = [
  {
    table: "agent_tasks",
    columns: ["vcsUrl", "createdAt"],
    find: async (row) => {
      const to = row.vcsUrl ? objectRefFromUrl(row.vcsUrl) : null;
      return to && { taskId: row.id!, relation: "works-on", to, at: row.createdAt! };
    },
  },
  {
    table: "task_attachments",
    columns: [
      "task_id",
      "kind",
      "url",
      "path",
      "page_id",
      "agent_fs_org_id",
      "agent_fs_drive_id",
      "capabilities",
      "created_at",
    ],
    find: async (row) => {
      const to = await attachmentTarget({
        kind: row.kind as "agent-fs" | "url" | "shared-fs" | "page",
        url: row.url ?? undefined,
        path: row.path ?? undefined,
        pageId: row.page_id ?? undefined,
        orgId: row.agent_fs_org_id ?? undefined,
        driveId: row.agent_fs_drive_id ?? undefined,
      });
      // The server made these rows from the task's output, so they only mention the PR.
      const generated = row.capabilities?.includes(SERVER_GENERATED_ATTACHMENT_CAPABILITY);
      return (
        to && {
          taskId: row.task_id!,
          relation: generated ? "mentions" : "attached",
          to,
          at: row.created_at!,
        }
      );
    },
  },
];

export async function runLinksBackfill(): Promise<void> {
  const { maintenance, links } = getStorage().repos;
  if (await maintenance.getState(DONE_KEY)) return;
  let scanned = 0;
  let linked = 0;
  for (const { table, columns, find } of SOURCES) {
    const cursorKey = `${DONE_KEY}:${table}`;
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
      const found = (await Promise.all(rows.map(find))).filter((entry) => entry !== null);
      linked += await links.insertLinks(found.map(toLink));
      scanned += rows.length;
      cursor = last;
      await maintenance.setState(cursorKey, cursor);
      await Bun.sleep(5);
    }
  }
  await maintenance.setState(DONE_KEY, "done");
  console.log(`[links-backfill] complete scanned=${scanned} linked=${linked}`);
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
