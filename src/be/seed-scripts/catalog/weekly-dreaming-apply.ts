import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { degraded, flag, fromHex, GATHER_TRUNC, hexSql, kvGet, kvSet, laneValue, NOT_EXTENSION, NS, q, readText, resolveWin, setting, sha256, toHex, toolError, toolOk, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  mem: z.any().optional().describe("Output of the memory judge"),
  gather: z.any().optional().describe("Result of weekly-dreaming-memory-gather"),
  dryRun: z.any().optional(),
  runId: z.string().optional(),
  cap: z.number().int().positive().optional().describe("Above this many writes the run applies none. Default 40"),
  maxDeletes: z.number().int().min(0).optional().describe("Default 10. Deletes above it are skipped"),
});

const RISKS = ["high", "medium"];
const SOURCES = ["live_lookup", "code"];
// A live_lookup finding needs a live fact from the gather file or a recorded check. A code finding needs a commit or a file path.
const LIVE_CHECK_RE = /\b(re-?checked|checked|verified|live (db|row|query|lookup)|queried)\b/i;
const CODE_CITE_RE = /\b[0-9a-f]{7,40}\b|\bsrc\/|\.(ts|tsx|js|py|go|rb|md|json|sql|toml|ya?ml)\b/;

/** Index of the only occurrence of `needle`, or -1 when it is missing or ambiguous. */
function uniqueAt(hay: string, needle: string): number {
  const i = needle ? hay.indexOf(needle) : -1;
  return i >= 0 && hay.indexOf(needle, i + 1) < 0 ? i : -1;
}

const isExact = (f: any) => f?.action === "edit" && typeof f.oldString === "string" && typeof f.newString === "string";

/** Why a high or medium finding must stay with a person, or null when it may be written. */
function blocked(f: any, gathered: Map<string, any> | null, earlier: Map<string, any>): { reason: string; guard?: string } | null {
  if (!SOURCES.includes(String(f.source))) return { reason: `source ${f.source} is never auto-applied` };
  if (!f.memoryId) return { reason: "no memoryId" };
  if (!["delete", "edit"].includes(String(f.action))) return { reason: `action ${f.action} is never auto-applied` };
  if (f.action === "edit" && !isExact(f) && (typeof f.newContent !== "string" || f.newContent.trim().length < 20)) return { reason: "edit without newContent or oldString/newString" };
  if (isExact(f) && f.oldString.length < 8) return { reason: "exact edit: oldString under 8 characters" };
  if (JSON.stringify([f.newContent, f.newString, f.oldString]).includes("[REDACTED:")) return { reason: "edit text carries a scrubber marker" };
  if (!gathered) return { reason: "gather snapshot missing or changed since the gather", guard: "evidence" };
  const g = gathered.get(f.memoryId);
  if (!g) return { reason: "memory not in this run's gather snapshot", guard: "evidence" };
  if (f.source === "live_lookup" && !g.liveFacts?.length && !LIVE_CHECK_RE.test(String(f.truth ?? ""))) return { reason: "live_lookup with no live fact and no recorded check", guard: "evidence" };
  if (f.source === "code" && !CODE_CITE_RE.test(String(f.truth ?? ""))) return { reason: "code source with no commit or file path cited", guard: "evidence" };
  if (earlier.has(f.memoryId)) return { reason: "already applied by an earlier attempt", guard: "evidence" };
  return null;
}

