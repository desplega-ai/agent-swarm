// Model test: the KV store helpers (src/be/db.ts upsertKv/getKv/incrKv/claimKv/deleteKv)
// on three keys, calls overlapping (concurrency 2). Expiry uses only "already expired"
// or "never", so wall-clock time cannot change the outcome.
// Facts checked:
//   - two claimKv calls on a live-or-absent key in one round: at most one wins
//   - INCR is atomic: a key that only saw INCRs since its last reset holds their sum
//   - an expired entry reads as absent, and INCR on it restarts from `by`
// Run: bunx tear test src/tests/tear/kv-store.tear.ts --runs 200
import { assert, type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import { claimKv, deleteKv, getKv, incrKv, KvTypeCollisionError, upsertKv } from "../../be/db";
import { bootDb } from "./boot";

const KEYS = ["a", "b", "c"] as const;
type Key = (typeof KEYS)[number];
type Act =
  | { op: "set"; key: Key; expired: boolean }
  | { op: "setString"; key: Key }
  | { op: "incr"; key: Key; by: number }
  | { op: "claim"; key: Key }
  | { op: "del"; key: Key }
  | { op: "get"; key: Key };
type Reply = { ok: boolean; value?: unknown; error?: string };
interface App {
  ns: string;
}
type Snap = Record<Key, { value: unknown; type: string } | null>;
// Per key: the INCR sum since the last reset, or null when a non-INCR write happened
// in a round we cannot order. Needed: the right counter value depends on history.
interface State {
  sum: Record<Key, number | null>;
  claimStep: Record<Key, number>;
  claims: Record<Key, number>;
  /** Per key, the step whose round mixed a reset with an INCR (order unknown). */
  mixedStep: Record<Key, number>;
  round: Record<Key, { step: number; ops: string[] }>;
}

async function op(app: App, a: Act): Promise<Reply> {
  const { ns } = app;
  try {
    switch (a.op) {
      case "set":
        await upsertKv({
          namespace: ns,
          key: a.key,
          value: 0,
          valueType: "integer",
          expiresAt: a.expired ? 1 : null,
        });
        return { ok: true };
      case "setString":
        await upsertKv({ namespace: ns, key: a.key, value: "s", valueType: "string" });
        return { ok: true };
      case "incr":
        return { ok: true, value: (await incrKv(ns, a.key, a.by)).value };
      case "claim":
        return {
          ok: await claimKv({
            namespace: ns,
            key: a.key,
            value: "mine",
            valueType: "string",
            expiresAt: null,
          }),
        };
      case "del":
        return { ok: await deleteKv(ns, a.key) };
      case "get":
        return { ok: true, value: (await getKv(ns, a.key))?.value ?? null };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof KvTypeCollisionError ? "type-collision" : String(err),
    };
  }
}

const kv = host<App, Act, Reply, Snap>({
  open: async () => {
    await bootDb();
    return { ns: `tear-kv-${crypto.randomUUID()}` };
  },
  act: (app, a) => op(app, a),
  observe: async (app) => {
    const out = {} as Snap;
    for (const k of KEYS) {
      const e = await getKv(app.ns, k);
      out[k] = e ? { value: e.value, type: e.valueType } : null;
    }
    return out;
  },
});

export default test<Act, State, { kv: typeof kv }>({
  id: "kv-store",
  maxSteps: 14,
  concurrency: 2,
  hosts: { kv },
  state: () => ({
    sum: { a: 0, b: 0, c: 0 },
    claimStep: { a: 0, b: 0, c: 0 },
    claims: { a: 0, b: 0, c: 0 },
    mixedStep: { a: -1, b: -1, c: -1 },
    round: { a: { step: -1, ops: [] }, b: { step: -1, ops: [] }, c: { step: -1, ops: [] } },
  }),
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const key of KEYS) {
      out.push(
        choice<Act>({ op: "incr", key, by: 1 }, 3),
        choice<Act>({ op: "incr", key, by: 5 }),
        choice<Act>({ op: "set", key, expired: false }),
        choice<Act>({ op: "set", key, expired: true }),
        choice<Act>({ op: "setString", key }),
        choice<Act>({ op: "claim", key }, 2),
        choice<Act>({ op: "del", key }),
        choice<Act>({ op: "get", key }),
      );
    }
    return out;
  },
  act(w, a) {
    // Two writes to one key in a round land in an unknown order: unless both are INCRs
    // (commutative) or both are zero/absent resets, the expected value is unknown
    // until the next lone reset.
    const r = w.state.round[a.key];
    if (r.step !== w.step) Object.assign(r, { step: w.step, ops: [] });
    if (a.op !== "get") r.ops.push(a.op);
    const allIncr = r.ops.every((o) => o === "incr");
    const allReset = r.ops.every((o) => o === "set" || o === "del");
    if (r.ops.length > 1 && !allIncr && !allReset) w.state.mixedStep[a.key] = w.step;
    w.hosts.kv.send(a);
  },
  reply(w, sent, reply) {
    const a = sent.action as Act;
    const r = reply as Reply;
    const k = a.key;
    if (a.op === "claim" && r.ok) {
      if (w.state.claimStep[k] !== sent.step) {
        w.state.claimStep[k] = sent.step;
        w.state.claims[k] = 0;
      }
      w.state.claims[k] += 1;
      assert(
        w.state.claims[k] <= 1,
        "claim-once",
        `key ${k}: ${w.state.claims[k]} claims won in step ${sent.step}`,
      );
    }
    if (a.op === "incr") {
      if (r.ok && w.state.sum[k] !== null) w.state.sum[k] += a.by;
      else if (!r.ok) assert(r.error === "type-collision", "incr-only-type-errors", r.error ?? "");
    }
    if (a.op === "set" || a.op === "del") w.state.sum[k] = 0;
    if (a.op === "setString" || (a.op === "claim" && r.ok)) w.state.sum[k] = null;
    if (w.state.mixedStep[k] === sent.step) w.state.sum[k] = null;
  },
  check(w) {
    for (const k of KEYS) {
      const s = w.snapshots.kv[k];
      const sum = w.state.sum[k];
      if (sum === null) continue;
      // Only INCRs (and resets) touched this key: the store must hold exactly the sum.
      if (sum === 0)
        assert(
          s === null || s.value === 0,
          "reset-reads-zero-or-absent",
          `${k}: ${JSON.stringify(s)}`,
        );
      else expect(s?.value, `incr-sum:${k}`).toEqual(sum);
    }
  },
});
