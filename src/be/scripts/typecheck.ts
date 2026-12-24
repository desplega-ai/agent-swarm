import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  getScriptAppTypes,
  getScriptAppTypesReport,
  scriptAppTypesWarnings,
} from "@/apps/script-types";
import { getScriptApiTypes, getScriptMcpTypes } from "@/be/script-connections";
import { REST_ROUTED_SDK_METHODS } from "@/scripts-runtime/sdk-allowlist";
import { SWARM_TOOL_ERROR_CODES } from "@/scripts-runtime/swarm-tool-error";
import type { ScriptTypeContext } from "./type-contributors";

/**
 * Structured diagnostic record returned to API callers when typecheck fails.
 *
 * Mirrors the most useful subset of the TypeScript compiler diagnostic — file
 * path + line/col, the diagnostic code, the offending identifier (when the
 * diagnostic is about a name lookup), and an optional `suggestion` for "did
 * you mean…" hints surfaced by the compiler.
 */
export type ScriptDiagnostic = {
  severity: "error" | "warning" | "suggestion" | "message";
  code: number;
  message: string;
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  identifier?: string;
  suggestion?: string;
};

export type ScriptTypecheckResult =
  | { ok: true; warnings?: string[] }
  | { ok: false; diagnostics: string[]; structured: ScriptDiagnostic[] };

