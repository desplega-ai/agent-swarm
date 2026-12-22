// Shared by every weekly-dreaming-* script. index.ts bundles this file into each of them at seed time.

export const ROOT = "shared/weekly-dreaming";
/**
 * KV namespace of the memory backup, the apply ledger and the skill approval state, under keys that start with
 * "weekly/". The boot scrub sweep covers this namespace, so a value later registered as a secret is redacted here too.
 */
export const NS = "dreaming-v2";

/** The run window plus the settings later steps need. weekly-dreaming-friction builds it; the other steps get it as args.win. */
export type Win = {
  runDate: string;
  windowStart: string;
  windowEnd: string;
  outDir: string;
  trackedUserId: string;
  dmTarget: string;
  approverUserId: string;
  /** Judges the memory lane: the lead that the run acts as. Set by the first step. */
  memoryJudgeAgentId: string;
  /** Dashboard base URL for task, run and approval links. Empty: ids without links. */
  appUrl: string;
  /** agent-fs web URL of the drive root, with a trailing slash. Empty: plain paths. */
  filesUrl: string;
  /** agent-fs CLI flags that reach the drive the scripts write to, for the judge agents. */
  afsFlags: string;
};

export function parseMaybeJson(v: unknown): any {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (!s) return undefined;
  if (s.startsWith("{") || s.startsWith("[")) {
    try {
      return JSON.parse(s);
    } catch {
      return v;
    }
  }
  return v;
}

/** A setting as a trimmed string. Empty when unset or left as an unresolved token. */
export function setting(v: unknown): string {
  return typeof v === "string" && !v.includes("{{") ? v.trim() : "";
}

export function resolveWin(a: any): Win {
  const w: any = parseMaybeJson(a?.win) ?? {};
  const end = setting(w.windowEnd) ? new Date(w.windowEnd) : new Date();
  const start = setting(w.windowStart)
    ? new Date(w.windowStart)
    : new Date(end.getTime() - 7 * 86400000);
  if (Number.isNaN(end.getTime()) || Number.isNaN(start.getTime())) {
    throw new Error(`BAD_WINDOW: ${JSON.stringify(a?.win)}`);
  }
  const runDate = setting(w.runDate) || end.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(runDate)) throw new Error(`BAD_RUNDATE: ${runDate}`);
  return {
    runDate,
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    outDir: `${ROOT}/${runDate}/`,
    trackedUserId: setting(w.trackedUserId),
    dmTarget: setting(w.dmTarget),
    approverUserId: setting(w.approverUserId),
    memoryJudgeAgentId: setting(w.memoryJudgeAgentId),
    appUrl: setting(w.appUrl),
    filesUrl: setting(w.filesUrl),
    afsFlags: setting(w.afsFlags),
  };
}

export function afs(p: string): string {
  return p.startsWith("/afs/") ? p : `/afs/${p.replace(/^\/+/, "")}`;
}
/** Web link to a drive file, or null when no agent-fs web URL is set. */
export function fileUrl(win: Win, p: string): string | null {
  return win.filesUrl ? win.filesUrl + p.replace(/^\/afs\//, "").replace(/^\/+/, "") : null;
}
/** Markdown for a drive file: a link when the web URL is set, else the path. */
export function fileMd(win: Win, label: string, p: string): string {
  const url = fileUrl(win, p);
  return url ? `[${label}](${url})` : `${label} (\`${p}\`)`;
}
/** Markdown for a task: a link when the dashboard URL is set, else the id. */
export function taskMd(win: Win, id: string): string {
  return win.appUrl ? `[${id.slice(0, 8)}](${win.appUrl}/tasks/${id})` : `\`${id}\``;
}

export async function readText(ctx: any, p: string): Promise<string | undefined> {
  try {
    if (!(await ctx.fs.exists(afs(p)))) return undefined;
    return await ctx.fs.readFile(afs(p));
  } catch {
    return undefined;
  }
}
export async function readJson(ctx: any, p: string): Promise<any> {
  try {
    return JSON.parse((await readText(ctx, p)) ?? "");
  } catch {
    return undefined;
  }
}
export async function writeChecked(ctx: any, p: string, content: string): Promise<void> {
  const full = afs(p);
  await ctx.fs.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true }).catch(() => {});
  await ctx.fs.writeFile(full, content);
  const st = await ctx.fs.stat(full);
  if (!st || st.size < Math.min(50, content.length)) {
    throw new Error(`WRITE_FAILED: ${p} size=${st?.size} expected=${content.length}`);
  }
}

