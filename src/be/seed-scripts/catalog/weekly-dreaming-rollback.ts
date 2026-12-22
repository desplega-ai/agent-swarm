import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { hexSql, kvGet, kvSet, NOT_EXTENSION, q, resolveWin, toHex, toolError, toolOk, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  runDate: z.string().describe("Run date (YYYY-MM-DD) whose memory writes to undo"),
  execute: z.boolean().optional().describe("Default false: show the plan and write nothing"),
  memoryIds: z.array(z.string()).optional().describe("Restore only these. Default: every backed-up memory"),
});

/**
 * Undo the memory writes of one weekly run from its KV backup.
 * An edited memory is restored only while it still holds the content the run wrote: anything newer is someone else's edit.
 * A deleted memory is stored again with the same content, name, scope and key, but it gets a new id.
 * The rollback record keeps that id, so a second rollback does not store the memory twice.
 */
export default async function (rawArgs: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  const a = argsSchema.parse(rawArgs ?? {});
  const win = resolveWin({ win: { runDate: a.runDate } });
  const execute = a.execute === true;
  const swarm: any = ctx.swarm;
  const liveRow = async (id: string) =>
    (await q(ctx, `SELECT version, ${hexSql(ctx, "content")} AS hex FROM agent_memory WHERE id = $1 AND ${NOT_EXTENSION}`, [id]))[0] ?? null;

  const backup = await kvGet(ctx, `weekly/backup/${win.runDate}`);
  if (!Array.isArray(backup?.items)) throw new Error(`ROLLBACK_NO_BACKUP: no memory backup for ${win.runDate}`);
  const ledger = await kvGet(ctx, `weekly/apply/${win.runDate}`);
  const recordKey = `weekly/rollback/${win.runDate}`;
  const earlier: any[] = (await kvGet(ctx, recordKey))?.items ?? [];

  const items: any[] = [];
  const saveRecord = (extra: any = {}) => kvSet(ctx, recordKey, {
    runDate: win.runDate, at: new Date().toISOString(), ...extra,
    items: [...earlier.filter((e) => !items.some((x) => x.memoryId === e.memoryId)), ...items],
  });
  for (const b of backup.items as any[]) {
    if (a.memoryIds?.length && !a.memoryIds.includes(b.memoryId)) continue;
    const live = await liveRow(b.memoryId);
    const wrote = [toHex(String(b.newContent ?? "")), toHex(String(b.newContent ?? "").trim())];
    let reason: string | null = null;
    const write = ledger?.writes?.find((w: any) => w.memoryId === b.memoryId);
    const newId = b.action === "delete" ? earlier.find((e) => e.memoryId === b.memoryId)?.newId : null;
    // A backed-up memory that the ledger does not name means apply stopped before it recorded the write, so the row itself decides.
    if (write && !write.ok) reason = "the run did not write this memory";
    else if (newId && (await liveRow(newId))) reason = `already restored as ${newId}`;
    else if (b.action === "delete") reason = live ? "still present: nothing to restore" : null;
    else if (!live) reason = "gone since the run: manual";
    else if (live.hex === toHex(b.content)) reason = "already holds the backup content";
    else if (!wrote.includes(live.hex)) reason = "edited again after the run: manual";
    const it: any = { memoryId: b.memoryId, findingId: b.findingId, name: b.name, action: b.action, plan: reason ? "skip" : b.action === "delete" ? "recreate" : "restore-in-place", reason, ...(newId ? { newId } : {}) };
    if (execute && !reason) {
      const intent = `weekly-dreaming rollback ${win.runDate} finding ${b.findingId}`;
      const content = b.content;
      try {
        let res: any;
        if (b.action === "delete") {
          const base = { content, name: String(b.name ?? "").slice(0, 200) || undefined, scope: b.scope, intent };
          if (b.key) res = await swarm.memory_store({ ...base, key: b.key });
          if (!b.key || !toolOk(res)) res = await swarm.memory_store(base); // an automatic key cannot always be reused
          it.newId = res?.data?.memoryIds?.[0] ?? res?.memoryIds?.[0] ?? null;
        } else {
          res = await swarm.memory_edit({ memoryId: b.memoryId, mode: "replace", content, intent, expectedVersion: Number(live.version) });
          it.newId = b.memoryId;
        }
        if (!toolOk(res)) throw new Error(toolError(res));
        it.verified = !!it.newId && (await liveRow(it.newId))?.hex === toHex(content);
        if (!it.verified) it.error = "the restored content does not match the backup";
      } catch (e: any) {
        it.verified = false;
        it.error = String(e?.message ?? e).slice(0, 300);
      }
    }
    items.push(it);
    if (execute && it.plan === "recreate") await saveRecord();
  }

  const planned = items.filter((x) => x.plan !== "skip");
  const failed = execute ? planned.filter((x) => !x.verified).length : 0;
  const out = { ok: failed === 0, runDate: win.runDate, execute, backupItems: backup.items.length, planned: planned.length, restored: items.filter((x) => x.verified).length, failed, items };
  if (execute) {
    await saveRecord(out);
    await writeChecked(ctx, `${win.outDir}rollback.json`, JSON.stringify(out, null, 2));
  }
  return out;
}