export const SCRIPT_SDK_TYPES = `
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ScriptScope = "agent" | "global";
export type ScriptFsMode = "none" | "workspace-rw";
export type ScriptExecutorName = "native" | "quickjs";
export type ScriptApiRawOptions = { raw: true };
export type ScriptApiDefaultOptions = { raw?: false };
export type RoutingReason = "skill" | "continuity" | "overflow" | "human_pinned" | "reroute_fault";
export type TaskSendArgs = Record<string, unknown> & {
  task: string;
} & (
  | {
      agentId: string;
      routingReason: RoutingReason;
      /** At least 10 characters after trim; maximum 200. */
      routingNote: string;
    }
  | { agentId?: never; routingReason?: never; routingNote?: string }
);
export type PlanDependencyRef = string | { key: string };
export type TaskPlanItemArgs = Record<string, unknown> & {
  key?: string;
  task: string;
  dependsOn?: PlanDependencyRef[];
  assetKey?: string;
} & (
  | {
      agentId: string;
      routingReason: RoutingReason;
      /** At least 10 characters after trim; maximum 200. */
      routingNote: string;
    }
  | { agentId?: never; routingReason?: never; routingNote?: string }
);
export type TaskCreatePlanArgs = {
  tasks: TaskPlanItemArgs[];
  idempotencyKey?: string;
  parentTaskId?: string;
};
export type AgentTaskStepConfig = {
  template?: string;
  task?: string;
  agentId?: string;
  routingReason?: RoutingReason;
  routingNote?: string;
  tags?: string[];
  priority?: number;
  /** Task IDs that must complete before this task starts. */
  dependsOn?: string[];
  offerMode?: boolean;
  dir?: string;
  vcsRepo?: string;
  model?: string;
  parentTaskId?: string;
  requestedByUserId?: string;
  outputSchema?: Record<string, unknown>;
  /** Dispatch even when the follow-up re-delegation guard blocks this step (a run launched from a follow-up task in a Slack thread, checked at its first new step). */
  allowRedelegation?: boolean;
  /** Wait for the dispatched task to reach a terminal status before resolving. Default: true. */
  waitForCompletion?: boolean;
  /** Max ms to wait for a terminal status before throwing. Default: 2h. Only used when waitForCompletion is true. */
  timeoutMs?: number;
  /** Throw when the task ends failed/cancelled/superseded (default), or resolve with {taskId,status,error} when false. */
  failOnTaskFailure?: boolean;
};

export interface ScriptApiRawResult {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  url: string;
  response: Response;
}

export interface Redacted<T> {
  readonly __redactedBrand?: T;
  toString(): "<redacted>";
  toJSON(): "<redacted>";
}

export interface RedactedStatic {
  value<T>(self: Redacted<T>): T;
  meta<T>(self: Redacted<T>): { type: "system" | "user"; isSecret: boolean };
  isSecret<T>(self: Redacted<T>): boolean;
}

export interface SwarmConfig {
  apiKey: Redacted<string>;
  agentId: Redacted<string>;
  mcpBaseUrl: Redacted<string>;
  get<T = string>(key: string): Redacted<T> | undefined;
}

export interface KvEntry<T = unknown> {
  namespace: string;
  key: string;
  value: T;
  valueType: "json" | "string" | "integer";
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Present only on a path/offset/limit read. */
  view?: KvView;
}

export interface KvViewArgs {
  /** Dot path into the JSON value, e.g. "outcome.data.rows" or "rows.3". */
  path?: string;
  /** First array item / object key / string char. Default 0. */
  offset?: number;
  /** Max items / keys / chars. Unbounded in scripts. */
  limit?: number;
}

export interface KvView {
  path: string;
  type: "object" | "array" | "string" | "number" | "boolean" | "null";
  total?: number;
  offset?: number;
  returned?: number;
  nextOffset?: number | null;
}

export interface KvSdkSuccess<T, TStatus extends number = 200> {
  success: true;
  status: TStatus;
  data: T;
}

export interface KvSdkError {
  success: false;
  status: number;
  data: { error: string };
}

export type KvSdkResponse<T, TStatus extends number = 200> =
  | KvSdkSuccess<T, TStatus>
  | KvSdkError;

export interface KvSetArgsBase {
  key: string;
  namespace?: string;
  ttlSeconds?: number;
  expiresInSec?: number;
}

export type KvEmptyData = Record<string, never>;

export interface KvListData<T = unknown> {
  entries: KvEntry<T>[];
  total: number;
  namespace: string;
}

export type RoomOperation =
  | { type: "set"; path: Array<string | number>; value: JsonValue }
  | { type: "delete"; path: Array<string | number> }
  | { type: "insert"; path: Array<string | number>; index: number; values: JsonValue[] }
  | { type: "increment"; path: Array<string | number>; by: number }
  | { type: "text"; path: Array<string | number>; index: number; deleteCount?: number; insert?: string };

export interface RoomView {
  namespace: string;
  name: string;
  schemaVersion: number;
  generation: string;
  stale: boolean;
  state: unknown;
  snapshot: string;
  bytes: number;
}

export interface RoomDecoded {
  schemaVersion: number;
  generation: string;
  state: unknown;
}

export type PrimitiveObjectKind = "board" | "sheet";

export interface PrimitiveObject {
  id: string;
  kind: PrimitiveObjectKind;
  orgId: string;
  driveId: string;
  /** agent-fs path, no leading slash. */
  path: string;
  title: string | null;
  fileVersion: number | null;
  ownerAgentId: string | null;
  /** Set when agent-fs reported the file deleted. */
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Live app link to the file. */
  link: string | null;
}

export interface PrimitiveReindexReport {
  scanned: number;
  /** Files whose version matched the index: checked, not re-read. */
  unchanged: number;
  adopted: string[];
  restored: string[];
  missing: string[];
  conflicts: Array<{ path: string; reason: string }>;
  /** More files remain (at most 50 reads, 16 MiB or 20 s per call): run again. */
  truncated: boolean;
  /** Which limit cut this call short; null when the pass finished. */
  cutBy: "files" | "reads" | "time" | "bytes" | null;
  /** True when nothing was written: \`adopted\` and \`restored\` list what a real run would change. */
  dryRun: boolean;
}

/** \`prefix\`: only paths that start with it (as in \`list\`); without it every id-less file on the drive gets an id. \`dryRun\`: report, write nothing. */
export type PrimitiveReindexArgs = { kind?: PrimitiveObjectKind; prefix?: string; dryRun?: boolean };

/**
 * Primitive objects: agent-fs files on your default drive with a stable id.
 * Calls run as your own agent-fs identity. Each method throws on a refusal.
 */
export interface ObjectsNamespace {
  /** Create-only. \`board\` writes an empty Excalidraw scene; the path must end in \`.excalidraw\`. */
  create(args: { kind: PrimitiveObjectKind; path: string; title?: string }): Promise<{ message: string; object: PrimitiveObject }>;
  get(args: { id?: string; path?: string; includeContent?: boolean }): Promise<{ message: string; object: PrimitiveObject; missing: boolean; content?: unknown }>;
  list(args?: { kind?: PrimitiveObjectKind; prefix?: string; limit?: number; offset?: number }): Promise<{ message: string; objects: PrimitiveObject[]; total: number }>;
  /** Rebuild the index from the drive. Ids survive; rows whose file is gone are reported, not deleted. */
  reindex(args?: PrimitiveReindexArgs): Promise<{ message: string } & PrimitiveReindexReport>;
}

/** A spreadsheet cell value. A string starting with \`=\` is a formula; null clears the cell. */
export type SheetCellInput = number | string | boolean | null;

/** Identify the sheet by \`id\` or \`path\`. */
export interface SheetRef {
  id?: string;
  path?: string;
}

export interface SheetRangeArgs extends SheetRef {
  /** A1 range: \`Tasks!B2:C3\`, \`B2\`, or a whole column \`'My tab'!A:A\` (capped to the used range). */
  range: string;
}

export interface SheetCreateArgs {
  /** Create-only; must end in \`.sheet.json\`. Default is one tab \`Sheet1\`; \`rows\` seed a tab from A1. */
  path: string;
  title?: string;
  tabs?: Array<{ name: string; rows?: SheetCellInput[][] }>;
}

export interface SheetTabSummary {
  name: string;
  rows: number;
  cols: number;
  freezeRows: number;
}

export interface SheetImportXlsxArgs {
  /** An \`.xlsx\` on the drive. */
  sourcePath: string;
  /** The new sheet; must end in \`.sheet.json\`. */
  path: string;
  title?: string;
}

export interface SheetImportXlsxResult {
  message: string;
  object: PrimitiveObject;
  link: string | null;
  /** What the file had that a sheet cannot hold. */
  dropped: string[];
}

export interface SheetExportXlsxArgs extends SheetRef {
  targetPath: string;
  /** Replace \`targetPath\` when it exists. */
  overwrite?: boolean;
}

export interface SheetExportXlsxResult {
  message: string;
  path: string;
  link: string | null;
  /** What the sheet had that xlsx cannot carry. */
  dropped: string[];
}

export interface SheetResult {
  message: string;
  /** agent-fs version after the call. */
  version: number;
}

/**
 * Sheets: \`swarm-sheet/1\` workbooks on your default agent-fs drive, recomputed by a spreadsheet engine.
 * Writes retry on a concurrent edit, then throw. Each method throws on a refusal.
 */
export interface SheetsNamespace {
  create(args: SheetCreateArgs): Promise<{ message: string; object: PrimitiveObject; link: string | null }>;
  get(args: SheetRef): Promise<SheetResult & { object: PrimitiveObject; tabs: SheetTabSummary[] }>;
  list(args?: { prefix?: string; limit?: number; offset?: number }): Promise<{ message: string; objects: PrimitiveObject[]; total: number }>;
  /** Cached values (at most 10,000 cells). \`formulas: true\` also returns formula text. */
  getRange(args: SheetRangeArgs & { formulas?: boolean }): Promise<SheetResult & { range: string; values: SheetCellInput[][]; formulas?: SheetCellInput[][] }>;
  /** A single-cell \`range\` is the top-left corner; a larger one must match \`values\`. \`'=\` stores literal text beginning with \`=\`. */
  setRange(args: SheetRangeArgs & { values: SheetCellInput[][] }): Promise<SheetResult & { range: string; changed: number; recalculated: number }>;
  appendRows(args: SheetRef & { tab: string; rows: SheetCellInput[][] }): Promise<SheetResult & { range: string }>;
  clearRange(args: SheetRangeArgs): Promise<SheetResult & { range: string; cleared: number }>;
  addTab(args: SheetRef & { name: string; after?: string }): Promise<SheetResult & { tabs: string[] }>;
  /** Create-only. Reads an \`.xlsx\` on the drive. \`dropped\` names what a sheet cannot hold (styles, charts, comments, frozen panes, ...). Limits: 5 MiB, 20 tabs, 50,000 cells. */
  importXlsx(args: SheetImportXlsxArgs): Promise<SheetImportXlsxResult>;
  /** Create-only unless \`overwrite\`. \`targetPath\` must end in \`.xlsx\`. \`dropped\` names what xlsx cannot carry (frozen panes, spilled array cells). */
  exportXlsx(args: SheetExportXlsxArgs): Promise<SheetExportXlsxResult>;
}

/** Palette names (Excalidraw's open-color) or a #rrggbb background. */
export type BoardColor = "blue" | "green" | "yellow" | "red" | "violet" | "orange" | "gray" | "teal" | (string & {});

export interface BoardShape {
  /** Your name for the shape, so arrows in the same call can point at it. */
  key?: string;
  type: "rectangle" | "ellipse" | "diamond" | "text";
  x?: number;
  y?: number;
  /** Minimum size; a shape grows to fit its label. */
  width?: number;
  height?: number;
  /** Text inside the shape; required for \`text\`. */
  label?: string;
  color?: BoardColor;
}

/** \`from\` / \`to\`: a shape key from the same call or an existing element id. */
export interface BoardArrow {
  from: string;
  to: string;
  label?: string;
}

export interface BoardElementPatch {
  elementId: string;
  /** An empty string removes a shape's label. */
  label?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  color?: BoardColor;
}

export interface BoardElementSummary {
  id: string;
  type: string;
  /** Free text, or a shape's label; null when it has none. */
  text: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Arrow: [from, to] element ids (null when unbound). Shape: ids of its bound arrows. */
  boundTo: Array<string | null>;
}

export type BoardLayout = "row" | "column" | "grid";
export type BoardRef = { id: string; path?: string } | { id?: string; path: string };

/** What a board call returns besides its own fields. */
export interface BoardResult {
  message: string;
  object: PrimitiveObject;
  version: number | null;
}
export type BoardAdded = BoardResult & { added: Record<string, string> };
export type BoardElements<E> = BoardResult & { elements: E[] };
export interface BoardAddArgs {
  shapes?: BoardShape[];
  arrows?: BoardArrow[];
  /** How shapes without x/y are placed, below existing content. Default \`row\`. */
  layout?: BoardLayout;
}
export type BoardCreateArgs = BoardAddArgs & { path: string; title?: string };
export type BoardPatchArgs = BoardRef & { patches: BoardElementPatch[] };
export type BoardRemoveArgs = BoardRef & { elementIds: string[] };
export type BoardListArgs = { prefix?: string; limit?: number; offset?: number };
export type BoardList = { message: string; objects: PrimitiveObject[]; total: number };

/**
 * Excalidraw boards (\`.excalidraw\`) on your default agent-fs drive, edited as
 * element JSON. Writes guard on the file version and re-apply on a concurrent
 * change. Each method throws on a refusal.
 */
export interface BoardsNamespace {
  /** Create-only. \`added\` maps each shape key (or \`shapes[i]\`) and \`arrows[i]\` to its element id. */
  create(args: BoardCreateArgs): Promise<BoardAdded>;
  get(args: BoardRef & { detail?: "summary" }): Promise<BoardElements<BoardElementSummary>>;
  /** Raw Excalidraw elements (live only) instead of summaries. */
  get(args: BoardRef & { detail: "full" }): Promise<BoardElements<Record<string, unknown>>>;
  list(args?: BoardListArgs): Promise<BoardList>;
  /** Arrows bind both ends to shapes. */
  addElements(args: BoardRef & BoardAddArgs): Promise<BoardAdded>;
  updateElements(args: BoardPatchArgs): Promise<BoardResult & { updated: string[] }>;
  /** Sets \`isDeleted: true\`; a shape takes its label with it and unbinds its arrows. */
  removeElements(args: BoardRemoveArgs): Promise<BoardResult & { removed: string[] }>;
}

export type DataQueryTable = string | { path: string; format?: string };

export interface DataQueryArgs {
  /** One read-only DuckDB query. Name a file in table position: \`FROM '/shared/x/sales.csv'\`. */
  sql: string;
  /** Table name -> drive path, or {path, format} to override format detection. */
  tables?: Record<string, DataQueryTable>;
  /** Default 1,000, at most 10,000. Aggregate in SQL rather than raising it. */
  maxRows?: number;
  /** Another drive your agent-fs key can read. Default: your default drive. */
  driveId?: string;
  /** Also return \`card\`: a uiSpec spec with the first 100 rows as a Table. */
  card?: boolean;
  /** Save the result as a new sheet (create-only). */
  sheet?: { path: string; title?: string; tab?: string };
  /** Label for the usage event (e.g. \`workflow\`, \`qa\`). */
  origin?: string;
}

export interface DataQueryResult {
  message: string;
  columns: Array<{ name: string; type: string }>;
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
  files: Array<{ table: string; path: string; format: string }>;
  elapsedMs: number;
  output: "rows" | "card" | "sheet";
  card?: { root: string; elements: Record<string, unknown> };
  sheet?: { object: PrimitiveObject; link: string | null };
}

/**
 * SQL over tabular files (csv, tsv, parquet, json, ndjson, xlsx) on your agent-fs drive, as your
 * own agent-fs identity. Throws on a refusal. Big scans: raise the script \`timeout\` (agent-fs stops at 30 s).
 */
export interface DataNamespace {
  query(args: DataQueryArgs): Promise<DataQueryResult>;
}

/** One end of a link: any web or dashboard address, or a kind and its ref. */
export type LinkEnd = { url: string } | { kind: LinkKind; ref: string };
export type LinkKind =
  | "agent"
  | "app"
  | "app-query"
  | "app-row"
  | "approval"
  | "file"
  | "issue"
  | "memory"
  | "metric"
  | "page"
  | "pull-request"
  | "repo"
  | "schedule"
  | "script"
  | "script-run"
  | "skill"
  | "task"
  | "ui-page"
  | "url"
  | "user"
  | "workflow"
  | "workflow-run";
export type LinkRelation = "works-on" | "made" | "changed" | "attached" | "about" | "uses" | "cites" | "mentions";

export interface SwarmSdk {
  // --- memory ---
  /** Extensions omit \`scope\` to search their granted read scope (\`agent\`, \`swarm\`, or \`all\`). */
  memory_search(args: { query: string; intent?: string; scope?: "all" | "agent" | "swarm"; limit?: number; source?: string; keyPrefix?: string }): Promise<unknown>;
  memory_get(args: { memoryId?: string; id?: string; intent?: string }): Promise<unknown>;
  memory_rate(args: { id?: string; memoryId?: string; useful: boolean; note?: string; taskId?: string; referencesSource?: string }): Promise<unknown>;
  // --- tasks ---
  task_list(args?: Record<string, unknown>): Promise<unknown>;
  task_get(args: { taskId: string }): Promise<unknown>;
  task_storeProgress(args: Record<string, unknown>): Promise<unknown>;
  task_defer(args: { taskId: string; delayMs?: number; runAt?: string; wakeOn?: { event: "task.completed" | "task.failed" | "settled"; taskId: string }; summary: string; note: string; checks?: string[] }): Promise<unknown>;
  task_poll(args?: Record<string, unknown>): Promise<unknown>;
  // --- kv ---
  /** path/offset/limit return a view: \`value\` is the slice at a dot path (JSON strings count as JSON), paged over items/keys/chars; \`view\` describes it. */
  kv_get<T = unknown>(args: { key: string; namespace?: string } & KvViewArgs): Promise<KvSdkResponse<KvEntry<T>>>;
  kv_getOrNull<T = unknown>(args: { key: string; namespace?: string } & KvViewArgs): Promise<KvEntry<T> | null>;
  kv_set<T>(args: KvSetArgsBase & { value: T; valueType?: "json" }): Promise<KvSdkResponse<KvEntry<T>>>;
  kv_set(args: KvSetArgsBase & { value: string; valueType: "string" }): Promise<KvSdkResponse<KvEntry<string>>>;
  kv_set(args: KvSetArgsBase & { value: number | string; valueType: "integer" }): Promise<KvSdkResponse<KvEntry<number>>>;
  kv_delete(args: { key: string; namespace?: string }): Promise<KvSdkResponse<KvEmptyData, 204>>;
  kv_del(args: { key: string; namespace?: string }): Promise<KvSdkResponse<KvEmptyData, 204>>;
  kv_incr(args: { key: string; by?: number; namespace?: string }): Promise<KvSdkResponse<KvEntry<number>>>;
  kv_list<T = unknown>(args?: { prefix?: string; namespace?: string; limit?: number; offset?: number }): Promise<KvSdkResponse<KvListData<T>>>;
  // --- realtime rooms ---
  room: {
    get(args?: { name?: string; namespace?: string; schemaVersion?: number }): Promise<RoomView>;
    change(args: { name?: string; namespace?: string; schemaVersion?: number; operations: RoomOperation[] }): Promise<RoomView>;
    reset(args?: { name?: string; namespace?: string; schemaVersion?: number; state?: Record<string, JsonValue> }): Promise<RoomView>;
    decode(args: { value: unknown }): Promise<RoomDecoded>;
  };
  room_get(args?: { name?: string; namespace?: string; schemaVersion?: number }): Promise<unknown>;
  room_change(args: { name?: string; namespace?: string; schemaVersion?: number; operations: RoomOperation[] }): Promise<unknown>;
  room_reset(args?: { name?: string; namespace?: string; schemaVersion?: number; state?: unknown }): Promise<unknown>;
  room_decode(args: { value: unknown }): Promise<unknown>;
  // --- primitive objects (prefer ctx.objects.*, which unwraps and throws) ---
  objects_create(args: { kind: PrimitiveObjectKind; path: string; title?: string }): Promise<unknown>;
  objects_get(args: { id?: string; path?: string; includeContent?: boolean }): Promise<unknown>;
  objects_list(args?: { kind?: PrimitiveObjectKind; prefix?: string; limit?: number; offset?: number }): Promise<unknown>;
  objects_reindex(args?: PrimitiveReindexArgs): Promise<unknown>;
  // --- sheets (prefer ctx.sheets.*, which unwraps and throws) ---
  sheets_create(args: SheetCreateArgs): Promise<unknown>;
  sheets_get(args: SheetRef): Promise<unknown>;
  sheets_list(args?: { prefix?: string; limit?: number; offset?: number }): Promise<unknown>;
  sheets_getRange(args: SheetRangeArgs & { formulas?: boolean }): Promise<unknown>;
  sheets_setRange(args: SheetRangeArgs & { values: SheetCellInput[][] }): Promise<unknown>;
  sheets_appendRows(args: SheetRef & { tab: string; rows: SheetCellInput[][] }): Promise<unknown>;
  sheets_clearRange(args: SheetRangeArgs): Promise<unknown>;
  sheets_addTab(args: SheetRef & { name: string; after?: string }): Promise<unknown>;
  sheets_importXlsx(args: SheetImportXlsxArgs): Promise<unknown>;
  sheets_exportXlsx(args: SheetExportXlsxArgs): Promise<unknown>;
  // --- data (prefer ctx.data.*, which unwraps and throws) ---
  data_query(args: DataQueryArgs): Promise<unknown>;
  // --- boards (prefer ctx.boards.*, which unwraps and throws) ---
  boards_create(args: BoardCreateArgs): Promise<unknown>;
  boards_get(args: BoardRef & { detail?: "summary" | "full" }): Promise<unknown>;
  boards_list(args?: BoardListArgs): Promise<unknown>;
  boards_addElements(args: BoardRef & BoardAddArgs): Promise<unknown>;
  boards_updateElements(args: BoardPatchArgs): Promise<unknown>;
  boards_removeElements(args: BoardRemoveArgs): Promise<unknown>;
  // --- repos ---
  repo_list(args?: Record<string, unknown>): Promise<unknown>;
  // --- schedules ---
  schedule_list(args?: { enabled?: boolean; name?: string; scheduleType?: "recurring" | "one_time"; targetType?: "agent-task" | "workflow" | "script"; workflowId?: string; scriptName?: string; hideCompleted?: boolean; consecutiveErrorsMin?: number; lastRunStatus?: "failed" | "succeeded"; includeFull?: boolean }): Promise<unknown>;
  // --- scripts ---
  script_search(args: { query?: string; scope?: ScriptScope; limit?: number }): Promise<unknown>;
  script_run(args: { name?: string; source?: string; object?: { id: string; method: string }; args?: unknown; intent?: string; scope?: ScriptScope; fsMode?: ScriptFsMode; executor?: ScriptExecutorName | null; idempotencyKey?: string }): Promise<unknown>;
  // --- savings calibration (REST only) ---
  /** The savings curve in use (shipped or derived from this deployment) and the stored row's metadata. */
  savings_calibrationGet(): Promise<unknown>;
  /** Derive the curve from the last \`days\` of sessions. Read-only unless \`apply\` is true (needs config write access). One run at a time; takes up to 120 s, so call it from a script with a long enough timeout. */
  savings_calibrationRun(args?: { days?: number; end?: string; apply?: boolean }): Promise<unknown>;
  // --- swarm / agent ---
  swarm_get(args?: { includeFull?: boolean }): Promise<unknown>;
  agent_info(args?: Record<string, unknown>): Promise<unknown>;
  metrics_get(args?: Record<string, unknown>): Promise<unknown>;
  user_resolve(args?: { kind?: string; externalId?: string; email?: string; userId?: string; name?: string }): Promise<unknown>;
  db_query(args: { sql: string; params?: unknown[] }): Promise<unknown>;
  // --- config ---
  config_get(args?: { agentId?: string; repoId?: string; key?: string; includeSecrets?: boolean }): Promise<unknown>;
  config_list(args?: { scope?: "global" | "agent" | "repo"; scopeId?: string; key?: string; includeSecrets?: boolean }): Promise<unknown>;
  // --- model profiles ---
  modelProfile_list(args?: { harness?: string }): Promise<unknown>;
  modelProfile_check(args: { agentId: string; profile: string }): Promise<unknown>;
  // --- slack ---
  slack_read(args?: { inboxMessageId?: string; taskId?: string; channelId?: string; threadTs?: string; limit?: number; includeFiles?: boolean }): Promise<unknown>;
  slack_listChannels(args?: { types?: Array<"public" | "private" | "dm" | "mpim">; limit?: number; name?: string; cursor?: string }): Promise<unknown>;
  // --- chat sdk ---
  chat_readThread(args: { threadId: string; limit?: number }): Promise<unknown>;
  // --- messaging ---
  message_read(args?: { channel?: string; limit?: number; since?: string; unreadOnly?: boolean; mentionsOnly?: boolean; markAsRead?: boolean }): Promise<unknown>;
  // --- context / profiles ---
  context_history(args?: { agentId?: string; field?: "soulMd" | "identityMd" | "toolsMd" | "claudeMd" | "setupScript"; limit?: number }): Promise<unknown>;
  context_diff(args: { versionId: string; compareToVersionId?: string }): Promise<unknown>;
  // --- workflows ---
  workflow_list(args?: { enabled?: boolean; includeFull?: boolean; consecutiveErrorsMin?: number; lastRunStatus?: "running" | "waiting" | "completed" | "failed" | "skipped" | "cancelled" }): Promise<unknown>;
  workflow_get(args: { id: string }): Promise<unknown>;
  workflow_listRuns(args: { workflowId: string; status?: "running" | "waiting" | "completed" | "failed" | "skipped" | "cancelled"; limit?: number; offset?: number }): Promise<unknown>;
  workflow_getRun(args: { id: string; fields?: "full" | "slim" }): Promise<unknown>;
  // --- prompt templates ---
  prompt_list(args?: { eventType?: string; scope?: "global" | "agent" | "repo"; scopeId?: string; isDefault?: boolean }): Promise<unknown>;
  prompt_get(args: { id: string }): Promise<unknown>;
  // --- integrations ---
  integration_status(args?: Record<string, never>): Promise<unknown>;
  // --- tracker ---
  tracker_status(args?: Record<string, unknown>): Promise<unknown>;
  tracker_syncStatus(args?: Record<string, unknown>): Promise<unknown>;
  tracker_linkTask(args: { taskId: string; externalId: string; provider?: string }): Promise<unknown>;
  tracker_unlink(args: { taskId: string }): Promise<unknown>;
  tracker_mapAgent(args: { agentId: string; externalId: string; provider?: string }): Promise<unknown>;

  // --- write: memory ---
  memory_delete(args: { id: string }): Promise<unknown>;
  memory_store(args: { content: string; name?: string; scope?: "agent" | "swarm"; tags?: string[]; taskId?: string; intent?: string; key?: string }): Promise<unknown>;
  memory_edit(args: {
    memoryId?: string;
    key?: string;
    scope?: "agent" | "swarm";
    mode?: "replace" | "exact";
    content?: string;
    oldString?: string;
    newString?: string;
    intent: string;
    expectedVersion?: number;
    newKey?: string;
  }): Promise<unknown>;
  inject_learning(args: { content: string; name?: string; scope?: "agent" | "swarm"; source?: string; tags?: string[] }): Promise<unknown>;

  // --- write: tasks ---
  task_send(args: TaskSendArgs): Promise<unknown>;
  task_createPlan(args: TaskCreatePlanArgs): Promise<unknown>;
  task_cancel(args: { taskId: string }): Promise<unknown>;
  task_steer(args: { taskId: string; message: string; mode?: "steer" | "queue"; onUnsupported?: "degrade" | "fail" }): Promise<unknown>;
  task_action(args: Record<string, unknown>): Promise<unknown>;
  /** Built-in task action, authorized by the task verbs. \`swarm:task.reopen\` records the caller's origin chain on the task. */
  task_actionRun(
    args:
      | { action: "swarm:task.cancel"; input: { task: string; reason?: string } }
      | { action: "swarm:task.reopen"; input: { task: string; agentId?: string; unassign?: boolean } },
  ): Promise<unknown>;

  // --- links: how things in and outside the swarm belong together ---
  /** Name each end by \`url\`, or by \`kind\` and \`ref\` (\`<appId>/<model>/<rowId>\` for an app row). */
  link_add(args: { from: LinkEnd; relation: "about" | "uses"; to: LinkEnd }): Promise<unknown>;
  link_list(args: { of: LinkEnd; relation?: LinkRelation; limit?: number }): Promise<unknown>;
  link_remove(args: { id: string }): Promise<unknown>;

  // --- write: config ---
  config_set(args: { key: string; value: unknown; scope?: "global" | "agent" | "repo"; scopeId?: string; isSecret?: boolean; exportToEnv?: boolean }): Promise<unknown>;
  config_delete(args: { id: string }): Promise<unknown>;

  // --- write: model catalog ---
  modelCatalog_refresh(args?: { force?: boolean }): Promise<unknown>;
  modelCatalog_overlayUpsert(args: {
    provider: string;
    modelId: string;
    name?: string;
    releaseDate?: string;
    contextWindow?: number;
    maxOutput?: number;
    reasoningOptions?: Array<{ type: string; values?: string[] }>;
    pricing?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
    reason: string;
    verifiedBy?: string;
  }): Promise<unknown>;

  // --- write: slack ---
  slack_post(args: { channelId: string; message?: string; blocks?: unknown; card?: unknown }): Promise<unknown>;
  slack_reply(args: { channelId?: string; threadTs?: string; message?: string; taskId?: string; blocks?: unknown; card?: unknown }): Promise<unknown>;
  slack_startThread(args: { channelId: string; message: string; blocks?: unknown }): Promise<unknown>;
  slack_createChannel(args: { name: string; isPrivate?: boolean }): Promise<unknown>;
  slack_inviteToChannel(args: { channelId: string; userIds: string[] }): Promise<unknown>;
  slack_archiveChannel(args: { channelId: string }): Promise<unknown>;
  slack_uploadFile(args: Record<string, unknown>): Promise<unknown>;
  slack_downloadFile(args: { url: string }): Promise<unknown>;
  slack_delete(args: { channelId: string; messageTs: string }): Promise<unknown>;
  slack_update(args: { channelId: string; messageTs: string; message: string }): Promise<unknown>;
  slack_leaveThread(args: { taskId?: string; channelId?: string; threadTs?: string }): Promise<unknown>;

  // --- write: chat sdk ---
  chat_reply(args: { text?: string; card?: unknown }): Promise<unknown>;
  chat_post(args: { adapter: "telegram" | "slack" | "discord" | "teams" | "rocketchat" | "lark"; threadId?: string; channelId?: string; text?: string; card?: unknown }): Promise<unknown>;
  chat_openDm(args: { adapter: "telegram" | "slack" | "discord" | "teams" | "rocketchat" | "lark"; userId: string }): Promise<unknown>;
  chat_registerChannel(args: { adapter: "telegram" | "slack" | "discord" | "teams" | "rocketchat" | "lark"; channelId: string; agentId?: string; workflowId?: string; name?: string; defaultThreadId?: string }): Promise<unknown>;
  chat_unregisterChannel(args: { adapter: "telegram" | "slack" | "discord" | "teams" | "rocketchat" | "lark"; channelId: string }): Promise<unknown>;

  // --- write: messaging (internal) ---
  message_post(args: { channel?: string; content: string; to?: string }): Promise<unknown>;

  // --- write: profiles ---
  profile_update(args: Record<string, unknown>): Promise<unknown>;

  // --- write: schedules ---
  schedule_create(args: Record<string, unknown>): Promise<unknown>;
  schedule_update(args: Record<string, unknown>): Promise<unknown>;
  schedule_patch(args: Record<string, unknown>): Promise<unknown>;
  schedule_delete(args: { id: string }): Promise<unknown>;
  schedule_runNow(args: { id: string }): Promise<unknown>;

  // --- write: workflows ---
  workflow_create(args: Record<string, unknown>): Promise<unknown>;
  workflow_update(args: Record<string, unknown>): Promise<unknown>;
  workflow_patch(args: Record<string, unknown>): Promise<unknown>;
  workflow_patchNode(args: Record<string, unknown>): Promise<unknown>;
  workflow_delete(args: { id: string }): Promise<unknown>;
  workflow_trigger(args: {
    id: string;
    triggerData?: Record<string, unknown>;
    /** Default true: return after the run's instant steps. An extension's call defaults to false. */
    wait?: boolean;
    idempotencyKey?: string;
  }): Promise<unknown>;
  workflow_retryRun(args: { id: string }): Promise<unknown>;
  workflow_cancelRun(args: { id: string }): Promise<unknown>;

  // --- write: prompt templates ---
  prompt_set(args: Record<string, unknown>): Promise<unknown>;
  prompt_delete(args: { id: string }): Promise<unknown>;
  prompt_preview(args: Record<string, unknown>): Promise<unknown>;

  // --- write: scripts ---
  script_upsert(args: { name: string; source: string; description?: string; intent?: string; scope?: ScriptScope; fsMode?: ScriptFsMode; executor?: ScriptExecutorName | null }): Promise<unknown>;
  script_delete(args: { name: string; scope?: ScriptScope }): Promise<unknown>;
  script_queryTypes(args: { name: string; scope?: ScriptScope }): Promise<unknown>;
  script_launchRun(args: { source: string; args?: unknown; idempotencyKey?: string; scriptName?: string; requestedByUserId?: string }): Promise<unknown>;
  script_getRun(args: { id: string }): Promise<unknown>;
  script_listRuns(args?: { status?: "running" | "paused" | "completed" | "failed" | "cancelled" | "aborted_limit"; agentId?: string; limit?: number; offset?: number }): Promise<unknown>;

  // --- write: extensions ---
  extension_catalog(args?: Record<string, never>): Promise<unknown>;
  extension_install(args: { template: string; priority?: number; config?: Record<string, unknown> } | { manifest: Record<string, unknown>; files: Record<string, string>; priority?: number; config?: Record<string, unknown> }): Promise<unknown>;
  extension_list(args?: { enabledOnly?: boolean }): Promise<unknown>;
  extension_search(args?: { query?: string; category?: string; limit?: number }): Promise<unknown>;
  extension_delete(args: { id: string }): Promise<unknown>;
  extension_enable(args: { id: string }): Promise<unknown>;
  extension_disable(args: { id: string }): Promise<unknown>;
  extension_activate_version(args: { id: string; version: number }): Promise<unknown>;
  extension_asset_detach(args: { kind: "script" | "schedule" | "workflow" | "skill"; id: string }): Promise<unknown>;

  // --- runtime pools ---
  runtime_pool_list(args?: Record<string, never>): Promise<unknown>;
  runtime_pool_upsert(args: Record<string, unknown>): Promise<unknown>;
  runtime_pool_delete(args: { poolId: string; force?: boolean }): Promise<unknown>;
  runtime_pool_bind_agent(args: { agentId: string; poolId: string | null }): Promise<unknown>;
  runtime_pool_create_agent(args: { poolId: string; name: string; isLead?: boolean; harnessProvider?: string; maxTasks?: number; templateId?: string; agentProfile?: { id: string; revision: number; includeSetupScript?: boolean } }): Promise<unknown>;
  runtime_controller_list(args?: Record<string, never>): Promise<unknown>;

  // --- write: repos ---
  repo_update(args: Record<string, unknown>): Promise<unknown>;

  // --- write: agent ---
  agent_join(args: { name: string; role?: string; description?: string; capabilities?: string[]; requestedId?: string; lead?: boolean }): Promise<unknown>;
  user_manage(args: Record<string, unknown>): Promise<unknown>;

  // --- skills ---
  skill_list(args?: { scope?: string; scopeId?: string; includeBuiltin?: boolean }): Promise<unknown>;
  skill_get(args: { id: string }): Promise<unknown>;
  skill_getFile(args: { skillId: string; path: string }): Promise<unknown>;
  skill_search(args: { query: string; limit?: number }): Promise<unknown>;
  skill_create(args: Record<string, unknown>): Promise<unknown>;
  skill_update(args: Record<string, unknown>): Promise<unknown>;
  skill_delete(args: { id: string }): Promise<unknown>;
  skill_install(args: Record<string, unknown>): Promise<unknown>;
  skill_uninstall(args: Record<string, unknown>): Promise<unknown>;
  skill_publish(args: Record<string, unknown>): Promise<unknown>;

  // --- mcp servers ---
  mcpServer_list(args?: Record<string, unknown>): Promise<unknown>;
  mcpServer_get(args: { id: string }): Promise<unknown>;
  mcpServer_create(args: Record<string, unknown>): Promise<unknown>;
  mcpServer_update(args: Record<string, unknown>): Promise<unknown>;
  mcpServer_delete(args: { id: string }): Promise<unknown>;
  mcpServer_install(args: Record<string, unknown>): Promise<unknown>;
  mcpServer_uninstall(args: Record<string, unknown>): Promise<unknown>;

  // --- pages & metrics ---
  app_catalog(args?: {
    component?: string;
    prop?: string;
    action?: string;
    topic?: "expressions";
  }): Promise<unknown>;
  app_get(args: { appId: string; path?: string; outline?: boolean }): Promise<unknown>;
  app_history(args: { appId: string; limit?: number }): Promise<unknown>;
  app_diff(args: { appId: string; from?: number; to?: number }): Promise<unknown>;
  app_list(args?: Record<string, never>): Promise<unknown>;
  app_patch(args: {
    appId: string;
    name?: string;
    description?: string | null;
    definition?: Record<string, unknown>;
    migration?: Record<string, unknown>;
    forceElementBreak?: string[];
    ops?: Array<{ op: "add" | "replace" | "remove" | "test"; path: string; value?: unknown }>;
    dryRun?: boolean;
    includeApp?: boolean;
  }): Promise<unknown>;
  app_patchNode(args: {
    appId: string;
    page?: string;
    element?: string;
    nodeId: string;
    props?: Record<string, unknown>;
    set?: Record<string, unknown>;
    remove?: true;
    create?: { parentId: string; index?: number; node: Record<string, unknown> };
    dryRun?: boolean;
    includeApp?: boolean;
  }): Promise<unknown>;
  app_query(args: {
    appId: string;
    query: string;
    params?: Record<string, string | number | boolean>;
  }): Promise<unknown>;
  app_rows_list(args: {
    appId: string;
    model: string;
    equals?: Record<string, string | number | boolean>;
    sort?: \`\${string}:asc\` | \`\${string}:desc\`;
    limit?: number;
  }): Promise<unknown>;
  app_row_get(args: { appId: string; model: string; rowId: string }): Promise<unknown>;
  app_row_create(args: { appId: string; model: string; values: Record<string, unknown> }): Promise<unknown>;
  app_rows_create(args: { appId: string; model: string; rows: Record<string, unknown>[] }): Promise<unknown>;
  app_row_patch(args: { appId: string; model: string; rowId: string; values: Record<string, unknown> }): Promise<unknown>;
  app_row_delete(args: { appId: string; model: string; rowId: string }): Promise<unknown>;
  app_rows_delete(args: { appId: string; model: string; equals: Record<string, string | number | boolean>; limit?: number }): Promise<unknown>;
  app_rollback(args: {
    appId: string;
    version: number;
    migration?: Record<string, unknown>;
    forceElementBreak?: string[];
  }): Promise<unknown>;
  app_sync(args: { appId: string; model?: string; source?: string }): Promise<unknown>;
  /** Run a declared app action as this script's owner. Type \`input\` with \`App_<Name>.ActionInputs["<action>"]\`. */
  app_actionRun(args: {
    appId: string;
    action: string;
    input?: Record<string, unknown>;
    waitSeconds?: number;
  }): Promise<unknown>;
  app_upsert(args: {
    name: string;
    description?: string;
    definition: Record<string, unknown>;
    appId?: string;
    migration?: Record<string, unknown>;
    forceElementBreak?: string[];
  }): Promise<unknown>;
  page_create(args: Record<string, unknown>): Promise<unknown>;
  page_delete(args: { pageId?: string; slug?: string }): Promise<unknown>;
  designSystem_get(args?: Record<string, never>): Promise<unknown>;
  designSystem_set(args: Record<string, unknown>): Promise<unknown>;
  metric_create(args: Record<string, unknown>): Promise<unknown>;

  // --- human input ---
  request_humanInput(args: Record<string, unknown>): Promise<unknown>;
  approval_cancel(args: { requestId: string; reason?: string }): Promise<unknown>;

  // --- decisions ---
  systemOne_decide(args: {
    provider?: "typesafe" | "openrouter" | "laya" | "openai" | "cloudflare";
    model?: string;
    state: string | string[] | Record<string, unknown>;
    questions: Record<string, Record<string, unknown>>;
    timeoutMs?: number;
    maxRetries?: number;
    /** Task whose session costs record this decision (default: the run's X-Source-Task-Id). */
    taskId?: string;
  }): Promise<unknown>;
}

export interface RetryOptions {
  /** Retries after the first call. Default 3, so at most 4 calls. */
  retries?: number;
  /** First backoff delay in ms. Doubles on each retry, with jitter. Default 200. */
  minDelayMs?: number;
  /** Cap on a single wait, including a Retry-After wait. Default 5000. */
  maxDelayMs?: number;
  /** Total time across all calls and waits, in ms. Default 30000. */
  budgetMs?: number;
  /**
   * Decides whether to retry: gets the thrown error or the returned value and
   * the 1-based attempt. Default: retry any throw, plus a failed fetch Response,
   * ctx.api raw result or ctx.swarm envelope with status 429, 502, 503 or 504.
   */
  retryOn?: (errorOrResult: unknown, attempt: number) => boolean | Promise<boolean>;
  /** Stops the retries: once it aborts, the wait ends and retry rejects with its reason. */
  signal?: AbortSignal;
}

export interface FetchRetryOptions extends RetryOptions {
  /**
   * Sends an Idempotency-Key header, the same value on every attempt: true
   * generates a UUID per call, a string is used as is. A POST or PATCH with
   * the header also retries 502/503/504 and network errors. It only prevents
   * a duplicate when the server dedupes by the key.
   */
  idempotencyKey?: boolean | string;
}

/**
 * ctx.stdlib.fetch options. Default retries: 429 on every method (Retry-After
 * honoured); 502/503/504 and network errors on GET, HEAD, OPTIONS, PUT, DELETE,
 * or any request with an Idempotency-Key. A stream body gets one attempt.
 */
export type FetchOptions = RequestInit & {
  /** false: one attempt. true or omitted: the defaults above. An object tunes them. */
  retry?: boolean | FetchRetryOptions;
  /** @deprecated Use retry: { retries }. Total attempts, so retries: 1 is one attempt. */
  retries?: number;
  /** Per-attempt timeout in ms. Default 30000. */
  timeoutMs?: number;
};

export interface Retry {
  /**
   * Calls fn(attempt) (sync or async) until it succeeds or a retry is not
   * warranted. Out of attempts or budget: rethrows the last error or returns
   * the last result. Honours Retry-After on a 429, capped by maxDelayMs.
   */
  <T>(fn: (attempt: number) => T | Promise<T>, options?: RetryOptions): Promise<Awaited<T>>;
  /** Returns a reusable function with fn's arguments that retries each call. */
  wrap<A extends unknown[], T>(
    fn: (...args: A) => T | Promise<T>,
    options?: RetryOptions,
  ): (...args: A) => Promise<Awaited<T>>;
}

export interface ScriptStdlib {
  fetch(input: string | URL | Request, init?: FetchOptions): Promise<Response>;
  fetchJson(input: string | URL | Request, init?: FetchOptions): Promise<unknown>;
  grep(pattern: string, files?: string | string[]): Promise<string>;
  glob(pattern: string): Promise<string[]>;
  table(rows: Array<Record<string, unknown>>): string;
  retry: Retry;
  Redacted: RedactedStatic;
}

export interface ScriptLogger extends Console {}

export interface ScriptRunContext {
  id: string;
  agentId: string;
  args: unknown;
}

export interface ScriptWorkflowSteps {
  rawLlm(
    label: string,
    config: { prompt: string; model?: string; schema?: Record<string, unknown> },
  ): Promise<unknown>;
  /**
   * Dispatch a task and journal its result under \`label\`.
   *
   * Resolves to the task's OUTPUT on success: the stored output string (JSON
   * text under \`outputSchema\`, so parse it yourself), or \`null\` when the task
   * stored none. It is never a task record: on a string, \`result.taskId\` and
   * \`result.status\` are undefined; on \`null\`, reading them throws a TypeError.
   * Other shapes:
   * - \`failOnTaskFailure: false\` and the task ends failed/cancelled/superseded:
   *   \`{ taskId, status: "failed", error }\`.
   * - \`waitForCompletion: false\`: the first call still waits up to ~30s while
   *   the server polls the task. Done in that window: the output, as on
   *   success. Failed or cancelled in that window: throws, or
   *   \`{ taskId, status: "failed", error }\` with \`failOnTaskFailure: false\`.
   *   Still running: \`{ taskId, status }\`.
   *
   * To get a step's task id, query by its context key:
   * \`SELECT id, status, output FROM agent_tasks WHERE contextKey = 'script-run:<runId>:<label>'
   * AND taskType = 'script-run-step' ORDER BY createdAt DESC, rowid DESC LIMIT 1\`.
   */
  agentTask(
    label: string,
    config: AgentTaskStepConfig,
  ): Promise<unknown>;
  swarmScript(
    label: string,
    config: {
      name?: string;
      scriptName?: string;
      source?: string;
      args?: unknown;
      scope?: ScriptScope;
      fsMode?: ScriptFsMode;
      intent?: string;
      idempotencyKey?: string;
    },
  ): Promise<unknown>;
  humanInTheLoop(): Promise<never>;
}

export interface ScriptFsStat {
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  /** ISO 8601. */
  mtime: string;
}

/**
 * One virtual filesystem per run. \`/afs\` is the agent's default agent-fs drive
 * (when configured); every other path is in-memory scratch that dies with the run.
 * Relative paths resolve against \`/afs\`. Text only (UTF-8).
 */
export interface ScriptFs {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  appendFile(path: string, content: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<ScriptFsStat>;
  exists(path: string): Promise<boolean>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  cp(src: string, dest: string, options?: { recursive?: boolean }): Promise<void>;
  mv(src: string, dest: string): Promise<void>;
}

export interface ScriptShOptions {
  /** Working directory for this command. Default \`/afs\` (or \`/\` without agent-fs). */
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
}

export interface ScriptShResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** SQL dialect of the swarm database: the storage engine of the API. */
export type ScriptDbDialect = "sqlite" | "postgres";

/** Portable SQL text, or one text per dialect (\`ctx.db.query\` runs the text of \`ctx.db.dialect\`). */
export type ScriptDbSql = string | { sqlite: string; postgres: string };

export interface ScriptDb {
  /** The dialect of the swarm database, known when the run starts. No probe query. */
  readonly dialect: ScriptDbDialect;
  /**
   * Runs read-only SQL through \`ctx.swarm.db_query\` (same permissions, limits
   * and errors) and returns the rows as objects keyed by column name. Throws
   * when the query fails.
   */
  query<Row = Record<string, unknown>>(
    sql: ScriptDbSql,
    params?: unknown[],
  ): Promise<Row[]>;
}

/** The invoking agent, or the saved script that made a nested call. */
export type ScriptCaller =
  | { kind: "agent"; agentId: string }
  | { kind: "script"; agentId: string; scriptId?: string; objectId?: string }
  | null;

export type SwarmToolErrorCode = ${SWARM_TOOL_ERROR_CODES.map((code) => JSON.stringify(code)).join(" | ")};

/** The second argument of \`new SwarmToolError(message, init)\`. */
export interface SwarmToolErrorInit {
  code: SwarmToolErrorCode;
  tool: string;
  status?: number;
  suggestions?: string[];
  cause?: unknown;
}

/**
 * What a failed \`ctx.swarm.*\`, \`ctx.<namespace>.*\` or \`ctx.db.query\` call throws.
 * Branch on \`code\` instead of matching the message:
 * \`unknown_tool\` (no such method; \`suggestions\` names the closest ones),
 * \`not_exposed\` (a lifecycle or credential tool kept from scripts),
 * \`invalid_args\`, \`permission\`, \`not_found\`, \`rate_limited\`, \`timeout\`,
 * \`refused\` (the tool declined the call) and \`upstream\` (any other failure).
 * Calls that return \`{ success, status, data }\` still return a failed status instead of throwing.
 *
 * @example
 * import { SwarmToolError } from "swarm-sdk";
 * try { await ctx.swarm.kv_getOrNull({ key }); }
 * catch (err) { if (SwarmToolError.is(err) && err.code === "rate_limited") { ... } }
 */
export class SwarmToolError extends Error {
  constructor(
    message: string,
    init: SwarmToolErrorInit,
  );
  readonly name: "SwarmToolError";
  readonly code: SwarmToolErrorCode;
  /** The SDK method called, e.g. \`kv_get\`. */
  readonly tool: string;
  /** HTTP status of the failed call, when there was one. */
  readonly status?: number;
  readonly suggestions?: string[];
  /** True for a SwarmToolError; also works on one rebuilt across the sandbox boundary. */
  static is(value: unknown): value is SwarmToolError;
}

export const SWARM_TOOL_ERROR_CODES: readonly SwarmToolErrorCode[];

export abstract class DurableObject<S> {
  constructor(id: string);
  readonly id: string;
  state: S;
  abstract initialState(): S | Promise<S>;
  migrate?(state: unknown, fromVersion: number): S | Promise<S>;
  destroy(): void;
  static idleTtlSec?: number;
}

/**
 * Second argument of any \`ctx.swarm.<tool>\` call.
 *
 * \`idempotencyKey\` runs a write at most once per key: a later call of the same tool with
 * the same key returns the first call's result and does nothing (args are not compared).
 * Keys are scoped to the calling agent and kept 7 days. Read-only tools ignore it. Only
 * tools that go through the MCP bridge take it: a REST-routed method (kv_*, memory_search,
 * task_get, schedule_*, workflow_*, script_run, ...) has no options argument, and throws
 * \`invalid_args\` if one is passed anyway. Durable runs
 * (\`launch-script-run\`) key every call from the run id, tool and call ordinal by
 * themselves, so a respawned run does not repeat its sends; pass a key to override that.
 * A one-off run started with an \`idempotencyKey\` (\`script-run\` tool or API) does the
 * same from that key, and hands a derived key to each nested \`script_run\` and
 * \`workflow_trigger\` that sets none.
 */
export interface SwarmCallOptions {
  idempotencyKey?: string;
}

/** Adds the optional \`SwarmCallOptions\` argument to every method of \`T\`. */
export type WithSwarmCallOptions<T> = {
  [K in keyof T]: T[K] extends (...args: infer P) => infer R
    ? (...args: [...P, options?: SwarmCallOptions]) => R
    : T[K];
};

/** Methods routed to a REST endpoint, not the MCP bridge: they take no \`SwarmCallOptions\`. */
type SwarmSdkRestRoutedMethods = ${REST_ROUTED_SDK_METHODS.map((name) => JSON.stringify(name)).join(" | ")};

export interface ScriptContext {
  /** Frozen caller identity supplied by the host. */
  caller: ScriptCaller;
  run?: ScriptRunContext;
  step?: ScriptWorkflowSteps;
  swarm: WithSwarmCallOptions<Omit<SwarmSdk, SwarmSdkRestRoutedMethods>> &
    Pick<SwarmSdk, Extract<keyof SwarmSdk, SwarmSdkRestRoutedMethods>> & { config: SwarmConfig };
  api: ScriptApiRegistry;
  mcp: ScriptMcpRegistry;
  /** The run's virtual filesystem. Same files as \`ctx.sh\` sees. */
  fs: ScriptFs;
  /**
   * Runs bash (just-bash: a TypeScript reimplementation) over \`ctx.fs\`. Text
   * tools only (grep, sed, awk, jq, sort, ...): no real binaries, no network.
   * Files persist across calls in one run. cwd and env do not.
   */
  sh(command: string, options?: ScriptShOptions): Promise<ScriptShResult>;
  /** The swarm database: its SQL dialect and a query helper. Not available in script workflows. */
  db: ScriptDb;
  stdlib: ScriptStdlib;
  logger: ScriptLogger;
  // Each SDK_NAMESPACES entry (packages/extensions/src/script-sdk.ts) needs a typed \`<ns>\` key here.
  /** Primitive objects on your default agent-fs drive (object-* tools). */
  objects: ObjectsNamespace;
  /** Sheets on your default agent-fs drive (sheet-* tools). */
  sheets: SheetsNamespace;
  /** Excalidraw boards on your default agent-fs drive (board-* tools). */
  boards: BoardsNamespace;
  /** SQL over tabular files on your agent-fs drive (data-query tool). */
  data: DataNamespace;
}

/**
 * A swarm script's default export. \`args\` comes FIRST, \`ctx\` second — never swap them.
 *
 * @example
 * import type { ScriptContext } from "swarm-sdk";
 *
 * export default async function (args: { name: string }, ctx: ScriptContext) {
 *   await ctx.logger.log(\`hello \${args.name}\`);
 *   return { ok: true };
 * }
 */
// biome-ignore lint/suspicious/noExplicitAny: scripts may narrow their args type at the entrypoint.
export type ScriptMain = (args: any, ctx: ScriptContext) => unknown | Promise<unknown>;
`;