export async function q(ctx: any, sql: unknown, params: unknown[] = []): Promise<any[]> {
  return await ctx.stdlib.retry(() => ctx.db.query(sql, params), {
    retries: 3,
    minDelayMs: 400,
    maxDelayMs: 3000,
  });
}
/** Every row of a SELECT that returns `id` and ends inside its WHERE clause. db_query caps one result, so this pages by id. */
export async function allRows(ctx: any, sql: string, params: unknown[] = []): Promise<any[]> {
  const out: any[] = [];
  let last = "";
  for (;;) {
    const page = await q(ctx, `${sql} AND id > $${params.length + 1} ORDER BY id LIMIT 500`, [
      ...params,
      last,
    ]);
    if (!page.length) return out;
    out.push(...page);
    last = String(page[page.length - 1].id);
  }
}
/** Rows for a list of ids. `sql` ends right before the id list, for example "SELECT ... WHERE id". */
export async function rowsByIds(ctx: any, sql: string, ids: string[]): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    out.push(...(await q(ctx, `${sql} IN (${part.map((_, k) => `$${k + 1}`).join(",")})`, part)));
  }
  return out;
}
export async function countRows(ctx: any, from: string, params: unknown[] = []): Promise<number> {
  return Number((await q(ctx, `SELECT count(*) AS n FROM ${from}`, params))[0]?.n ?? -1);
}
/** Last n characters of a text column. SQLite has no right(). */
export function tailSql(col: string, n: number): string {
  return `substr(${col}, CASE WHEN length(${col}) > ${n} THEN length(${col}) - ${n - 1} ELSE 1 END)`;
}

/** A text column as lowercase hex. The query response scrubs secret-shaped text, and hex passes unchanged. */
export function hexSql(ctx: any, col: string): string {
  return ctx.db.dialect === "postgres"
    ? `encode(convert_to(${col}, 'UTF8'), 'hex')`
    : `lower(hex(CAST(${col} AS BLOB)))`;
}
export function fromHex(hex: string): string {
  const bytes = (hex.match(/../g) ?? []).map((h) => Number.parseInt(h, 16));
  return new TextDecoder().decode(new Uint8Array(bytes));
}
export function toHex(s: string): string {
  return Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A stored value, or null when the key does not exist. Read as hex, because kv_get scrubs secret-shaped text and a
 * restore needs the exact bytes. A failed read throws: it must never look like "no backup yet".
 */
export async function kvGet(ctx: any, key: string): Promise<any> {
  const sql = `SELECT ${hexSql(ctx, "value")} AS hex FROM kv_entries WHERE namespace = $1 AND key = $2`;
  const row = (await q(ctx, sql, [NS, key]))[0];
  return row ? JSON.parse(fromHex(row.hex)) : null;
}
export async function kvSet(ctx: any, key: string, value: unknown): Promise<void> {
  const r = await ctx.swarm.kv_set({ namespace: NS, key, value });
  if (!toolOk(r)) throw new Error(`KV_WRITE_FAILED: ${key}: ${toolError(r)}`);
}
export function toolOk(r: any): boolean {
  return r?.success !== false && !r?.isError && typeof r?.data?.error !== "string";
}
export function toolError(r: any): string {
  return String(r?.data?.error ?? r?.message ?? JSON.stringify(r)).slice(0, 300);
}

/** The human's own words in a task row: thread context, sibling lists and page context removed. */
export function ownWords(raw: string, source: string): string {
  let t = raw;
  const i = t.lastIndexOf("</thread_context>");
  if (i >= 0) t = t.slice(i + "</thread_context>".length);
  t = t
    .replace(/<sibling_tasks_in_progress>[\s\S]*?<\/sibling_tasks_in_progress>/g, "")
    .replace(/\[Thread follow-up[^\]]*\]/g, "");
  if (source === "ui") t = t.split(/\n-{3,}\s*\nPage context/)[0] ?? "";
  return t;
}