async function main(a: z.infer<typeof argsSchema>, ctx: any) {
  const win = resolveWin(a);
  const cap = a.cap ?? 40;
  const maxDeletes = a.maxDeletes ?? 10;
  const dryRun = flag(a.dryRun) === true;
  const runId = setting(a.runId) || null;
  const backupKey = `weekly/backup/${win.runDate}`;
  const applyKey = `weekly/apply/${win.runDate}`;
  const nothing = async (status: string, reason: string, extra: any = {}) => {
    const out = { status, reason, runDate: win.runDate, dryRun, applied: 0, skipped: 0, failed: 0, backupKey: null, writes: [], ...extra };
    if (!dryRun) await writeChecked(ctx, `${win.outDir}apply.json`, JSON.stringify(out, null, 2));
    return out;
  };
  const withoutContent = (writes: any[]) => writes.map(({ newContent, ...w }) => w);

  // A finished apply for this run date is returned, never repeated. Writes that landed in an unfinished one are kept.
  const before = await kvGet(ctx, applyKey);
  if (!dryRun && before?.status === "done") return { ...before, writes: withoutContent(before.writes ?? []), replayed: true };
  const earlier = new Map<string, any>(((before?.writes ?? []) as any[]).filter((w) => w.ok).map((w) => [w.memoryId, w]));

  const mem = laneValue(a.mem);
  if (!mem.ok) return await nothing("skipped", `memory lane failed: ${mem.error}`);
  // These edits run as the lead, so a worker that got hold of the judge task must not choose them.
  const [judge] = await q(ctx, `SELECT t."agentId", j."isLead" FROM agent_tasks t JOIN workflow_run_steps s ON s.id = t."workflowRunStepId" LEFT JOIN agents j ON j.id = t."agentId" WHERE t."workflowRunId" = $1 AND s."nodeId" = 'memory' AND t.status = 'completed' ORDER BY t."createdAt" DESC LIMIT 1`, [runId]);
  if (!Number(judge?.isLead)) throw new Error(`APPLY_JUDGE_NOT_LEAD: the memory task of run ${runId} was completed by ${judge?.agentId ?? "no agent"}, not by a lead, so nothing was written`);
  const file = setting(mem.value?.findingsFile) || `${win.outDir}memory-findings.json`;
  const text = await readText(ctx, file);
  if (text === undefined) throw new Error(`APPLY_NO_FINDINGS: ${file} is missing`);
  // Every agent can write to the drive and these edits run as the lead, so only the bytes the judge reported count.
  if ((await sha256(text)) !== setting(mem.value?.findingsSha256).toLowerCase()) {
    throw new Error(`APPLY_FINDINGS_CHANGED: ${file} does not match the findingsSha256 the memory judge returned, so nothing was written`);
  }
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`APPLY_NO_FINDINGS: ${file} is not JSON`);
  }
  const findings: any[] = Array.isArray(raw) ? raw : (raw?.findings ?? []);

  // The gather snapshot is what the judge saw. Without the exact file the gather wrote, nothing is written.
  const snapshot = await readText(ctx, `${win.outDir}memory-candidates.json`);
  const gathered = snapshot !== undefined && (await sha256(snapshot)) === laneValue(a.gather).value?.sha256
    ? new Map<string, any>(JSON.parse(snapshot).candidates.map((c: any) => [c.id, c]))
    : null;

  const skipped: any[] = [];
  const skip = (f: any, reason: string, guard?: string) => {
    skipped.push({ id: f.id, memoryId: f.memoryId, risk: f.risk, action: f.action, guard, reason });
  };
  let targets: any[] = [];
  for (const f of findings) {
    if (!RISKS.includes(String(f?.risk))) continue; // low risk is report-only
    const why = blocked(f, gathered, earlier);
    if (why) skip(f, why.reason, why.guard);
    else if (targets.some((t) => t.memoryId === f.memoryId)) skip(f, "second finding for the same memory");
    else targets.push(f);
  }
  const overCap = targets.filter((f) => f.action === "delete").sort((x, y) => RISKS.indexOf(x.risk) - RISKS.indexOf(y.risk)).slice(maxDeletes);
  for (const f of overCap) skip(f, `delete cap ${maxDeletes} reached`, "delete-cap");
  targets = targets.filter((f) => !overCap.includes(f));
  if (targets.length > cap) {
    return await nothing("cap-exceeded", `${targets.length} writes are over the cap of ${cap}, so none was applied`, { skipped: skipped.length + targets.length, skippedItems: skipped });
  }

  const items: any[] = [];
  let bytesOk = true;
  for (const f of targets) {
    const row = (await q(ctx, `SELECT id, "agentId", scope, name, key, version, "contentHash", coalesce("totalChunks", 1) AS chunks, length(content) AS len, ${hexSql(ctx, "content")} AS hex FROM agent_memory WHERE id = $1 AND ${NOT_EXTENSION}`, [f.memoryId]))[0];
    if (!row) { skip(f, "memory not found"); continue; }
    if (Number(row.chunks) > 1) { skip(f, "multi-chunk memory: manual", "multi-chunk"); continue; }
    if (row.scope !== "swarm") { skip(f, `scope ${row.scope}`); continue; }
    if (String(row.key ?? "").startsWith("/longterm/")) { skip(f, "curated /longterm memory: manual only", "longterm"); continue; }
    const g = gathered!.get(f.memoryId);
    if (Number(g.version) !== Number(row.version) || (g.contentHash && g.contentHash !== row.contentHash)) { skip(f, `changed since the gather (v${g.version}, now v${row.version})`, "modified"); continue; }
    const orig = fromHex(row.hex);
    bytesOk &&= toHex(orig) === row.hex;
    const len = Number(row.len);
    let newContent: string | null = null;
    if (isExact(f)) {
      // Every character outside oldString stays, so this is safe on a row longer than the judge saw.
      const at = uniqueAt(orig, f.oldString);
      if (at < 0) { skip(f, "exact edit: oldString missing or not unique in the live row", "exact"); continue; }
      newContent = orig.slice(0, at) + f.newString + orig.slice(at + f.oldString.length);
    } else {
      if (len > GATHER_TRUNC) { skip(f, `${len} characters, and the judge saw ${GATHER_TRUNC}`, "truncated"); continue; }
      if (f.action === "edit" && f.newContent.length < 0.5 * len) { skip(f, `replace shrinks ${len} to ${f.newContent.length} characters: manual`, "shrink"); continue; }
      if (f.action === "edit") newContent = f.newContent;
    }
    items.push({
      findingId: f.id, risk: f.risk, memoryId: row.id, agentId: row.agentId, scope: row.scope, name: row.name, key: row.key, version: Number(row.version), contentHash: row.contentHash, content: orig,
      action: f.action, mode: f.action === "delete" ? null : isExact(f) ? "exact" : "replace", oldString: isExact(f) ? f.oldString : undefined, newString: isExact(f) ? f.newString : undefined, newContent,
    });
  }

  const controls: any = {
    hexOk: fromHex(toHex("añ€😀")) === "añ€😀" && bytesOk,
    uniqueAtOk: uniqueAt("a-b-a", "b") === 2 && uniqueAt("a-b-a", "a") === -1 && uniqueAt("abc", "z") === -1,
  };
  if (!controls.hexOk || !controls.uniqueAtOk) throw new Error(`APPLY_CONTROLS_FAILED: ${JSON.stringify(controls)}`);
  if (dryRun) {
    return { status: "dry-run", runDate: win.runDate, dryRun, findings: findings.length, wouldApply: items.map((b) => ({ memoryId: b.memoryId, risk: b.risk, action: b.action, mode: b.mode })), applied: 0, failed: 0, skipped: skipped.length, skippedItems: skipped, backupKey: null, writes: [], controls };
  }

  if (items.length) {
    // An earlier attempt's backup holds the content from before its writes, so it is kept, never overwritten.
    const old = await kvGet(ctx, backupKey);
    const kept: any[] = old?.items ?? [];
    const merged = [...kept, ...items.filter((b) => !kept.some((k) => k.memoryId === b.memoryId)).map((b) => ({ ...b, runId }))];
    await kvSet(ctx, backupKey, { runDate: win.runDate, createdAt: old?.createdAt ?? new Date().toISOString(), items: merged });
    const stored: any[] = (await kvGet(ctx, backupKey))?.items ?? [];
    if (stored.length !== merged.length || merged.some((b, i) => stored[i].memoryId !== b.memoryId || stored[i].content !== b.content)) {
      throw new Error("APPLY_BACKUP_UNVERIFIED: the stored backup does not match, so nothing was written");
    }
    controls.backupVerified = true;
  }

  const writes: any[] = [];
  for (const b of items) {
    const intent = `weekly-dreaming ${win.runDate} finding ${b.findingId}`;
    const edit = { memoryId: b.memoryId, intent, expectedVersion: b.version };
    let error: string | null = null;
    try {
      const res = b.action === "delete"
        ? await ctx.swarm.memory_delete({ id: b.memoryId })
        : b.mode === "exact"
          ? await ctx.swarm.memory_edit({ ...edit, mode: "exact", oldString: b.oldString, newString: b.newString })
          : await ctx.swarm.memory_edit({ ...edit, mode: "replace", content: b.newContent });
      if (!toolOk(res)) error = toolError(res);
    } catch (e: any) {
      error = String(e?.message ?? e).slice(0, 300);
    }
    writes.push({ findingId: b.findingId, risk: b.risk, memoryId: b.memoryId, action: b.action, mode: b.mode, ok: error === null, error, newContent: b.newContent });
  }

  // Verify and rollback read this ledger, so writes from an earlier attempt stay in it.
  const ledger = [...[...earlier.values()].map((w) => ({ ...w, earlierAttempt: true })), ...writes];
  const count = (rows: any[], risk: string) => rows.filter((w) => w.risk === risk).length;
  const landed = ledger.filter((w) => w.ok);
  const failed = writes.filter((w) => !w.ok);
  const out = {
    status: failed.length ? "partial" : "done", runDate: win.runDate, runId, findings: findings.length, selected: targets.length,
    applied: landed.length, failed: failed.length, skipped: skipped.length, backupKey: ledger.length ? `${NS}:${backupKey}` : null, writes: ledger, skippedItems: skipped, controls,
    byRisk: Object.fromEntries(RISKS.map((r) => [r, { selected: count(targets, r), applied: count(landed, r), failed: count(failed, r), skipped: count(skipped, r) }])),
  };
  await kvSet(ctx, applyKey, out);
  await writeChecked(ctx, `${win.outDir}apply.json`, JSON.stringify(out, null, 2));
  return { ...out, writes: withoutContent(ledger) };
}

export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  return await degraded("apply", () => main(argsSchema.parse(rawArgs ?? {}), ctx));
}