export async function scriptSdkTypesWithGeneratedApis(
  apiTypesArg?: string,
  mcpTypesArg?: string,
  appTypes?: string,
): Promise<string> {
  const apiTypes = apiTypesArg ?? (await getScriptApiTypes());
  const mcpTypes = mcpTypesArg ?? (await getScriptMcpTypes());
  const resolvedAppTypes = appTypes ?? (await getScriptAppTypes());
  if (!resolvedAppTypes) return `${SCRIPT_SDK_TYPES}\n${apiTypes}\n${mcpTypes}\n`;
  return `${SCRIPT_SDK_TYPES}\n${apiTypes}\n${mcpTypes}\n${resolvedAppTypes}\n`;
}

export const SCRIPT_STDLIB_MODULE_TYPES = `
declare module "stdlib" {
  export interface Redacted<T> {
    readonly __redactedBrand?: T;
    toString(): "<redacted>";
    toJSON(): "<redacted>";
  }
  export const Redacted: {
    value<T>(self: Redacted<T>): T;
    meta<T>(self: Redacted<T>): { type: "system" | "user"; isSecret: boolean };
    isSecret<T>(self: Redacted<T>): boolean;
  };
  export function fetch(input: string | URL | Request, init?: FetchOptions): Promise<Response>;
  export function fetchJson(input: string | URL | Request, init?: FetchOptions): Promise<unknown>;
  export function grep(pattern: string, files?: string | string[]): Promise<string>;
  export function glob(pattern: string): Promise<string[]>;
  export function table(rows: Array<Record<string, unknown>>): string;
  export interface RetryOptions {
    retries?: number;
    minDelayMs?: number;
    maxDelayMs?: number;
    budgetMs?: number;
    retryOn?: (errorOrResult: unknown, attempt: number) => boolean | Promise<boolean>;
    signal?: AbortSignal;
  }
  export interface FetchRetryOptions extends RetryOptions {
    idempotencyKey?: boolean | string;
  }
  export type FetchOptions = RequestInit & {
    retry?: boolean | FetchRetryOptions;
    /** @deprecated Use retry: { retries }. Total attempts. */
    retries?: number;
    timeoutMs?: number;
  };
  export const retry: {
    <T>(fn: (attempt: number) => T | Promise<T>, options?: RetryOptions): Promise<Awaited<T>>;
    wrap<A extends unknown[], T>(
      fn: (...args: A) => T | Promise<T>,
      options?: RetryOptions,
    ): (...args: A) => Promise<Awaited<T>>;
  };
}
`;

