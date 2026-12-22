import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { degraded, flag, hexSql, kvGet, laneValue, NOT_EXTENSION, q, resolveWin, toHex, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  apply: z.any().optional().describe("Output of weekly-dreaming-apply"),
});

async function main(a: z.infer<typeof argsSchema>, ctx: any) {
  const win = resolveWin(a);
  const upstream = laneValue(a.apply);
  const contentHex = async (id: string): Promise<string | null> =>
    (await q(ctx, `SELECT ${hexSql(ctx, "content")} AS hex FROM agent_memory WHERE id = $1 AND ${NOT_EXTENSION}`, [id]))[0]?.hex ?? null;

  // The ledger holds the content apply wrote. A dry run wrote nothing, whatever an earlier run of the same day left there.
  const dryRun = flag(upstream.value?.dryRun) === true;
  const ledger = dryRun ? null : await kvGet(ctx, `weekly/apply/${win.runDate}`);
  const writes: any[] = ledger?.writes ?? [];

  // The checker itself must work: a live row reads back, a made-up id does not, and other content does not match.
  // A fresh install can have no swarm memory yet, so without a live row only the other controls count.
  const live = (await q(ctx, `SELECT id FROM agent_memory WHERE scope = 'swarm' AND ${NOT_EXTENSION} ORDER BY "createdAt" DESC LIMIT 1`))[0];
  const liveHex = live ? await contentHex(live.id) : null;
  const controls: any = {
    positiveControlOk: live ? liveHex !== null && liveHex !== toHex("weekly-dreaming-mutated") : "no swarm memory yet",
    negativeControlOk: (await contentHex("00000000-0000-4000-8000-00000000dead")) === null,
    hexOk: toHex("añ€😀") === "61c3b1e282acf09f9880",
  };
  controls.ok = Boolean(controls.positiveControlOk) && controls.negativeControlOk && controls.hexOk;
  if (!controls.ok) throw new Error(`VERIFY_CONTROLS_FAILED: ${JSON.stringify(controls)}`);

  const results: any[] = [];
  for (const w of writes.filter((x) => x.ok)) {
    const hex = await contentHex(w.memoryId);
    const wanted = String(w.newContent ?? "");
    const landed = w.action === "delete" ? hex === null : hex !== null && [toHex(wanted), toHex(wanted.trim())].includes(hex);
    const detail = landed ? "ok" : w.action === "delete" ? "row still present" : hex === null ? "row missing after edit" : "content differs from what apply wrote";
    results.push({ memoryId: w.memoryId, risk: w.risk, action: w.action, landed, detail });
  }
  // Apply can stop between its writes and its ledger. A backed-up memory that changed and is not in the ledger is such a write.
  const backup = dryRun ? null : await kvGet(ctx, `weekly/backup/${win.runDate}`);
  const unrecorded: string[] = [];
  for (const b of backup?.items ?? []) {
    if (!writes.some((w) => w.memoryId === b.memoryId) && (await contentHex(b.memoryId)) !== toHex(b.content)) unrecorded.push(b.memoryId);
  }
  const mismatches = results.filter((r) => !r.landed);
  const claimed = results.length;
  const verified = claimed - mismatches.length;
  const failedWrites = writes.length - claimed;
  const out = {
    runDate: win.runDate, dryRun, ledgerFound: !!ledger, claimed, verified, mismatches, unrecorded, failedWrites, controls,
    byRisk: Object.fromEntries(["high", "medium"].map((r) => [r, { claimed: results.filter((x) => x.risk === r).length, verified: results.filter((x) => x.risk === r && x.landed).length }])),
  };
  await writeChecked(ctx, `${win.outDir}verify.json`, JSON.stringify(out, null, 2));

  // A problem is returned, not thrown, so the report and the message still go out and carry the rollback step.
  const problem = (status: string, error: string) => ({ ok: false, status, error, backupKey: ledger?.backupKey ?? null, ...out });
  if (mismatches.length) return problem("mismatch", `VERIFY_MISMATCH: ${mismatches.length} of ${claimed} writes do not match: ${JSON.stringify(mismatches.slice(0, 10))}`);
  if (unrecorded.length) return problem("unknown", `VERIFY_UNRECORDED: apply stopped before it recorded its writes, and ${unrecorded.length} backed-up memories changed`);
  if (failedWrites) return problem("partial", `VERIFY_PARTIAL: ${failedWrites} writes failed in apply; ${verified} of ${claimed} landed writes match`);
  if (!ledger) return { ok: true, status: "skipped", note: dryRun ? "dry run: nothing was written" : `nothing was written${upstream.ok ? "" : ` (apply: ${upstream.error})`}`, ...out };
  return { ok: true, status: "verified", ...out };
}

export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  return await degraded("verify", () => main(argsSchema.parse(rawArgs ?? {}), ctx));
}
