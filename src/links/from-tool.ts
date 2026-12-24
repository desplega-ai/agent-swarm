/** Links the task behind an MCP tool call to the asset that the call created or changed. */
import { agentFsClientFor } from "../be/agent-fs-identity";
import { resolveCallerTask } from "../be/audit-user";
import { linkTask, type TaskLink } from "../be/db/links";
import { getStorage } from "../be/storage";
import type { RequestInfo } from "../tools/utils";
import { fileRef, type ObjectKind, rowRef } from "./refs";

type Values = Record<string, unknown>;
type Caller = { agentId: string; callOrigin: RequestInfo["callOrigin"] };
type FindLink = (
  args: Values,
  data: Values,
  caller: Caller,
) => TaskLink | TaskLink[] | null | Promise<TaskLink | null>;

const asValues = (value: unknown): Values =>
  value && typeof value === "object" ? (value as Values) : {};

function link(kind: ObjectKind, ref: unknown, isNew: boolean): TaskLink | null {
  if (typeof ref !== "string" || !ref) return null;
  return { relation: isNew ? "made" : "changed", to: { kind, ref } };
}

/** The tool returns the asset under `key`, as `{ id }`. */
const row =
  (kind: ObjectKind, isNew: boolean, key: string = kind): FindLink =>
  (_args, data) =>
    link(kind, asValues(data[key]).id, isNew);

/** An import, by one big call or by a script, changes the app: a link per row says no more. */
const MAX_LINKED_ROWS = 20;

const appRows =
  (isNew: boolean): FindLink =>
  ({ appId, model }, data, { callOrigin }) => {
    if (typeof appId !== "string" || typeof model !== "string") return null;
    const rows = Array.isArray(data.rows) ? data.rows : [data.row];
    if (rows.length > MAX_LINKED_ROWS || callOrigin !== "mcp") return link("app", appId, false);
    return rows
      .map((entry) => asValues(entry).id)
      .filter((id) => typeof id === "string")
      .map((id) => ({ relation: isNew ? "made" : "changed", to: rowRef(appId, model, id) }));
  };

const appEdit: FindLink = (args, data) =>
  args.dryRun === true ? null : link("app", data.appId, false);

/** Boards and sheets: the tool returns the object with its place on the drive. */
const object =
  (isNew: boolean): FindLink =>
  (_args, data) => {
    const { orgId, driveId, path } = asValues(data.object);
    if (typeof orgId !== "string" || typeof driveId !== "string" || typeof path !== "string") {
      return null;
    }
    return { relation: isNew ? "made" : "changed", to: fileRef(orgId, driveId, path) };
  };

/** Sheet edits return cells, not the object, so the arguments name the file. */
const sheetEdit: FindLink = async (args, _data, { agentId }) => {
  if (typeof args.id === "string") {
    const found = await getStorage().repos.pages.findObjectById(args.id);
    return found
      ? { relation: "changed", to: fileRef(found.orgId, found.driveId, found.path) }
      : null;
  }
  // A path is on the agent's own drive, as the sheet tools read it.
  const drive = (await agentFsClientFor(agentId))?.identity;
  if (!drive || typeof args.path !== "string") return null;
  return { relation: "changed", to: fileRef(drive.orgId, drive.driveId, args.path) };
};

const TOOL_LINKS: Record<string, FindLink> = {
  create_page: (_args, data) => link("page", data.id, data.version === 1),
  "app-upsert": (args, data) => link("app", data.appId, !args.appId),
  "app-patch": appEdit,
  "app-patch-node": appEdit,
  "app-rollback": appEdit,
  "app-row-create": appRows(true),
  "app-rows-create": appRows(true),
  "app-row-patch": appRows(false),
  create_metric: (_args, data) => link("metric", data.id, data.version === 1),
  // The script tools return the API body under `data`. A save of the same content is no edit.
  "script-upsert": (_args, data) => {
    const script = asValues(data.data);
    return script.contentDeduped ? null : link("script", script.id, script.version === 1);
  },
  "create-workflow": row("workflow", true),
  "update-workflow": row("workflow", false),
  "patch-workflow": row("workflow", false),
  "patch-workflow-node": row("workflow", false),
  "create-schedule": row("schedule", true),
  "update-schedule": row("schedule", false),
  "patch-schedule": row("schedule", false),
  "skill-create": row("skill", true),
  "skill-install-remote": row("skill", true),
  "skill-update": row("skill", false),
  "object-create": object(true),
  "board-create": object(true),
  "sheet-create": object(true),
  "sheet-import-xlsx": object(true),
  "board-add-elements": object(false),
  "board-update-elements": object(false),
  "board-remove-elements": object(false),
  "sheet-set-range": sheetEdit,
  "sheet-append-rows": sheetEdit,
  "sheet-clear-range": sheetEdit,
  "sheet-add-tab": sheetEdit,
};

/** Runs after every tool call. A tool that is not listed costs one lookup. Never throws. */
export async function recordToolLinks(
  tool: string,
  args: unknown,
  outcome: { ok: boolean; data?: unknown },
  caller: Partial<Caller> & { auditSourceTaskId?: string },
): Promise<void> {
  const find = Object.hasOwn(TOOL_LINKS, tool) ? TOOL_LINKS[tool] : undefined;
  // Without a named task the caller lookup would guess one, wrong for parallel tasks.
  const { agentId, auditSourceTaskId: taskId, callOrigin = "native" } = caller;
  if (!find || !outcome.ok || !agentId || !taskId) return;
  await linkTask(taskId, "rule:tool", async () => {
    // Only the task's own agent may link it: the header alone proves nothing.
    if (!(await resolveCallerTask(taskId, agentId))) return [];
    const found = await find(asValues(args), asValues(outcome.data), { agentId, callOrigin });
    return found ? [found].flat() : [];
  });
}