function stdlibTypesFor(sdkModuleBody: string): string {
  return `${SCRIPT_STDLIB_MODULE_TYPES}
declare module "swarm-sdk" {
${sdkModuleBody.replace(/^/gm, "  ")}
}
`;
}

export const SCRIPT_STDLIB_TYPES = stdlibTypesFor(SCRIPT_SDK_TYPES);

/**
 * Stdlib blob whose ambient `declare module "swarm-sdk"` also carries the
 * generated per-connection registries (`ScriptApiRegistry` / `ScriptMcpRegistry`
 * and their `<Slug>Api` / `<Slug>Mcp` interfaces).
 *
 * Monaco resolves the bare `import ... from "swarm-sdk"` through this ambient
 * module — unlike the server typechecker, whose custom resolver maps the
 * specifier onto the flat SDK virtual file. Without the generated registries
 * inlined here, the ambient copy of `ScriptContext` references names that do
 * not exist in that module scope ("Cannot find name 'ScriptApiRegistry'") and
 * `ctx.api.<slug>` completions break in the editor.
 */
export async function scriptStdlibTypesWithGeneratedApis(
  apiTypesArg?: string,
  mcpTypesArg?: string,
  appTypes?: string,
): Promise<string> {
  const apiTypes = apiTypesArg ?? (await getScriptApiTypes());
  const mcpTypes = mcpTypesArg ?? (await getScriptMcpTypes());
  const resolvedAppTypes = appTypes ?? (await getScriptAppTypes());
  if (!resolvedAppTypes) return stdlibTypesFor(`${SCRIPT_SDK_TYPES}\n${apiTypes}\n${mcpTypes}`);
  return stdlibTypesFor(`${SCRIPT_SDK_TYPES}\n${apiTypes}\n${mcpTypes}\n${resolvedAppTypes}`);
}