/** Agent-task output or script result: an object, a JSON string, or a "[FAILED: ...]" marker. */
export function laneValue(v: unknown): { ok: boolean; value: any; error?: string } {
  if (
    v === undefined ||
    v === null ||
    (typeof v === "string" && (v.trim() === "" || v.includes("{{")))
  ) {
    return { ok: false, value: null, error: "missing" };
  }
  const o = parseMaybeJson(v);
  if (typeof o === "string") {
    if (o.startsWith("[FAILED")) return { ok: false, value: null, error: o.slice(0, 500) };
    return { ok: true, value: o };
  }
  if (o && typeof o === "object" && "taskOutput" in o) return laneValue(o.taskOutput);
  if (o && typeof o === "object" && "result" in o && "exitCode" in o) return laneValue(o.result);
  if (o && typeof o === "object" && o.ok === false && typeof o.error === "string") {
    return { ok: false, value: o, error: o.error.slice(0, 500) };
  }
  return { ok: true, value: o };
}

/** A script node that throws fails the whole run, so a lane returns its error and the report still goes out. */
export async function degraded(lane: string, fn: () => Promise<any>): Promise<any> {
  try {
    return await fn();
  } catch (e: any) {
    return { ok: false, lane, error: String(e?.message ?? e).slice(0, 1000) };
  }
}

/** Boolean or string flag. Undefined when missing or left as an unresolved token. */
export function flag(v: unknown): boolean | undefined {
  const s = typeof v === "string" ? v.trim().toLowerCase() : v;
  if (s === true || s === "true") return true;
  if (s === false || s === "false") return false;
  return undefined;
}
/** Scheduled runs carry neither dryRun nor postDm, so a run is live unless one of them mutes it. */
export function isLive(a: any): boolean {
  return flag(a?.dryRun) !== true && flag(a?.postDm) !== false;
}

/** Memories that belong to an extension stay out of every read and write. */
export const NOT_EXTENSION = `substr(COALESCE("agentId", ''), 1, 10) <> 'extension:'`;

/** The judge sees this many characters of a memory. Apply never replaces or deletes a longer row. */
export const GATHER_TRUNC = 2500;

/** The latest earlier dated folder that holds `file`. After a manual or late run, "seven days ago" is wrong. */
export async function prevRun(
  ctx: any,
  win: Win,
  file: string,
): Promise<{ date: string; dir: string; gapDays: number } | null> {
  const names: string[] = await ctx.fs.readdir(afs(ROOT)).catch(() => []);
  const dated = names
    .map((n) => String(n).replace(/\/$/, ""))
    .filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && n < win.runDate)
    .sort()
    .reverse();
  for (const date of dated) {
    const dir = `${ROOT}/${date}/`;
    if (await ctx.fs.exists(afs(dir + file)).catch(() => false)) {
      const gapDays = Math.round((Date.parse(win.runDate) - Date.parse(date)) / 86400000);
      return { date, dir, gapDays };
    }
  }
  return null;
}

/** "2026-01-05 00:01 UTC" */
export function utcTime(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Markdown table cell: one line, no pipes, capped. */
export function cell(v: unknown, n = 140): string {
  return String(v ?? "")
    .replace(/\s+/g, " ")
    .replace(/\|/g, "/")
    .slice(0, n);
}