/**
 * Minimal ambient declarations for runtime globals the executor (Bun) actually
 * exposes. We intentionally avoid pulling in `lib.dom.d.ts` wholesale — the
 * runtime surface is much narrower than a browser, and the DOM lib would
 * mislead authors into thinking every browser global works.
 *
 * If you add to this list, verify the global is exposed by the eval-harness:
 *   `src/scripts-runtime/eval-harness.ts` runs user code under `bun run` in a
 *   subprocess with stripped env. Whatever Bun provides globally is available.
 */
export const SCRIPT_RUNTIME_GLOBALS = `
// === Console ===

interface Console {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  trace(...args: unknown[]): void;
  table(tabularData: unknown, properties?: ReadonlyArray<string>): void;
  group(...args: unknown[]): void;
  groupCollapsed(...args: unknown[]): void;
  groupEnd(): void;
  assert(condition?: boolean, ...args: unknown[]): void;
  count(label?: string): void;
  countReset(label?: string): void;
  dir(obj: unknown, options?: unknown): void;
  dirxml(...args: unknown[]): void;
  time(label?: string): void;
  timeEnd(label?: string): void;
  timeLog(label?: string, ...args: unknown[]): void;
  clear(): void;
}

declare var console: Console;

// === Fetch / Web ===

type HeadersInit = Headers | Record<string, string> | Array<[string, string]>;
interface Headers {
  append(name: string, value: string): void;
  delete(name: string): void;
  get(name: string): string | null;
  has(name: string): boolean;
  set(name: string, value: string): void;
  forEach(callback: (value: string, key: string, parent: Headers) => void): void;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  [Symbol.iterator](): IterableIterator<[string, string]>;
}
declare var Headers: { new (init?: HeadersInit): Headers; prototype: Headers };

type BodyInit = string | ArrayBuffer | ArrayBufferView | Blob | FormData | URLSearchParams | ReadableStream<Uint8Array> | null;

interface Blob {
  readonly size: number;
  readonly type: string;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  slice(start?: number, end?: number, contentType?: string): Blob;
  stream(): ReadableStream<Uint8Array>;
}
declare var Blob: { new (parts?: Array<BlobPart>, options?: { type?: string }): Blob; prototype: Blob };
type BlobPart = string | ArrayBuffer | ArrayBufferView | Blob;

interface FormData {
  append(name: string, value: string | Blob, filename?: string): void;
  delete(name: string): void;
  get(name: string): string | Blob | null;
  getAll(name: string): Array<string | Blob>;
  has(name: string): boolean;
  set(name: string, value: string | Blob, filename?: string): void;
  forEach(callback: (value: string | Blob, key: string, parent: FormData) => void): void;
  entries(): IterableIterator<[string, string | Blob]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string | Blob>;
  [Symbol.iterator](): IterableIterator<[string, string | Blob]>;
}
declare var FormData: { new (): FormData; prototype: FormData };

interface ReadableStream<R = unknown> {
  readonly locked: boolean;
  cancel(reason?: unknown): Promise<void>;
  getReader(): { read(): Promise<{ done: boolean; value?: R }>; releaseLock(): void; cancel(reason?: unknown): Promise<void> };
  [Symbol.asyncIterator](): AsyncIterableIterator<R>;
}

interface RequestInit {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit;
  signal?: AbortSignal | null;
  credentials?: string;
  redirect?: "follow" | "error" | "manual";
  cache?: string;
  mode?: string;
  referrer?: string;
  referrerPolicy?: string;
  integrity?: string;
  keepalive?: boolean;
}

interface Request {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly signal: AbortSignal;
  clone(): Request;
  arrayBuffer(): Promise<ArrayBuffer>;
  blob(): Promise<Blob>;
  formData(): Promise<FormData>;
  json(): Promise<unknown>;
  text(): Promise<string>;
}
declare var Request: { new (input: string | URL | Request, init?: RequestInit): Request; prototype: Request };

interface ResponseInit {
  status?: number;
  statusText?: string;
  headers?: HeadersInit;
}

interface Response {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly url: string;
  readonly redirected: boolean;
  readonly type: string;
  readonly body: ReadableStream<Uint8Array> | null;
  clone(): Response;
  arrayBuffer(): Promise<ArrayBuffer>;
  blob(): Promise<Blob>;
  formData(): Promise<FormData>;
  json(): Promise<unknown>;
  text(): Promise<string>;
}
declare var Response: {
  new (body?: BodyInit, init?: ResponseInit): Response;
  prototype: Response;
  json(data: unknown, init?: ResponseInit): Response;
  redirect(url: string | URL, status?: number): Response;
  error(): Response;
};

declare function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;

// === URL ===

interface URLSearchParams {
  append(name: string, value: string): void;
  delete(name: string): void;
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string): boolean;
  set(name: string, value: string): void;
  sort(): void;
  toString(): string;
  forEach(callback: (value: string, key: string, parent: URLSearchParams) => void): void;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  [Symbol.iterator](): IterableIterator<[string, string]>;
  readonly size: number;
}
declare var URLSearchParams: {
  new (init?: string | string[][] | Record<string, string> | URLSearchParams): URLSearchParams;
  prototype: URLSearchParams;
};

interface URL {
  hash: string;
  host: string;
  hostname: string;
  href: string;
  toString(): string;
  readonly origin: string;
  password: string;
  pathname: string;
  port: string;
  protocol: string;
  search: string;
  readonly searchParams: URLSearchParams;
  username: string;
  toJSON(): string;
}
declare var URL: {
  new (url: string | URL, base?: string | URL): URL;
  prototype: URL;
  canParse(url: string | URL, base?: string): boolean;
  createObjectURL(obj: Blob): string;
  revokeObjectURL(url: string): void;
};

// === Abort ===

interface AbortSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  throwIfAborted(): void;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}
declare var AbortSignal: {
  new (): AbortSignal;
  prototype: AbortSignal;
  abort(reason?: unknown): AbortSignal;
  timeout(milliseconds: number): AbortSignal;
  any(signals: AbortSignal[]): AbortSignal;
};

interface AbortController {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}
declare var AbortController: { new (): AbortController; prototype: AbortController };

// === Timers ===

declare function setTimeout(handler: (...args: unknown[]) => void, timeout?: number, ...args: unknown[]): unknown;
declare function clearTimeout(handle: unknown): void;
declare function setInterval(handler: (...args: unknown[]) => void, timeout?: number, ...args: unknown[]): unknown;
declare function clearInterval(handle: unknown): void;
declare function setImmediate(handler: (...args: unknown[]) => void, ...args: unknown[]): unknown;
declare function clearImmediate(handle: unknown): void;
declare function queueMicrotask(callback: () => void): void;

// === Encoding ===

declare function atob(data: string): string;
declare function btoa(data: string): string;

interface TextEncoder {
  readonly encoding: "utf-8";
  encode(input?: string): Uint8Array;
  encodeInto(source: string, destination: Uint8Array): { read: number; written: number };
}
declare var TextEncoder: { new (): TextEncoder; prototype: TextEncoder };

interface TextDecoder {
  readonly encoding: string;
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;
  decode(input?: ArrayBuffer | ArrayBufferView, options?: { stream?: boolean }): string;
}
declare var TextDecoder: {
  new (label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }): TextDecoder;
  prototype: TextDecoder;
};

declare function structuredClone<T>(value: T, options?: { transfer?: unknown[] }): T;

// === Crypto (Web) ===

interface SubtleCrypto {
  digest(algorithm: string | { name: string }, data: ArrayBuffer | ArrayBufferView): Promise<ArrayBuffer>;
  encrypt(algorithm: unknown, key: unknown, data: ArrayBuffer | ArrayBufferView): Promise<ArrayBuffer>;
  decrypt(algorithm: unknown, key: unknown, data: ArrayBuffer | ArrayBufferView): Promise<ArrayBuffer>;
  sign(algorithm: unknown, key: unknown, data: ArrayBuffer | ArrayBufferView): Promise<ArrayBuffer>;
  verify(algorithm: unknown, key: unknown, signature: ArrayBuffer | ArrayBufferView, data: ArrayBuffer | ArrayBufferView): Promise<boolean>;
  importKey(format: string, keyData: unknown, algorithm: unknown, extractable: boolean, keyUsages: string[]): Promise<unknown>;
  exportKey(format: string, key: unknown): Promise<ArrayBuffer | unknown>;
  generateKey(algorithm: unknown, extractable: boolean, keyUsages: string[]): Promise<unknown>;
  deriveBits(algorithm: unknown, baseKey: unknown, length: number): Promise<ArrayBuffer>;
  deriveKey(algorithm: unknown, baseKey: unknown, derivedKeyType: unknown, extractable: boolean, keyUsages: string[]): Promise<unknown>;
}

interface Crypto {
  readonly subtle: SubtleCrypto;
  randomUUID(): string;
  getRandomValues<T extends ArrayBufferView | null>(array: T): T;
}
declare var crypto: Crypto;

// === Node-compat surface ===
// Bun exposes these via its Node compatibility layer; scripts can rely on them.
// We type process.env as a string-or-undefined record — most env keys are
// stripped by the executor before user code runs, so callers should not assume
// any specific keys exist.

interface ProcessEnv {
  [key: string]: string | undefined;
}
interface Process {
  env: ProcessEnv;
  platform: string;
  arch: string;
  version: string;
  cwd(): string;
  hrtime(time?: [number, number]): [number, number];
}
declare var process: Process;

interface Buffer extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  write(text: string, encoding?: string): number;
  toJSON(): { type: "Buffer"; data: number[] };
  equals(other: Uint8Array): boolean;
  compare(other: Uint8Array): number;
  slice(start?: number, end?: number): Buffer;
  subarray(start?: number, end?: number): Buffer;
}
declare var Buffer: {
  new (size: number): Buffer;
  prototype: Buffer;
  from(input: string | ArrayBuffer | ArrayBufferView | number[], encoding?: string): Buffer;
  alloc(size: number, fill?: string | number | Buffer, encoding?: string): Buffer;
  allocUnsafe(size: number): Buffer;
  concat(list: ReadonlyArray<Uint8Array>, totalLength?: number): Buffer;
  isBuffer(obj: unknown): boolean;
  byteLength(string: string | ArrayBufferView, encoding?: string): number;
};

// globalThis tweak: TS infers an object-typed globalThis from lib.es5, which
// rejects assignments like \`globalThis.x = 1\`. Mirror lib.dom by allowing
// arbitrary index access — the runtime permits it.
interface Window {
  [key: string]: unknown;
}
`;

const USER_FILE = "/virtual/user-script.ts";
const CHECK_FILE = "/virtual/check.ts";
const RUNTIME_GLOBALS_FILE = "/virtual/runtime-globals.d.ts";

/**
 * Directory whose `node_modules` holds the type declarations for the bare
 * imports on the script allowlist (today just `zod`).
 *
 * In dev this is the repo root — `node_modules/zod` exists, resolution just
 * works. In the `bun build --compile` binary `node_modules` is NOT shipped, so
 * the Dockerfile stages the zod declaration files under `SCRIPT_TYPES_DIR`
 * (mirroring how `TS_LIB_DIR` stages the TypeScript libs). When that env var is
 * set, resolve bare imports from there instead.
 */
function scriptTypesBase(): string {
  const dir = process.env.SCRIPT_TYPES_DIR;
  if (dir) return `${dir}/index.ts`;
  return fileURLToPath(new URL("../../index.ts", import.meta.url));
}

/**
 * Parsed declaration files (TypeScript libs, zod, the SDK and stdlib modules)
 * shared across typecheck programs. Every check re-reads the same few MB of
 * `.d.ts`, and parsing them dominated each call: seeding the scripts catalog on
 * a fresh database spent seconds re-parsing identical files. A hit requires the
 * same file name, parse options and text, so a changed SDK module (a new app or
 * connection) re-parses. The per-call user and check files are never cached.
 * Sharing a SourceFile across programs with the same compiler options is what
 * TypeScript's own DocumentRegistry does for the language service.
 */
const sharedSourceFiles = new Map<string, { text: string; sourceFile: ts.SourceFile }>();

function sourceFileCacheKey(
  fileName: string,
  languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions,
): string {
  if (typeof languageVersion === "number") return `${fileName}\0${languageVersion}`;
  return `${fileName}\0${languageVersion.languageVersion}\0${languageVersion.impliedNodeFormat}\0${languageVersion.jsDocParsingMode}`;
}

/**
 * The only host files a script typecheck may read: the TypeScript lib files and
 * the zod declarations (the Dockerfile stages exactly these). The script source
 * is untrusted, so `/// <reference path>`, `import("...")` type queries and
 * module resolution must not reach any other host path. Everything else reads
 * as missing, so diagnostics carry no host content and no existence signal.
 */
function createHostFileGate(libDir: string): {
  allowsFile(fileName: string): boolean;
  allowsDirectory(dirName: string): boolean;
} {
  const lib = posix.resolve(libDir);
  // Bare imports resolve from `scriptTypesBase()` upward, one node_modules per ancestor.
  const zodRoots: string[] = [];
  for (let dir = posix.dirname(scriptTypesBase()); ; dir = posix.dirname(dir)) {
    const root = posix.join(dir, "node_modules", "zod");
    zodRoots.push(root);
    // A linked install (bun's isolated linker) resolves zod files under the real path.
    const real = ts.sys.directoryExists(root) ? ts.sys.realpath?.(root) : undefined;
    if (real && real !== root) zodRoots.push(real);
    if (dir === posix.dirname(dir)) break;
  }
  const roots = [lib, ...zodRoots];
  const inside = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
  return {
    allowsFile(fileName) {
      const path = posix.resolve(fileName.replace(/\\/g, "/"));
      if (posix.dirname(path) === lib) return /^lib\.[^/]*\.d\.ts$/.test(posix.basename(path));
      return (
        zodRoots.some((root) => inside(path, root)) &&
        /(\.d\.ts|\.d\.cts|\/package\.json)$/.test(path)
      );
    },
    allowsDirectory(dirName) {
      const path = posix.resolve(dirName.replace(/\\/g, "/"));
      // Ancestors of a root must exist for node_modules lookup; they are fixed, not probed.
      return roots.some((root) => inside(path, root) || inside(root, path));
    },
  };
}

function createCompilerHost(
  files: Map<string, string>,
  options: ts.CompilerOptions,
  virtualModules: ReadonlyMap<string, string> = new Map(),
): ts.CompilerHost {
  const host = ts.createCompilerHost(options, true);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  // In compiled binary mode, TypeScript's lib .d.ts files live alongside
  // typescript.js in /$bunfs/ — but .d.ts files are not embedded in the binary.
  // Redirect lib lookups to TS_LIB_DIR where the Dockerfile copies real copies.
  const tsLibDir = process.env.TS_LIB_DIR;
  if (tsLibDir) {
    host.getDefaultLibLocation = () => tsLibDir;
  }
  const gate = createHostFileGate(host.getDefaultLibLocation?.() ?? "");
  const readHostFile = (fileName: string) =>
    gate.allowsFile(fileName) ? ts.sys.readFile(fileName) : undefined;

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const normalized = fileName.replace(/\\/g, "/");
    const source = files.get(normalized);
    if (normalized === USER_FILE || normalized === CHECK_FILE) {
      if (source !== undefined) {
        return ts.createSourceFile(normalized, source, languageVersion, true, ts.ScriptKind.TS);
      }
    }
    if (source === undefined && !gate.allowsFile(fileName)) return undefined;
    const text = source ?? readHostFile(fileName);
    if (text === undefined || shouldCreateNewSourceFile) {
      if (source !== undefined) {
        return ts.createSourceFile(normalized, source, languageVersion, true, ts.ScriptKind.TS);
      }
      return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    }
    const key = sourceFileCacheKey(normalized, languageVersion);
    const cached = sharedSourceFiles.get(key);
    if (cached && cached.text === text) return cached.sourceFile;
    const sourceFile =
      source !== undefined
        ? ts.createSourceFile(normalized, source, languageVersion, true, ts.ScriptKind.TS)
        : originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    if (sourceFile) sharedSourceFiles.set(key, { text, sourceFile });
    return sourceFile;
  };

  host.fileExists = (fileName) => {
    const normalized = fileName.replace(/\\/g, "/");
    return files.has(normalized) || (gate.allowsFile(fileName) && ts.sys.fileExists(fileName));
  };

  host.readFile = (fileName) => {
    const normalized = fileName.replace(/\\/g, "/");
    return files.get(normalized) ?? readHostFile(fileName);
  };

  host.directoryExists = (dirName) =>
    gate.allowsDirectory(dirName) && ts.sys.directoryExists(dirName);
  host.getDirectories = (dirName) =>
    gate.allowsDirectory(dirName) ? ts.sys.getDirectories(dirName) : [];
  host.realpath = (path) =>
    gate.allowsFile(path) || gate.allowsDirectory(path) ? (ts.sys.realpath?.(path) ?? path) : path;

  // Resolve external packages (e.g. "zod") from a real on-disk base rather than
  // the virtual path "/virtual/..." so TypeScript can find a real node_modules.
  const projectBase = scriptTypesBase();

  host.resolveModuleNames = (moduleNames, containingFile) =>
    moduleNames.map((moduleName) => {
      if (moduleName === "./user-script") {
        return { resolvedFileName: USER_FILE, extension: ts.Extension.Ts };
      }
      const virtualModule = virtualModules.get(moduleName);
      if (virtualModule) {
        return { resolvedFileName: virtualModule, extension: ts.Extension.Dts };
      }
      // For external packages, resolve from project root so node_modules is found
      const base = containingFile.startsWith("/virtual/") ? projectBase : containingFile;
      return ts.resolveModuleName(moduleName, base, options, host).resolvedModule;
    });

  return host;
}

function flattenMessage(messageText: string | ts.DiagnosticMessageChain): string {
  return ts.flattenDiagnosticMessageText(messageText, "\n");
}

function diagnosticSeverity(diag: ts.Diagnostic): ScriptDiagnostic["severity"] {
  switch (diag.category) {
    case ts.DiagnosticCategory.Error:
      return "error";
    case ts.DiagnosticCategory.Warning:
      return "warning";
    case ts.DiagnosticCategory.Suggestion:
      return "suggestion";
    default:
      return "message";
  }
}

function extractIdentifier(diag: ts.Diagnostic): string | undefined {
  if (!diag.file || diag.start === undefined) return undefined;
  const text = diag.file.text;
  const len = diag.length ?? 0;
  if (len === 0) return undefined;
  const slice = text.slice(diag.start, diag.start + len);
  // Heuristic: only return the identifier when the underlined span looks like
  // a plain identifier (no whitespace, no punctuation past the first token).
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(slice)) return slice;
  return undefined;
}

function extractSuggestion(message: string): string | undefined {
  // The TypeScript compiler embeds suggestions like "Did you mean 'foo'?" in
  // diagnostic messages. Surface that fragment so clients can render it.
  const match = message.match(/Did you mean ['"]([^'"]+)['"]\?/);
  return match?.[1];
}

function toStructured(diag: ts.Diagnostic): ScriptDiagnostic {
  const message = flattenMessage(diag.messageText);
  const file = diag.file?.fileName.replace(/\\/g, "/") ?? "<unknown>";
  let line = 0;
  let column = 0;
  let endLine: number | undefined;
  let endColumn: number | undefined;
  if (diag.file && diag.start !== undefined) {
    const { line: l, character: c } = diag.file.getLineAndCharacterOfPosition(diag.start);
    line = l + 1;
    column = c + 1;
    if (diag.length) {
      const end = diag.file.getLineAndCharacterOfPosition(diag.start + diag.length);
      endLine = end.line + 1;
      endColumn = end.character + 1;
    }
  }
  return {
    severity: diagnosticSeverity(diag),
    code: diag.code,
    message,
    file,
    line,
    column,
    endLine,
    endColumn,
    identifier: extractIdentifier(diag),
    suggestion: extractSuggestion(message),
  };
}

export async function typecheckWithAmbient(args: {
  source: string;
  modules: Record<string, string>;
  ambient?: Record<string, string>;
  checkFile: string;
}): Promise<ScriptTypecheckResult> {
  const options: ts.CompilerOptions = {
    allowImportingTsExtensions: true,
    lib: ["lib.es2022.d.ts"],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    types: [],
  };

  const files = new Map<string, string>([
    [USER_FILE, args.source],
    [RUNTIME_GLOBALS_FILE, SCRIPT_RUNTIME_GLOBALS],
    [CHECK_FILE, args.checkFile],
  ]);
  const virtualModules = new Map<string, string>();
  for (const [moduleName, source] of Object.entries(args.modules)) {
    const fileName = `/virtual/${moduleName.replace(/[^A-Za-z0-9_.-]/g, "_")}.d.ts`;
    files.set(fileName, source);
    virtualModules.set(moduleName, fileName);
  }
  for (const [name, source] of Object.entries(args.ambient ?? {})) {
    files.set(`/virtual/ambient-${name.replace(/[^A-Za-z0-9_.-]/g, "_")}.d.ts`, source);
  }

  const host = createCompilerHost(files, options, virtualModules);
  const program = ts.createProgram([...files.keys()], options, host);
  const diagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ].filter((diagnostic) => {
    const fileName = diagnostic.file?.fileName.replace(/\\/g, "/");
    return fileName === USER_FILE || fileName === CHECK_FILE;
  });

  if (diagnostics.length === 0) return { ok: true };

  const formatHost: ts.FormatDiagnosticsHost = {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => "/virtual",
    getNewLine: () => "\n",
  };

  return {
    ok: false,
    diagnostics: diagnostics.map((diagnostic) =>
      ts.formatDiagnosticsWithColorAndContext([diagnostic], formatHost).trimEnd(),
    ),
    structured: diagnostics.map(toStructured),
  };
}

export async function typecheckScript(
  source: string,
  context: ScriptTypeContext = {},
): Promise<ScriptTypecheckResult> {
  const apiTypes = await getScriptApiTypes(context);
  const mcpTypes = await getScriptMcpTypes(context);
  const appTypesReport = await getScriptAppTypesReport(context, source);
  const appTypes = appTypesReport.source;
  const sdkTypes = await scriptSdkTypesWithGeneratedApis(apiTypes, mcpTypes, appTypes);
  const stdlibTypes = appTypes
    ? await scriptStdlibTypesWithGeneratedApis(apiTypes, mcpTypes, appTypes)
    : SCRIPT_STDLIB_TYPES;
  const result = await typecheckWithAmbient({
    source,
    modules: { "swarm-sdk": sdkTypes, stdlib: stdlibTypes },
    checkFile: `/// <reference path="./runtime-globals.d.ts" />
import run from "./user-script";
import type { ScriptMain, DurableObject } from "swarm-sdk";
const _scriptMain: ScriptMain | (abstract new (id: string) => DurableObject<any>) = run;
void _scriptMain;
`,
  });
  const warnings = scriptAppTypesWarnings(source, appTypesReport.omitted);
  return result.ok && warnings.length > 0 ? { ok: true, warnings } : result;
}
